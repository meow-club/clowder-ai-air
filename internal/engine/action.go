package engine

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

var (
	reActionFence         = regexp.MustCompile("(?s)```clowder-action\\s*(\\{.*?\\})\\s*```\\s*$")
	reActionTag           = regexp.MustCompile("(?s)<clowder-action>\\s*(\\{.*?\\})\\s*</clowder-action>\\s*$")
	reAnyActionFence      = regexp.MustCompile("(?s)```clowder-action\\s*(\\{.*?\\})\\s*```")
	reAnyActionTag        = regexp.MustCompile("(?s)<clowder-action>\\s*(\\{.*?\\})\\s*</clowder-action>")
	reTrailingBrokenFence = regexp.MustCompile("(?s)```[ \\t]*clowder-act(?:i(?:o(?:n)?)?)?\\b[\\s\\S]*$")
	reTrailingBrokenTag   = regexp.MustCompile("(?is)<clowder-act(?:i(?:o(?:n)?)?)?\\b[\\s\\S]*$")
	reOrphanCloseTag      = regexp.MustCompile("(?i)</clowder-act(?:i(?:o(?:n)?)?)?\\s*(?:>|\\z)")
)

const maxTrailingProseRunesAfterAction = 300

func joinStrippedParts(before, after string) string {
	before = strings.TrimRight(before, " \t\r\n")
	after = strings.TrimSpace(after)
	switch {
	case before == "":
		return after
	case after == "":
		return before
	default:
		return before + "\n\n" + after
	}
}

// stripTrailingBrokenActionBlocks removes truncated, unclosed, or malformed trailing
// control fragments (and orphan closing tags) without stripping intact documentation
// examples embedded earlier in long prose.
func stripTrailingBrokenActionBlocks(text string) string {
	cleaned := text

	// 1. Remove dangling unclosed fence at the very end (e.g. "```clowder-action\n{\"action\":\"done\"").
	if loc := reTrailingBrokenFence.FindStringIndex(cleaned); loc != nil {
		tail := cleaned[loc[0]:]
		restAfterHeader := tail[len("```"):]
		if !strings.Contains(restAfterHeader, "```") {
			cleaned = strings.TrimSpace(cleaned[:loc[0]])
		}
	}

	// 2. Remove dangling unclosed/truncated opening tag at the very end (e.g. "<clowder-act" or "<clowder-action>{...").
	if loc := reTrailingBrokenTag.FindStringIndex(cleaned); loc != nil {
		tail := cleaned[loc[0]:]
		if !reAnyActionTag.MatchString(tail) && utf8.RuneCountInString(tail) <= 600 {
			cleaned = strings.TrimSpace(cleaned[:loc[0]])
		}
	}

	// 3. Remove orphan closing tags ("</clowder-action>" or truncated "</clowder-act") when no open tag matches them.
	if !strings.Contains(strings.ToLower(cleaned), "<clowder-action>") {
		if replaced := reOrphanCloseTag.ReplaceAllString(cleaned, ""); replaced != cleaned {
			cleaned = strings.TrimSpace(replaced)
		}
	}

	return cleaned
}

// ExtractActionBlock parses and strips a single trailing explicit Layer 1 action block
// from an agent reply. Returns (cleanText, nil) when no valid block is present.
func ExtractActionBlock(reply, speakerAgentID string, agents []store.Agent) (clean string, act *store.ActionIntent) {
	trimmed := strings.TrimSpace(reply)
	if trimmed == "" {
		return reply, nil
	}

	if loc := reActionFence.FindStringSubmatchIndex(trimmed); loc != nil {
		if parsed, ok := parseActionIntentJSON(trimmed[loc[2]:loc[3]], speakerAgentID, agents); ok {
			return stripTrailingBrokenActionBlocks(strings.TrimSpace(trimmed[:loc[0]])), parsed
		}
	}
	if loc := reActionTag.FindStringSubmatchIndex(trimmed); loc != nil {
		if parsed, ok := parseActionIntentJSON(trimmed[loc[2]:loc[3]], speakerAgentID, agents); ok {
			return stripTrailingBrokenActionBlocks(strings.TrimSpace(trimmed[:loc[0]])), parsed
		}
	}

	// Fallback: tolerate a single trailing closing sentence after the final action block
	// (common when a model appends a status note after emitting ```clowder-action```),
	// while ignoring earlier blocks embedded in long prose or code-heavy explanations.
	var bestLoc []int
	for _, re := range []*regexp.Regexp{reAnyActionFence, reAnyActionTag} {
		matches := re.FindAllStringSubmatchIndex(trimmed, -1)
		if len(matches) == 0 {
			continue
		}
		last := matches[len(matches)-1]
		if bestLoc == nil || last[0] > bestLoc[0] {
			bestLoc = last
		}
	}
	if bestLoc == nil {
		if cleaned := stripTrailingBrokenActionBlocks(trimmed); cleaned != trimmed {
			return cleaned, nil
		}
		return reply, nil
	}

	after := strings.TrimSpace(trimmed[bestLoc[1]:])
	if !isShortTrailingProse(after) {
		if cleaned := stripTrailingBrokenActionBlocks(trimmed); cleaned != trimmed {
			return cleaned, nil
		}
		return reply, nil
	}
	parsed, ok := parseActionIntentJSON(trimmed[bestLoc[2]:bestLoc[3]], speakerAgentID, agents)
	if !ok {
		// The final block is near the tail but its JSON is malformed: strip only this broken tail block.
		return stripTrailingBrokenActionBlocks(joinStrippedParts(trimmed[:bestLoc[0]], after)), nil
	}

	return stripTrailingBrokenActionBlocks(joinStrippedParts(trimmed[:bestLoc[0]], after)), parsed
}

