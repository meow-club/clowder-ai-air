package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxWorkHTMLBytes  = 2 * 1024 * 1024  // 2 MB
	maxWorkFileBytes  = 32 * 1024 * 1024 // 32 MB for images & documents
	maxWorkMediaBytes = 64 * 1024 * 1024 // 64 MB for audio & video
)

var workAudioVideoMIMEs = map[string]string{
	".mp3":  "audio/mpeg",
	".wav":  "audio/wav",
	".m4a":  "audio/mp4",
	".ogg":  "audio/ogg",
	".flac": "audio/flac",
	".aac":  "audio/aac",
	".mp4":  "video/mp4",
	".webm": "video/webm",
	".mov":  "video/quicktime",
}

func workMediaType(value string) string {
	typ, _, _ := mime.ParseMediaType(value)
	return typ
}

func classifyWorkFile(fileName string, head []byte) (store.WorkKind, string, int64) {
	ext := strings.ToLower(filepath.Ext(fileName))
	if ext == ".html" || ext == ".htm" {
		return store.WorkKindHTML, "text/html; charset=utf-8", maxWorkHTMLBytes
	}
	if m, ok := safeMediaMIMEs[ext]; ok {
		return store.WorkKindImage, m, maxWorkFileBytes
	}
	if m, ok := workAudioVideoMIMEs[ext]; ok {
		return store.WorkKindMedia, m, maxWorkMediaBytes
	}
	if ext == ".md" || ext == ".markdown" {
		return store.WorkKindDoc, "text/markdown; charset=utf-8", maxWorkFileBytes
	}
	if ext == ".pdf" {
		return store.WorkKindDoc, "application/pdf", maxWorkFileBytes
	}
	if ext == ".txt" || ext == ".log" {
		return store.WorkKindDoc, "text/plain; charset=utf-8", maxWorkFileBytes
	}
	if ext == ".json" {
		return store.WorkKindDoc, "application/json; charset=utf-8", maxWorkFileBytes
	}
	if ext == ".csv" {
		return store.WorkKindDoc, "text/csv; charset=utf-8", maxWorkFileBytes
	}
	if _, ok := extToLang[ext]; ok {
		return store.WorkKindDoc, "text/plain; charset=utf-8", maxWorkFileBytes
	}

	detected := http.DetectContentType(head)
	if workMediaType(detected) == "text/html" {
		return store.WorkKindHTML, detected, maxWorkHTMLBytes
	}
	if strings.HasPrefix(detected, "image/") {
		return store.WorkKindImage, detected, maxWorkFileBytes
	}
	if strings.HasPrefix(detected, "audio/") || strings.HasPrefix(detected, "video/") {
		return store.WorkKindMedia, detected, maxWorkMediaBytes
	}
	if ext != "" {
		if byExt := mime.TypeByExtension(ext); byExt != "" {
			if workMediaType(byExt) == "text/html" {
				return store.WorkKindHTML, byExt, maxWorkHTMLBytes
			}
			return store.WorkKindDoc, byExt, maxWorkFileBytes
		}
	}
	return store.WorkKindDoc, detected, maxWorkFileBytes
}

func sanitizeWorkFileName(name string) string {
	base := filepath.Base(strings.TrimSpace(name))
	base = strings.ReplaceAll(base, "\x00", "")
	base = strings.ReplaceAll(base, "/", "_")
	base = strings.ReplaceAll(base, "\\", "_")
	if base == "" || base == "." || base == ".." {
		return "work.bin"
	}
	if len(base) > 160 {
		ext := filepath.Ext(base)
		stem := strings.TrimSuffix(base, ext)
		if len(stem) > 140 {
			stem = stem[:140]
		}
		base = stem + ext
	}
	return base
}

const excerptBytes = 4096

