package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	goruntime "runtime"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func openExternalURLOS(rawURL string) error {
	return opener.OpenURL(rawURL, opener.URLOptions{})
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
		fn = opener.RevealPath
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
	if !info.IsDir() && opener.IsBlockedDefaultOpenExt(resolved) {
		writeErr(w, http.StatusForbidden, errors.New("for safety, executable files cannot be launched directly; use reveal in file manager instead"))
		return
	}

	fn := s.openFileFn
	if fn == nil {
		fn = opener.OpenFile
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
	safeURL, err := opener.ValidateURL(body.URL)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	fn := s.openURLFn
	if fn == nil {
		fn = openExternalURLOS
	}
	if err := fn(safeURL); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"code": opener.ErrorCode(err), "error": "failed to open URL: " + err.Error()})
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
