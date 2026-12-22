package runtime

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf8"
)

// CodexConfigStringRef represents a string value parsed from Codex config.toml
// together with its owning table section and dotted key path.
type CodexConfigStringRef struct {
	Section string
	Key     string
	Value   string
}

type codexKeySpan struct {
	start int
	end   int
	value string
}

// ExtractCodexConfigStringRefs scans a TOML document and returns every string value
// found in top-level assignments, tables, arrays of tables, inline tables, and arrays.
// Comments and table/key names are ignored; malformed fragments are skipped best-effort.
func ExtractCodexConfigStringRefs(tomlText string) []CodexConfigStringRef {
	norm := normalizeTOMLInput(tomlText)
	p := &tomlRefScanner{src: norm}
	p.parseDocument()
	return p.refs
}

// ReadCodexCredStoreMode returns the lowercased root-level `cli_auth_credentials_store`
// string value from a Codex config.toml document, ignoring comments, multiline string
// bodies, and nested tables. Supports UTF-8 BOM and quoted keys/values.
func ReadCodexCredStoreMode(tomlText string) string {
	norm := normalizeTOMLInput(tomlText)
	p := &tomlRefScanner{src: norm}
	p.parseDocument()
	if len(p.credStoreSpans) == 0 {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(p.credStoreSpans[len(p.credStoreSpans)-1].value))
}

// ForceCodexFileCredStore rewrites root-level `cli_auth_credentials_store` to `"file"`
// (or prepends it at root when absent), stripping any leading UTF-8 BOM while preserving
// comments, CRLF line endings, multiline strings, and all other TOML content intact.
func ForceCodexFileCredStore(tomlText string) string {
	stripped := strings.TrimPrefix(tomlText, "\xef\xbb\xbf")
	useCRLF := strings.Contains(stripped, "\r\n")
	norm := strings.ReplaceAll(stripped, "\r\n", "\n")

	const fileLine = `cli_auth_credentials_store = "file"`
	p := &tomlRefScanner{src: norm}
	p.parseDocument()

	var out string
	if len(p.credStoreSpans) > 0 {
		var b strings.Builder
		cursor := 0
		for _, sp := range p.credStoreSpans {
			if sp.start < cursor || sp.end > len(norm) {
				continue
			}
			b.WriteString(norm[cursor:sp.start])
			b.WriteString(fileLine)
			cursor = sp.end
		}
		b.WriteString(norm[cursor:])
		out = b.String()
	} else if strings.TrimSpace(norm) == "" {
		out = fileLine + "\n"
	} else {
		out = fileLine + "\n" + norm
	}
	if useCRLF {
		out = strings.ReplaceAll(out, "\n", "\r\n")
	}
	return out
}

func normalizeTOMLInput(s string) string {
	s = strings.TrimPrefix(s, "\xef\xbb\xbf")
	return strings.ReplaceAll(s, "\r\n", "\n")
}

