package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type unifiedSessionHit struct {
	Source    string    `json:"source"`
	Ref       string    `json:"ref"`
	Title     string    `json:"title,omitempty"`
	Cwd       string    `json:"cwd,omitempty"`
	TurnIndex int       `json:"turnIndex"`
	Role      string    `json:"role"`
	Snippet   string    `json:"snippet"`
	Archived  bool      `json:"archived,omitempty"`
	Timestamp time.Time `json:"timestamp"`
}

func runSessionCLI(args []string, defaultDB string, out io.Writer) error {
	return runSessionCLIWithDirs(args, defaultDB, runtime.SessionScanDirs{}, out)
}

func runSessionCLIWithDirs(args []string, defaultDB string, dirs runtime.SessionScanDirs, out io.Writer) error {
	if data := os.Getenv("CLOWDER_DATA_PATH"); data != "" {
		defaultDB = data
	}
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printSessionUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "search":
		return runSessionSearchCLI(rest, defaultDB, dirs, out)
	case "read":
		return runSessionReadCLI(rest, defaultDB, dirs, out)
	default:
		printSessionUsage(out)
		return fmt.Errorf("unknown session subcommand %q (expected: search | read)", sub)
	}
}

func printSessionUsage(w io.Writer) {
	fmt.Fprintln(w, "usage:")
	fmt.Fprintln(w, "  clowder session search [QUERY...] [--source all|clowder|claude|codex|agy|gemini] [--project PATH] [--since 7d] [--limit 20] [--include-tools] [--json]")
	fmt.Fprintln(w, "  clowder session read <ref> [--turns 10-15] [--max-chars 8000] [--include-tools] [--json]")
}

func runSessionSearchCLI(args []string, defaultDB string, dirs runtime.SessionScanDirs, out io.Writer) error {
	fs := flag.NewFlagSet("session search", flag.ContinueOnError)
	fs.SetOutput(out)
	dataPath := fs.String("data", defaultDB, "Clowder SQLite database path")
	sourceFlag := fs.String("source", "all", "source filter: all|clowder|claude|codex|agy|gemini")
	projectFlag := fs.String("project", "", "optional project directory filter (default searches all local sessions)")
	sinceFlag := fs.String("since", "", "optional time window (e.g. 24h, 7d, 2026-12-01)")
	limitFlag := fs.Int("limit", 20, "maximum hits to return")
	includeTools := fs.Bool("include-tools", false, "include tool call summaries")
	asJSON := fs.Bool("json", false, "output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-data": true, "--data": true,
		"-source": true, "--source": true,
		"-project": true, "--project": true,
		"-since": true, "--since": true,
		"-limit": true, "--limit": true,
	}, map[string]bool{
		"-include-tools": true, "--include-tools": true,
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}

	query := strings.TrimSpace(strings.Join(fs.Args(), " "))
	source := runtime.NormalizeSessionSource(*sourceFlag)
	limit := *limitFlag
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}

	var since time.Time
	if strings.TrimSpace(*sinceFlag) != "" {
		parsed, err := parseSinceFlag(*sinceFlag, time.Now())
		if err != nil {
			return fmt.Errorf("invalid --since %q: %w", *sinceFlag, err)
		}
		since = parsed
	}

	actor := cliActor()
	ctx := store.WithActor(context.Background(), actor)
	viewerAgentID := actor.ID

	var hits []unifiedSessionHit
	var excludeSessionIDs map[string]string

	// 1. Read Clowder SQLite in read-only mode (for both Clowder hits and CLI session dedup).
	if ro, err := store.OpenReadOnly(*dataPath); err == nil {
		defer ro.Close()
		if sids, err := ro.ListAllCLISessionIDs(ctx); err == nil {
			excludeSessionIDs = sids
		} else if actor.Kind != "owner" {
			return err
		}
		if source == "all" || source == "clowder" {
			clowderHits, err := searchClowderForSessionCLI(ctx, ro, query, *projectFlag, viewerAgentID, since, limit)
			if err == nil {
				hits = append(hits, clowderHits...)
			}
		}
	} else if actor.Kind != "owner" {
		return err
	}

	// 2. Stream native CLI session files.
	if source != "clowder" {
		nativeHits, err := runtime.SearchNativeSessions(ctx, runtime.SessionSearchOptions{
			Query:             query,
			Source:            source,
			ProjectPath:       *projectFlag,
			Since:             since,
			Limit:             limit,
			IncludeTools:      *includeTools,
			ExcludeSessionIDs: excludeSessionIDs,
			Dirs:              dirs,
		})
		if err != nil {
			return err
		}
		for _, nh := range nativeHits {
			hits = append(hits, unifiedSessionHit{
				Source:    nh.Source,
				Ref:       nh.Ref,
				Cwd:       nh.Cwd,
				TurnIndex: nh.TurnIndex,
				Role:      nh.Role,
				Snippet:   nh.Snippet,
				Timestamp: nh.Timestamp,
			})
		}
	}

	// Sort merged hits newest-first.
	sortUnifiedHits(hits)
	if len(hits) > limit {
		hits = hits[:limit]
	}

	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(map[string]any{
			"query": query,
			"hits":  hits,
		})
	}

	if len(hits) == 0 {
		fmt.Fprintln(out, "(no matching sessions)")
		return nil
	}
	for i, h := range hits {
		ts := "-"
		if !h.Timestamp.IsZero() {
			ts = h.Timestamp.Local().Format("2006-01-02 15:04")
		}
		meta := h.Title
		if meta == "" {
			meta = h.Cwd
		}
		archivedTag := ""
		if h.Archived {
			archivedTag = " [已归档]"
		}
		if meta != "" {
			fmt.Fprintf(out, "%d. [%s] %s | %s | turn #%d (%s) | %s%s\n", i+1, h.Source, h.Ref, ts, h.TurnIndex, h.Role, meta, archivedTag)
		} else {
			fmt.Fprintf(out, "%d. [%s] %s | %s | turn #%d (%s)%s\n", i+1, h.Source, h.Ref, ts, h.TurnIndex, h.Role, archivedTag)
		}
		if h.Snippet != "" {
			fmt.Fprintf(out, "   %s\n", h.Snippet)
		}
	}
	return nil
}

