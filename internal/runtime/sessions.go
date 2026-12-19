package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	goruntime "runtime"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// SessionScanDirs locates native local CLI session directories.
// Empty fields default to the standard user home locations.
type SessionScanDirs struct {
	ClaudeDir            string
	CodexDir             string
	AntigravityDir       string
	GeminiDir            string
	ExtraClaudeDirs      []string
	ExtraCodexDirs       []string
	ExtraAntigravityDirs []string
	ExtraGeminiDirs      []string
}

func DefaultSessionScanDirs() SessionScanDirs {
	hostHome := ResolveHostHomeDir()
	claudeBase := ClaudeConfigDir()
	codexBase := CodexHomeDir()
	geminiBase := GeminiConfigDir()

	dirs := SessionScanDirs{
		ClaudeDir:      filepath.Join(claudeBase, "projects"),
		CodexDir:       filepath.Join(codexBase, "sessions"),
		AntigravityDir: filepath.Join(hostHome, ".gemini", "antigravity-cli", "brain"),
		GeminiDir:      filepath.Join(geminiBase, "tmp"),
	}
	if claudeBase == "" {
		dirs.ClaudeDir = ""
	}
	if codexBase == "" {
		dirs.CodexDir = ""
	}
	if hostHome == "" {
		dirs.AntigravityDir = ""
	}
	if geminiBase == "" {
		dirs.GeminiDir = ""
	}

	// Also include sessions stored under Clowder's persistent account-profiles/.
	dataDir := ""
	if p := strings.TrimSpace(os.Getenv("CLOWDER_DATA_PATH")); p != "" {
		dataDir = filepath.Dir(p)
	} else if hostHome != "" {
		dataDir = filepath.Join(hostHome, ".clowder-l")
	}
	if dataDir != "" {
		profilesRoot := filepath.Join(dataDir, "account-profiles")
		appendProfileSubdirs := func(adapter, sub string, dst *[]string) {
			entries, err := os.ReadDir(filepath.Join(profilesRoot, adapter))
			if err != nil {
				return
			}
			for _, ent := range entries {
				if !ent.IsDir() {
					continue
				}
				p := filepath.Join(profilesRoot, adapter, ent.Name(), sub)
				if info, err := os.Stat(p); err == nil && info.IsDir() {
					*dst = append(*dst, p)
				}
			}
		}
		appendProfileSubdirs("claude", "projects", &dirs.ExtraClaudeDirs)
		appendProfileSubdirs("codex", "sessions", &dirs.ExtraCodexDirs)
		appendProfileSubdirs("antigravity", filepath.Join(".gemini", "antigravity-cli", "brain"), &dirs.ExtraAntigravityDirs)
		appendProfileSubdirs("gemini", filepath.Join(".gemini", "tmp"), &dirs.ExtraGeminiDirs)
	}
	return dirs
}

// NormalizeSessionSource maps source aliases ("agy" -> "antigravity") to canonical names.
func NormalizeSessionSource(src string) string {
	s := strings.ToLower(strings.TrimSpace(src))
	switch s {
	case "", "all":
		return "all"
	case "agy", "antigravity":
		return "antigravity"
	case "claude", "codex", "gemini", "clowder":
		return s
	default:
		return s
	}
}

// SessionSearchOptions controls native CLI session scanning.
type SessionSearchOptions struct {
	Query             string
	Source            string            // "all" | "claude" | "codex" | "antigravity" | "gemini"
	ProjectPath       string            // optional cwd filter; empty searches all local sessions
	Since             time.Time         // optional lower bound on file modtime / turn timestamp
	Limit             int               // max hits returned (default 20)
	IncludeTools      bool              // include tool call summaries when matching/extracting
	ExcludeSessionIDs map[string]string // cli_session_id -> topic_id to skip duplicates already in Clowder
	Dirs              SessionScanDirs   // optional override for tests
}

