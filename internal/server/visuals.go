package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxVisualHTMLBytes        = 512 * 1024       // 512 KB
	maxVisualMediaBytes       = 8 * 1024 * 1024  // 8 MB
	maxRawFileBytes           = 16 * 1024 * 1024 // 16 MB (images)
	maxRichMediaBytes         = 64 * 1024 * 1024 // 64 MB (pdf/video/audio/download)
	maxPreviewTextBytes       = 256 * 1024       // 256 KB
	maxPreviewFullLines       = 800
	previewWindowLines        = 240
	maxDirPreviewEntries      = 200
	maxResolveFallbackVisited = 12000
)

const visualHTMLCSP = "sandbox allow-scripts allow-downloads; default-src 'none'; " +
	"script-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh; " +
	"style-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://fonts.googleapis.com; " +
	"font-src data: https://fonts.gstatic.com https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com; " +
	"img-src 'self' data: blob: http://127.0.0.1:* http://localhost:* https:; " +
	"connect-src 'none';"

var safeMediaMIMEs = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".bmp":  "image/bmp",
	".svg":  "image/svg+xml",
	".ico":  "image/x-icon",
}

var safePDFMIMEs = map[string]string{
	".pdf": "application/pdf",
}

var safeVideoMIMEs = map[string]string{
	".mp4":  "video/mp4",
	".webm": "video/webm",
	".mov":  "video/quicktime",
	".m4v":  "video/x-m4v",
	".ogv":  "video/ogg",
}

var safeAudioMIMEs = map[string]string{
	".mp3":  "audio/mpeg",
	".wav":  "audio/wav",
	".m4a":  "audio/mp4",
	".ogg":  "audio/ogg",
	".flac": "audio/flac",
	".aac":  "audio/aac",
}

func classifyRawPreviewMedia(ext string) (kind string, mimeType string, ok bool) {
	if m, yes := safeMediaMIMEs[ext]; yes {
		return "image", m, true
	}
	if m, yes := safePDFMIMEs[ext]; yes {
		return "pdf", m, true
	}
	if m, yes := safeVideoMIMEs[ext]; yes {
		return "video", m, true
	}
	if m, yes := safeAudioMIMEs[ext]; yes {
		return "audio", m, true
	}
	return "", "", false
}

var extToLang = map[string]string{
	".go":     "go",
	".ts":     "typescript",
	".tsx":    "tsx",
	".js":     "javascript",
	".jsx":    "jsx",
	".mjs":    "javascript",
	".cjs":    "javascript",
	".py":     "python",
	".rs":     "rust",
	".rb":     "ruby",
	".java":   "java",
	".kt":     "kotlin",
	".swift":  "swift",
	".c":      "c",
	".h":      "c",
	".cc":     "cpp",
	".cpp":    "cpp",
	".hpp":    "cpp",
	".cs":     "csharp",
	".sh":     "bash",
	".zsh":    "bash",
	".bash":   "bash",
	".sql":    "sql",
	".json":   "json",
	".yaml":   "yaml",
	".yml":    "yaml",
	".toml":   "toml",
	".xml":    "xml",
	".html":   "html",
	".htm":    "html",
	".css":    "css",
	".scss":   "scss",
	".md":     "markdown",
	".diff":   "diff",
	".patch":  "diff",
	".proto":  "protobuf",
	".lua":    "lua",
	".php":    "php",
	".r":      "r",
	".tex":    "latex",
	".docker": "dockerfile",
}