// NormalizeCodexRelativePath validates and normalizes a config.toml path string
// that is relative to CODEX_HOME. Absolute paths (Unix or Windows drive/UNC/rooted),
// tilde home paths, URLs, and parent-directory traversal paths are rejected.
func NormalizeCodexRelativePath(raw string) (string, bool) {
	if raw == "" || strings.TrimSpace(raw) == "" {
		return "", false
	}
	if strings.Contains(raw, "://") {
		return "", false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return "", false
		}
	}
	// Reject Unix absolute, Windows rooted/UNC, drive-letter, and home-tilde paths.
	if raw[0] == '/' || raw[0] == '\\' {
		return "", false
	}
	if len(raw) >= 2 && isASCIIAlpha(raw[0]) && raw[1] == ':' {
		return "", false
	}
	if raw == "~" || strings.HasPrefix(raw, "~/") || strings.HasPrefix(raw, `~\`) {
		return "", false
	}
	slashed := strings.ReplaceAll(raw, `\`, "/")
	cleaned := path.Clean(slashed)
	if cleaned == "" || cleaned == "." || cleaned == ".." ||
		strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", false
	}
	for _, seg := range strings.Split(cleaned, "/") {
		if seg == "" || seg == "." || seg == ".." || strings.ContainsRune(seg, ':') {
			return "", false
		}
	}
	return cleaned, true
}

// isCodexDiagnosticFileRef restricts error-message missing-file diagnostics to
// explicit Codex file-path settings (root, profiles.*, model_providers.*), never
// echoing MCP env vars, headers, inline JSON payloads, or secret-like keys.
func isCodexDiagnosticFileRef(ref CodexConfigStringRef) bool {
	sec := strings.ToLower(strings.TrimSpace(ref.Section))
	if sec != "" && !strings.HasPrefix(sec, "profiles.") && !strings.HasPrefix(sec, "model_providers.") {
		return false
	}
	if strings.Contains(ref.Key, ".") {
		return false
	}
	k := strings.ToLower(strings.TrimSpace(ref.Key))
	if k == "" {
		return false
	}
	for _, sensitive := range []string{"secret", "token", "password", "apikey", "api_key", "credential", "bearer", "private"} {
		if strings.Contains(k, sensitive) {
			return false
		}
	}
	valTrim := strings.TrimSpace(ref.Value)
	if valTrim == "" || strings.HasPrefix(valTrim, "{") || strings.HasPrefix(valTrim, "[") {
		return false
	}
	switch k {
	case "model_catalog_json", "ca_bundle", "hooks_file",
		"model_instructions_file", "experimental_instructions_file",
		"experimental_compact_prompt_file", "developer_instructions_file",
		"base_instructions_file", "instructions_file":
		return true
	}
	return strings.HasSuffix(k, "_file") || strings.HasSuffix(k, "_path")
}

// FindMissingCodexConfigFiles inspects config.toml text under codexHome and returns
// formatted diagnostics for explicit Codex file-path config entries whose target does not exist.
func FindMissingCodexConfigFiles(codexHome, tomlText string) []string {
	if strings.TrimSpace(codexHome) == "" || strings.TrimSpace(tomlText) == "" {
		return nil
	}
	refs := ExtractCodexConfigStringRefs(tomlText)
	seen := make(map[string]bool, len(refs))
	var missing []string
	for _, ref := range refs {
		if !isCodexDiagnosticFileRef(ref) {
			continue
		}
		candidate, ok := resolveCodexDiagnosticPath(codexHome, ref.Value)
		if !ok || seen[candidate] {
			continue
		}
		seen[candidate] = true
		if _, err := os.Stat(candidate); errors.Is(err, os.ErrNotExist) {
			displayKey := ref.Key
			if ref.Section != "" {
				displayKey = ref.Section + "." + ref.Key
			}
			missing = append(missing, fmt.Sprintf("%s=%q (%s)", displayKey, ref.Value, candidate))
			if len(missing) >= 5 {
				break
			}
		}
	}
	return missing
}

func resolveCodexDiagnosticPath(codexHome, raw string) (string, bool) {
	if raw == "" || strings.TrimSpace(raw) == "" || strings.Contains(raw, "://") {
		return "", false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return "", false
		}
	}
	if raw == "~" || strings.HasPrefix(raw, "~/") || strings.HasPrefix(raw, `~\`) {
		return "", false
	}
	if filepath.IsAbs(raw) {
		return filepath.Clean(raw), true
	}
	// On Unix, ignore Windows-only absolute paths (e.g. C:\...) during local os.Stat diagnostics.
	if raw[0] == '/' || raw[0] == '\\' || (len(raw) >= 2 && isASCIIAlpha(raw[0]) && raw[1] == ':') {
		return "", false
	}
	slashed := strings.ReplaceAll(raw, `\`, "/")
	return filepath.Clean(filepath.Join(codexHome, filepath.FromSlash(slashed))), true
}

func enrichCodexConfigLoadError(err error, req RunRequest) error {
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "failed to load configuration") {
		return err
	}
	codexHome := ""
	if req.Env != nil {
		codexHome = strings.TrimSpace(req.Env["CODEX_HOME"])
	}
	if codexHome == "" {
		codexHome = CodexHomeDir()
	}
	if codexHome == "" {
		return err
	}
	var missing []string
	if raw, rerr := os.ReadFile(filepath.Join(codexHome, "config.toml")); rerr == nil {
		missing = FindMissingCodexConfigFiles(codexHome, string(raw))
	}
	if len(missing) > 0 {
		return fmt.Errorf("%w (CODEX_HOME=%s; missing config file: %s)", err, codexHome, strings.Join(missing, ", "))
	}
	return fmt.Errorf("%w (CODEX_HOME=%s)", err, codexHome)
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// --- Minimal resilient TOML v1.0 value scanner ---

type tomlRefScanner struct {
	src            string
	pos            int
	section        string
	refs           []CodexConfigStringRef
	credStoreSpans []codexKeySpan
}

func (s *tomlRefScanner) parseDocument() {
	for s.pos < len(s.src) {
		s.skipWhitespaceAndComments(true)
		if s.pos >= len(s.src) {
			break
		}
		if s.src[s.pos] == '[' {
			s.parseTableHeader()
			continue
		}
		stmtStart := s.pos
		parts, ok := s.parseDottedKeyParts()
		if !ok {
			s.skipToNextLine()
			continue
		}
		key := strings.Join(parts, ".")
		s.skipInlineSpace()
		if s.pos >= len(s.src) || s.src[s.pos] != '=' {
			s.skipToNextLine()
			continue
		}
		s.pos++
		s.skipInlineSpace()
		isRootCredStore := s.section == "" && len(parts) == 1 && parts[0] == "cli_auth_credentials_store"
		refsBefore := len(s.refs)
		s.parseValue(key)
		valEnd := s.pos
		if isRootCredStore && valEnd > stmtStart {
			val := ""
			if len(s.refs) > refsBefore {
				val = s.refs[len(s.refs)-1].Value
			}
			s.credStoreSpans = append(s.credStoreSpans, codexKeySpan{
				start: stmtStart,
				end:   valEnd,
				value: val,
			})
		}
		s.skipToNextLine()
	}
}

func (s *tomlRefScanner) parseTableHeader() {
	isArray := strings.HasPrefix(s.src[s.pos:], "[[")
	if isArray {
		s.pos += 2
	} else {
		s.pos++
	}
	s.skipInlineSpace()
	parts, ok := s.parseDottedKeyParts()
	s.skipInlineSpace()
	if isArray && strings.HasPrefix(s.src[s.pos:], "]]") {
		s.pos += 2
	} else if !isArray && s.pos < len(s.src) && s.src[s.pos] == ']' {
		s.pos++
	}
	if ok {
		s.section = strings.Join(parts, ".")
	}
	s.skipToNextLine()
}

func (s *tomlRefScanner) parseDottedKeyParts() ([]string, bool) {
	var parts []string
	for {
		s.skipInlineSpace()
		part, ok := s.parseKeyPart()
		if !ok {
			return nil, false
		}
		parts = append(parts, part)
		s.skipInlineSpace()
		if s.pos < len(s.src) && s.src[s.pos] == '.' {
			s.pos++
			continue
		}
		break
	}
	return parts, len(parts) > 0
}

func (s *tomlRefScanner) parseKeyPart() (string, bool) {
	if s.pos >= len(s.src) {
		return "", false
	}
	switch s.src[s.pos] {
	case '"':
		return s.parseBasicString(false)
	case '\'':
		return s.parseLiteralString(false)
	default:
		start := s.pos
		for s.pos < len(s.src) && isTOMLBareKeyByte(s.src[s.pos]) {
			s.pos++
		}
		if s.pos == start {
			return "", false
		}
		return s.src[start:s.pos], true
	}
}

func (s *tomlRefScanner) parseValue(key string) {
	if s.pos >= len(s.src) {
		return
	}
	switch s.src[s.pos] {
	case '"':
		multi := strings.HasPrefix(s.src[s.pos:], `"""`)
		if val, ok := s.parseBasicString(multi); ok {
			s.refs = append(s.refs, CodexConfigStringRef{Section: s.section, Key: key, Value: val})
		}
	case '\'':
		multi := strings.HasPrefix(s.src[s.pos:], `'''`)
		if val, ok := s.parseLiteralString(multi); ok {
			s.refs = append(s.refs, CodexConfigStringRef{Section: s.section, Key: key, Value: val})
		}
	case '[':
		s.parseArray(key)
	case '{':
		s.parseInlineTable(key)
	default:
		start := s.pos
		s.skipBareValue()
		if v := strings.TrimSpace(s.src[start:s.pos]); (key == "requires_openai_auth" || strings.HasSuffix(key, ".requires_openai_auth")) && (v == "true" || v == "false") {
			s.refs = append(s.refs, CodexConfigStringRef{Section: s.section, Key: key, Value: v})
		}
	}
}

func (s *tomlRefScanner) parseArray(key string) {
	s.pos++ // skip '['
	for s.pos < len(s.src) {
		s.skipWhitespaceAndComments(true)
		if s.pos >= len(s.src) {
			return
		}
		if s.src[s.pos] == ']' {
			s.pos++
			return
		}
		before := s.pos
		s.parseValue(key)
		s.skipWhitespaceAndComments(true)
		if s.pos < len(s.src) && s.src[s.pos] == ',' {
			s.pos++
			continue
		}
		if s.pos < len(s.src) && s.src[s.pos] == ']' {
			s.pos++
			return
		}
		if s.pos == before {
			s.pos++
		}
	}
}

func (s *tomlRefScanner) parseInlineTable(prefix string) {
	s.pos++ // skip '{'
	for s.pos < len(s.src) {
		s.skipWhitespaceAndComments(true)
		if s.pos >= len(s.src) {
			return
		}
		if s.src[s.pos] == '}' {
			s.pos++
			return
		}
		before := s.pos
		subParts, ok := s.parseDottedKeyParts()
		if !ok {
			if s.pos == before {
				s.pos++
			}
			continue
		}
		subKey := strings.Join(subParts, ".")
		s.skipWhitespaceAndComments(true)
		if s.pos < len(s.src) && s.src[s.pos] == '=' {
			s.pos++
			s.skipWhitespaceAndComments(true)
			fullKey := subKey
			if prefix != "" {
				fullKey = prefix + "." + subKey
			}
			s.parseValue(fullKey)
		}
		s.skipWhitespaceAndComments(true)
		if s.pos < len(s.src) && s.src[s.pos] == ',' {
			s.pos++
			continue
		}
		if s.pos < len(s.src) && s.src[s.pos] == '}' {
			s.pos++
			return
		}
		if s.pos == before {
			s.pos++
		}
	}
}

func (s *tomlRefScanner) parseBasicString(multi bool) (string, bool) {
	if multi {
		s.pos += 3
		if s.pos < len(s.src) && s.src[s.pos] == '\n' {
			s.pos++
		}
	} else {
		s.pos++
	}
	var b strings.Builder
	for s.pos < len(s.src) {
		if multi {
			if strings.HasPrefix(s.src[s.pos:], `"""`) {
				s.pos += 3
				for extra := 0; extra < 2 && s.pos < len(s.src) && s.src[s.pos] == '"'; extra++ {
					b.WriteByte('"')
					s.pos++
				}
				return b.String(), true
			}
		} else {
			if s.src[s.pos] == '"' {
				s.pos++
				return b.String(), true
			}
			if s.src[s.pos] == '\n' {
				return "", false
			}
		}
		if s.src[s.pos] == '\\' {
			s.pos++
			if !s.decodeBasicEscape(&b, multi) {
				return "", false
			}
			continue
		}
		b.WriteByte(s.src[s.pos])
		s.pos++
	}
	return "", false
}

func (s *tomlRefScanner) decodeBasicEscape(b *strings.Builder, multi bool) bool {
	if s.pos >= len(s.src) {
		return false
	}
	c := s.src[s.pos]
	s.pos++
	switch c {
	case '"':
		b.WriteByte('"')
	case '\\':
		b.WriteByte('\\')
	case 'b':
		b.WriteByte('\b')
	case 'f':
		b.WriteByte('\f')
	case 'n':
		b.WriteByte('\n')
	case 'r':
		b.WriteByte('\r')
	case 't':
		b.WriteByte('\t')
	case 'u':
		return s.decodeHexRune(b, 4)
	case 'U':
		return s.decodeHexRune(b, 8)
	case ' ', '\t', '\n':
		if !multi {
			return false
		}
		for s.pos < len(s.src) && (s.src[s.pos] == ' ' || s.src[s.pos] == '\t' || s.src[s.pos] == '\n') {
			s.pos++
		}
	default:
		b.WriteByte('\\')
		b.WriteByte(c)
	}
	return true
}

func (s *tomlRefScanner) decodeHexRune(b *strings.Builder, digits int) bool {
	if s.pos+digits > len(s.src) {
		return false
	}
	code, err := strconv.ParseUint(s.src[s.pos:s.pos+digits], 16, 32)
	if err != nil || !utf8.ValidRune(rune(code)) {
		return false
	}
	s.pos += digits
	b.WriteRune(rune(code))
	return true
}

func (s *tomlRefScanner) parseLiteralString(multi bool) (string, bool) {
	if multi {
		s.pos += 3
		if s.pos < len(s.src) && s.src[s.pos] == '\n' {
			s.pos++
		}
		start := s.pos
		idx := strings.Index(s.src[start:], `'''`)
		if idx < 0 {
			s.pos = len(s.src)
			return "", false
		}
		end := start + idx
		s.pos = end + 3
		extra := 0
		for extra < 2 && s.pos < len(s.src) && s.src[s.pos] == '\'' {
			s.pos++
			extra++
		}
		if extra > 0 {
			return s.src[start:end] + strings.Repeat("'", extra), true
		}
		return s.src[start:end], true
	}
	s.pos++
	start := s.pos
	for s.pos < len(s.src) {
		if s.src[s.pos] == '\'' {
			val := s.src[start:s.pos]
			s.pos++
			return val, true
		}
		if s.src[s.pos] == '\n' {
			return "", false
		}
		s.pos++
	}
	return "", false
}

func (s *tomlRefScanner) skipBareValue() {
	for s.pos < len(s.src) {
		switch s.src[s.pos] {
		case ',', ']', '}', '#', '\n':
			return
		default:
			s.pos++
		}
	}
}

func (s *tomlRefScanner) skipInlineSpace() {
	for s.pos < len(s.src) && (s.src[s.pos] == ' ' || s.src[s.pos] == '\t') {
		s.pos++
	}
}

func (s *tomlRefScanner) skipWhitespaceAndComments(allowNewlines bool) {
	for s.pos < len(s.src) {
		c := s.src[s.pos]
		if c == ' ' || c == '\t' || (allowNewlines && c == '\n') {
			s.pos++
			continue
		}
		if c == '#' {
			for s.pos < len(s.src) && s.src[s.pos] != '\n' {
				s.pos++
			}
			continue
		}
		break
	}
}

func (s *tomlRefScanner) skipToNextLine() {
	for s.pos < len(s.src) && s.src[s.pos] != '\n' {
		s.pos++
	}
	if s.pos < len(s.src) && s.src[s.pos] == '\n' {
		s.pos++
	}
}

func isTOMLBareKeyByte(b byte) bool {
	return isASCIIAlpha(b) || (b >= '0' && b <= '9') || b == '_' || b == '-'
}

type CodexActiveProvider struct {
	DisplayName, EnvKey string
}

func ReadCodexActiveProvider(tomlText string) (CodexActiveProvider, bool) {
	scanner := tomlRefScanner{src: normalizeTOMLInput(tomlText)}
	scanner.parseDocument()
	var id string
	for _, ref := range scanner.refs {
		if ref.Section == "" && ref.Key == "model_provider" {
			id = strings.TrimSpace(ref.Value)
		}
	}
	switch id {
	case "", "openai":
		return CodexActiveProvider{}, false
	case "ollama", "lmstudio":
		return CodexActiveProvider{DisplayName: id}, true
	}
	p := CodexActiveProvider{DisplayName: id}
	var defined bool
	for _, ref := range scanner.refs {
		full := ref.Key
		if ref.Section != "" {
			full = ref.Section + "." + full
		}
		key, ok := strings.CutPrefix(full, "model_providers."+id+".")
		if !ok || strings.Contains(key, ".") {
			continue
		}
		v := strings.TrimSpace(ref.Value)
		defined = true
		switch key {
		case "requires_openai_auth":
			if v == "true" {
				return CodexActiveProvider{}, false
			}
		case "name":
			if v != "" {
				p.DisplayName = v
			}
		case "env_key":
			p.EnvKey = v
		}
	}
	return p, defined
}

func CodexProviderAt(home string) (CodexActiveProvider, bool) {
	if home == "" {
		return CodexActiveProvider{}, false
	}
	raw, err := os.ReadFile(filepath.Join(home, "config.toml"))
	if err != nil {
		return CodexActiveProvider{}, false
	}
	return ReadCodexActiveProvider(string(raw))
}

// DotEnvValue returns only the selected provider's fallback, never the entire file.
func (p CodexActiveProvider) DotEnvValue(home string) string {
	if p.EnvKey == "" || strings.TrimSpace(os.Getenv(p.EnvKey)) != "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(home, ".env"))
	if err != nil {
		return ""
	}
	var result string
	for _, line := range strings.Split(string(raw), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok || strings.TrimSpace(strings.TrimPrefix(k, "export ")) != p.EnvKey {
			continue
		}
		v = strings.TrimSpace(v)
		if len(v) > 0 && (v[0] == '"' || v[0] == '\'') {
			value, _, closed := strings.Cut(v[1:], v[:1])
			if closed {
				result = value
			}
			continue
		}
		value, _, _ := strings.Cut(v, " #")
		result = strings.TrimSpace(value)
	}
	return result
}