// SessionTurn is one normalized user/assistant turn from any supported CLI transcript.
type SessionTurn struct {
	Index     int       `json:"index"` // 1-based turn index within the session
	Role      string    `json:"role"`  // "user" | "assistant"
	Text      string    `json:"text"`
	Timestamp time.Time `json:"timestamp,omitempty"`
}

// SessionHit is a compact search hit returned by native CLI session scanning.
type SessionHit struct {
	Source    string    `json:"source"`
	SessionID string    `json:"sessionId"`
	Ref       string    `json:"ref"` // "<source>:<sessionId>"
	Cwd       string    `json:"cwd,omitempty"`
	TurnIndex int       `json:"turnIndex"`
	Role      string    `json:"role"`
	Snippet   string    `json:"snippet"`
	Timestamp time.Time `json:"timestamp"`
}

// SessionReadResult holds a slice of turns read from one native CLI session.
type SessionReadResult struct {
	Source     string        `json:"source"`
	SessionID  string        `json:"sessionId"`
	Ref        string        `json:"ref"`
	Cwd        string        `json:"cwd,omitempty"`
	TotalTurns int           `json:"totalTurns"`
	FromTurn   int           `json:"fromTurn"`
	ToTurn     int           `json:"toTurn"`
	Turns      []SessionTurn `json:"turns"`
}

type sessionFile struct {
	Source    string
	SessionID string
	Path      string
	ModTime   time.Time
}

type parsedSession struct {
	Source    string
	SessionID string
	Cwd       string
	Turns     []SessionTurn
}

// SearchNativeSessions streams and searches local CLI session files across Claude Code,
// Codex, Antigravity (agy), and Gemini CLI without maintaining a persistent index.
func SearchNativeSessions(ctx context.Context, opts SessionSearchOptions) ([]SessionHit, error) {
	dirs := resolveDirs(opts.Dirs)
	source := NormalizeSessionSource(opts.Source)
	if source == "clowder" {
		return nil, nil
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}

	files := discoverSessionFiles(dirs, source, opts.Since, opts.ExcludeSessionIDs)
	if len(files) == 0 {
		return nil, nil
	}

	terms := splitTerms(opts.Query)
	lowerTerms := make([][]byte, len(terms))
	for i, t := range terms {
		lowerTerms[i] = []byte(strings.ToLower(t))
	}
	projectFilter := filepath.Clean(strings.TrimSpace(opts.ProjectPath))
	if opts.ProjectPath == "" {
		projectFilter = ""
	}

	workers := goruntime.NumCPU()
	if workers > 8 {
		workers = 8
	}
	if workers < 2 {
		workers = 2
	}

	jobs := make(chan sessionFile)
	var mu sync.Mutex
	var hits []SessionHit

	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for sf := range jobs {
				if ctx.Err() != nil {
					return
				}
				fileHits := scanSingleSessionFile(sf, terms, lowerTerms, projectFilter, opts.Since, opts.IncludeTools)
				if len(fileHits) == 0 {
					continue
				}
				mu.Lock()
				hits = append(hits, fileHits...)
				mu.Unlock()
			}
		}()
	}

	for _, sf := range files {
		if ctx.Err() != nil {
			break
		}
		jobs <- sf
	}
	close(jobs)
	wg.Wait()

	sort.Slice(hits, func(i, j int) bool {
		if !hits[i].Timestamp.Equal(hits[j].Timestamp) {
			return hits[i].Timestamp.After(hits[j].Timestamp)
		}
		if hits[i].Ref != hits[j].Ref {
			return hits[i].Ref < hits[j].Ref
		}
		return hits[i].TurnIndex > hits[j].TurnIndex
	})

	if len(hits) > limit {
		hits = hits[:limit]
	}
	return hits, nil
}

