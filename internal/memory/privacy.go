package memory

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
	"unicode"
)

// secretRe matches credential-looking material at the entry, indexing, LLM
// output and job-payload boundaries. A secret-looking memory is rejected as a
// whole; event payloads are redacted before being queued.
var secretRe = regexp.MustCompile(`(?i)(-----[\w ]*private key|\b(?:sk|rk|pk|xox[baprs])-[a-z0-9_-]{6,}|\b(?:gh[pousr]_|github_pat_|glpat-|AKIA|ASIA|AIza|npm_|hf_|sk_live_|sk_test_|ya29\.)[a-z0-9_-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|[a-z]+://[^ /:@]+:[^ /@]+@|\b(?:bearer|basic)\s+\S+|(?:token|api[-_ ]?key|secret|private[-_ ]?key|access[-_ ]?key|password|passwd|pwd|authorization|cookie|密码|密钥|令牌)["' ]*\s*(?:[:=：]|is\s+|为|是)\s*\S+|(?-i:\b[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS(?:WORD|WD)?|PWD|AUTH|CREDENTIAL|COOKIE)[A-Z0-9_]*=["']?[^\s]+))`)

var opaqueRe = regexp.MustCompile(`\b[0-9a-zA-Z_+/]{40,}={0,2}`)

func safeID(s string) bool {
	return !secretRe.MatchString(s) && !strings.ContainsRune(s, 0)
}

func safe(s string) bool {
	if !safeID(s) {
		return false
	}
	for _, v := range opaqueRe.FindAllString(s, -1) {
		if strings.IndexFunc(v, unicode.IsDigit) >= 0 &&
			strings.IndexFunc(v, unicode.IsUpper) >= 0 &&
			strings.IndexFunc(v, unicode.IsLower) >= 0 {
			return false
		}
	}
	return true
}

// redactText replaces secret-looking substrings so queued job payloads and LLM
// prompt inputs never persist or forward raw tokens.
func redactText(s string) string {
	if s == "" {
		return ""
	}
	return secretRe.ReplaceAllString(s, "[redacted]")
}

func fingerprint(s string) string {
	norm := strings.ToLower(strings.TrimRight(strings.Join(strings.Fields(s), " "), "。.!！?？;；"))
	h := sha256.Sum256([]byte(norm))
	return hex.EncodeToString(h[:])
}

func digest(v any) string {
	b, _ := json.Marshal(v)
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// cleanProject preserves the caller's path spelling while trimming whitespace
// and trailing separators, so Windows and POSIX test paths match exactly.
func cleanProject(p string) string {
	p = strings.TrimSpace(p)
	if len(p) > 1 {
		p = strings.TrimRight(p, `/\`)
		if p == "" {
			return "/"
		}
	}
	return p
}

func normalizeActor(a Actor) (Actor, error) {
	a.Agent = strings.TrimSpace(a.Agent)
	a.Project = cleanProject(a.Project)
	if len(a.Agent) > 128 || len(a.Project) > 2048 || !safe(a.Agent) || !safeID(a.Project) ||
		strings.IndexFunc(a.Agent, unicode.IsControl) >= 0 ||
		strings.IndexFunc(a.Project, unicode.IsControl) >= 0 {
		return Actor{}, ErrInvalid
	}
	return a, nil
}

func (s *Service) Identity(_ context.Context, a Actor, requested string) (Actor, error) {
	a, err := normalizeActor(a)
	if err != nil {
		return Actor{}, ErrInvalid
	}
	if req := cleanProject(requested); req != "" && req != a.Project {
		return Actor{}, ErrDenied
	}
	return a, nil
}

func labels(raw []string) ([]string, error) {
	out := []string{}
	for _, x := range raw {
		x = strings.TrimSpace(x)
		if !safe(x) || len(x) > 128 {
			return nil, ErrInvalid
		}
		if x != "" && !containsString(out, x) {
			out = append(out, x)
		}
	}
	if len(out) > 16 {
		return nil, ErrInvalid
	}
	return out, nil
}

func union(x, y []string) []string {
	out := append([]string{}, x...)
	for _, t := range y {
		if len(out) < 16 && !containsString(out, t) {
			out = append(out, t)
		}
	}
	return out
}

func containsString(list []string, want string) bool {
	for _, v := range list {
		if v == want {
			return true
		}
	}
	return false
}

func validKind(kind string) bool {
	for _, k := range Kinds {
		if k == kind {
			return true
		}
	}
	return false
}

func validScope(scope string) bool {
	return scope == ScopeGlobal || scope == ScopeProject || scope == ScopeAgent
}

// ownerFor derives the canonical owner for a scope from the bound actor.
// Empty project/agent actors can only use global scope.
func ownerFor(a Actor, scope string) (string, error) {
	switch scope {
	case ScopeGlobal:
		return "", nil
	case ScopeAgent:
		if a.Agent != "" {
			return a.Agent, nil
		}
	case ScopeProject:
		if a.Project != "" {
			return a.Project, nil
		}
	}
	return "", ErrDenied
}

func scopeIDs(scope, owner string) (projectID, agentID string) {
	switch scope {
	case ScopeProject:
		projectID = owner
	case ScopeAgent:
		agentID = owner
	}
	return
}

func viewOf(m Memory) ItemView {
	p, a := scopeIDs(m.Scope, m.Owner)
	return ItemView{
		ID:        m.ID,
		Scope:     m.Scope,
		Kind:      m.Kind,
		Text:      m.Text,
		ProjectID: p,
		AgentID:   a,
		UpdatedAt: nowRFC3339(m.Updated),
	}
}
