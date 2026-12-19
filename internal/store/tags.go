package store

import (
	"context"
	"database/sql"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	MaxTagDepth       = 8
	MaxTagSegmentRune = 48
	MaxTagPathRune    = 160
	MaxTagsPerTopic   = 20
)

// NormalizeTagPath cleans a flomo-style hierarchical tag path such as "#账号重构 / 后端 / win路径/"
// into canonical slash-separated form "账号重构/后端/win路径".
func NormalizeTagPath(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimLeft(s, "# \t\r\n")
	s = strings.ReplaceAll(s, "\\", "/")
	if s == "" {
		return ""
	}
	parts := strings.Split(s, "/")
	cleaned := make([]string, 0, len(parts))
	for _, p := range parts {
		p = cleanTagSegment(p)
		if p == "" {
			continue
		}
		cleaned = append(cleaned, p)
		if len(cleaned) >= MaxTagDepth {
			break
		}
	}
	if len(cleaned) == 0 {
		return ""
	}
	out := strings.Join(cleaned, "/")
	if utf8.RuneCountInString(out) > MaxTagPathRune {
		out = truncateTagRunes(out, MaxTagPathRune)
		out = strings.TrimRight(out, "/")
	}
	return out
}

func cleanTagSegment(seg string) string {
	seg = strings.TrimSpace(seg)
	seg = strings.TrimLeft(seg, "#")
	if seg == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(seg))
	prevSpace := false
	for _, r := range seg {
		if unicode.IsControl(r) {
			continue
		}
		if unicode.IsSpace(r) {
			if !prevSpace {
				b.WriteRune(' ')
				prevSpace = true
			}
			continue
		}
		prevSpace = false
		b.WriteRune(r)
	}
	out := strings.TrimSpace(b.String())
	if utf8.RuneCountInString(out) > MaxTagSegmentRune {
		out = truncateTagRunes(out, MaxTagSegmentRune)
	}
	return strings.TrimSpace(out)
}

func truncateTagRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	count := 0
	for i := range s {
		if count == maxRunes {
			return s[:i]
		}
		count++
	}
	return s
}

// NormalizeTagPaths canonicalizes and deduplicates a slice of tag paths while preserving order.
func NormalizeTagPaths(raws []string) []string {
	out := make([]string, 0, len(raws))
	seen := make(map[string]struct{}, len(raws))
	for _, raw := range raws {
		n := NormalizeTagPath(raw)
		if n == "" {
			continue
		}
		if _, ok := seen[n]; ok {
			continue
		}
		seen[n] = struct{}{}
		out = append(out, n)
		if len(out) >= MaxTagsPerTopic {
			break
		}
	}
	return out
}

// TagMatchesPrefix reports whether tag equals prefix or is nested strictly beneath prefix.
func TagMatchesPrefix(tag, prefix string) bool {
	tag = NormalizeTagPath(tag)
	prefix = NormalizeTagPath(prefix)
	if tag == "" || prefix == "" {
		return false
	}
	return tag == prefix || strings.HasPrefix(tag, prefix+"/")
}

// TagAncestors returns all strict ancestor paths of tag from shallowest to deepest.
// Example: "a/b/c" -> ["a", "a/b"].
func TagAncestors(tag string) []string {
	tag = NormalizeTagPath(tag)
	if tag == "" {
		return nil
	}
	parts := strings.Split(tag, "/")
	if len(parts) <= 1 {
		return nil
	}
	ancs := make([]string, 0, len(parts)-1)
	for i := 1; i < len(parts); i++ {
		ancs = append(ancs, strings.Join(parts[:i], "/"))
	}
	return ancs
}

// SuggestChildTag builds a default child tag path beneath baseTag using childTitle.
func SuggestChildTag(baseTag, childTitle string) string {
	base := NormalizeTagPath(baseTag)
	seg := cleanTagSegment(strings.ReplaceAll(childTitle, "/", "-"))
	if utf8.RuneCountInString(seg) > 18 {
		seg = strings.TrimSpace(truncateTagRunes(seg, 18))
	}
	if seg == "" {
		seg = "子话题"
	}
	if base == "" {
		return NormalizeTagPath(seg)
	}
	return NormalizeTagPath(base + "/" + seg)
}

func (s *Store) listAllTopicTags(ctx context.Context) (map[string][]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT topic_id, tag_path
		FROM topic_tags
		ORDER BY topic_id ASC, position ASC, created_at ASC, tag_path ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string][]string)
	for rows.Next() {
		var topicID, tagPath string
		if err := rows.Scan(&topicID, &tagPath); err != nil {
			return nil, err
		}
		out[topicID] = append(out[topicID], tagPath)
	}
	return out, rows.Err()
}