// ReadNativeSession loads turns [fromTurn..toTurn] (1-based inclusive) for a native CLI session ref.
// If fromTurn <= 0 && toTurn <= 0, returns the last 10 turns (or all turns if <= 10).
func ReadNativeSession(ctx context.Context, source, sessionID string, fromTurn, toTurn int, includeTools bool, dirsOverride SessionScanDirs) (SessionReadResult, error) {
	if err := ctx.Err(); err != nil {
		return SessionReadResult{}, err
	}
	source = NormalizeSessionSource(source)
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return SessionReadResult{}, errors.New("session id is required")
	}

	dirs := resolveDirs(dirsOverride)
	files := discoverSessionFiles(dirs, source, time.Time{}, nil)
	var target *sessionFile
	for i := range files {
		sf := files[i]
		if sf.SessionID == sessionID || (len(sessionID) >= 8 && strings.HasPrefix(sf.SessionID, sessionID)) {
			target = &sf
			break
		}
	}
	if target == nil {
		return SessionReadResult{}, fmt.Errorf("session not found: %s:%s", source, sessionID)
	}

	parsed, err := parseSessionFile(*target, includeTools)
	if err != nil {
		return SessionReadResult{}, err
	}
	total := len(parsed.Turns)
	if total == 0 {
		return SessionReadResult{
			Source:     parsed.Source,
			SessionID:  parsed.SessionID,
			Ref:        parsed.Source + ":" + parsed.SessionID,
			Cwd:        parsed.Cwd,
			TotalTurns: 0,
			Turns:      []SessionTurn{},
		}, nil
	}

	if fromTurn <= 0 && toTurn <= 0 {
		if total > 10 {
			fromTurn = total - 9
		} else {
			fromTurn = 1
		}
		toTurn = total
	} else {
		if fromTurn <= 0 {
			fromTurn = 1
		}
		if toTurn <= 0 || toTurn > total {
			toTurn = total
		}
		if fromTurn > total {
			fromTurn = total
		}
		if toTurn < fromTurn {
			toTurn = fromTurn
		}
	}

	slice := parsed.Turns[fromTurn-1 : toTurn]
	return SessionReadResult{
		Source:     parsed.Source,
		SessionID:  parsed.SessionID,
		Ref:        parsed.Source + ":" + parsed.SessionID,
		Cwd:        parsed.Cwd,
		TotalTurns: total,
		FromTurn:   fromTurn,
		ToTurn:     toTurn,
		Turns:      slice,
	}, nil
}

func resolveDirs(override SessionScanDirs) SessionScanDirs {
	def := DefaultSessionScanDirs()
	if override.ClaudeDir != "" {
		def.ClaudeDir = override.ClaudeDir
	}
	if override.CodexDir != "" {
		def.CodexDir = override.CodexDir
	}
	if override.AntigravityDir != "" {
		def.AntigravityDir = override.AntigravityDir
	}
	if override.GeminiDir != "" {
		def.GeminiDir = override.GeminiDir
	}
	return def
}

