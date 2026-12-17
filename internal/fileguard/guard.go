package fileguard

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// maxGuardedFileBytes is the absolute ceiling for files opened through
// Open. Endpoint-specific limits must still be enforced by callers
// on f.Stat(); this is defense in depth.
const maxGuardedFileBytes int64 = 64 * 1024 * 1024

var (
	errGuardedNotRegular = errors.New("not a regular file")
	errGuardedTooLarge   = errors.New("file exceeds guarded size limit")
)

// Open validates candidate under root, rejects sensitive or escaping
// paths, opens the file through os.OpenRoot, and verifies that the opened file is
// a regular file within the size ceiling.
func Open(root, candidate string) (*os.File, error) {
	resolved, rootEval, err := resolveGuardedPath(root, candidate)
	if err != nil {
		return nil, err
	}

	rel, err := filepath.Rel(rootEval, resolved)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return nil, os.ErrPermission
	}
	if rel == "." {
		return nil, notRegularError()
	}

	guardedRoot, err := os.OpenRoot(rootEval)
	if err != nil {
		return nil, err
	}
	defer guardedRoot.Close()

	// Reject FIFOs, sockets, devices, and directories before Open so a special
	// file cannot block or be consumed accidentally.
	preInfo, err := guardedRoot.Lstat(rel)
	if err != nil {
		return nil, err
	}
	if !preInfo.Mode().IsRegular() {
		return nil, notRegularError()
	}
	if preInfo.Size() > maxGuardedFileBytes {
		return nil, errGuardedTooLarge
	}

	f, err := guardedRoot.Open(rel)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if !os.SameFile(info, preInfo) || !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, notRegularError()
	}
	if info.Size() > maxGuardedFileBytes {
		_ = f.Close()
		return nil, errGuardedTooLarge
	}
	return f, nil
}

func notRegularError() error {
	return fmt.Errorf("%w: %w", os.ErrPermission, errGuardedNotRegular)
}

// Resolve lexically validates candidate under root, resolves symlinks, and
// verifies that the resolved path remains inside root. It allows regular files
// and directories; Open additionally enforces regular-file-only.
func Resolve(root, candidate string) (string, error) {
	resolved, _, err := resolveGuardedPath(root, candidate)
	return resolved, err
}

func resolveGuardedPath(root, candidate string) (resolved, rootEval string, err error) {
	if strings.TrimSpace(root) == "" || candidate == "" {
		return "", "", os.ErrInvalid
	}
	if strings.ContainsRune(root, 0) || strings.ContainsRune(candidate, 0) {
		return "", "", os.ErrInvalid
	}

	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", "", err
	}
	rootAbs = filepath.Clean(rootAbs)
	rootEval, err = filepath.EvalSymlinks(rootAbs)
	if err != nil {
		return "", "", err
	}
	rootEval, err = filepath.Abs(rootEval)
	if err != nil {
		return "", "", err
	}
	rootEval = filepath.Clean(rootEval)

	if Sensitive(rootAbs) || Sensitive(rootEval) || Sensitive(candidate) {
		return "", "", os.ErrPermission
	}

	// Reject drive-relative paths such as C:foo on Windows.
	if vol := filepath.VolumeName(candidate); vol != "" && !filepath.IsAbs(candidate) {
		return "", "", os.ErrPermission
	}

	absCandidate := filepath.IsAbs(candidate)
	var candAbs string
	if absCandidate {
		candAbs, err = filepath.Abs(candidate)
		if err != nil {
			return "", "", err
		}
		candAbs = filepath.Clean(candAbs)
		// Absolute candidates may be expressed either through a symlinked root
		// alias or through the already-resolved root path.
		if !Within(candAbs, rootAbs) && !Within(candAbs, rootEval) {
			return "", "", os.ErrPermission
		}
	} else {
		candAbs = filepath.Clean(filepath.Join(rootAbs, candidate))
		if !guardedWithin(candAbs, rootAbs) {
			return "", "", os.ErrPermission
		}
	}

	if Sensitive(candAbs) {
		return "", "", os.ErrPermission
	}

	candEval, err := filepath.EvalSymlinks(candAbs)
	if err != nil {
		return "", "", err
	}
	candEval, err = filepath.Abs(candEval)
	if err != nil {
		return "", "", err
	}
	candEval = filepath.Clean(candEval)
	if !guardedWithin(candEval, rootEval) {
		return "", "", os.ErrPermission
	}
	if Sensitive(candEval) {
		return "", "", os.ErrPermission
	}
	return candEval, rootEval, nil
}

