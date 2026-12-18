package server

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const maxWorkDownloadFiles = 10000

// validateWorkDownloadFileName rejects names that could escape the downloads directory
// or behave inconsistently across Windows file systems before any file is created.
func validateWorkDownloadFileName(name string) error {
	if name == "" || name == "." || name == ".." {
		return fmt.Errorf("invalid file name %q", name)
	}
	if !filepath.IsLocal(name) || strings.ContainsAny(name, `/\:`) {
		return fmt.Errorf("invalid file name %q", name)
	}
	if strings.HasSuffix(name, ".") || strings.HasSuffix(name, " ") {
		return fmt.Errorf("file name must not end with a dot or space: %q", name)
	}
	for _, r := range name {
		if unicode.IsControl(r) || strings.ContainsRune(`<>:"|?*`, r) {
			return fmt.Errorf("file name contains invalid characters: %q", name)
		}
	}
	if isReservedDeviceName(name) {
		return fmt.Errorf("file name is reserved on Windows: %q", name)
	}
	return nil
}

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
	return len(base) == 4 &&
		(strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT")) &&
		base[3] >= '1' && base[3] <= '9'
}

func (s *Server) resolveWorkDownloadRoot(create bool) (string, error) {
	fn := s.workDownloadsFn
	if fn == nil {
		fn = defaultWorkDownloadsDir
	}
	dir, err := fn()
	if err != nil {
		return "", fmt.Errorf("resolve downloads directory: %w", err)
	}
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return "", errors.New("downloads directory unavailable")
	}
	if create {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return "", fmt.Errorf("create downloads directory: %w", err)
		}
	}
	root, err := resolveWithinRoot(dir, dir)
	if err != nil {
		return "", fmt.Errorf("resolve downloads directory: %w", err)
	}
	return root, nil
}

func workDownloadFileName(fileName string, index int) string {
	if index <= 0 {
		return fileName
	}
	ext := filepath.Ext(fileName)
	stem := strings.TrimSuffix(fileName, ext)
	if stem == "" {
		stem = fileName
		ext = ""
	}
	return fmt.Sprintf("%s (%d)%s", stem, index, ext)
}

// saveWorkDownloadFile creates an exclusive file in dir, incrementing the name when a
// collision exists, and removes any partially written file while preserving the cause.
func saveWorkDownloadFile(dir, fileName string, src io.Reader) (savedPath string, index int, err error) {
	for n := 0; n < maxWorkDownloadFiles; n++ {
		name := workDownloadFileName(fileName, n)
		target := filepath.Join(dir, name)
		dst, openErr := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if openErr != nil {
			if errors.Is(openErr, os.ErrExist) {
				continue
			}
			return "", 0, fmt.Errorf("create download file %q: %w", name, openErr)
		}
		_, copyErr := io.Copy(dst, src)
		closeErr := dst.Close()
		if copyErr != nil {
			_ = os.Remove(target)
			return "", 0, fmt.Errorf("write download file %q: %w", name, copyErr)
		}
		if closeErr != nil {
			_ = os.Remove(target)
			return "", 0, fmt.Errorf("close download file %q: %w", name, closeErr)
		}
		return target, n, nil
	}
	return "", 0, fmt.Errorf("too many duplicate files named %q", fileName)
}

func (s *Server) handleDownloadWorkVersion(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("work downloads are only available on localhost"))
		return
	}
	worksRoot, err := s.engineWorksRoot()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, err)
		return
	}
	_, ver, snapshotPath, status, err := s.resolveWorkVersionSnapshot(r, worksRoot)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	if err := validateWorkDownloadFileName(ver.FileName); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	src, err := os.Open(snapshotPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, http.StatusNotFound, errors.New("snapshot file missing"))
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	defer src.Close()
	info, err := src.Stat()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("stat snapshot file: %w", err))
		return
	}
	if info.IsDir() {
		writeErr(w, http.StatusNotFound, errors.New("snapshot file missing"))
		return
	}

	dir, err := s.resolveWorkDownloadRoot(true)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	savedPath, index, err := saveWorkDownloadFile(dir, ver.FileName, src)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":    true,
		"path":  savedPath,
		"index": index,
	})
}

func (s *Server) handleRevealWorkDownload(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRequest(r) {
		writeErr(w, http.StatusForbidden, errors.New("work file reveals are only available on localhost"))
		return
	}
	_, ver, status, err := s.resolveWorkVersion(r)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	if err := validateWorkDownloadFileName(ver.FileName); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	var body struct {
		Index int `json:"index"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if body.Index < 0 || body.Index >= maxWorkDownloadFiles {
		writeErr(w, http.StatusBadRequest, errors.New("invalid download index"))
		return
	}

	root, err := s.resolveWorkDownloadRoot(false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, http.StatusNotFound, errors.New("downloaded file not found"))
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	target := filepath.Join(root, workDownloadFileName(ver.FileName, body.Index))
	info, err := os.Lstat(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, http.StatusNotFound, errors.New("downloaded file not found"))
			return
		}
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("inspect downloaded file: %w", err))
		return
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		writeErr(w, http.StatusForbidden, errors.New("downloaded file is not a regular file"))
		return
	}
	resolved, err := resolveWithinRoot(target, root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, http.StatusNotFound, errors.New("downloaded file not found"))
			return
		}
		if errors.Is(err, os.ErrPermission) {
			writeErr(w, http.StatusForbidden, errors.New("invalid downloaded file path"))
			return
		}
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("resolve downloaded file: %w", err))
		return
	}
	if !procutil.SamePath(resolved, target) {
		writeErr(w, http.StatusForbidden, errors.New("unexpected downloaded file path"))
		return
	}

	fn := s.revealFileFn
	if fn == nil {
		fn = opener.RevealPath
	}
	if err := fn(resolved); err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("failed to reveal in file manager: %w", err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