// handleGetTopicVisual serves a single-file HTML visual or image written to the topic's
// scratch visual directory ($CLOWDER_VISUAL_DIR / $ORCA_CHAT_SCRATCH_DIR).
func (s *Server) handleGetTopicVisual(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	name := strings.TrimSpace(r.PathValue("name"))
	if !isSafeVisualFilename(name) {
		writeErr(w, http.StatusBadRequest, errors.New("invalid visual file name"))
		return
	}
	if _, err := s.store.GetTopic(r.Context(), topicID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	dir, err := s.engine.TopicVisualDir(topicID)
	if err != nil {
		writeErr(w, http.StatusNotFound, errors.New("visual directory unavailable"))
		return
	}
	target := filepath.Join(dir, name)
	resolved, err := resolveWithinRoot(target, dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, http.StatusNotFound, errors.New("visual not found"))
			return
		}
		writeErr(w, http.StatusForbidden, errors.New("invalid visual path"))
		return
	}

	info, err := os.Stat(resolved)
	if err != nil {
		writeErr(w, http.StatusNotFound, errors.New("visual not found"))
		return
	}
	if info.IsDir() {
		writeErr(w, http.StatusBadRequest, errors.New("path is a directory"))
		return
	}

	ext := strings.ToLower(filepath.Ext(name))
	if ext == ".html" || ext == ".htm" {
		if info.Size() > maxVisualHTMLBytes {
			writeErr(w, http.StatusRequestEntityTooLarge, errors.New("visual HTML exceeds 512 KB limit"))
			return
		}
		f, err := os.Open(resolved)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
		defer f.Close()
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", visualHTMLCSP)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		http.ServeContent(w, r, name, info.ModTime(), f)
		return
	}

	mimeType, ok := safeMediaMIMEs[ext]
	if !ok {
		writeErr(w, http.StatusUnsupportedMediaType, errors.New("unsupported visual file type"))
		return
	}
	if info.Size() > maxVisualMediaBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, errors.New("visual media exceeds 8 MB limit"))
		return
	}
	f, err := os.Open(resolved)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if ext == ".svg" {
		w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline';")
	}
	http.ServeContent(w, r, name, info.ModTime(), f)
}

func (s *Server) collectTopicAllowedRoots(ctx context.Context, tp store.Topic) []string {
	allowedRoots := make([]string, 0, len(tp.Projects)+4)
	seenRoot := map[string]bool{}
	addRoot := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		if abs, err := filepath.Abs(p); err == nil {
			p = abs
		}
		if !seenRoot[p] {
			seenRoot[p] = true
			allowedRoots = append(allowedRoots, p)
		}
	}
	for _, p := range tp.Projects {
		addRoot(p.Path)
	}
	for _, wtRoot := range s.topicWorktreeRoots(ctx, tp) {
		addRoot(wtRoot)
	}
	if vdir, vErr := s.engine.TopicVisualDir(tp.ID); vErr == nil && vdir != "" {
		addRoot(vdir)
	}
	if adir, aErr := s.engine.TopicAttachmentsDir(tp.ID); aErr == nil && adir != "" {
		addRoot(adir)
	}
	if allProjects, pErr := s.store.ListProjects(ctx); pErr == nil {
		for _, p := range allProjects {
			addRoot(p.Path)
		}
	}
	return allowedRoots
}

func (s *Server) collectTopicScopedRoots(ctx context.Context, tp store.Topic) []string {
	roots := make([]string, 0, len(tp.Projects)+2)
	seen := map[string]bool{}
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		if abs, err := filepath.Abs(p); err == nil {
			p = abs
		}
		if !seen[p] {
			seen[p] = true
			roots = append(roots, p)
		}
	}
	for _, p := range tp.Projects {
		add(p.Path)
	}
	for _, wtRoot := range s.topicWorktreeRoots(ctx, tp) {
		add(wtRoot)
	}
	return roots
}

func matchRootForPath(candEval string, roots []string) string {
	for _, root := range roots {
		rootEval, err := filepath.EvalSymlinks(root)
		if err != nil {
			rootEval = filepath.Clean(root)
		}
		if isPathWithin(candEval, rootEval) {
			return root
		}
	}
	return ""
}