func searchClowderForSessionCLI(
	ctx context.Context,
	ro *store.Store,
	query, projectPath, viewerAgentID string,
	since time.Time,
	limit int,
) ([]unifiedSessionHit, error) {
	if query == "" {
		topics, err := ro.ListAllTopics(ctx)
		if err != nil {
			return nil, err
		}
		var out []unifiedSessionHit
		for _, t := range topics {
			if !since.IsZero() && t.UpdatedAt.Before(since) {
				continue
			}
			cwd := ""
			if len(t.Projects) > 0 {
				cwd = t.Projects[0].Path
			}
			if projectPath != "" && !topicMatchesProjectPath(t.Projects, projectPath) {
				continue
			}
			out = append(out, unifiedSessionHit{
				Source:    "clowder",
				Ref:       "clowder:" + t.ID,
				Title:     t.Title,
				Cwd:       cwd,
				TurnIndex: 0,
				Role:      "topic",
				Snippet:   t.StatusNote,
				Archived:  t.Archived,
				Timestamp: t.UpdatedAt,
			})
			if len(out) >= limit {
				break
			}
		}
		return out, nil
	}

	res, err := ro.Search(ctx, store.SearchOptions{
		Query:         query,
		ProjectPath:   projectPath,
		ViewerAgentID: viewerAgentID,
		Since:         since,
		Limit:         limit,
	})
	if err != nil {
		return nil, err
	}

	seenTopics := make(map[string]bool)
	var out []unifiedSessionHit
	for _, m := range res.Messages {
		seenTopics[m.TopicID] = true
		cwd := ""
		if len(m.Projects) > 0 {
			cwd = m.Projects[0].Path
		}
		role := string(m.SenderType)
		if m.SenderName != "" {
			role = m.SenderName
		}
		out = append(out, unifiedSessionHit{
			Source:    "clowder",
			Ref:       "clowder:" + m.TopicID,
			Title:     m.TopicTitle,
			Cwd:       cwd,
			TurnIndex: int(m.Seq),
			Role:      role,
			Snippet:   m.Snippet,
			Archived:  m.Archived,
			Timestamp: m.CreatedAt,
		})
	}
	for _, t := range res.Topics {
		if seenTopics[t.TopicID] {
			continue
		}
		cwd := ""
		if len(t.Projects) > 0 {
			cwd = t.Projects[0].Path
		}
		out = append(out, unifiedSessionHit{
			Source:    "clowder",
			Ref:       "clowder:" + t.TopicID,
			Title:     t.Title,
			Cwd:       cwd,
			TurnIndex: 0,
			Role:      "topic",
			Snippet:   "[标题命中] " + t.Title,
			Archived:  t.Archived,
			Timestamp: t.UpdatedAt,
		})
	}
	return out, nil
}

func topicMatchesProjectPath(projects []store.Project, filter string) bool {
	for _, p := range projects {
		if p.Path == filter || strings.HasPrefix(p.Path, strings.TrimRight(filter, "/")+"/") {
			return true
		}
	}
	return false
}

