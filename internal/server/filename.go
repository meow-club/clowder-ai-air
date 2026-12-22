package server

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

const windowsInvalidFileNameChars = `<>:"|?*`

func isInvalidCrossPlatformFileNameRune(r rune) bool {
	return r == '/' || r == '\\' || unicode.IsControl(r) || strings.ContainsRune(windowsInvalidFileNameChars, r)
}

func isTrimmedEdgeFileNameRune(r rune) bool {
	return r == '.' || unicode.IsSpace(r)
}

// isReservedDeviceName reports whether name matches a Windows reserved device name
// (with or without an extension, case-insensitive).
func isReservedDeviceName(name string) bool {
	base := name
	if idx := strings.IndexByte(base, '.'); idx >= 0 {
		base = base[:idx]
	}
	base = strings.ToUpper(strings.TrimSpace(base))
	switch base {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
		return true
	}
	if strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT") {
		rest := base[3:]
		if len(rest) == 1 && rest[0] >= '1' && rest[0] <= '9' {
			return true
		}
		if rest == "¹" || rest == "²" || rest == "³" {
			return true
		}
	}
	return false
}

// validateWindowsFSSegment enforces Win32 filename rules for a single path segment:
// no reserved characters (< > : " / \ | ? *) or control characters (< 0x20 / C0/C1),
// no trailing dot or whitespace (which Win32 silently strips), and no reserved device names.
func validateWindowsFSSegment(seg string) error {
	if seg == "" || seg == "." || seg == ".." {
		return errors.New("name cannot contain . or ..")
	}
	for _, r := range seg {
		if r < 0x20 || isInvalidCrossPlatformFileNameRune(r) {
			return errors.New(`file or folder name contains characters not allowed on Windows (< > : " | ? * or control characters)`)
		}
	}
	if lastRune, _ := utf8.DecodeLastRuneInString(seg); isTrimmedEdgeFileNameRune(lastRune) {
		return errors.New("file or folder name cannot end with a dot or space on Windows")
	}
	if isReservedDeviceName(seg) {
		return errors.New("file or folder name is a reserved Windows device name")
	}
	return nil
}

// validateWorkDownloadFileName rejects names that could escape the target directory
// or behave inconsistently across Windows, macOS, and Linux file systems.
func validateWorkDownloadFileName(name string) error {
	if name == "" || name == "." || name == ".." {
		return errors.New("invalid file name")
	}
	if !filepath.IsLocal(name) {
		return errors.New("invalid file name")
	}
	if lastRune, _ := utf8.DecodeLastRuneInString(name); isTrimmedEdgeFileNameRune(lastRune) {
		return errors.New("file name must not end with a dot or space")
	}
	for _, r := range name {
		if isInvalidCrossPlatformFileNameRune(r) {
			return errors.New("file name contains invalid characters")
		}
	}
	if isReservedDeviceName(name) {
		return errors.New("file name is reserved on Windows")
	}
	return nil
}

// sanitizeCrossPlatformFileName normalizes an untrusted filename into a single
// safe filename across Windows, macOS, and Linux. Its output always satisfies
// validateWorkDownloadFileName.
func sanitizeCrossPlatformFileName(raw, fallback string, maxRunes int) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimRight(s, "/\\")
	if idx := strings.LastIndexAny(s, "/\\"); idx >= 0 {
		s = s[idx+1:]
	}
	if s == "" {
		return fallback
	}

	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		switch {
		case r == 0 || unicode.IsControl(r):
			continue
		case isInvalidCrossPlatformFileNameRune(r):
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}

	cleaned := strings.TrimFunc(b.String(), isTrimmedEdgeFileNameRune)
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		return fallback
	}

	cleaned = truncateCrossPlatformFileName(cleaned, fallback, maxRunes)
	if isReservedDeviceName(cleaned) {
		cleaned = "_" + cleaned
		cleaned = truncateCrossPlatformFileName(cleaned, fallback, maxRunes)
	}
	if err := validateWorkDownloadFileName(cleaned); err != nil {
		return fallback
	}
	return cleaned
}

func truncateCrossPlatformFileName(cleaned, fallback string, maxRunes int) string {
	if maxRunes <= 0 {
		return cleaned
	}
	runes := []rune(cleaned)
	if len(runes) <= maxRunes {
		return cleaned
	}
	ext := filepath.Ext(cleaned)
	extRunes := []rune(ext)
	if len(extRunes) > 0 && len(extRunes) < 20 && len(extRunes) < maxRunes {
		stem := strings.TrimRightFunc(string(runes[:maxRunes-len(extRunes)]), isTrimmedEdgeFileNameRune)
		if stem == "" {
			stem = "_"
		}
		return stem + ext
	}
	truncated := strings.TrimRightFunc(string(runes[:maxRunes]), isTrimmedEdgeFileNameRune)
	if truncated == "" {
		return fallback
	}
	return truncated
}

// sanitizeStorageWriteError maps filesystem errors into safe HTTP responses without
// echoing host absolute paths from *os.PathError or *os.LinkError.
func sanitizeStorageWriteError(err error, fallbackMsg string) (int, error) {
	if err == nil {
		return 0, nil
	}
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		return http.StatusRequestEntityTooLarge, errors.New("uploaded file exceeds size limit")
	}
	if isOSInvalidFileNameErr(err) {
		return http.StatusBadRequest, errors.New("invalid file name")
	}
	return http.StatusInternalServerError, errors.New(fallbackMsg)
}

func hasHostPathError(err error) bool {
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		return true
	}
	var linkErr *os.LinkError
	return errors.As(err, &linkErr)
}
