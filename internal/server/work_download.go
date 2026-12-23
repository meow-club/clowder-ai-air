package server

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const maxWorkDownloadFiles = 10000

func userHomeDownloadsDir() (string, error) {
	if host := strings.TrimSpace(os.Getenv(procutil.HostHomeEnv)); host != "" {
		return filepath.Join(filepath.Clean(host), "Downloads"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	home = strings.TrimSpace(home)
	if home == "" {
		return "", errors.New("home directory unavailable")
	}
	return filepath.Join(home, "Downloads"), nil
}

func (s *Server) resolveWorkDownloadRoot(create bool) (string, error) {
	fn := s.osHooks.workDownloads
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
			_ = procutil.Remove(target)
			return "", 0, fmt.Errorf("write download file %q: %w", name, copyErr)
		}
		if closeErr != nil {
			_ = procutil.Remove(target)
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
	work, ver, _, status, err := s.resolveWorkVersionSnapshot(r, worksRoot)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	// Desktop download selectors: ?bundle=zip downloads the whole gallery as a ZIP archive,
	// ?item=N downloads the N-th (1-based) gallery member. They are mutually exclusive.
	q := r.URL.Query()
	bundle := strings.TrimSpace(q.Get("bundle"))
	hasItem := strings.TrimSpace(q.Get("item")) != ""
	if bundle != "" && bundle != "zip" {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("unsupported download bundle %q (expected zip)", bundle))
		return
	}
	if bundle == "zip" && hasItem {
		writeErr(w, http.StatusBadRequest, errors.New("bundle=zip cannot be combined with item"))
		return
	}
	if bundle == "zip" {
		s.downloadGalleryZip(w, r, worksRoot, work, ver)
		return
	}
	itemIndex, idxErr := parseWorkItemIndex(q.Get("item"))
	if idxErr != nil {
		writeErr(w, http.StatusBadRequest, idxErr)
		return
	}
	if len(ver.Items) == 0 && itemIndex > 1 {
		writeErr(w, http.StatusBadRequest, errors.New("single-file work version only has item=1"))
		return
	}

	var srcName, srcMime string
	var srcPath string
	if len(ver.Items) > 0 {
		target, resolved, itemStatus, itemErr := resolveRequestedItem(worksRoot, work, ver, itemIndex-1)
		if itemErr != nil {
			writeErr(w, itemStatus, itemErr)
			return
		}
		srcName, srcMime, srcPath = target.Name, target.Mime, resolved
	} else {
		if err := validateWorkDownloadFileName(ver.FileName); err != nil {
			writeErr(w, http.StatusBadRequest, err)
			return
		}
		resolved, resolveErr := procutil.ResolveWithinRoot(worksRoot, ver.StorageRelPath, procutil.ResolveRootOptions{RequireExisting: true})
		if resolveErr != nil {
			if errors.Is(resolveErr, os.ErrNotExist) {
				writeErr(w, http.StatusNotFound, errors.New("snapshot file missing"))
				return
			}
			writeErr(w, http.StatusForbidden, errors.New("invalid work snapshot path"))
			return
		}
		srcName, srcMime, srcPath = ver.FileName, ver.MimeType, resolved
	}
	if err := validateWorkDownloadFileName(srcName); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	src, err := os.Open(srcPath)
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
	savedPath, index, err := saveWorkDownloadFile(dir, srcName, src)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	resp := map[string]any{
		"ok":    true,
		"path":  savedPath,
		"index": index,
	}
	if srcMime != "" {
		resp["mimeType"] = srcMime
	}
	writeJSON(w, http.StatusOK, resp)
}

// downloadGalleryZip saves the whole gallery as a ZIP archive into Downloads. Every member is
// pre-flighted from the immutable snapshot; any read/write/cancel error removes the partial file
// so no truncated archive is left behind. Existing files are never overwritten.
func (s *Server) downloadGalleryZip(w http.ResponseWriter, r *http.Request, worksRoot string, work store.Work, ver store.WorkVersion) {
	if len(ver.Items) == 0 {
		writeErr(w, http.StatusBadRequest, errors.New("gallery bundle requires a gallery version"))
		return
	}
	archiveName := galleryZipArchiveName(ver)
	if err := validateWorkDownloadFileName(archiveName); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	entries, status, err := openGalleryZipEntries(worksRoot, work, ver)
	if err != nil {
		writeErr(w, status, err)
		return
	}
	defer func() {
		for i := range entries {
			_ = entries[i].file.Close()
		}
	}()

	dir, err := s.resolveWorkDownloadRoot(true)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	pr, pw := io.Pipe()
	go func() {
		_ = pw.CloseWithError(writeGalleryZip(pw, r.Context(), entries))
	}()
	savedPath, index, err := saveWorkDownloadFile(dir, archiveName, pr)
	_ = pr.Close()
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
		Index  int    `json:"index"`
		Item   *int   `json:"item"`
		Bundle string `json:"bundle"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if body.Index < 0 || body.Index >= maxWorkDownloadFiles {
		writeErr(w, http.StatusBadRequest, errors.New("invalid download index"))
		return
	}

	// Desired target name(s) in Downloads: the legacy single-file name, a selected gallery
	// member, or the gallery ZIP archive. The client never supplies a path or file name.
	bundle := strings.TrimSpace(body.Bundle)
	if bundle != "" && body.Item != nil {
		writeErr(w, http.StatusBadRequest, errors.New("bundle cannot be combined with item"))
		return
	}
	fileName := workDownloadFileName(ver.FileName, body.Index)
	switch {
	case bundle != "":
		if bundle != "zip" {
			writeErr(w, http.StatusBadRequest, fmt.Errorf("unsupported download bundle %q (expected zip)", bundle))
			return
		}
		if len(ver.Items) == 0 {
			writeErr(w, http.StatusBadRequest, errors.New("gallery bundle requires a gallery version"))
			return
		}
		fileName = workDownloadFileName(galleryZipArchiveName(ver), body.Index)
	case body.Item != nil:
		item := *body.Item
		if item < 1 || item > maxWorkGalleryItems {
			writeErr(w, http.StatusBadRequest, errors.New("invalid gallery item index"))
			return
		}
		if item > len(ver.Items) {
			writeErr(w, http.StatusBadRequest,
				fmt.Errorf("gallery item index %d out of range (1..%d)", item, len(ver.Items)))
			return
		}
		fileName = workDownloadFileName(ver.Items[item-1].Name, body.Index)
	default:
		if len(ver.Items) > 0 {
			// Gallery versions default to the downloaded ZIP archive so the reveal matches
			// the bundle download button.
			fileName = workDownloadFileName(galleryZipArchiveName(ver), body.Index)
		}
	}
	if err := validateWorkDownloadFileName(fileName); err != nil {
		writeErr(w, http.StatusBadRequest, err)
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
	target := filepath.Join(root, fileName)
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
	resolved, err := procutil.ResolveWithinRoot(root, fileName, procutil.ResolveRootOptions{RequireExisting: true})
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

	fn := s.osHooks.revealFile
	if fn == nil {
		fn = opener.RevealPath
	}
	if err := fn(resolved); err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Errorf("failed to reveal in file manager: %w", err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