func isTextExcerptCandidate(fileName, mimeType string) (ok, isMarkdown bool) {
	ext, media := strings.ToLower(filepath.Ext(fileName)), workMediaType(mimeType)
	switch ext {
	case ".html", ".htm", ".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx", ".zip", ".gz", ".rar", ".7z", ".tar", ".bin", ".rtf", ".odt", ".ods", ".odp":
		return false, false
	}
	if safeMediaMIMEs[ext] != "" || workAudioVideoMIMEs[ext] != "" || media == "text/html" || (media != "" && media != "application/octet-stream" && media != "application/json" && !strings.HasPrefix(media, "text/")) {
		return false, false
	}
	switch ext {
	case ".md", ".markdown":
		return true, true
	case ".txt", ".log", ".csv", ".json":
		ok = true
	}
	_, code := extToLang[ext]
	return ok || code || strings.HasPrefix(media, "text/") || media == "application/json", media == "text/markdown"
}

var (
	excerptPrefix = regexp.MustCompile(`^(?:(?:#{1,6}|[-*+]|\d+[.)]|\[[ xX]\])\s+|>\s*)+`)
	excerptLink   = regexp.MustCompile(`!?\[([^]]*)\]\([^)]*\)`)
	excerptCode   = regexp.MustCompile("`([^`]+)`")
	excerptMarkup = regexp.MustCompile("\\*\\*([^*]+)\\*\\*|__([^_]+)__|~~([^~]+)~~|\\*([^*]+)\\*")
)

func cleanExcerptLine(line string) string {
	line = excerptPrefix.ReplaceAllString(line, "")
	if strings.Trim(line, "|-: \t") == "" || strings.Trim(line, "* \t") == "" || strings.Trim(line, "_ \t") == "" {
		return ""
	}
	line = excerptLink.ReplaceAllString(line, "$1")
	line = excerptCode.ReplaceAllString(line, "$1")
	line = excerptMarkup.ReplaceAllString(line, "$1$2$3$4")
	if strings.Contains(line, "|") {
		cells := strings.Split(line, "|")
		nonempty := cells[:0]
		for _, cell := range cells {
			if cell = strings.TrimSpace(cell); cell != "" {
				nonempty = append(nonempty, cell)
			}
		}
		line = strings.Join(nonempty, " · ")
	}
	return strings.Join(strings.Fields(line), " ")
}

func extractDocExcerpt(data []byte, truncated, isMarkdown bool) string {
	if truncated {
		// Only a valid but incomplete final rune can be caused by the read limit.
		for i := len(data) - 1; i >= 0 && len(data)-i < utf8.UTFMax; i-- {
			if utf8.RuneStart(data[i]) {
				if !utf8.FullRune(data[i:]) {
					data = data[:i]
				}
				break
			}
		}
	}
	if len(data) == 0 || bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data) {
		return ""
	}
	raw := strings.TrimPrefix(string(data), "\uFEFF")
	lines := strings.Split(strings.ReplaceAll(strings.ReplaceAll(raw, "\r\n", "\n"), "\r", "\n"), "\n")
	if isMarkdown && strings.TrimSpace(lines[0]) == "---" {
		lines = lines[1:]
		for i, line := range lines {
			if t := strings.TrimSpace(line); t == "---" || t == "..." {
				lines = lines[i+1:]
				break
			}
		}
	}
	var body, code []string
	var fence string
	for _, line := range lines {
		t := strings.TrimSpace(line)
		if t == "" {
			continue
		}
		if isMarkdown {
			if fence != "" {
				if strings.HasPrefix(t, fence) && strings.Trim(t, fence[:1]) == "" {
					fence = ""
				} else if len(code) < 4 {
					code = append(code, t)
				}
				continue
			}
			if strings.HasPrefix(t, "```") || strings.HasPrefix(t, "~~~") {
				fence = t[:len(t)-len(strings.TrimLeft(t, t[:1]))]
				continue
			}
			t = cleanExcerptLine(t)
		}
		if t != "" {
			body = append(body, t)
		}
		if len(body) == 4 {
			break
		}
	}
	if len(body) == 0 {
		body = code
	}
	joined := strings.Join(body, "\n")
	runes := []rune(joined)
	if len(runes) > 220 {
		return strings.TrimSpace(string(runes[:220])) + "…"
	}
	return joined
}

