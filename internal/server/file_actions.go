package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const linuxDBusRevealTimeout = 2 * time.Second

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

type osCmdSpec struct {
	Name string
	Args []string
}

func isBlockedDefaultOpenExt(path string) bool {
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(path)))
	return blockedDefaultOpenExts[ext]
}

// buildFileManagerURI formats an absolute POSIX path as an RFC 8089 file:// URI
// suitable for FreeDesktop org.freedesktop.FileManager1.ShowItems.
func buildFileManagerURI(absPath string) string {
	slashed := filepath.ToSlash(absPath)
	if !strings.HasPrefix(slashed, "/") {
		slashed = "/" + slashed
	}
	u := url.URL{Scheme: "file", Path: slashed}
	return u.String()
}

// buildRevealFallbackSpec returns the non-D-Bus OS command spec for revealing a path.
func buildRevealFallbackSpec(goos, absPath string, isDir bool) osCmdSpec {
	switch goos {
	case "darwin":
		return osCmdSpec{Name: "open", Args: []string{"-R", absPath}}
	case "windows":
		if isWindowsDriveRoot(absPath) {
			return osCmdSpec{Name: "explorer.exe", Args: []string{absPath}}
		}
		return osCmdSpec{Name: "explorer.exe", Args: []string{"/select," + absPath}}
	default:
		targetDir := absPath
		if !isDir {
			targetDir = path.Dir(absPath)
		}
		return osCmdSpec{Name: "xdg-open", Args: []string{targetDir}}
	}
}

// buildOpenDefaultSpec returns the OS command spec for opening a file/folder with the default app.
func buildOpenDefaultSpec(goos, absPath string, isDir bool) osCmdSpec {
	switch goos {
	case "darwin":
		return osCmdSpec{Name: "open", Args: []string{absPath}}
	case "windows":
		if isDir {
			return osCmdSpec{Name: "explorer.exe", Args: []string{absPath}}
		}
		return osCmdSpec{Name: "rundll32.exe", Args: []string{"url.dll,FileProtocolHandler", absPath}}
	default:
		return osCmdSpec{Name: "xdg-open", Args: []string{absPath}}
	}
}

// buildOpenURLSpec returns the OS command spec for opening an external http(s)/mailto/tel URL.
func buildOpenURLSpec(goos, rawURL string) osCmdSpec {
	switch goos {
	case "darwin":
		return osCmdSpec{Name: "open", Args: []string{rawURL}}
	case "windows":
		return osCmdSpec{Name: "rundll32.exe", Args: []string{"url.dll,FileProtocolHandler", rawURL}}
	default:
		return osCmdSpec{Name: "xdg-open", Args: []string{rawURL}}
	}
}

func validateExternalOpenURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 4096 || strings.ContainsAny(trimmed, "\r\n\x00") {
		return "", errors.New("invalid URL")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid URL: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		if strings.TrimSpace(u.Host) == "" {
			return "", errors.New("URL host is required")
		}
		return u.String(), nil
	case "mailto", "tel":
		if strings.TrimSpace(u.Opaque) == "" && strings.TrimSpace(u.Path) == "" {
			return "", errors.New("URL target is required")
		}
		return u.String(), nil
	default:
		return "", fmt.Errorf("unsupported URL scheme %q", u.Scheme)
	}
}

func openExternalURLOS(rawURL string) error {
	safeURL, err := validateExternalOpenURL(rawURL)
	if err != nil {
		return err
	}
	spec := buildOpenURLSpec(goruntime.GOOS, safeURL)
	return exec.Command(spec.Name, spec.Args...).Start()
}

func isWindowsDriveRoot(p string) bool {
	trimmed := strings.TrimSpace(p)
	if len(trimmed) < 2 || len(trimmed) > 3 {
		return false
	}
	c := trimmed[0]
	if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
		return false
	}
	if trimmed[1] != ':' {
		return false
	}
	return len(trimmed) == 2 || trimmed[2] == '\\' || trimmed[2] == '/'
}

// revealPathOS opens the host OS file manager and selects/highlights the target path.
func revealPathOS(path string) error {
	clean := filepath.Clean(strings.TrimSpace(path))
	if clean == "" || strings.ContainsRune(clean, 0) {
		return errors.New("invalid path")
	}
	if abs, err := filepath.Abs(clean); err == nil {
		clean = abs
	}
	info, err := os.Stat(clean)
	if err != nil {
		return err
	}
	isDir := info.IsDir()

	switch goruntime.GOOS {
	case "darwin":
		return exec.Command("open", "-R", clean).Start()
	case "windows":
		return revealPathWindows(clean, isDir)
	default:
		if tryLinuxDBusReveal(clean) {
			return nil
		}
		spec := buildRevealFallbackSpec(goruntime.GOOS, clean, isDir)
		return exec.Command(spec.Name, spec.Args...).Start()
	}
}