// Within checks lexical containment, including Windows 8.3 aliases. Resolve
// must still check the real target before opening or granting any access.
func Within(target, root string) bool {
	if guardedWithin(target, root) {
		return true
	}
	if len(filepath.VolumeName(root)) != 2 || !strings.EqualFold(filepath.VolumeName(root), filepath.VolumeName(target)) {
		return false
	}
	return guardedWithin(expandShortName(target), expandShortName(root))
}

func guardedWithin(target, root string) bool {
	rel, err := filepath.Rel(root, target)
	return err == nil && (rel == "." || filepath.IsLocal(rel))
}

// Sensitive reports whether any path component matches a credential,
// secret, VCS-internal, or private-key pattern. It accepts both slash and
// backslash separated paths so Windows-style paths are rejected on all hosts.
func Sensitive(path string) bool {
	if path == "" {
		return false
	}
	normalized := strings.ReplaceAll(path, `\`, "/")
	for _, seg := range strings.Split(normalized, "/") {
		if seg == "" {
			continue
		}
		if _, orig, found := strings.Cut(seg, "__"); found && sensitiveSegment(orig) {
			return true
		}
		if sensitiveSegment(seg) {
			return true
		}
	}
	return false
}

func sensitiveSegment(seg string) bool {
	s := strings.ToLower(seg)
	// Drop NTFS alternate-data-stream suffixes and Windows trailing dots/spaces.
	if i := strings.IndexByte(s, ':'); i >= 0 {
		s = s[:i]
	}
	s = strings.TrimRight(s, " .")
	if s == "" || s == "." || s == ".." {
		return false
	}

	switch s {
	case ".git", ".ssh", ".gnupg", ".aws", ".azure", ".kube",
		"secrets", ".secrets",
		"session.token", ".session.token",
		"accounts.json", ".accounts.json",
		".netrc", ".npmrc", ".pypirc", ".git-credentials", ".htpasswd",
		"credentials.json", "token.json", "auth.json",
		"service-account.json", "service_account.json",
		"authorized_keys", "authorized_keys2":
		return true
	}

	if strings.HasPrefix(s, ".session.token-") {
		return true
	}
	if strings.HasPrefix(s, ".env") || strings.HasSuffix(s, ".env") {
		return true
	}
	if strings.HasSuffix(s, ".key") || strings.HasSuffix(s, ".pem") ||
		strings.HasSuffix(s, ".p12") || strings.HasSuffix(s, ".pfx") ||
		strings.HasSuffix(s, ".ppk") || strings.HasSuffix(s, ".jks") {
		return true
	}
	for _, prefix := range []string{
		"id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_xmss",
	} {
		if strings.HasPrefix(s, prefix) {
			return true
		}
	}
	if strings.HasPrefix(s, "session.token.") ||
		strings.HasPrefix(s, "session.token-") ||
		strings.HasPrefix(s, "session.token_") {
		return true
	}
	if strings.HasPrefix(s, "accounts.json.") ||
		strings.HasPrefix(s, "accounts.json-") ||
		strings.HasPrefix(s, "accounts.json_") {
		return true
	}
	if strings.HasPrefix(s, "secrets.") ||
		strings.HasPrefix(s, "secrets-") ||
		strings.HasPrefix(s, "secrets_") ||
		strings.HasPrefix(s, ".secrets.") ||
		strings.HasPrefix(s, ".secrets-") ||
		strings.HasPrefix(s, ".secrets_") {
		return true
	}
	if strings.HasPrefix(s, "credentials.json.") ||
		strings.HasPrefix(s, "credentials.json-") {
		return true
	}
	return false
}

// ManagedDir permits creation of missing directories but never treats a link
// under the instance data directory as a new, trusted root.
func ManagedDir(root string, segments ...string) (string, error) {
	p, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	for i := 0; ; i++ {
		info, err := os.Lstat(p)
		if err == nil && !info.IsDir() {
			return "", os.ErrPermission
		}
		if err != nil && !os.IsNotExist(err) {
			return "", err
		}
		if i == len(segments) {
			return p, nil
		}
		if !filepath.IsLocal(segments[i]) || filepath.Base(segments[i]) != segments[i] {
			return "", os.ErrPermission
		}
		p = filepath.Join(p, segments[i])
	}
}