func (s *Server) decorateWork(w *store.Work) {
	decorateWorkURLs(w)
	v := w.Latest
	if w.Kind != store.WorkKindDoc || v == nil || v.Excerpt != "" || v.StorageRelPath == "" {
		return
	}
	ok, md := isTextExcerptCandidate(v.FileName, v.MimeType)
	if !ok {
		return
	}
	root, err := s.engineWorksRoot()
	if err != nil {
		return
	}
	path, err := resolveWithinRoot(filepath.Join(root, filepath.FromSlash(v.StorageRelPath)), root)
	if err != nil {
		return
	}
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, excerptBytes+1))
	if err != nil {
		return
	}
	v.Excerpt = extractDocExcerpt(data[:min(len(data), excerptBytes)], len(data) > excerptBytes, md)
	for i := range w.Versions {
		if w.Versions[i].Version == v.Version {
			w.Versions[i].Excerpt = v.Excerpt
		}
	}
}

func decorateWorkURLs(w *store.Work) {
	if w == nil {
		return
	}
	if w.Latest != nil {
		w.Latest.RawURL = fmt.Sprintf("/api/v1/works/%s/versions/%d/raw", url.PathEscape(w.ID), w.Latest.Version)
	}
	for i := range w.Versions {
		w.Versions[i].RawURL = fmt.Sprintf("/api/v1/works/%s/versions/%d/raw", url.PathEscape(w.ID), w.Versions[i].Version)
	}
}

func (s *Server) handleListWorks(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit := 0
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 {
			limit = n
		}
	}
	filter := store.ListWorksFilter{
		TopicID: strings.TrimSpace(q.Get("topicId")),
		Kind:    store.WorkKind(strings.TrimSpace(q.Get("kind"))),
		Query:   strings.TrimSpace(q.Get("q")),
		Limit:   limit,
	}
	list, err := s.store.ListWorks(r.Context(), filter)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	for i := range list {
		s.decorateWork(&list[i])
	}
	writeJSON(w, http.StatusOK, map[string]any{"works": list})
}

func (s *Server) handleGetWork(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	work, err := s.store.GetWork(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	s.decorateWork(&work)
	writeJSON(w, http.StatusOK, work)
}

func (s *Server) handlePublishWork(w http.ResponseWriter, r *http.Request) {
	if s.engine == nil {
		writeErr(w, http.StatusServiceUnavailable, errors.New("work storage unavailable"))
		return
	}
	worksRoot, err := s.engine.WorksRootDir()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, err)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxWorkMediaBytes+512*1024)
	if err := r.ParseMultipartForm(4 << 20); err != nil {
		writeErr(w, http.StatusBadRequest, fmt.Errorf("invalid multipart upload: %w", err))
		return
	}
	if r.MultipartForm != nil {
		defer func() { _ = r.MultipartForm.RemoveAll() }()
	}

	file, header, err := r.FormFile("file")
	if err != nil {
		writeErr(w, http.StatusBadRequest, errors.New("missing multipart field 'file'"))
		return
	}
	defer file.Close()

	silent := strings.TrimSpace(r.FormValue("silent"))
	result, status, err := s.publishWork(r.Context(), workPublishInput{
		Root: worksRoot, File: file, FileName: header.Filename, TopicID: r.FormValue("topicId"), AgentID: r.FormValue("agentId"),
		Slug: r.FormValue("slug"), Title: r.FormValue("title"), Note: r.FormValue("note"), SourcePath: r.FormValue("sourcePath"),
		Silent: silent == "1" || strings.EqualFold(silent, "true"),
	})
	if err != nil {
		writeErr(w, status, err)
		return
	}
	writeJSON(w, http.StatusCreated, result)
}

type workPublishInput struct {
	Root, FileName, TopicID, AgentID, Slug, Title, Note, SourcePath string
	File                                                            io.Reader
	Silent                                                          bool
	AllowMissingTopic                                               bool
}

type workPublication struct {
	Work      store.Work        `json:"work"`
	Version   store.WorkVersion `json:"version"`
	MessageID string            `json:"messageId,omitempty"`
}