func isShortTrailingProse(after string) bool {
	if after == "" {
		return true
	}
	if utf8.RuneCountInString(after) > maxTrailingProseRunesAfterAction {
		return false
	}
	if strings.Contains(after, "```") || strings.Contains(strings.ToLower(after), "<clowder-action") {
		return false
	}
	return true
}

func parseActionIntentJSON(rawJSON, speakerAgentID string, agents []store.Agent) (*store.ActionIntent, bool) {
	var act store.ActionIntent
	if err := json.Unmarshal([]byte(rawJSON), &act); err != nil {
		return nil, false
	}

	act.Action = strings.ToLower(strings.TrimSpace(act.Action))
	act.Title = strings.TrimSpace(act.Title)
	act.Goal = strings.TrimSpace(act.Goal)
	act.EndlessGoal = strings.TrimSpace(act.EndlessGoal)
	if act.Action == "" && (act.Title != "" || act.EndlessGoal != "") {
		act.Action = "done"
	}
	switch act.Action {
	case "handoff", "parallel", "done":
	default:
		return nil, false
	}

	// Normalize target agent aliases to canonical available agent IDs.
	if len(act.Targets) > 0 {
		act.Targets = resolveUniqueTargets(act.Targets, speakerAgentID, agents)
	}
	if act.ThenNotify != "" && strings.ToLower(strings.TrimSpace(act.ThenNotify)) != "human" {
		if id := resolveSingleAgent(act.ThenNotify, agents); id != "" {
			act.ThenNotify = id
		} else {
			act.ThenNotify = "human"
		}
	}

	return &act, true
}

func resolveUniqueTargets(rawTargets []string, speakerAgentID string, agents []store.Agent) []string {
	resolved := make([]string, 0, len(rawTargets))
	seen := map[string]bool{}
	for _, raw := range rawTargets {
		if id := resolveSingleAgent(raw, agents); id != "" && id != speakerAgentID && !seen[id] {
			seen[id] = true
			resolved = append(resolved, id)
		}
	}
	return resolved
}

// mergeTurnActions reconciles an action parsed from reply text with a pending action
// recorded mid-turn (via `$CLOWDER_BIN handoff` or an earlier Steer-sealed segment).
func mergeTurnActions(textAct, pendingAct *store.ActionIntent) *store.ActionIntent {
	if textAct == nil {
		if pendingAct == nil {
			return nil
		}
		cp := *pendingAct
		cp.Targets = append([]string(nil), pendingAct.Targets...)
		return &cp
	}
	if pendingAct == nil {
		return textAct
	}
	if textAct.Action == "done" && (pendingAct.Action == "handoff" || pendingAct.Action == "parallel") {
		cp := *pendingAct
		cp.Targets = append([]string(nil), pendingAct.Targets...)
		if cp.Title == "" && textAct.Title != "" {
			cp.Title = textAct.Title
		}
		if cp.EndlessGoal == "" && textAct.EndlessGoal != "" {
			cp.EndlessGoal = textAct.EndlessGoal
		}
		return &cp
	}
	if (textAct.Title == "" && pendingAct.Title != "") || (textAct.EndlessGoal == "" && pendingAct.EndlessGoal != "") {
		cp := *textAct
		cp.Targets = append([]string(nil), textAct.Targets...)
		if cp.Title == "" {
			cp.Title = pendingAct.Title
		}
		if cp.EndlessGoal == "" {
			cp.EndlessGoal = pendingAct.EndlessGoal
		}
		return &cp
	}
	return textAct
}

func resolveSingleAgent(raw string, agents []store.Agent) string {
	needle := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(raw, "@")))
	if needle == "" {
		return ""
	}
	for _, a := range agents {
		if !a.IsCallable() {
			continue
		}
		if strings.ToLower(a.ID) == needle || strings.ToLower(a.Name) == needle || strings.ToLower(a.DisplayName) == needle {
			return a.ID
		}
		for _, alias := range a.Aliases {
			if strings.ToLower(strings.TrimPrefix(strings.TrimSpace(alias), "@")) == needle {
				return a.ID
			}
		}
	}
	return ""
}