func discoverSessionFiles(dirs SessionScanDirs, source string, since time.Time, exclude map[string]string) []sessionFile {
	var out []sessionFile
	want := func(name string) bool {
		return source == "all" || source == name
	}

	seenKey := map[string]bool{}
	collectDirs := func(primary string, extras []string) []string {
		var res []string
		add := func(d string) {
			d = strings.TrimSpace(d)
			if d == "" {
				return
			}
			clean := filepath.Clean(d)
			for _, ex := range res {
				if procutil.SamePath(ex, clean) {
					return
				}
			}
			res = append(res, clean)
		}
		add(primary)
		for _, e := range extras {
			add(e)
		}
		return res
	}

	if want("claude") {
		for _, dir := range collectDirs(dirs.ClaudeDir, dirs.ExtraClaudeDirs) {
			_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
				if err != nil {
					return nil
				}
				if d.IsDir() {
					if d.Name() == "subagents" {
						return filepath.SkipDir
					}
					return nil
				}
				if !strings.HasSuffix(d.Name(), ".jsonl") {
					return nil
				}
				info, err := d.Info()
				if err != nil || info.Size() == 0 {
					return nil
				}
				if !since.IsZero() && info.ModTime().Before(since) {
					return nil
				}
				sid := strings.TrimSuffix(d.Name(), ".jsonl")
				if _, skip := exclude[sid]; skip || seenKey["claude:"+sid] {
					return nil
				}
				seenKey["claude:"+sid] = true
				out = append(out, sessionFile{
					Source:    "claude",
					SessionID: sid,
					Path:      path,
					ModTime:   info.ModTime(),
				})
				return nil
			})
		}
	}

	if want("codex") {
		for _, dir := range collectDirs(dirs.CodexDir, dirs.ExtraCodexDirs) {
			_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
				if err != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") {
					return nil
				}
				info, err := d.Info()
				if err != nil || info.Size() == 0 {
					return nil
				}
				if !since.IsZero() && info.ModTime().Before(since) {
					return nil
				}
				sid := extractCodexSessionIDFromFilename(d.Name())
				if _, skip := exclude[sid]; skip || seenKey["codex:"+sid] {
					return nil
				}
				seenKey["codex:"+sid] = true
				out = append(out, sessionFile{
					Source:    "codex",
					SessionID: sid,
					Path:      path,
					ModTime:   info.ModTime(),
				})
				return nil
			})
		}
	}

	if want("antigravity") {
		for _, dir := range collectDirs(dirs.AntigravityDir, dirs.ExtraAntigravityDirs) {
			entries, err := os.ReadDir(dir)
			if err != nil {
				continue
			}
			for _, ent := range entries {
				if !ent.IsDir() {
					continue
				}
				convID := ent.Name()
				if _, skip := exclude[convID]; skip || seenKey["antigravity:"+convID] {
					continue
				}
				p := filepath.Join(dir, convID, ".system_generated", "logs", "transcript.jsonl")
				info, err := os.Stat(p)
				if err != nil || info.IsDir() || info.Size() == 0 {
					continue
				}
				if !since.IsZero() && info.ModTime().Before(since) {
					continue
				}
				seenKey["antigravity:"+convID] = true
				out = append(out, sessionFile{
					Source:    "antigravity",
					SessionID: convID,
					Path:      p,
					ModTime:   info.ModTime(),
				})
			}
		}
	}

	if want("gemini") {
		for _, dir := range collectDirs(dirs.GeminiDir, dirs.ExtraGeminiDirs) {
			_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
				if err != nil || d.IsDir() {
					return nil
				}
				if !strings.HasSuffix(d.Name(), ".json") || !strings.Contains(filepath.ToSlash(path), "/chats/") {
					return nil
				}
				info, err := d.Info()
				if err != nil || info.Size() == 0 {
					return nil
				}
				if !since.IsZero() && info.ModTime().Before(since) {
					return nil
				}
				sid := strings.TrimSuffix(d.Name(), ".json")
				if _, skip := exclude[sid]; skip || seenKey["gemini:"+sid] {
					return nil
				}
				seenKey["gemini:"+sid] = true
				out = append(out, sessionFile{
					Source:    "gemini",
					SessionID: sid,
					Path:      path,
					ModTime:   info.ModTime(),
				})
				return nil
			})
		}
	}

	sort.Slice(out, func(i, j int) bool {
		return out[i].ModTime.After(out[j].ModTime)
	})
	return out
}

func extractCodexSessionIDFromFilename(name string) string {
	base := strings.TrimSuffix(name, ".jsonl")
	// Typical name: rollout-2026-12-14T18-11-45-01a27409-723c-7c10-aa72-8e4bd4d3634c
	// Last 36 chars are the UUID if present.
	if len(base) > 37 && base[len(base)-37] == '-' {
		cand := base[len(base)-36:]
		if strings.Count(cand, "-") == 4 {
			return cand
		}
	}
	return base
}