func (s *Server) publishWork(ctx context.Context, in workPublishInput) (workPublication, int, error) {
	worksRoot, file := in.Root, in.File
	fileName := sanitizeWorkFileName(in.FileName)
	rawHead := make([]byte, excerptBytes)
	nHead, readErr := io.ReadFull(file, rawHead)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return workPublication{}, http.StatusBadRequest, fmt.Errorf("read uploaded file: %w", readErr)
	}
	head := rawHead[:nHead]
	if len(head) == 0 {
		return workPublication{}, http.StatusBadRequest, errors.New("uploaded file is empty")
	}

	kind, mimeType, maxBytes := classifyWorkFile(fileName, head)

	topicID := strings.TrimSpace(in.TopicID)
	topicTitle := ""
	projectName := ""
	if topicID != "" {
		topic, tErr := s.store.GetTopic(ctx, topicID)
		if in.AllowMissingTopic && errors.Is(tErr, store.ErrNotFound) {
			topicID = ""
		} else if tErr != nil {
			if errors.Is(tErr, store.ErrNotFound) {
				return workPublication{}, http.StatusNotFound, fmt.Errorf("topic %q not found", topicID)
			}
			return workPublication{}, http.StatusInternalServerError, tErr
		}
		topicTitle = topic.Title
		if len(topic.Projects) > 0 {
			projectName = topic.Projects[0].Name
		}
	}

	agentID := strings.TrimSpace(in.AgentID)
	agentName := ""
	if agentID != "" {
		if ag, aErr := s.store.GetResolvedAgent(ctx, agentID); aErr == nil {
			agentName = ag.DisplayName
			if agentName == "" {
				agentName = ag.Name
			}
		} else {
			agentName = agentID
		}
	}

	rawSlug := strings.TrimSpace(in.Slug)
	stem := strings.TrimSuffix(fileName, filepath.Ext(fileName))
	fallbackSeed := stem
	if topicID != "" {
		prefix := topicID
		if len(prefix) > 8 {
			prefix = prefix[:8]
		}
		fallbackSeed = prefix + "-" + stem
	}
	slug := store.NormalizeWorkSlug(rawSlug, fallbackSeed)

	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = stem
		if title == "" {
			title = fileName
		}
	}
	note := strings.TrimSpace(in.Note)
	sourcePath := strings.TrimSpace(in.SourcePath)
	silent := in.Silent

	// Stage to a temporary file first to validate size before opening the SQLite write transaction.
	if err := os.MkdirAll(worksRoot, 0o700); err != nil {
		return workPublication{}, http.StatusInternalServerError, err
	}
	tmpFile, err := os.CreateTemp(worksRoot, ".upload-*")
	if err != nil {
		return workPublication{}, http.StatusInternalServerError, err
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	writtenHead, err := tmpFile.Write(head)
	if err != nil {
		_ = tmpFile.Close()
		return workPublication{}, http.StatusInternalServerError, err
	}
	limited := io.LimitReader(file, maxBytes-int64(writtenHead)+1)
	writtenTail, err := io.Copy(tmpFile, limited)
	if err != nil {
		_ = tmpFile.Close()
		return workPublication{}, http.StatusInternalServerError, err
	}
	if err := tmpFile.Close(); err != nil {
		return workPublication{}, http.StatusInternalServerError, err
	}
	totalSize := int64(writtenHead) + writtenTail
	if totalSize > maxBytes {
		return workPublication{}, http.StatusRequestEntityTooLarge, fmt.Errorf("file exceeds limit of %d MB for kind %s", maxBytes/(1024*1024), kind)
	}

	excerpt := ""
	if ok, md := isTextExcerptCandidate(fileName, mimeType); kind == store.WorkKindDoc && ok {
		excerpt = extractDocExcerpt(head, writtenTail > 0, md)
	}

	work, ver, err := s.store.PublishWork(ctx, store.PublishWorkParams{
		Slug:        slug,
		Title:       title,
		Kind:        kind,
		TopicID:     topicID,
		TopicTitle:  topicTitle,
		ProjectName: projectName,
		AgentID:     agentID,
		AgentName:   agentName,
		FileName:    fileName,
		MimeType:    mimeType,
		Note:        note,
		Excerpt:     excerpt,
		SourcePath:  sourcePath,
	}, func(workID string, version int) (string, int64, error) {
		relDir := filepath.Join(workID, fmt.Sprintf("v%d", version))
		absDir := filepath.Join(worksRoot, relDir)
		if mkErr := os.MkdirAll(absDir, 0o700); mkErr != nil {
			return "", 0, mkErr
		}
		relPath := filepath.Join(relDir, fileName)
		absTarget := filepath.Join(worksRoot, relPath)
		if mvErr := os.Rename(tmpPath, absTarget); mvErr != nil {
			return "", 0, mvErr
		}
		cleanupTmp = false
		return filepath.ToSlash(relPath), totalSize, nil
	})
	if err != nil {
		return workPublication{}, http.StatusInternalServerError, err
	}

	// Anchor the work card directly onto the agent's active reply message (merging same-turn
	// v1→v2 iterations in place); fall back to a standalone system card when published outside a turn.
	if topicID != "" && !silent {
		cardRef := store.NewWorkCardRef(work, ver)
		attached := false
		activeMsgID, activeCh, turnActive := s.engine.ActiveTurnInfo(topicID, agentID)
		if activeMsgID != "" {
			if updatedMsg, uErr := s.store.UpsertMessageWorkRef(ctx, activeMsgID, cardRef); uErr == nil {
				attached = true
				_ = s.store.SetWorkVersionMessageID(ctx, ver.ID, updatedMsg.ID)
				ver.MessageID = updatedMsg.ID
				if work.Latest != nil {
					work.Latest.MessageID = updatedMsg.ID
				}
				s.engine.Broker().Publish(topicID, engine.SSEEvent{
					Type: "message_works_updated",
					Data: map[string]any{
						"messageId": updatedMsg.ID,
						"workRefs":  updatedMsg.WorkRefs,
					},
				})
			}
		}
		// Never inject a bare standalone public system card from an active quiet DM turn.
		if !attached && !(turnActive && activeCh == store.ChannelDM) {
			msg, mErr := s.store.CreateMessage(ctx, store.Message{
				TopicID:    topicID,
				Channel:    store.ChannelPublic,
				SenderType: store.SenderSystem,
				SenderName: agentName,
				AgentID:    agentID,
				WorkRef:    &cardRef,
				Status:     store.StatusComplete,
			})
			if mErr == nil {
				_ = s.store.SetWorkVersionMessageID(ctx, ver.ID, msg.ID)
				ver.MessageID = msg.ID
				if work.Latest != nil {
					work.Latest.MessageID = msg.ID
				}
				s.engine.Broker().Publish(topicID, engine.SSEEvent{
					Type: "message_created",
					Data: msg,
				})
				if freshTopic, tErr := s.store.GetTopic(ctx, topicID); tErr == nil {
					ev := engine.SSEEvent{Type: "topic_updated", Data: freshTopic}
					s.engine.Broker().Publish(topicID, ev)
					s.engine.Broker().Publish(engine.GlobalTopicKey, ev)
				}
			}
		}
	}

	fullWork, gErr := s.store.GetWork(ctx, work.ID)
	if gErr == nil {
		work = fullWork
	}
	s.decorateWork(&work)

	s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "work_published",
		Data: work,
	})

	return workPublication{work, ver, ver.MessageID}, http.StatusCreated, nil
}

