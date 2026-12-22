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
// (\\?\..., \\.\..., \??\..., /??/...), or a remote/UNC/malformed file:// URI
// (file://host/..., file:////host/..., file:///\\host\...).
// Local file:// URIs including POSIX paths, localhost, file:///C:/..., and
// two-slash Windows drive URIs (file://C:/...) return false.
// Rejecting remote/UNC/device paths before touching the filesystem prevents
// blocking SMB/MUP timeouts (~21s) and NetNTLMv2 credential leaks on Windows.
func IsUNCOrDevicePath(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	if len(s) >= 7 && strings.EqualFold(s[:7], "file://") {
		_, _, ok := ParseLocalFileURI(s)
		return !ok
	}
	return hasUNCOrDevicePrefix(s)
}

func isASCIILetter(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

// isWindowsDriveHost reports whether h is a bare Windows drive specifier like "C:" or "c:".
func isWindowsDriveHost(h string) bool {
	return len(h) == 2 && isASCIILetter(h[0]) && h[1] == ':'
}

// hasWindowsDriveRootPrefix reports whether s starts with a Windows drive root ("C:/" or "C:\").
func hasWindowsDriveRootPrefix(s string) bool {
	return len(s) >= 3 && isASCIILetter(s[0]) && s[1] == ':' && (s[2] == '/' || s[2] == '\\')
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

// ParseLocalFileURI parses a local file:// URI into a decoded local filesystem path
// and optional URL fragment (without '#').
//
// Supported local forms:
//   - file:///Users/alice/file.md
//   - file://localhost/Users/alice/file.md
//   - file:///C:/Users/alice/file.md
//   - file://localhost/C:/Users/alice/file.md
//   - file://C:/Users/alice/file.md (and lowercase drive letters)
//
// Remote hosts, UNC/device namespaces, userinfo authorities, malformed URIs,
// and empty paths are rejected (ok == false).
func ParseLocalFileURI(raw string) (localPath string, fragment string, ok bool) {
	s := strings.TrimSpace(raw)
	if len(s) < 7 || !strings.EqualFold(s[:7], "file://") || strings.ContainsRune(s, 0) {
		return "", "", false
	}
	after := s[7:]
	if hasUNCOrDevicePrefix(after) {
		return "", "", false
	}
	trimmedLeft := strings.TrimLeft(after, "/")
	if strings.HasPrefix(trimmedLeft, `\`) || hasUNCOrDevicePrefix(trimmedLeft) {
		return "", "", false
	}
	u, err := url.Parse(s)
	if err != nil || !strings.EqualFold(u.Scheme, "file") || u.User != nil {
		return "", "", false
	}
	if u.Host != "" && len(after) >= len(u.Host) && strings.EqualFold(after[:len(u.Host)], u.Host) {
		afterHost := after[len(u.Host):]
		if hasUNCOrDevicePrefix(afterHost) {
			return "", "", false
		}
		trimmedAfterHost := strings.TrimLeft(afterHost, "/")
		if strings.HasPrefix(trimmedAfterHost, `\`) || hasUNCOrDevicePrefix(trimmedAfterHost) {
			return "", "", false
		}
	}
	if hasUNCOrDevicePrefix(u.Path) {
		return "", "", false
	}
	trimmedPath := strings.TrimLeft(u.Path, "/")
	if strings.HasPrefix(trimmedPath, `\`) || hasUNCOrDevicePrefix(trimmedPath) {
		return "", "", false
	}

	var p string
	switch {
	case u.Host == "" || strings.EqualFold(u.Host, "localhost"):
		if u.Path == "" {
			return "", "", false
		}
		p = u.Path
		if len(p) >= 4 && p[0] == '/' && hasWindowsDriveRootPrefix(p[1:]) {
			p = p[1:]
		}
	case isWindowsDriveHost(u.Host):
		if !strings.HasPrefix(u.Path, "/") {
			return "", "", false
		}
		p = u.Host + u.Path
	default:
		return "", "", false
	}

	if p == "" || hasUNCOrDevicePrefix(p) {
		return "", "", false
	}
	return p, u.Fragment, true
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
