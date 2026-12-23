package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/friends"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func resolveAllowedRootPath(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		return ""
	}
	if real, err := procutil.EvalPath(abs); err == nil && strings.TrimSpace(real) != "" {
		return real
	}
	return filepath.Clean(abs)
}

func (s *Server) validateAgentGroupUploadPath(ctx context.Context, g store.CatGroup, callerTopicID, rawPath string) error {
	realPath, err := s.remoteState.groups.ValidateUploadPath(rawPath)
	if err != nil {
		return err
	}

	var roots []string
	addRoot := func(dir string) {
		if r := resolveAllowedRootPath(dir); r != "" {
			roots = append(roots, r)
		}
	}
	addTopicRoots := func(tid string) {
		tid = strings.TrimSpace(tid)
		if tid == "" {
			return
		}
		if s.store != nil {
			if tp, err := s.store.GetTopic(ctx, tid); err == nil {
				for _, proj := range tp.Projects {
					addRoot(proj.Path)
				}
			}
		}
		if s.engine != nil {
			if dir, err := s.engine.TopicAttachmentsDir(tid); err == nil {
				addRoot(dir)
			}
			if dir, err := s.engine.TopicVisualDir(tid); err == nil {
				addRoot(dir)
			}
		}
	}

	addTopicRoots(g.TopicID)
	if ct := strings.TrimSpace(callerTopicID); ct != "" && ct != strings.TrimSpace(g.TopicID) {
		addTopicRoots(ct)
	}
	addRoot(s.remoteState.groups.AttachmentsDir())
	addRoot(s.remoteState.groups.VisualsDir())
	addRoot(os.TempDir())

	for _, root := range roots {
		if procutil.HasPathPrefix(realPath, root) {
			return nil
		}
	}
	return errors.New("Agent 仅允许上传当前话题工作区、附件目录或系统临时目录内的非敏感文件")
}

func (s *Server) handleGetGroupFile(w http.ResponseWriter, r *http.Request) {
	if s.remoteState.groups == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("cat groups unavailable"))
		return
	}
	groupID := strings.TrimSpace(r.PathValue("id"))
	fileID := strings.TrimSpace(r.PathValue("fileId"))
	if !friends.IsSafeGroupIdentifier(groupID) || !friends.IsSafeGroupIdentifier(fileID) {
		writeErr(w, http.StatusBadRequest, friends.ErrInvalidGroupIdentifier)
		return
	}
	att, err := s.remoteState.groups.DownloadGroupFile(r.Context(), groupID, fileID)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	f, err := os.Open(att.Path)
	if err != nil {
		writeErr(w, http.StatusNotFound, err)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	// Never trust remote-declared att.MimeType / att.IsImage: sniff actual decrypted bytes.
	head := make([]byte, 512)
	n, _ := f.Read(head)
	if _, serr := f.Seek(0, io.SeekStart); serr != nil {
		writeErr(w, http.StatusInternalServerError, serr)
		return
	}
	safeName := friends.SanitizeFileName(att.Name)
	ext := strings.ToLower(filepath.Ext(safeName))
	sniffed := ""
	if n > 0 {
		sniffed = parseBaseMediaType(http.DetectContentType(head[:n]))
	}
	isSafeInlineImage := friends.IsSafeGroupImageMIME(sniffed) &&
		!isActiveDocumentType(ext, sniffed) &&
		ext != ".svg" && ext != ".svgz"

	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	forceDownload := r.URL.Query().Get("download") == "1" || r.URL.Query().Get("download") == "true"
	if isSafeInlineImage {
		w.Header().Set("Content-Type", sniffed)
		w.Header().Set("Content-Security-Policy", attachmentImageSandboxCSP)
		if forceDownload {
			w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename*=UTF-8''%s", url.PathEscape(safeName)))
		} else {
			w.Header().Set("Content-Disposition", fmt.Sprintf("inline; filename*=UTF-8''%s", url.PathEscape(safeName)))
		}
	} else {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Security-Policy", attachmentSandboxCSP)
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename*=UTF-8''%s", url.PathEscape(safeName)))
	}
	http.ServeContent(w, r, safeName, info.ModTime(), f)
}