// tryLinuxDBusReveal uses org.freedesktop.FileManager1.ShowItems via gdbus so Linux
// desktop file managers (Nautilus, Dolphin, Thunar, Nemo, Caja) highlight the exact file.
func tryLinuxDBusReveal(absPath string) bool {
	gdbusPath, err := exec.LookPath("gdbus")
	if err != nil {
		return false
	}
	uri := buildFileManagerURI(absPath)
	// Escape single quotes inside GVariant string array literal: ['file://...']
	escaped := strings.ReplaceAll(uri, `\`, `\\`)
	escaped = strings.ReplaceAll(escaped, `'`, `\'`)
	ctx, cancel := context.WithTimeout(context.Background(), linuxDBusRevealTimeout)
	defer cancel()
	cmd := procutil.CommandContext(
		ctx,
		gdbusPath,
		"call",
		"--session",
		"--dest", "org.freedesktop.FileManager1",
		"--object-path", "/org/freedesktop/FileManager1",
		"--method", "org.freedesktop.FileManager1.ShowItems",
		fmt.Sprintf("['%s']", escaped),
		"",
	)
	return cmd.Run() == nil
}

// openPathDefaultOS opens a file or directory using the host OS default application.
func openPathDefaultOS(path string) error {
	clean := filepath.Clean(strings.TrimSpace(path))
	if clean == "" || strings.ContainsRune(clean, 0) {
		return errors.New("invalid path")
	}
	if abs, err := filepath.Abs(clean); err == nil {
		clean = abs
	}
	info, err := os.Stat(clean)
	if err != nil {
		return err
	}
	spec := buildOpenDefaultSpec(goruntime.GOOS, clean, info.IsDir())
	return exec.Command(spec.Name, spec.Args...).Start()
}

func (s *Server) resolveTopicLocalActionPath(ctx context.Context, topicID, rawPath string) (string, os.FileInfo, error) {
	if strings.ContainsRune(rawPath, 0) {
		return "", nil, errors.New("invalid path")
	}
	tp, err := s.store.GetTopic(ctx, topicID)
	if err != nil {
		return "", nil, err
	}

	cleanPath, _, _ := parseFileRefSpec(rawPath)
	if cleanPath == "" || cleanPath == "." {
		return "", nil, errors.New("path is required")
	}

	resolved, _, resolveErr := s.resolveTopicFile(ctx, tp, cleanPath)
	if resolveErr != nil {
		return "", nil, resolveErr
	}
	info, statErr := os.Stat(resolved)
	if statErr != nil {
		if errors.Is(statErr, os.ErrPermission) {
			return "", nil, os.ErrPermission
		}
		return "", nil, os.ErrNotExist
	}
	return resolved, info, nil
}

func (s *Server) handleRevealTopicFile(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local file manager actions are only available on localhost"))
		return
	}
	topicID := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Path string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	rawPath := strings.TrimSpace(body.Path)
	if rawPath == "" {
		writeErr(w, http.StatusBadRequest, errors.New("path is required"))
		return
	}

	resolved, _, err := s.resolveTopicLocalActionPath(r.Context(), topicID, rawPath)
	if err != nil {
		writeFileActionError(w, err)
		return
	}

	fn := s.revealFileFn
	if fn == nil {
		fn = revealPathOS
	}
	if err := fn(resolved); err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("failed to reveal in file manager: %w", err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":   true,
		"path": resolved,
		"os":   goruntime.GOOS,
	})
}

func (s *Server) handleOpenTopicFileDefault(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local open actions are only available on localhost"))
		return
	}
	topicID := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Path string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	rawPath := strings.TrimSpace(body.Path)
	if rawPath == "" {
		writeErr(w, http.StatusBadRequest, errors.New("path is required"))
		return
	}

	resolved, info, err := s.resolveTopicLocalActionPath(r.Context(), topicID, rawPath)
	if err != nil {
		writeFileActionError(w, err)
		return
	}
	if !info.IsDir() && isBlockedDefaultOpenExt(resolved) {
		writeErr(w, http.StatusForbidden, errors.New("for safety, executable files cannot be launched directly; use reveal in file manager instead"))
		return
	}

	fn := s.openFileFn
	if fn == nil {
		fn = openPathDefaultOS
	}
	if err := fn(resolved); err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("failed to open file: %w", err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":   true,
		"path": resolved,
		"os":   goruntime.GOOS,
	})
}

func (s *Server) handleLocalOpenURL(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("local open-url endpoint is only available on localhost"))
		return
	}
	var body struct {
		URL string `json:"url"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	safeURL, err := validateExternalOpenURL(body.URL)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	fn := s.openURLFn
	if fn == nil {
		fn = openExternalURLOS
	}
	if err := fn(safeURL); err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("failed to open URL: %w", err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":  true,
		"url": safeURL,
		"os":  goruntime.GOOS,
	})
}

func writeFileActionError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeErr(w, http.StatusNotFound, err)
	case errors.Is(err, os.ErrNotExist):
		writeErr(w, http.StatusNotFound, errors.New("file not found"))
	case errors.Is(err, os.ErrPermission):
		writeErr(w, http.StatusForbidden, errors.New("permission denied"))
	default:
		writeErr(w, http.StatusBadRequest, err)
	}
}
