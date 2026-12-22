package procutil

import (
	"net/url"
	"path/filepath"
	"runtime"
	"strings"
)

// IsUNCOrDevicePath reports whether raw looks like a Windows UNC/network path
// (\\server\share, //server/share, /\server/share, \/server\share),
// a Windows device or NT object manager namespace path
// (\\?\..., \\.\..., \??\..., /??/...), or a remote/UNC file:// URI
// (file://host/..., file:////host/..., file:///\\host\...).
// Rejecting these before touching the filesystem prevents blocking SMB/MUP
// timeouts (~21s) and NetNTLMv2 credential leaks on Windows.
func IsUNCOrDevicePath(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	if len(s) >= 7 && strings.EqualFold(s[:7], "file://") {
		return isRemoteOrUNCFileURI(s)
	}
	return hasUNCOrDevicePrefix(s)
}

func hasUNCOrDevicePrefix(s string) bool {
	if len(s) >= 2 && (s[0] == '\\' || s[0] == '/') && (s[1] == '\\' || s[1] == '/') {
		return true
	}
	// NT object manager namespace prefix: \??\..., /??/..., \??/..., /??\..., or bare \?? / /??
	if len(s) >= 3 && (s[0] == '\\' || s[0] == '/') && s[1] == '?' && s[2] == '?' &&
		(len(s) == 3 || s[3] == '\\' || s[3] == '/') {
		return true
	}
	return false
}

func isRemoteOrUNCFileURI(s string) bool {
	after := s[7:]
	if hasUNCOrDevicePrefix(after) {
		return true
	}
	trimmedLeft := strings.TrimLeft(after, "/")
	if strings.HasPrefix(trimmedLeft, `\`) || hasUNCOrDevicePrefix(trimmedLeft) {
		return true
	}
	u, err := url.Parse(s)
	if err != nil {
		return true
	}
	if u.Host != "" && !strings.EqualFold(u.Host, "localhost") {
		return true
	}
	if hasUNCOrDevicePrefix(u.Path) {
		return true
	}
	trimmedPath := strings.TrimLeft(u.Path, "/")
	if strings.HasPrefix(trimmedPath, `\`) || hasUNCOrDevicePrefix(trimmedPath) {
		return true
	}
	return false
}

// PathKey returns a normalized comparison key for an OS file path.
// On Windows it lowercases the cleaned path so drive-letter and case variants
// (e.g. C:\Users\... vs c:\users\...) compare equal.
func PathKey(p string) string {
	return pathKeyForOS(p, runtime.GOOS)
}

func pathKeyForOS(p, goos string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	clean := filepath.Clean(trimmed)
	if goos == "windows" {
		clean = strings.ReplaceAll(clean, "/", `\`)
		return strings.ToLower(clean)
	}
	return clean
}

// SamePath reports whether two OS file paths refer to the same cleaned path
// (case-insensitively on Windows).
func SamePath(a, b string) bool {
	return samePathForOS(a, b, runtime.GOOS)
}

func samePathForOS(a, b, goos string) bool {
	ka := pathKeyForOS(a, goos)
	kb := pathKeyForOS(b, goos)
	return ka != "" && ka == kb
}

// HasPathPrefix reports whether target equals root or resides strictly beneath root,
// comparing case-insensitively on Windows.
func HasPathPrefix(target, root string) bool {
	return hasPathPrefixForOS(target, root, runtime.GOOS)
}

func hasPathPrefixForOS(target, root, goos string) bool {
	kt := pathKeyForOS(target, goos)
	kr := pathKeyForOS(root, goos)
	if kt == "" || kr == "" {
		return false
	}
	if kt == kr {
		return true
	}
	sep := string(filepath.Separator)
	if goos == "windows" {
		sep = `\`
	}
	if strings.HasSuffix(kr, sep) {
		return strings.HasPrefix(kt, kr)
	}
	return strings.HasPrefix(kt, kr+sep)
}
