package engine

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

const maxReferencedTopics = 8

var reTopicDeepLink = regexp.MustCompile(`(?i)clowder://topic/([A-Za-z0-9][A-Za-z0-9._-]{0,127})`)

// ReferencedTopicHint carries compact metadata for a topic referenced via
// `clowder://topic/<id>` inside a user message so the receiving agent can
// inspect it on demand without bloating the prompt with full foreign history.
type ReferencedTopicHint struct {
	TopicID      string
	Title        string
	Status       store.TopicStatus
	Archived     bool
	ProjectPaths []string
	ActiveAgents []string
}

// extractReferencedTopicIDs finds unique topic IDs referenced via `clowder://topic/<id>`
// outside fenced code blocks and inline code spans, preserving order of appearance.
func extractReferencedTopicIDs(content, currentTopicID string) []string {
	if strings.TrimSpace(content) == "" || !strings.Contains(strings.ToLower(content), "clowder://topic/") {
		return nil
	}
	stripped := reFencedCodeBlock.ReplaceAllString(content, " ")
	stripped = reInlineBacktick.ReplaceAllString(stripped, " ")

	matches := reTopicDeepLink.FindAllStringSubmatch(stripped, -1)
	if len(matches) == 0 {
		return nil
	}

	seen := make(map[string]bool, len(matches))
	if currentTopicID != "" {
		seen[currentTopicID] = true
	}
	var ids []string
	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		id := strings.TrimRight(strings.TrimSpace(m[1]), ".")
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
		if len(ids) >= maxReferencedTopics {
			break
		}
	}
	return ids
}

func (e *Engine) resolveReferencedTopicHints(ctx context.Context, currentTopicID string, contents ...string) []ReferencedTopicHint {
	if e == nil || e.store == nil {
		return nil
	}
	seen := make(map[string]bool)
	if currentTopicID != "" {
		seen[currentTopicID] = true
	}
	var orderedIDs []string
	for _, c := range contents {
		for _, id := range extractReferencedTopicIDs(c, currentTopicID) {
			if seen[id] {
				continue
			}
			seen[id] = true
			orderedIDs = append(orderedIDs, id)
			if len(orderedIDs) >= maxReferencedTopics {
				break
			}
		}
		if len(orderedIDs) >= maxReferencedTopics {
			break
		}
	}
	if len(orderedIDs) == 0 {
		return nil
	}

	var agentNames map[string]string
	hints := make([]ReferencedTopicHint, 0, len(orderedIDs))
	for _, id := range orderedIDs {
		tp, err := e.store.GetTopic(ctx, id)
		if err != nil {
			continue
		}
		var projPaths []string
		for _, p := range tp.Projects {
			if path := strings.TrimSpace(p.Path); path != "" {
				projPaths = append(projPaths, path)
			}
		}
		activeIDs := e.ActiveAgents(tp.ID)
		var activeLabels []string
		if len(activeIDs) > 0 {
			if agentNames == nil {
				agentNames = make(map[string]string)
				if agents, aErr := e.store.ListAgents(ctx); aErr == nil {
					for _, a := range agents {
						label := strings.TrimSpace(a.DisplayName)
						if label == "" {
							label = strings.TrimSpace(a.Name)
						}
						if label != "" {
							agentNames[a.ID] = label
						}
					}
				}
			}
			for _, aid := range activeIDs {
				if name := agentNames[aid]; name != "" {
					activeLabels = append(activeLabels, name)
				} else {
					activeLabels = append(activeLabels, aid)
				}
			}
		}
		hints = append(hints, ReferencedTopicHint{
			TopicID:      tp.ID,
			Title:        strings.TrimSpace(tp.Title),
			Status:       tp.Status,
			Archived:     tp.Archived,
			ProjectPaths: projPaths,
			ActiveAgents: activeLabels,
		})
	}
	return hints
}

func formatTopicStatusLabel(status store.TopicStatus, archived bool) string {
	if archived {
		return "已归档"
	}
	switch status {
	case store.TopicWorking:
		return "干活中"
	case store.TopicNeedsReply:
		return "待回复"
	case store.TopicError:
		return "异常"
	default:
		return "空闲"
	}
}

func formatReferencedTopicsBlock(hints []ReferencedTopicHint) string {
	if len(hints) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("[本条消息引用的其他话题]")
	for _, h := range hints {
		title := strings.TrimSpace(h.Title)
		if title == "" {
			title = "未命名话题"
		}
		meta := []string{
			fmt.Sprintf("ID: `%s`", h.TopicID),
			fmt.Sprintf("状态: %s", formatTopicStatusLabel(h.Status, h.Archived)),
		}
		if len(h.ActiveAgents) > 0 {
			meta = append(meta, fmt.Sprintf("正在回复: %s", strings.Join(h.ActiveAgents, "、")))
		}
		if len(h.ProjectPaths) > 0 {
			meta = append(meta, fmt.Sprintf("工作目录: `%s`", strings.Join(h.ProjectPaths, "`, `")))
		}
		fmt.Fprintf(&b, "\n- 「%s」（%s）", title, strings.Join(meta, "，"))
		fmt.Fprintf(&b, "\n  - 查阅对话原文：`\"$CLOWDER_BIN\" session read \"clowder:%s\"`", h.TopicID)
		fmt.Fprintf(&b, "\n  - 查看最新进展：`\"$CLOWDER_BIN\" peer peek %s`", h.TopicID)
	}
	return b.String()
}
