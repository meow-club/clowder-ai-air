// Package opener validates external targets and hands them to the host OS.
package opener

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"unicode"
)

type URLOptions struct {
	// BrowserID is reserved for a detected browser. Only the system default is supported today.
	BrowserID string
}

// ValidateURL is also used at API boundaries before calling injected handlers.
func ValidateURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 4096 || strings.IndexFunc(raw, unicode.IsControl) >= 0 {
		return "", errors.New("invalid URL")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid URL: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		if strings.TrimSpace(u.Hostname()) == "" {
			return "", errors.New("URL host is required")
		}
	case "mailto", "tel":
		if strings.TrimSpace(u.Opaque) == "" && strings.TrimSpace(u.Path) == "" {
			return "", errors.New("URL target is required")
		}
	default:
		return "", fmt.Errorf("unsupported URL scheme %q", u.Scheme)
	}

	normalized := u.String()
	if len(normalized) > 4096 {
		return "", errors.New("URL too long")
	}
	return normalized, nil
}

func OpenURL(rawURL string, opts URLOptions) error {
	target, err := ValidateURL(rawURL)
	if err != nil {
		return err
	}
	if opts.BrowserID != "" && opts.BrowserID != "system" {
		return fmt.Errorf("browser selection: %w", errors.ErrUnsupported)
	}
	return openURL(target)
}

// blockedDefaultOpenExts prevents accidental execution of scripts/binaries when
// opening files in the OS default application (especially on Windows).
var blockedDefaultOpenExts = map[string]bool{
	".exe":     true,
	".bat":     true,
	".cmd":     true,
	".com":     true,
	".msi":     true,
	".ps1":     true,
	".vbs":     true,
	".vbe":     true,
	".scr":     true,
	".pif":     true,
	".reg":     true,
	".app":     true,
	".command": true,
	".action":  true,
}

// IsBlockedDefaultOpenExt lets HTTP handlers reject executable files before dispatch.
func IsBlockedDefaultOpenExt(path string) bool {
	return blockedDefaultOpenExts[strings.ToLower(filepath.Ext(strings.TrimRight(path, " .")))]
}

func existingPath(absPath string) (string, bool, error) {
	if strings.ContainsRune(absPath, 0) || !filepath.IsAbs(absPath) {
		return "", false, errors.New("expected an absolute path without NUL")
	}
	clean := filepath.Clean(absPath)
	info, err := os.Stat(clean)
	if err != nil {
		return "", false, err
	}
	return clean, info.IsDir(), nil
}

func OpenFile(absPath string) error {
	clean, dir, err := existingPath(absPath)
	if err != nil {
		return err
	}
	if !dir && IsBlockedDefaultOpenExt(clean) {
		return fmt.Errorf("cannot open executable file: %w", os.ErrPermission)
	}
	return openOS(clean)
}

func RevealPath(absPath string) error {
	clean, dir, err := existingPath(absPath)
	if err != nil {
		return err
	}
	return revealOS(clean, dir)
}

var ErrBrowserProfileInUse = errors.New("browser profile in use")
var ErrBrowserLaunchFailed = errors.New("browser launch failed")

type LaunchError struct {
	ExitCode uint32
	Err      error
}

func (e *LaunchError) Error() string { return fmt.Sprintf("%v (exit code %d)", e.Err, e.ExitCode) }
func (e *LaunchError) Unwrap() error { return e.Err }

func ErrorCode(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, ErrBrowserProfileInUse) {
		return "browser_profile_in_use"
	}
	return "browser_launch_failed"
}