func scanSingleSessionFile(
	sf sessionFile,
	terms []string,
	lowerTerms [][]byte,
	projectFilter string,
	since time.Time,
	includeTools bool,
) []SessionHit {
	// Fast byte pre-filter when query terms are present.
	if len(lowerTerms) > 0 {
		raw, err := os.ReadFile(sf.Path)
		if err != nil || len(raw) == 0 {
			return nil
		}
		lowerRaw := bytes.ToLower(raw)
		for _, lt := range lowerTerms {
			if !bytes.Contains(lowerRaw, lt) {
				return nil
			}
		}
	}

	parsed, err := parseSessionFile(sf, includeTools)
	if err != nil || len(parsed.Turns) == 0 {
		return nil
	}

	if projectFilter != "" && !matchesProjectPath(parsed.Cwd, projectFilter) {
		return nil
	}

	// No query => return latest turn summary as a single session listing hit.
	if len(terms) == 0 {
		last := parsed.Turns[len(parsed.Turns)-1]
		ts := last.Timestamp
		if ts.IsZero() {
			ts = sf.ModTime
		}
		if !since.IsZero() && ts.Before(since) {
			return nil
		}
		return []SessionHit{{
			Source:    parsed.Source,
			SessionID: parsed.SessionID,
			Ref:       parsed.Source + ":" + parsed.SessionID,
			Cwd:       parsed.Cwd,
			TurnIndex: last.Index,
			Role:      last.Role,
			Snippet:   makeSessionSnippet(last.Text, nil, 120),
			Timestamp: ts,
		}}
	}

	// Keep at most 2 best matching turns per session so one noisy session does not drown results.
	var hits []SessionHit
	for i := len(parsed.Turns) - 1; i >= 0; i-- {
		turn := parsed.Turns[i]
		ts := turn.Timestamp
		if ts.IsZero() {
			ts = sf.ModTime
		}
		if !since.IsZero() && ts.Before(since) {
			continue
		}
		if matchesAllTerms(turn.Text, terms) {
			hits = append(hits, SessionHit{
				Source:    parsed.Source,
				SessionID: parsed.SessionID,
				Ref:       parsed.Source + ":" + parsed.SessionID,
				Cwd:       parsed.Cwd,
				TurnIndex: turn.Index,
				Role:      turn.Role,
				Snippet:   makeSessionSnippet(turn.Text, terms, 140),
				Timestamp: ts,
			})
			if len(hits) >= 2 {
				break
			}
		}
	}

	// If multi-term query matched across different turns of the same session rather than one turn,
	// emit a session-level hit on the latest turn containing the first term.
	if len(hits) == 0 && len(terms) > 1 {
		foundAll := true
		for _, term := range terms {
			matched := false
			for _, turn := range parsed.Turns {
				if strings.Contains(strings.ToLower(turn.Text), strings.ToLower(term)) {
					matched = true
					break
				}
			}
			if !matched {
				foundAll = false
				break
			}
		}
		if foundAll {
			for i := len(parsed.Turns) - 1; i >= 0; i-- {
				turn := parsed.Turns[i]
				if strings.Contains(strings.ToLower(turn.Text), strings.ToLower(terms[0])) {
					ts := turn.Timestamp
					if ts.IsZero() {
						ts = sf.ModTime
					}
					if !since.IsZero() && ts.Before(since) {
						continue
					}
					hits = append(hits, SessionHit{
						Source:    parsed.Source,
						SessionID: parsed.SessionID,
						Ref:       parsed.Source + ":" + parsed.SessionID,
						Cwd:       parsed.Cwd,
						TurnIndex: turn.Index,
						Role:      turn.Role,
						Snippet:   makeSessionSnippet(turn.Text, terms, 140),
						Timestamp: ts,
					})
					break
				}
			}
		}
	}

	return hits
}

func matchesProjectPath(cwd, filter string) bool {
	if filter == "" {
		return true
	}
	return procutil.HasPathPrefix(cwd, filter)
}