func (s *Server) handleUpdateWork(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	var req struct {
		Title string `json:"title"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	updated, err := s.store.UpdateWorkTitle(r.Context(), id, req.Title)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	s.decorateWork(&updated)
	if s.engine != nil {
		s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
			Type: "work_updated",
			Data: updated,
		})
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteWork(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.PathValue("id"))
	deleted, err := s.deleteWork(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeErr(w, http.StatusNotFound, err)
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": deleted.ID})
}

func (s *Server) deleteWork(ctx context.Context, id string) (store.Work, error) {
	deleted, err := s.store.DeleteWork(ctx, id)
	if err != nil {
		return store.Work{}, err
	}
	if s.engine != nil {
		if worksRoot, err := s.engine.WorksRootDir(); err == nil {
			targetDir := filepath.Join(worksRoot, deleted.ID)
			if resolved, rErr := resolveWithinRoot(targetDir, worksRoot); rErr == nil {
				_ = os.RemoveAll(resolved)
			}
		}
		s.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
			Type: "work_deleted",
			Data: map[string]string{
				"id":      deleted.ID,
				"slug":    deleted.Slug,
				"topicId": deleted.TopicID,
			},
		})
	}
	return deleted, nil
}

func (s *Server) handleGetWorkVersionRaw(w http.ResponseWriter, r *http.Request) {
	worksRoot, err := s.engineWorksRoot()
	if err != nil {
		writeErr(w, http.StatusServiceUnavailable, err)
		return
	}
	work, ver, resolved, status, err := s.resolveWorkVersionSnapshot(r, worksRoot)
	if err != nil {
		writeErr(w, status, err)
		return
	}

	f, err := os.Open(resolved)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeErr(w, http.StatusNotFound, errors.New("snapshot file missing"))
			return
		}
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil || info.IsDir() {
		writeErr(w, http.StatusNotFound, errors.New("snapshot file unavailable"))
		return
	}

	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	if ver.MimeType != "" {
		w.Header().Set("Content-Type", ver.MimeType)
	}

	download := r.URL.Query().Get("download") == "1"
	if download {
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": ver.FileName}))
	} else {
		ext := strings.ToLower(filepath.Ext(ver.FileName))
		if work.Kind == store.WorkKindHTML || workMediaType(ver.MimeType) == "text/html" || ext == ".html" || ext == ".htm" {
			w.Header().Set("Content-Security-Policy", visualHTMLCSP)
		} else if ext == ".svg" || ver.MimeType == "image/svg+xml" {
			w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
		}
	}

	http.ServeContent(w, r, ver.FileName, info.ModTime(), f)
}

func (s *Server) engineWorksRoot() (string, error) {
	if s.engine == nil {
		return "", errors.New("work storage unavailable")
	}
	worksRoot, err := s.engine.WorksRootDir()
	if err != nil {
		return "", err
	}
	return worksRoot, nil
}

func (s *Server) resolveWorkVersion(r *http.Request) (store.Work, store.WorkVersion, int, error) {
	id := strings.TrimSpace(r.PathValue("id"))
	verNum, err := strconv.Atoi(strings.TrimSpace(r.PathValue("ver")))
	if err != nil || verNum <= 0 {
		return store.Work{}, store.WorkVersion{}, http.StatusBadRequest, errors.New("invalid version number")
	}
	work, err := s.store.GetWork(r.Context(), id)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return store.Work{}, store.WorkVersion{}, http.StatusNotFound, err
		}
		return store.Work{}, store.WorkVersion{}, http.StatusInternalServerError, err
	}
	ver, err := s.store.GetWorkVersion(r.Context(), work.ID, verNum)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return store.Work{}, store.WorkVersion{}, http.StatusNotFound, err
		}
		return store.Work{}, store.WorkVersion{}, http.StatusInternalServerError, err
	}
	return work, ver, 0, nil
}

func (s *Server) resolveWorkVersionSnapshot(r *http.Request, worksRoot string) (store.Work, store.WorkVersion, string, int, error) {
	work, ver, status, err := s.resolveWorkVersion(r)
	if err != nil {
		return store.Work{}, store.WorkVersion{}, "", status, err
	}
	target := filepath.Join(worksRoot, filepath.FromSlash(ver.StorageRelPath))
	resolved, err := resolveWithinRoot(target, worksRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return store.Work{}, store.WorkVersion{}, "", http.StatusNotFound, errors.New("snapshot file missing")
		}
		return store.Work{}, store.WorkVersion{}, "", http.StatusForbidden, errors.New("invalid work snapshot path")
	}
	return work, ver, resolved, 0, nil
}