func runSessionReadCLI(args []string, defaultDB string, dirs runtime.SessionScanDirs, out io.Writer) error {
	fs := flag.NewFlagSet("session read", flag.ContinueOnError)
	fs.SetOutput(out)
	dataPath := fs.String("data", defaultDB, "Clowder SQLite database path")
	turnsFlag := fs.String("turns", "", "optional 1-based turn range (e.g. 10-15 or 12; default last 10)")
	maxChars := fs.Int("max-chars", 8000, "maximum total characters to emit")
	includeTools := fs.Bool("include-tools", false, "include tool call summaries")
	asJSON := fs.Bool("json", false, "output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-data": true, "--data": true,
		"-turns": true, "--turns": true,
		"-max-chars": true, "--max-chars": true,
	}, map[string]bool{
		"-include-tools": true, "--include-tools": true,
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("usage: clowder session read <source>:<id> [--turns 10-15] [--max-chars 8000]")
	}
	ref := strings.TrimSpace(fs.Arg(0))
	source, id, ok := strings.Cut(ref, ":")
	if !ok || strings.TrimSpace(source) == "" || strings.TrimSpace(id) == "" {
		return fmt.Errorf("invalid ref %q (expected <source>:<id>, e.g. clowder:<topicId> or claude:<sessionId>)", ref)
	}
	source = runtime.NormalizeSessionSource(source)

	fromTurn, toTurn, err := parseTurnRange(*turnsFlag)
	if err != nil {
		return err
	}
	if *maxChars <= 0 {
		*maxChars = 8000
	}

	actor := cliActor()
	ctx := store.WithActor(context.Background(), actor)
	var result runtime.SessionReadResult
	var title string

	if source == "clowder" {
		ro, err := store.OpenReadOnly(*dataPath)
		if err != nil {
			return fmt.Errorf("open clowder db: %w", err)
		}
		defer ro.Close()
		topic, err := ro.GetTopic(ctx, id)
		if err != nil {
			return fmt.Errorf("topic not found: %s", id)
		}
		title = topic.Title
		cwd := ""
		if len(topic.Projects) > 0 {
			cwd = topic.Projects[0].Path
		}
		msgs, err := ro.ListMessages(ctx, topic.ID, 0)
		if err != nil {
			return err
		}

		var turns []runtime.SessionTurn
		for _, m := range msgs {
			if !store.CanViewMessage(actor, m) {
				continue
			}
			text := strings.TrimSpace(m.Content)
			if text == "" {
				continue
			}
			role := string(m.SenderType)
			if m.SenderName != "" {
				role = m.SenderName
			}
			if m.Channel == store.ChannelDM {
				role = role + " (dm)"
			}
			turns = append(turns, runtime.SessionTurn{
				Index:     int(m.Seq),
				Role:      role,
				Text:      text,
				Timestamp: m.CreatedAt,
			})
		}
		total := len(turns)
		sliced, fIdx, tIdx := sliceTurnsByRange(turns, fromTurn, toTurn, true)
		result = runtime.SessionReadResult{
			Source:     "clowder",
			SessionID:  topic.ID,
			Ref:        "clowder:" + topic.ID,
			Cwd:        cwd,
			TotalTurns: total,
			FromTurn:   fIdx,
			ToTurn:     tIdx,
			Turns:      sliced,
		}
	} else {
		if actor.Kind != "owner" {
			// Managed native transcripts may contain DMs. Only expose their filtered Clowder copy.
			ro, err := store.OpenReadOnly(*dataPath)
			if err != nil {
				return err
			}
			defer ro.Close()
			managed, err := ro.ListAllCLISessionIDs(ctx)
			if err != nil {
				return err
			}
			if _, ok := managed[id]; ok {
				return os.ErrPermission
			}
		}
		res, err := runtime.ReadNativeSession(ctx, source, id, fromTurn, toTurn, *includeTools, dirs)
		if err != nil {
			return err
		}
		result = res
	}

	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(map[string]any{
			"ref":        result.Ref,
			"source":     result.Source,
			"sessionId":  result.SessionID,
			"title":      title,
			"cwd":        result.Cwd,
			"totalTurns": result.TotalTurns,
			"fromTurn":   result.FromTurn,
			"toTurn":     result.ToTurn,
			"turns":      result.Turns,
		})
	}

	header := fmt.Sprintf("# %s (turns %d-%d of %d)", result.Ref, result.FromTurn, result.ToTurn, result.TotalTurns)
	if title != "" {
		header += " | " + title
	}
	if result.Cwd != "" {
		header += " | cwd: " + result.Cwd
	}
	fmt.Fprintln(out, header)
	if len(result.Turns) == 0 {
		fmt.Fprintln(out, "(empty)")
		return nil
	}

	remaining := *maxChars
	for _, t := range result.Turns {
		if remaining <= 0 {
			fmt.Fprintln(out, "...(truncated by --max-chars; narrow with --turns)")
			break
		}
		ts := ""
		if !t.Timestamp.IsZero() {
			ts = " " + t.Timestamp.Local().Format("2006-01-02 15:04")
		}
		text := t.Text
		runeLen := utf8.RuneCountInString(text)
		if runeLen > remaining {
			r := []rune(text)
			text = string(r[:remaining]) + "…(truncated)"
			remaining = 0
		} else {
			remaining -= runeLen
		}
		fmt.Fprintf(out, "\n[turn #%d | %s%s]\n%s\n", t.Index, t.Role, ts, text)
	}
	return nil
}