func parseSessionFile(sf sessionFile, includeTools bool) (parsedSession, error) {
	switch sf.Source {
	case "claude":
		return parseClaudeSessionFile(sf, includeTools)
	case "codex":
		return parseCodexSessionFile(sf, includeTools)
	case "antigravity":
		return parseAntigravitySessionFile(sf, includeTools)
	case "gemini":
		return parseGeminiSessionFile(sf, includeTools)
	default:
		return parsedSession{}, fmt.Errorf("unsupported session source: %s", sf.Source)
	}
}

func forEachJSONLLine(path string, fn func(line []byte)) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	reader := bufio.NewReaderSize(f, 128*1024)
	for {
		line, err := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 && len(trimmed) <= 16*1024*1024 {
			fn(trimmed)
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return err
		}
	}
	return nil
}

// --- Claude Code parser ---

func parseClaudeSessionFile(sf sessionFile, includeTools bool) (parsedSession, error) {
	ps := parsedSession{Source: "claude", SessionID: sf.SessionID}

	err := forEachJSONLLine(sf.Path, func(line []byte) {
		var row struct {
			Type      string `json:"type"`
			Cwd       string `json:"cwd"`
			SessionID string `json:"sessionId"`
			Timestamp string `json:"timestamp"`
			Message   struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &row) != nil {
			return
		}
		if row.SessionID != "" {
			ps.SessionID = row.SessionID
		}
		if row.Cwd != "" && ps.Cwd == "" {
			ps.Cwd = row.Cwd
		}
		if row.Type != "user" && row.Type != "assistant" {
			return
		}
		text := extractClaudeContent(row.Message.Content, includeTools)
		text = strings.TrimSpace(text)
		if text == "" {
			return
		}
		role := row.Type
		if row.Message.Role == "user" || row.Message.Role == "assistant" {
			role = row.Message.Role
		}
		ps.Turns = append(ps.Turns, SessionTurn{
			Index:     len(ps.Turns) + 1,
			Role:      role,
			Text:      text,
			Timestamp: parseFlexTime(row.Timestamp),
		})
	})
	return ps, err
}

func extractClaudeContent(raw json.RawMessage, includeTools bool) string {
	if len(raw) == 0 {
		return ""
	}
	var asStr string
	if json.Unmarshal(raw, &asStr) == nil {
		return asStr
	}
	var blocks []struct {
		Type    string          `json:"type"`
		Text    string          `json:"text"`
		Name    string          `json:"name"`
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return ""
	}
	var parts []string
	for _, b := range blocks {
		switch b.Type {
		case "text":
			if s := strings.TrimSpace(b.Text); s != "" {
				parts = append(parts, s)
			}
		case "tool_use":
			if includeTools && b.Name != "" {
				parts = append(parts, "[tool:"+b.Name+"]")
			}
		case "tool_result":
			if includeTools {
				if s := extractNestedText(b.Content); s != "" {
					parts = append(parts, "[tool_result] "+truncateRunes(s, 300))
				}
			}
		}
	}
	return strings.Join(parts, "\n")
}