func (s *Store) listTopicTags(ctx context.Context, topicID string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT tag_path
		FROM topic_tags
		WHERE topic_id = ?
		ORDER BY position ASC, created_at ASC, tag_path ASC`, topicID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var tagPath string
		if err := rows.Scan(&tagPath); err != nil {
			return nil, err
		}
		out = append(out, tagPath)
	}
	return out, rows.Err()
}

func replaceTopicTagsTx(ctx context.Context, tx *sql.Tx, topicID string, tags []string, nowRaw string) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM topic_tags WHERE topic_id = ?`, topicID); err != nil {
		return err
	}
	for i, tag := range tags {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO topic_tags (topic_id, tag_path, position, created_at)
			VALUES (?, ?, ?, ?)`, topicID, tag, i, nowRaw); err != nil {
			return err
		}
	}
	return nil
}

// SetTopicTags replaces all tags on a topic with the normalized list.
func (s *Store) SetTopicTags(ctx context.Context, topicID string, rawTags []string) (Topic, error) {
	if _, err := s.GetTopic(ctx, topicID); err != nil {
		return Topic{}, err
	}
	tags := NormalizeTagPaths(rawTags)
	nowRaw := formatSortableTimestamp(time.Now())
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Topic{}, err
	}
	defer func() { _ = tx.Rollback() }()
	if err := replaceTopicTagsTx(ctx, tx, topicID, tags, nowRaw); err != nil {
		return Topic{}, err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE topics SET updated_at = ? WHERE id = ?`, nowRaw, topicID); err != nil {
		return Topic{}, err
	}
	if err := tx.Commit(); err != nil {
		return Topic{}, err
	}
	return s.GetTopic(ctx, topicID)
}

// AddTopicTag appends a single normalized tag path to a topic (idempotent).
func (s *Store) AddTopicTag(ctx context.Context, topicID, rawTag string) (Topic, error) {
	tp, err := s.GetTopic(ctx, topicID)
	if err != nil {
		return Topic{}, err
	}
	norm := NormalizeTagPath(rawTag)
	if norm == "" {
		return tp, nil
	}
	next := append(append([]string(nil), tp.Tags...), norm)
	return s.SetTopicTags(ctx, topicID, next)
}

// RemoveTopicTag removes a single tag path from a topic (idempotent).
func (s *Store) RemoveTopicTag(ctx context.Context, topicID, rawTag string) (Topic, error) {
	tp, err := s.GetTopic(ctx, topicID)
	if err != nil {
		return Topic{}, err
	}
	norm := NormalizeTagPath(rawTag)
	if norm == "" {
		return tp, nil
	}
	next := make([]string, 0, len(tp.Tags))
	for _, tg := range tp.Tags {
		if tg != norm {
			next = append(next, tg)
		}
	}
	return s.SetTopicTags(ctx, topicID, next)
}

// ListRelatedTopics finds active topics semantically related to cur via multi-level tag
// hierarchy (parent / child / sibling) plus explicit spawn provenance.
// Priority when a topic matches multiple roles: parent > child > sibling.
func (s *Store) ListRelatedTopics(ctx context.Context, cur Topic) ([]TopicRelation, error) {
	if len(cur.Tags) == 0 && strings.TrimSpace(cur.SourceTopicID) == "" {
		return nil, nil
	}
	all, err := s.ListTopics(ctx)
	if err != nil {
		return nil, err
	}
	return ComputeRelatedTopics(cur, all), nil
}