func formatExternalDisplayPath(resolved string) string {
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		homeEval, eErr := filepath.EvalSymlinks(home)
		if eErr != nil {
			homeEval = filepath.Clean(home)
		}
		if procutil.SamePath(resolved, homeEval) {
			return "~"
		}
		if procutil.HasPathPrefix(resolved, homeEval) {
			if rel, rErr := filepath.Rel(homeEval, resolved); rErr == nil && rel != "." && !strings.HasPrefix(rel, "..") {
				return "~/" + filepath.ToSlash(rel)
			}
		}
	}
	return resolved
}

func (s *Server) resolveTopicFile(ctx context.Context, tp store.Topic, cleanPath string) (resolved, matchedRoot string, err error) {
	resolved, matchedRoot, err = s.resolveTopicFileOnce(ctx, tp, cleanPath)
	if errors.Is(err, os.ErrNotExist) && strings.Contains(cleanPath, "%") {
		if unescaped, uErr := url.PathUnescape(cleanPath); uErr == nil && unescaped != cleanPath {
			return s.resolveTopicFileOnce(ctx, tp, filepath.Clean(unescaped))
		}
	}
	return resolved, matchedRoot, err
}

func (s *Server) resolveTopicFileOnce(ctx context.Context, tp store.Topic, cleanPath string) (resolved, matchedRoot string, err error) {
	topicRoots := s.collectTopicScopedRoots(ctx, tp)
	ownRoots := make([]string, 0, len(topicRoots)+2)
	ownRoots = append(ownRoots, topicRoots...)
	if vdir, vErr := s.engine.TopicVisualDir(tp.ID); vErr == nil && vdir != "" {
		ownRoots = append(ownRoots, vdir)
	}
	if adir, aErr := s.engine.TopicAttachmentsDir(tp.ID); aErr == nil && adir != "" {
		ownRoots = append(ownRoots, adir)
	}

	// 1. Absolute paths (including paths outside attached workspaces, e.g. ~/Obsidian笔记 or /tmp).
	if filepath.IsAbs(cleanPath) {
		candEval, statErr := filepath.EvalSymlinks(cleanPath)
		if statErr != nil {
			return "", "", statErr
		}
		return candEval, matchRootForPath(candEval, ownRoots), nil
	}

	// 2. Relative path against this topic's own roots (follows symlinks and ../ paths cleanly).
	trimmed := strings.TrimPrefix(cleanPath, "./")
	var lastPermErr error
	for _, root := range ownRoots {
		joined := filepath.Join(root, trimmed)
		candEval, rErr := filepath.EvalSymlinks(joined)
		if rErr == nil {
			return candEval, matchRootForPath(candEval, ownRoots), nil
		}
		if errors.Is(rErr, os.ErrPermission) {
			lastPermErr = rErr
		}
	}

	// 3. Fallback: bare filename or partial relative path within this topic's own projects/worktrees.
	if len(topicRoots) > 0 {
		if res, root, fErr := findRelativePathInRoots(cleanPath, topicRoots); fErr == nil {
			return res, root, nil
		}
	}

	// 4. Finally allow exact root-relative matches in other known workspace roots.
	if trimmed != ".." && !strings.HasPrefix(trimmed, "../") && !strings.HasPrefix(trimmed, `..\`) {
		for _, root := range s.collectTopicAllowedRoots(ctx, tp) {
			joined := filepath.Join(root, trimmed)
			res, rErr := resolveWithinRoot(joined, root)
			if rErr == nil {
				return res, matchRootForPath(res, ownRoots), nil
			}
		}
	}
	if lastPermErr != nil {
		return "", "", lastPermErr
	}
	return "", "", os.ErrNotExist
}

func writeOpenFileError(w http.ResponseWriter, cleanPath string, err error) {
	if errors.Is(err, os.ErrPermission) {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error": "permission denied",
			"code":  "permission_denied",
			"path":  cleanPath,
		})
		return
	}
	writeErr(w, http.StatusInternalServerError, err)
}

// handleGetTopicFile previews a text/code/dir/media file (JSON), serves raw media/sandboxed HTML (?raw=1),
// or downloads a file (?download=1), supporting both workspace files and explicit local paths outside workspaces.
func (s *Server) handleGetTopicFile(w http.ResponseWriter, r *http.Request) {
	topicID := strings.TrimSpace(r.PathValue("id"))
	rawPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if rawPath == "" {
		writeErr(w, http.StatusBadRequest, errors.New("path is required"))
		return
	}

	tp, err := s.store.GetTopic(r.Context(), topicID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	cleanPath, parsedStart, parsedEnd := parseFileRefSpec(rawPath)
	startLine := parsePositiveInt(r.URL.Query().Get("start"), parsedStart)
	endLine := parsePositiveInt(r.URL.Query().Get("end"), parsedEnd)
	if endLine > 0 && startLine > 0 && endLine < startLine {
		endLine = startLine
	}

	resolved, matchedRoot, err := s.resolveTopicFile(r.Context(), tp, cleanPath)
	if err != nil {
		switch {
		case errors.Is(err, os.ErrNotExist):
			writeJSON(w, http.StatusNotFound, map[string]any{
				"error": "file not found",
				"code":  "not_found",
				"path":  cleanPath,
			})
		case errors.Is(err, os.ErrPermission):
			writeJSON(w, http.StatusForbidden, map[string]any{
				"error": "permission denied",
				"code":  "permission_denied",
				"path":  cleanPath,
			})
		default:
			writeErr(w, http.StatusBadRequest, err)
		}
		return
	}

	info, err := os.Stat(resolved)
	if err != nil {
		if errors.Is(err, os.ErrPermission) {
			writeJSON(w, http.StatusForbidden, map[string]any{
				"error": "permission denied",
				"code":  "permission_denied",
				"path":  cleanPath,
			})
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]any{
			"error": "file not found",
			"code":  "not_found",
			"path":  cleanPath,
		})
		return
	}

	displayName := filepath.Base(resolved)
	relPath := formatExternalDisplayPath(resolved)
	if matchedRoot != "" {
		if rootEval, rErr := filepath.EvalSymlinks(matchedRoot); rErr == nil {
			matchedRoot = rootEval
		}
		if rel, rErr := filepath.Rel(matchedRoot, resolved); rErr == nil && !strings.HasPrefix(rel, "..") {
			if rel == "." {
				relPath = filepath.Base(resolved)
			} else {
				relPath = filepath.ToSlash(rel)
			}
		}
	}
	if adir, aErr := s.engine.TopicAttachmentsDir(topicID); aErr == nil && adir != "" {
		if adirEval, eErr := filepath.EvalSymlinks(adir); eErr == nil && isPathWithin(resolved, adirEval) {
			if _, orig, ok := strings.Cut(displayName, "__"); ok && orig != "" {
				displayName = orig
				relPath = orig
			}
		}
	}

	isRawMode := r.URL.Query().Get("raw") == "1" || r.URL.Query().Get("raw") == "true"
	isDownloadMode := r.URL.Query().Get("download") == "1" || r.URL.Query().Get("download") == "true"
	isSandboxMode := r.URL.Query().Get("sandbox") == "1" || r.URL.Query().Get("sandbox") == "true"

	if info.IsDir() {
		if isRawMode || isDownloadMode {
			writeErr(w, http.StatusBadRequest, errors.New("path is a directory"))
			return
		}
		listing, listErr := readTreeListing(resolved, false)
		if listErr != nil && errors.Is(listErr, os.ErrPermission) {
			writeJSON(w, http.StatusForbidden, map[string]any{
				"error": "permission denied",
				"code":  "permission_denied",
				"path":  cleanPath,
			})
			return
		}
		entries := []treeEntry{}
		truncatedDirs := false
		if listErr == nil {
			entries = listing.Entries
			if len(entries) > maxDirPreviewEntries {
				entries = entries[:maxDirPreviewEntries]
				truncatedDirs = true
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"path":        resolved,
			"relPath":     relPath,
			"name":        displayName,
			"size":        info.Size(),
			"isDir":       true,
			"isImage":     false,
			"isBinary":    false,
			"previewKind": "dir",
			"entries":     entries,
			"truncated":   truncatedDirs,
		})
		return
	}

	if !info.Mode().IsRegular() {
		writeErr(w, http.StatusBadRequest, errors.New("unsupported non-regular file"))
		return
	}

	ext := strings.ToLower(filepath.Ext(resolved))
	mediaKind, mediaMIME, isPreviewMedia := classifyRawPreviewMedia(ext)
	isImage := mediaKind == "image"
	isHTML := ext == ".html" || ext == ".htm"

	if isDownloadMode {
		if info.Size() > maxRichMediaBytes {
			writeErr(w, http.StatusRequestEntityTooLarge, errors.New("file too large"))
			return
		}
		f, openErr := os.Open(resolved)
		if openErr != nil {
			writeOpenFileError(w, cleanPath, openErr)
			return
		}
		defer f.Close()
		ct := mediaMIME
		if ct == "" {
			ct = mime.TypeByExtension(ext)
		}
		if ct == "" {
			ct = "application/octet-stream"
		}
		w.Header().Set("Content-Type", ct)
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": displayName}))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		http.ServeContent(w, r, displayName, info.ModTime(), f)
		return
	}

	if isRawMode {
		if isSandboxMode && isHTML {
			if info.Size() > maxVisualHTMLBytes {
				writeErr(w, http.StatusRequestEntityTooLarge, errors.New("HTML file exceeds 512 KB preview limit"))
				return
			}
			f, openErr := os.Open(resolved)
			if openErr != nil {
				writeOpenFileError(w, cleanPath, openErr)
				return
			}
			defer f.Close()
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Content-Security-Policy", visualHTMLCSP)
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Cache-Control", "no-store")
			http.ServeContent(w, r, displayName, info.ModTime(), f)
			return
		}
		if !isPreviewMedia {
			writeErr(w, http.StatusUnsupportedMediaType, errors.New("raw mode only supports previewable media files"))
			return
		}
		sizeLimit := int64(maxRichMediaBytes)
		if isImage {
			sizeLimit = maxRawFileBytes
		}
		if info.Size() > sizeLimit {
			writeErr(w, http.StatusRequestEntityTooLarge, errors.New("file too large"))
			return
		}
		f, openErr := os.Open(resolved)
		if openErr != nil {
			writeOpenFileError(w, cleanPath, openErr)
			return
		}
		defer f.Close()
		w.Header().Set("Content-Type", mediaMIME)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if ext == ".svg" {
			w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline';")
		}
		http.ServeContent(w, r, displayName, info.ModTime(), f)
		return
	}

	rawURL := fmt.Sprintf("/api/v1/topics/%s/file?path=%s&raw=1", url.PathEscape(topicID), url.QueryEscape(resolved))
	downloadURL := fmt.Sprintf("/api/v1/topics/%s/file?path=%s&download=1", url.PathEscape(topicID), url.QueryEscape(resolved))
	if isPreviewMedia {
		writeJSON(w, http.StatusOK, map[string]any{
			"path":        resolved,
			"relPath":     relPath,
			"name":        displayName,
			"size":        info.Size(),
			"isImage":     isImage,
			"isBinary":    !isImage,
			"previewKind": mediaKind,
			"mimeType":    mediaMIME,
			"rawUrl":      rawURL,
			"downloadUrl": downloadURL,
		})
		return
	}

	f, err := os.Open(resolved)
	if err != nil {
		writeOpenFileError(w, cleanPath, err)
		return
	}
	defer f.Close()

	data, err := io.ReadAll(io.LimitReader(f, maxPreviewTextBytes+1))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	byteTruncated := len(data) > maxPreviewTextBytes
	if byteTruncated {
		data = data[:maxPreviewTextBytes]
	}

	sampleLen := len(data)
	if sampleLen > 8192 {
		sampleLen = 8192
	}
	if bytes.IndexByte(data[:sampleLen], 0) >= 0 {
		writeJSON(w, http.StatusOK, map[string]any{
			"path":        resolved,
			"relPath":     relPath,
			"name":        displayName,
			"size":        info.Size(),
			"isBinary":    true,
			"previewKind": "binary",
			"downloadUrl": downloadURL,
		})
		return
	}

	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	lines := strings.Split(text, "\n")
	totalLines := len(lines)

	sliceStart := 1
	sliceEnd := totalLines
	lineTruncated := byteTruncated

	if totalLines > maxPreviewFullLines || startLine > 0 {
		if startLine <= 0 {
			sliceStart = 1
			sliceEnd = maxPreviewFullLines
			if sliceEnd > totalLines {
				sliceEnd = totalLines
			}
			if sliceEnd < totalLines {
				lineTruncated = true
			}
		} else {
			focusStart := startLine
			if focusStart > totalLines {
				focusStart = totalLines
			}
			focusEnd := endLine
			if focusEnd <= 0 {
				focusEnd = focusStart
			}
			if focusEnd > totalLines {
				focusEnd = totalLines
			}
			if totalLines <= maxPreviewFullLines {
				sliceStart = 1
				sliceEnd = totalLines
			} else {
				pad := previewWindowLines / 2
				sliceStart = focusStart - pad
				if sliceStart < 1 {
					sliceStart = 1
				}
				sliceEnd = focusEnd + pad
				if sliceEnd > totalLines {
					sliceEnd = totalLines
				}
				if sliceEnd-sliceStart+1 > maxPreviewFullLines {
					sliceEnd = sliceStart + maxPreviewFullLines - 1
				}
				if sliceStart > 1 || sliceEnd < totalLines {
					lineTruncated = true
				}
			}
		}
	}

	content := strings.Join(lines[sliceStart-1:sliceEnd], "\n")
	lang := detectLanguage(resolved)
	previewKind := "text"
	resp := map[string]any{
		"path":        resolved,
		"relPath":     relPath,
		"name":        displayName,
		"size":        info.Size(),
		"language":    lang,
		"totalLines":  totalLines,
		"startLine":   sliceStart,
		"endLine":     sliceEnd,
		"focusStart":  startLine,
		"focusEnd":    endLine,
		"content":     content,
		"truncated":   lineTruncated,
		"isImage":     false,
		"isBinary":    false,
		"downloadUrl": downloadURL,
	}
	if isHTML && info.Size() <= maxVisualHTMLBytes {
		previewKind = "html"
		resp["sandboxUrl"] = rawURL + "&sandbox=1"
	}
	resp["previewKind"] = previewKind

	writeJSON(w, http.StatusOK, resp)
}

func isSafeVisualFilename(name string) bool {
	if name == "" || name == "." || name == ".." || strings.HasPrefix(name, ".") {
		return false
	}
	if strings.ContainsAny(name, `/\`) {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		ok := (c >= 'a' && c <= 'z') ||
			(c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') ||
			c == '.' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

func resolveWithinRoot(candidate, root string) (string, error) {
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	rootEval, err := filepath.EvalSymlinks(rootAbs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", os.ErrNotExist
		}
		return "", err
	}
	candAbs, err := filepath.Abs(candidate)
	if err != nil {
		return "", err
	}
	candEval, err := filepath.EvalSymlinks(candAbs)
	if err != nil {
		return "", err
	}
	if !isPathWithin(candEval, rootEval) {
		return "", os.ErrPermission
	}
	return candEval, nil
}

// findRelativePathInRoots resolves a bare filename or partial relative path
// (e.g. "LeadRoster.tsx" or "components/LeadRoster.tsx") inside the topic's own
// project/worktree roots when direct root-relative lookup does not exist.
func findRelativePathInRoots(cleanPath string, roots []string) (resolved, matchedRoot string, err error) {
	if cleanPath == "" || filepath.IsAbs(cleanPath) {
		return "", "", os.ErrNotExist
	}
	want := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(cleanPath)), "./")
	if want == "" || want == "." || want == ".." || strings.HasPrefix(want, "../") {
		return "", "", os.ErrNotExist
	}
	wantLower := strings.ToLower(want)
	wantHasHiddenSeg := false
	for _, seg := range strings.Split(want, "/") {
		if strings.HasPrefix(seg, ".") && seg != "." && seg != ".." {
			wantHasHiddenSeg = true
			break
		}
	}

	for _, root := range roots {
		visited := 0
		var (
			bestPath      string
			bestRel       string
			bestDepth     int
			bestExactCase bool
		)
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if p == root {
				return nil
			}
			visited++
			if visited > maxResolveFallbackVisited {
				return fs.SkipAll
			}
			name := d.Name()
			if alwaysIgnoredTreeEntries[name] || ignoredTreeEntries[name] {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if d.IsDir() && strings.HasPrefix(name, ".") && !wantHasHiddenSeg {
				return filepath.SkipDir
			}
			rel, rErr := filepath.Rel(root, p)
			if rErr != nil {
				return nil
			}
			relSlash := filepath.ToSlash(rel)
			exactCase := relSlash == want || strings.HasSuffix(relSlash, "/"+want)
			if !exactCase {
				relLower := strings.ToLower(relSlash)
				if relLower != wantLower && !strings.HasSuffix(relLower, "/"+wantLower) {
					return nil
				}
			}
			cand, cErr := filepath.EvalSymlinks(p)
			if cErr != nil {
				return nil
			}
			depth := strings.Count(relSlash, "/")
			if bestPath == "" ||
				(exactCase && !bestExactCase) ||
				(exactCase == bestExactCase && (depth < bestDepth || (depth == bestDepth && relSlash < bestRel))) {
				bestPath = cand
				bestRel = relSlash
				bestDepth = depth
				bestExactCase = exactCase
			}
			return nil
		})
		if bestPath != "" {
			return bestPath, matchRootForPath(bestPath, []string{root}), nil
		}
	}
	return "", "", os.ErrNotExist
}

func isPathWithin(target, root string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func normalizeFileURIPath(host, uPath string) string {
	// Handle file://server/share/file.txt (Windows UNC) while ignoring file://localhost/...
	if host != "" && !strings.EqualFold(host, "localhost") {
		return "//" + host + uPath
	}
	// Handle file:///C:/Users/... -> C:/Users/...
	if len(uPath) >= 3 && uPath[0] == '/' &&
		((uPath[1] >= 'A' && uPath[1] <= 'Z') || (uPath[1] >= 'a' && uPath[1] <= 'z')) &&
		uPath[2] == ':' {
		return uPath[1:]
	}
	return uPath
}

func parseFileRefSpec(raw string) (cleanPath string, startLine, endLine int) {
	s := strings.TrimSpace(raw)
	if len(s) >= 7 && strings.EqualFold(s[:7], "file://") {
		if u, err := url.Parse(s); err == nil {
			if u.Fragment != "" {
				startLine, endLine = parseLineFragment(u.Fragment)
			}
			if u.Path != "" {
				s = normalizeFileURIPath(u.Host, u.Path)
			} else {
				s = s[7:]
			}
		} else {
			s = s[7:]
		}
	}

	if idx := strings.IndexByte(s, '#'); idx >= 0 {
		frag := s[idx+1:]
		if fs, fe := parseLineFragment(frag); fs > 0 {
			startLine, endLine = fs, fe
		}
		s = s[:idx]
	}

	// Parse trailing :line, :Lline, :start-end, :Lstart-Lend, or :line:col (without breaking Windows drive letters like C:\foo).
	if idx := strings.LastIndexByte(s, ':'); idx > 1 {
		tail := s[idx+1:]
		if fs, fe, hasPrefix, ok := parseColonLineSpec(tail); ok {
			startLine, endLine = fs, fe
			s = s[:idx]
			// Handle path:line:col or path:Lline:col by checking if another :line remains
			if !hasPrefix && fe == 0 {
				if idx2 := strings.LastIndexByte(s, ':'); idx2 > 1 {
					if fs2, fe2, _, ok2 := parseColonLineSpec(s[idx2+1:]); ok2 {
						startLine, endLine = fs2, fe2
						s = s[:idx2]
					}
				}
			}
		}
	}

	// Expand ~/ or ~\ to the user's home directory.
	if s == "~" || strings.HasPrefix(s, "~/") || strings.HasPrefix(s, `~\`) {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			rest := strings.TrimLeft(s[1:], `/\`)
			if rest == "" {
				s = home
			} else {
				s = filepath.Join(home, filepath.FromSlash(strings.ReplaceAll(rest, `\`, "/")))
			}
		}
	}

	// Normalize Windows-style backslashes in relative paths when running on POSIX.
	if !strings.HasPrefix(s, `\\`) && !(len(s) >= 2 && ((s[0] >= 'A' && s[0] <= 'Z') || (s[0] >= 'a' && s[0] <= 'z')) && s[1] == ':') {
		s = strings.ReplaceAll(s, `\`, "/")
	}

	return filepath.Clean(s), startLine, endLine
}

func parseLineToken(tok string) (line int, hasLPrefix bool, ok bool) {
	tok = strings.TrimSpace(tok)
	if tok == "" {
		return 0, false, false
	}
	if tok[0] == 'L' || tok[0] == 'l' {
		hasLPrefix = true
		tok = tok[1:]
	}
	if tok == "" {
		return 0, hasLPrefix, false
	}
	// Accept optional column suffix such as L457C12 or L457:12.
	if sep := strings.IndexAny(tok, "Cc:"); sep >= 0 {
		colPart := tok[sep+1:]
		if col, err := strconv.Atoi(colPart); err != nil || col <= 0 {
			return 0, hasLPrefix, false
		}
		tok = tok[:sep]
	}
	n, err := strconv.Atoi(tok)
	if err != nil || n <= 0 {
		return 0, hasLPrefix, false
	}
	return n, hasLPrefix, true
}

func parseLineFragment(frag string) (int, int) {
	frag = strings.TrimSpace(frag)
	if frag == "" {
		return 0, 0
	}
	if strings.Contains(frag, "-") {
		parts := strings.SplitN(frag, "-", 2)
		s, _, ok1 := parseLineToken(parts[0])
		e, _, ok2 := parseLineToken(parts[1])
		if ok1 && ok2 && e >= s {
			return s, e
		}
		return 0, 0
	}
	if s, _, ok := parseLineToken(frag); ok {
		return s, 0
	}
	return 0, 0
}

func parseColonLineSpec(tail string) (start, end int, hasLPrefix, ok bool) {
	tail = strings.TrimSpace(tail)
	if tail == "" {
		return 0, 0, false, false
	}
	if strings.Contains(tail, "-") {
		parts := strings.SplitN(tail, "-", 2)
		s, p1, ok1 := parseLineToken(parts[0])
		e, p2, ok2 := parseLineToken(parts[1])
		if ok1 && ok2 && e >= s {
			return s, e, p1 || p2, true
		}
		return 0, 0, false, false
	}
	n, p, good := parseLineToken(tail)
	if good {
		return n, 0, p, true
	}
	return 0, 0, false, false
}

func parsePositiveInt(raw string, fallback int) int {
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || n <= 0 {
		return fallback
	}
	return n
}

func detectLanguage(path string) string {
	base := strings.ToLower(filepath.Base(path))
	switch base {
	case "makefile", "gnumakefile":
		return "makefile"
	case "dockerfile":
		return "dockerfile"
	}
	if lang, ok := extToLang[strings.ToLower(filepath.Ext(base))]; ok {
		return lang
	}
	return "text"
}