func extractNestedText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return strings.TrimSpace(s)
	}
	var blocks []struct {
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) == nil {
		var parts []string
		for _, b := range blocks {
			if t := strings.TrimSpace(b.Text); t != "" {
				parts = append(parts, t)
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

// --- Codex parser ---

func parseCodexSessionFile(sf sessionFile, includeTools bool) (parsedSession, error) {
	ps := parsedSession{Source: "codex", SessionID: sf.SessionID}

	err := forEachJSONLLine(sf.Path, func(line []byte) {
		var row struct {
			Type      string          `json:"type"`
			Timestamp string          `json:"timestamp"`
			Payload   json.RawMessage `json:"payload"`
		}
		if json.Unmarshal(line, &row) != nil || len(row.Payload) == 0 {
			return
		}
		switch row.Type {
		case "session_meta":
			var meta struct {
				ID  string `json:"id"`
				Cwd string `json:"cwd"`
			}
			if json.Unmarshal(row.Payload, &meta) == nil {
				if meta.ID != "" {
					ps.SessionID = meta.ID
				}
				if meta.Cwd != "" && ps.Cwd == "" {
					ps.Cwd = meta.Cwd
				}
			}
		case "turn_context":
			if ps.Cwd == "" {
				var tc struct {
					Cwd string `json:"cwd"`
				}
				if json.Unmarshal(row.Payload, &tc) == nil && tc.Cwd != "" {
					ps.Cwd = tc.Cwd
				}
			}
		case "response_item":
			var item struct {
				Type    string `json:"type"`
				Role    string `json:"role"`
				Name    string `json:"name"`
				Content []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
			}
			if json.Unmarshal(row.Payload, &item) != nil {
				return
			}
			if item.Type == "message" && (item.Role == "user" || item.Role == "assistant") {
				var parts []string
				for _, c := range item.Content {
					if c.Type == "input_text" || c.Type == "output_text" || c.Type == "text" {
						if t := strings.TrimSpace(c.Text); t != "" {
							parts = append(parts, t)
						}
					}
				}
				text := strings.TrimSpace(strings.Join(parts, "\n"))
				if text != "" {
					ps.Turns = append(ps.Turns, SessionTurn{
						Index:     len(ps.Turns) + 1,
						Role:      item.Role,
						Text:      text,
						Timestamp: parseFlexTime(row.Timestamp),
					})
				}
			} else if includeTools && (item.Type == "function_call" || item.Type == "custom_tool_call") && item.Name != "" {
				ps.Turns = append(ps.Turns, SessionTurn{
					Index:     len(ps.Turns) + 1,
					Role:      "assistant",
					Text:      "[tool:" + item.Name + "]",
					Timestamp: parseFlexTime(row.Timestamp),
				})
			}
		}
	})
	return ps, err
}

// --- Antigravity (agy) parser ---

func parseAntigravitySessionFile(sf sessionFile, includeTools bool) (parsedSession, error) {
	ps := parsedSession{Source: "antigravity", SessionID: sf.SessionID}

	err := forEachJSONLLine(sf.Path, func(line []byte) {
		var row struct {
			Type      string `json:"type"`
			Content   string `json:"content"`
			CreatedAt string `json:"created_at"`
			ToolCalls []struct {
				Name string `json:"name"`
			} `json:"tool_calls"`
		}
		if json.Unmarshal(line, &row) != nil {
			return
		}
		switch row.Type {
		case "USER_INPUT":
			text := cleanAntigravityUserInput(row.Content)
			if text == "" {
				return
			}
			ps.Turns = append(ps.Turns, SessionTurn{
				Index:     len(ps.Turns) + 1,
				Role:      "user",
				Text:      text,
				Timestamp: parseFlexTime(row.CreatedAt),
			})
		case "PLANNER_RESPONSE":
			var parts []string
			if text := strings.TrimSpace(row.Content); text != "" {
				parts = append(parts, text)
			}
			if includeTools && len(row.ToolCalls) > 0 {
				var names []string
				for _, tc := range row.ToolCalls {
					if tc.Name != "" {
						names = append(names, tc.Name)
					}
				}
				if len(names) > 0 {
					parts = append(parts, "[tools:"+strings.Join(names, ",")+"]")
				}
			}
			joined := strings.TrimSpace(strings.Join(parts, "\n"))
			if joined == "" {
				return
			}
			ps.Turns = append(ps.Turns, SessionTurn{
				Index:     len(ps.Turns) + 1,
				Role:      "assistant",
				Text:      joined,
				Timestamp: parseFlexTime(row.CreatedAt),
			})
		}
	})
	return ps, err
}

// --- Gemini CLI parser ---

func parseGeminiSessionFile(sf sessionFile, includeTools bool) (parsedSession, error) {
	ps := parsedSession{Source: "gemini", SessionID: sf.SessionID}
	raw, err := os.ReadFile(sf.Path)
	if err != nil {
		return ps, err
	}
	var doc struct {
		SessionID string `json:"sessionId"`
		Cwd       string `json:"cwd"`
		Messages  []struct {
			Type      string          `json:"type"`
			Role      string          `json:"role"`
			Content   json.RawMessage `json:"content"`
			Timestamp string          `json:"timestamp"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return ps, nil
	}
	if doc.SessionID != "" {
		ps.SessionID = doc.SessionID
	}
	if doc.Cwd != "" {
		ps.Cwd = doc.Cwd
	}
	for _, m := range doc.Messages {
		role := strings.ToLower(strings.TrimSpace(m.Role))
		if role == "" {
			role = strings.ToLower(strings.TrimSpace(m.Type))
		}
		switch role {
		case "user":
			role = "user"
		case "gemini", "model", "assistant":
			role = "assistant"
		default:
			continue
		}
		text := strings.TrimSpace(extractClaudeContent(m.Content, includeTools))
		if text == "" {
			continue
		}
		ps.Turns = append(ps.Turns, SessionTurn{
			Index:     len(ps.Turns) + 1,
			Role:      role,
			Text:      text,
			Timestamp: parseFlexTime(m.Timestamp),
		})
	}
	return ps, nil
}

// --- helpers ---

func splitTerms(q string) []string {
	fields := strings.Fields(strings.TrimSpace(q))
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		if f != "" {
			out = append(out, f)
		}
	}
	return out
}

func matchesAllTerms(text string, terms []string) bool {
	lower := strings.ToLower(text)
	for _, t := range terms {
		if !strings.Contains(lower, strings.ToLower(t)) {
			return false
		}
	}
	return true
}

func parseFlexTime(raw string) time.Time {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05.999999"} {
		if ts, err := time.Parse(layout, raw); err == nil {
			return ts
		}
	}
	return time.Time{}
}

func makeSessionSnippet(content string, terms []string, maxRunes int) string {
	normalized := strings.Join(strings.Fields(content), " ")
	runes := []rune(normalized)
	if len(runes) <= maxRunes {
		return normalized
	}
	lower := strings.ToLower(normalized)
	matchByteIdx := -1
	for _, term := range terms {
		if idx := strings.Index(lower, strings.ToLower(term)); idx >= 0 {
			if matchByteIdx < 0 || idx < matchByteIdx {
				matchByteIdx = idx
			}
		}
	}
	start := 0
	if matchByteIdx > 0 {
		matchRuneIdx := utf8.RuneCountInString(lower[:matchByteIdx])
		before := maxRunes / 3
		if matchRuneIdx > before {
			start = matchRuneIdx - before
		}
	}
	end := start + maxRunes
	if end > len(runes) {
		end = len(runes)
		if end-maxRunes > 0 {
			start = end - maxRunes
		} else {
			start = 0
		}
	}
	var b strings.Builder
	if start > 0 {
		b.WriteString("…")
	}
	b.WriteString(string(runes[start:end]))
	if end < len(runes) {
		b.WriteString("…")
	}
	return b.String()
}

func truncateRunes(s string, maxRunes int) string {
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes]) + "…"
}

func cleanAntigravityUserInput(raw string) string {
	s := strings.TrimSpace(raw)
	if start := strings.Index(s, "<USER_REQUEST>"); start >= 0 {
		rest := s[start+len("<USER_REQUEST>"):]
		if end := strings.Index(rest, "</USER_REQUEST>"); end >= 0 {
			return strings.TrimSpace(rest[:end])
		}
		return strings.TrimSpace(rest)
	}
	if meta := strings.Index(s, "<ADDITIONAL_METADATA>"); meta >= 0 {
		s = strings.TrimSpace(s[:meta])
	}
	return s
}