// ComputeRelatedTopics computes parent / child / sibling relations against a preloaded slice of active topics.
func ComputeRelatedTopics(cur Topic, candidates []Topic) []TopicRelation {
	byRole := map[TopicRelationRole][]TopicRelation{
		TopicRelParent:  {},
		TopicRelChild:   {},
		TopicRelSibling: {},
	}
	bestRole := make(map[string]TopicRelationRole)
	bestRel := make(map[string]TopicRelation)

	rank := func(r TopicRelationRole) int {
		switch r {
		case TopicRelParent:
			return 3
		case TopicRelChild:
			return 2
		case TopicRelSibling:
			return 1
		default:
			return 0
		}
	}
	record := func(other Topic, role TopicRelationRole, tag string) {
		if other.ID == cur.ID || other.Archived {
			return
		}
		if prev, ok := bestRole[other.ID]; ok && rank(prev) >= rank(role) {
			return
		}
		bestRole[other.ID] = role
		bestRel[other.ID] = TopicRelation{Topic: other, Role: role, Tag: tag}
	}

	myTags := NormalizeTagPaths(cur.Tags)
	for _, other := range candidates {
		if other.ID == cur.ID || other.Archived {
			continue
		}
		if cur.SourceTopicID != "" && other.ID == cur.SourceTopicID {
			via := ""
			if len(other.Tags) > 0 {
				via = other.Tags[0]
			}
			record(other, TopicRelParent, via)
		}
		if other.SourceTopicID != "" && other.SourceTopicID == cur.ID {
			via := ""
			if len(other.Tags) > 0 {
				via = other.Tags[0]
			}
			record(other, TopicRelChild, via)
		}
		for _, myTag := range myTags {
			ancs := TagAncestors(myTag)
			ancSet := make(map[string]struct{}, len(ancs))
			for _, a := range ancs {
				ancSet[a] = struct{}{}
			}
			parentPrefix := ""
			if len(ancs) > 0 {
				parentPrefix = ancs[len(ancs)-1]
			}
			for _, ot := range other.Tags {
				if _, ok := ancSet[ot]; ok {
					record(other, TopicRelParent, ot)
				} else if strings.HasPrefix(ot, myTag+"/") {
					record(other, TopicRelChild, ot)
				} else if ot == myTag {
					record(other, TopicRelSibling, ot)
				} else if parentPrefix != "" && strings.HasPrefix(ot, parentPrefix+"/") && !strings.HasPrefix(ot, myTag+"/") {
					record(other, TopicRelSibling, ot)
				}
			}
		}
	}

	// Preserve candidate ordering within each role bucket.
	for _, other := range candidates {
		rel, ok := bestRel[other.ID]
		if !ok {
			continue
		}
		byRole[rel.Role] = append(byRole[rel.Role], rel)
	}
	out := make([]TopicRelation, 0, len(bestRel))
	out = append(out, byRole[TopicRelParent]...)
	out = append(out, byRole[TopicRelChild]...)
	out = append(out, byRole[TopicRelSibling]...)
	return out
}

// ListSubtreeArchiveTargets determines which active topics should be archived together when
// archiving a topic or a tag branch.
//
// Cross-line safety: any descendant topic that also carries a tag outside all archived prefixes
// is preserved (skipped) so archiving one branch never destroys a topic still active on another line.
func (s *Store) ListSubtreeArchiveTargets(ctx context.Context, rootTopicID string, explicitTagPrefix string) (archiveIDs []string, skippedIDs []string, err error) {
	all, err := s.ListTopics(ctx)
	if err != nil {
		return nil, nil, err
	}
	prefixes := []string{}
	if norm := NormalizeTagPath(explicitTagPrefix); norm != "" {
		prefixes = append(prefixes, norm)
	} else if strings.TrimSpace(rootTopicID) != "" {
		for _, t := range all {
			if t.ID == rootTopicID {
				prefixes = NormalizeTagPaths(t.Tags)
				break
			}
		}
	}

	matchesAnyPrefix := func(tag string) bool {
		for _, p := range prefixes {
			if TagMatchesPrefix(tag, p) {
				return true
			}
		}
		return false
	}

	seenArchive := make(map[string]struct{})
	addArchive := func(id string) {
		if id == "" {
			return
		}
		if _, ok := seenArchive[id]; ok {
			return
		}
		seenArchive[id] = struct{}{}
		archiveIDs = append(archiveIDs, id)
	}

	if strings.TrimSpace(rootTopicID) != "" {
		addArchive(rootTopicID)
	}
	if len(prefixes) == 0 {
		return archiveIDs, nil, nil
	}

	// Only cascade strictly beneath prefixes when archiving a specific topic (so sibling topics
	// sharing the exact same tag are NOT accidentally archived when you archive just one sibling).
	// When explicitTagPrefix is given (archiving a whole tag folder), include exact matches too.
	for _, t := range all {
		if t.ID == rootTopicID {
			continue
		}
		inSubtree := false
		for _, tg := range t.Tags {
			if explicitTagPrefix != "" {
				if matchesAnyPrefix(tg) {
					inSubtree = true
					break
				}
			} else {
				for _, p := range prefixes {
					if strings.HasPrefix(tg, p+"/") {
						inSubtree = true
						break
					}
				}
				if inSubtree {
					break
				}
			}
		}
		if !inSubtree {
			continue
		}
		// Check if t is also mounted under another unrelated tag line.
		hasOtherLine := false
		for _, tg := range t.Tags {
			if !matchesAnyPrefix(tg) {
				hasOtherLine = true
				break
			}
		}
		if hasOtherLine {
			skippedIDs = append(skippedIDs, t.ID)
			continue
		}
		addArchive(t.ID)
	}
	return archiveIDs, skippedIDs, nil
}