func sliceTurnsByRange(turns []runtime.SessionTurn, from, to int, matchByIndex bool) ([]runtime.SessionTurn, int, int) {
	if len(turns) == 0 {
		return []runtime.SessionTurn{}, 0, 0
	}
	if from <= 0 && to <= 0 {
		start := len(turns) - 10
		if start < 0 {
			start = 0
		}
		sub := turns[start:]
		return sub, sub[0].Index, sub[len(sub)-1].Index
	}
	if matchByIndex {
		var sub []runtime.SessionTurn
		for _, t := range turns {
			if from > 0 && t.Index < from {
				continue
			}
			if to > 0 && t.Index > to {
				continue
			}
			sub = append(sub, t)
		}
		if len(sub) == 0 {
			return sub, from, to
		}
		return sub, sub[0].Index, sub[len(sub)-1].Index
	}
	if from <= 0 {
		from = 1
	}
	if to <= 0 || to > len(turns) {
		to = len(turns)
	}
	if from > len(turns) {
		from = len(turns)
	}
	if to < from {
		to = from
	}
	sub := turns[from-1 : to]
	return sub, from, to
}

func parseTurnRange(raw string) (int, int, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0, 0, nil
	}
	if left, right, ok := strings.Cut(raw, "-"); ok {
		a, err1 := strconv.Atoi(strings.TrimSpace(left))
		b, err2 := strconv.Atoi(strings.TrimSpace(right))
		if err1 != nil || err2 != nil || a <= 0 || b <= 0 {
			return 0, 0, fmt.Errorf("invalid --turns %q (expected e.g. 10-15 or 12)", raw)
		}
		if b < a {
			a, b = b, a
		}
		return a, b, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return 0, 0, fmt.Errorf("invalid --turns %q (expected e.g. 10-15 or 12)", raw)
	}
	return n, n, nil
}

func parseSinceFlag(raw string, now time.Time) (time.Time, error) {
	s := strings.TrimSpace(raw)
	if strings.HasSuffix(s, "d") {
		n, err := strconv.Atoi(strings.TrimSuffix(s, "d"))
		if err == nil && n > 0 {
			return now.Add(-time.Duration(n) * 24 * time.Hour), nil
		}
	}
	if d, err := time.ParseDuration(s); err == nil && d > 0 {
		return now.Add(-d), nil
	}
	for _, layout := range []string{time.RFC3339, "2006-01-02"} {
		if ts, err := time.Parse(layout, s); err == nil {
			return ts, nil
		}
	}
	return time.Time{}, errors.New("expected duration like 24h, 7d, or date 2026-12-01")
}

// reorderFlagsFirst allows callers (and Agents) to place flags either before or after positional arguments.
func reorderFlagsFirst(args []string, valueFlags, boolFlags map[string]bool) []string {
	var flags, pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			pos = append(pos, args[i+1:]...)
			break
		}
		if boolFlags[a] {
			flags = append(flags, a)
			continue
		}
		if valueFlags[a] {
			flags = append(flags, a)
			if i+1 < len(args) {
				i++
				flags = append(flags, args[i])
			}
			continue
		}
		if eq := strings.IndexByte(a, '='); eq > 0 && valueFlags[a[:eq]] {
			flags = append(flags, a)
			continue
		}
		pos = append(pos, a)
	}
	return append(flags, pos...)
}

func sortUnifiedHits(hits []unifiedSessionHit) {
	for i := 1; i < len(hits); i++ {
		cur := hits[i]
		j := i - 1
		for j >= 0 && cur.Timestamp.After(hits[j].Timestamp) {
			hits[j+1] = hits[j]
			j--
		}
		hits[j+1] = cur
	}
}
