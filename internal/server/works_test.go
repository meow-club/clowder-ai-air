package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func uploadMultipartWork(t *testing.T, tsURL string, fields map[string]string, fileName string, content []byte) *http.Response {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatal(err)
		}
	}
	part, err := mw.CreateFormFile("file", fileName)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(content); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPost, tsURL+"/api/v1/works", &body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func assertWorksHTMLCSP(t *testing.T, csp string) {
	t.Helper()
	directives := map[string]string{}
	for _, part := range strings.Split(csp, ";") {
		fields := strings.Fields(part)
		if len(fields) == 0 {
			continue
		}
		directives[fields[0]] = strings.Join(fields[1:], " ")
	}
	if got := directives["sandbox"]; got != "allow-scripts allow-downloads" {
		t.Fatalf("expected sandbox allow-scripts allow-downloads only, got %q in %q", got, csp)
	}
	if got := directives["default-src"]; got != "'none'" {
		t.Fatalf("expected default-src 'none', got %q in %q", got, csp)
	}
	if got := directives["connect-src"]; got != "'none'" {
		t.Fatalf("expected connect-src 'none', got %q in %q", got, csp)
	}
}

func TestWorksPublishVersionRawAndDelete(t *testing.T) {
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	_, err = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "Codex", DisplayName: "大橘", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	proj, err := st.EnsureProject(ctx, "clowder-ai", tmp)
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "作品测试话题"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", dbPath)

	// 1. Publish v1 HTML work
	resp1 := uploadMultipartWork(t, ts.URL, map[string]string{
		"slug":    "perf-board",
		"title":   "性能看板",
		"note":    "初版",
		"topicId": topic.ID,
		"agentId": "codex",
	}, "board.html", []byte("<!doctype html><h1>v1 board</h1>"))
	defer resp1.Body.Close()
	if resp1.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp1.Body)
		t.Fatalf("publish v1 status=%d body=%s", resp1.StatusCode, string(b))
	}
	var pub1 struct {
		Work      store.Work        `json:"work"`
		Version   store.WorkVersion `json:"version"`
		MessageID string            `json:"messageId"`
	}
	if err := json.NewDecoder(resp1.Body).Decode(&pub1); err != nil {
		t.Fatal(err)
	}
	if pub1.Work.LatestVersion != 1 || pub1.Work.Kind != store.WorkKindHTML || pub1.MessageID == "" {
		t.Fatalf("unexpected v1 payload: %+v", pub1)
	}

	// Verify inline work card message was created on the topic
	msgs, err := st.ListMessages(ctx, topic.ID, 0)
	if err != nil || len(msgs) != 1 || len(msgs[0].WorkRefs) != 1 || msgs[0].WorkRefs[0].WorkID != pub1.Work.ID {
		t.Fatalf("expected inline work card message, got %+v err=%v", msgs, err)
	}

	// 2. Publish v2 reusing the same slug
	resp2 := uploadMultipartWork(t, ts.URL, map[string]string{
		"slug":    "perf-board",
		"title":   "性能看板终稿",
		"note":    "补充 P95",
		"topicId": topic.ID,
		"agentId": "codex",
	}, "board-v2.html", []byte("<!doctype html><h1>v2 board</h1>"))
	defer resp2.Body.Close()
	if resp2.StatusCode != http.StatusCreated {
		t.Fatalf("publish v2 status=%d", resp2.StatusCode)
	}
	var pub2 struct {
		Work    store.Work        `json:"work"`
		Version store.WorkVersion `json:"version"`
	}
	if err := json.NewDecoder(resp2.Body).Decode(&pub2); err != nil {
		t.Fatal(err)
	}
	if pub2.Work.ID != pub1.Work.ID || pub2.Work.LatestVersion != 2 || len(pub2.Work.Versions) != 2 {
		t.Fatalf("unexpected v2 payload: %+v", pub2)
	}

	// 3. Raw serving serves both v1 and v2 snapshots with CSP sandbox header
	rawV1, err := http.Get(ts.URL + pub2.Work.Versions[1].RawURL)
	if err != nil {
		t.Fatal(err)
	}
	defer rawV1.Body.Close()
	b1, _ := io.ReadAll(rawV1.Body)
	if rawV1.StatusCode != http.StatusOK || !strings.Contains(string(b1), "v1 board") {
		t.Fatalf("v1 raw mismatch: status=%d body=%s", rawV1.StatusCode, string(b1))
	}
	assertWorksHTMLCSP(t, rawV1.Header.Get("Content-Security-Policy"))

	// 4. Publish markdown doc and confirm automatic excerpt extraction
	resp3 := uploadMultipartWork(t, ts.URL, map[string]string{
		"topicId": topic.ID,
		"agentId": "codex",
		"silent":  "1",
	}, "report.md", []byte("# 压测结论\n\n整体 P95 稳定在 42ms 以内。\n"))
	defer resp3.Body.Close()
	if resp3.StatusCode != http.StatusCreated {
		t.Fatalf("publish doc status=%d", resp3.StatusCode)
	}
	var pub3 struct {
		Work    store.Work        `json:"work"`
		Version store.WorkVersion `json:"version"`
	}
	if err := json.NewDecoder(resp3.Body).Decode(&pub3); err != nil {
		t.Fatal(err)
	}
	if pub3.Work.Kind != store.WorkKindDoc || !strings.Contains(pub3.Version.Excerpt, "压测结论") {
		t.Fatalf("expected doc kind and excerpt, got %+v", pub3)
	}

	// 5. Delete work removes DB record and snapshot directory
	worksRoot, _ := eng.WorksRootDir()
	workDir := filepath.Join(worksRoot, pub1.Work.ID)
	if _, err := os.Stat(workDir); err != nil {
		t.Fatalf("expected snapshot dir %s to exist: %v", workDir, err)
	}
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/works/"+pub1.Work.ID, nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("delete status=%d", delResp.StatusCode)
	}
	if _, err := os.Stat(workDir); !os.IsNotExist(err) {
		t.Fatalf("expected snapshot dir removed after delete, stat err=%v", err)
	}
}

func TestWorksPublishDuringDMTurnDoesNotPollutePublicTimeline(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	_, err = st.CreateAgent(ctx, store.Agent{ID: "codex", Name: "Codex", DisplayName: "砚砚", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateAgent(ctx, store.Agent{ID: "antigravity", Name: "Antigravity", DisplayName: "斑斑", Adapter: "mock", Available: true})
	if err != nil {
		t.Fatal(err)
	}
	proj, err := st.EnsureProject(ctx, "stream-lm", tmp)
	if err != nil {
		t.Fatal(err)
	}
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "DM 交稿隔离测试"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}

	dmStarted := make(chan struct{})
	dmRelease := make(chan struct{})
	mock := runtime.NewMockRunner()
	mock.Handler = func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventSessionInit, SessionID: "s-dm-work"})
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "publishing inside DM"})
		close(dmStarted)
		select {
		case <-dmRelease:
		case <-ctx.Done():
		}
	}
	reg := runtime.NewDefaultRegistry()
	reg.Register("mock", mock)
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", dbPath)

	if _, err := eng.SendPeerDM(ctx, engine.PeerDMInput{
		TopicID:     topic.ID,
		FromAgentID: "codex",
		ToAgentID:   "antigravity",
		Content:     "please check chart",
	}); err != nil {
		t.Fatalf("SendPeerDM: %v", err)
	}
	select {
	case <-dmStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for DM turn to start")
	}

	resp := uploadMultipartWork(t, ts.URL, map[string]string{
		"slug":    "dm-chart",
		"title":   "DM 产出的图表",
		"topicId": topic.ID,
		"agentId": "antigravity",
	}, "chart.html", []byte("<!doctype html><h1>chart</h1>"))
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("publish during DM status=%d body=%s", resp.StatusCode, string(b))
	}

	close(dmRelease)
	eng.Wait()

	msgs, err := st.ListMessages(ctx, topic.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	attachedToDM := false
	for _, m := range msgs {
		if m.Channel == store.ChannelPublic {
			t.Fatalf("unexpected public timeline message created from DM work publish: %+v", m)
		}
		if m.Channel == store.ChannelDM && m.AgentID == "antigravity" && len(m.WorkRefs) == 1 && m.WorkRefs[0].Slug == "dm-chart" {
			attachedToDM = true
		}
	}
	if !attachedToDM {
		t.Fatalf("expected work card to attach onto active DM reply message, msgs=%+v", msgs)
	}
}

func TestWorksSavePreviewSilently(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	ctx := context.Background()
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "preview"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp := uploadMultipartWork(t, ts.URL, map[string]string{"topicId": topic.ID, "silent": "1", "slug": "saved-example"}, "preview.html", []byte("<b>Example</b>"))
	defer resp.Body.Close()
	var result struct{ Work store.Work }
	if err = json.NewDecoder(resp.Body).Decode(&result); err != nil || resp.StatusCode != http.StatusCreated || result.Work.TopicID != topic.ID || result.Work.Kind != store.WorkKindHTML {
		t.Fatalf("publish: %d %+v %v", resp.StatusCode, result, err)
	}
	messages, err := st.ListMessages(ctx, topic.ID, 0)
	if err != nil || len(messages) != 0 {
		t.Fatalf("unexpected timeline: %v %v", messages, err)
	}
}

func TestDocExcerpt(t *testing.T) {
	t.Parallel()
	for _, char := range []string{"猫", "🐈"} {
		for cut := 0; cut < len(char); cut++ {
			data := []byte("# 标题\n" + strings.Repeat(" ", 4096-cut-len("# 标题\n")) + char)[:4096]
			if got := extractDocExcerpt(data, true, true); got != "标题" {
				t.Errorf("%s cut %d: %q", char, cut, got)
			}
		}
	}
	for _, tc := range []struct {
		raw, want string
		md        bool
	}{
		{"**包含 `code` 的粗体**", "包含 code 的粗体", true},
		{strings.Repeat("猫", 219) + "\n尾", strings.Repeat("猫", 219) + "…", true},
		{"a\x00b", "", true}, {"a\xffb", "", true}, {"a\xe4", "", true},
		{"\ufeff---\r\na: b\r\n...\r\n# 标题\r> - [x] **完成** [链接](u) ![图](p)", "标题\n完成 链接 图", true},
		{"---\n1) __正文__ ~~旧~~ *斜体* `x`", "正文 旧 斜体 x", true},
		{"~~~js\ncode\n~~~\n正文", "正文", true}, {"```go\na := b * c\n```", "a := b * c", true},
		{"| 名字 | 数量 |\n|:---|---:|\n| 猫 | 3 |", "名字 · 数量\n猫 · 3", true},
		{"# **标题**\r\n\n- 文本", "# **标题**\n- 文本", false},
	} {
		if got := extractDocExcerpt([]byte(tc.raw), false, tc.md); got != tc.want {
			t.Errorf("%q: %q", tc.raw, got)
		}
	}
}

func TestWorksLegacyExcerpt(t *testing.T) {
	db := filepath.Join(t.TempDir(), "clowder.db")
	st, err := store.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", db)
	root, err := eng.WorksRootDir()
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	for _, name := range []string{"legacy.md", "missing.md", "binary.docx", "binary.pdf"} {
		w, _, err := st.PublishWork(ctx, store.PublishWorkParams{Slug: name, FileName: name, MimeType: "text/plain", Kind: store.WorkKindDoc}, func(id string, v int) (string, int64, error) {
			dir := filepath.Join(root, id, "v1")
			if err := os.MkdirAll(dir, 0700); err != nil {
				return "", 0, err
			}
			data := []byte("# 标题\n正文")
			var err error
			if name != "missing.md" {
				err = os.WriteFile(filepath.Join(dir, name), data, 0600)
			}
			return id + "/v1/" + name, int64(len(data)), err
		})
		if err != nil {
			t.Fatal(err)
		}
		if name != "legacy.md" {
			continue
		}
		for _, method := range []string{"GET", "PATCH"} {
			req, err := http.NewRequest(method, ts.URL+"/api/v1/works/"+w.ID, strings.NewReader(`{"title":"新标题"}`))
			if err != nil {
				t.Fatal(err)
			}
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			var got store.Work
			if err := json.NewDecoder(res.Body).Decode(&got); err != nil || got.Latest == nil || got.Latest.Excerpt != "标题\n正文" || len(got.Versions) != 1 || got.Versions[0].Excerpt != got.Latest.Excerpt {
				t.Fatalf("%s %d %+v %v", method, res.StatusCode, got, err)
			}
		}
		saved, err := st.GetWork(ctx, w.ID)
		if err != nil || saved.Latest.Excerpt != "" {
			t.Fatalf("stored %+v %v", saved, err)
		}
	}
	res, err := http.Get(ts.URL + "/api/v1/works")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var list struct{ Works []store.Work }
	if err := json.NewDecoder(res.Body).Decode(&list); err != nil || len(list.Works) != 4 {
		t.Fatalf("%+v %v", list, err)
	}
	for _, w := range list.Works {
		if (w.Latest.FileName == "legacy.md") != (w.Latest.Excerpt != "") {
			t.Errorf("%+v", w.Latest)
		}
	}
}

func TestWorksOpenEventAndPublishOpen(t *testing.T) {
	t.Parallel()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	ctx := context.Background()
	topic, err := st.CreateTopic(ctx, store.Topic{Title: "原型对比"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	eng.SetCLIEnv(ts.URL, "clowder", dbPath)

	events, cancel := eng.Broker().Subscribe(engine.GlobalTopicKey)
	defer cancel()

	// 1. Publish with open=1 emits both work_published and work_open
	resp := uploadMultipartWork(t, ts.URL, map[string]string{
		"topicId": topic.ID,
		"slug":    "proto-open",
		"title":   "可点击原型",
		"open":    "1",
	}, "proto.html", []byte("<!doctype html><html><body>ok</body></html>"))
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("publish with open=1 status = %d", resp.StatusCode)
	}
	var pub workPublication
	if err := json.NewDecoder(resp.Body).Decode(&pub); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()

	sawOpen := false
	deadline := time.After(2 * time.Second)
	for !sawOpen {
		select {
		case ev := <-events:
			if ev.Type == "work_open" {
				oe, ok := ev.Data.(workOpenEvent)
				if !ok {
					t.Fatalf("unexpected work_open payload type %T", ev.Data)
				}
				if oe.Work.ID != pub.Work.ID || oe.Version != 1 || oe.TopicID != topic.ID {
					t.Fatalf("unexpected work_open payload: %+v", oe)
				}
				sawOpen = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for work_open SSE event after publish open=1")
		}
	}

	// 2. Explicit POST /api/v1/works/{slug}/open emits work_open
	openResp, err := http.Post(ts.URL+"/api/v1/works/proto-open/open", "application/json", strings.NewReader(`{"version":1}`))
	if err != nil {
		t.Fatal(err)
	}
	defer openResp.Body.Close()
	if openResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /open status = %d", openResp.StatusCode)
	}
	select {
	case ev := <-events:
		if ev.Type != "work_open" {
			t.Fatalf("expected work_open, got %q", ev.Type)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for explicit work_open SSE event")
	}

	// 3. Missing work returns 404
	notFoundResp, err := http.Post(ts.URL+"/api/v1/works/nonexistent-slug/open", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = notFoundResp.Body.Close()
	if notFoundResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing work, got %d", notFoundResp.StatusCode)
	}
}

func TestWorksRawSecurityHeadersForActiveDocuments(t *testing.T) {
	t.Parallel()
	srv, st, _, _, _ := newAttachmentTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	topic, err := st.CreateTopic(context.Background(), store.Topic{Title: "work-xss"}, nil)
	if err != nil {
		t.Fatal(err)
	}

	publish := func(slug, name string, data []byte) workPublication {
		t.Helper()
		resp := uploadMultipartWork(t, ts.URL, map[string]string{
			"topicId": topic.ID,
			"slug":    slug,
			"silent":  "1",
		}, name, data)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("publish %s status=%d body=%s", name, resp.StatusCode, string(b))
		}
		var pub workPublication
		if err := json.NewDecoder(resp.Body).Decode(&pub); err != nil {
			t.Fatal(err)
		}
		return pub
	}

	// 1. Active XHTML document must never render inline without sandbox CSP.
	xhtmlPub := publish("evil-xhtml", "evil.xhtml", []byte(`<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>`))
	if xhtmlPub.Work.Latest == nil || xhtmlPub.Work.Latest.RawURL == "" {
		t.Fatalf("missing Latest.RawURL: %+v", xhtmlPub.Work)
	}
	xhtmlResp, err := http.Get(ts.URL + xhtmlPub.Work.Latest.RawURL)
	if err != nil {
		t.Fatal(err)
	}
	xhtmlResp.Body.Close()
	if xhtmlResp.StatusCode != http.StatusOK {
		t.Fatalf("xhtml raw status=%d", xhtmlResp.StatusCode)
	}
	if got := xhtmlResp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("xhtml nosniff=%q", got)
	}
	if got := xhtmlResp.Header.Get("Content-Security-Policy"); got != attachmentSandboxCSP {
		t.Fatalf("xhtml CSP=%q want %q", got, attachmentSandboxCSP)
	}
	if got := xhtmlResp.Header.Get("Content-Disposition"); !strings.HasPrefix(got, "attachment") {
		t.Fatalf("xhtml Content-Disposition=%q want attachment", got)
	}

	// 2. SVG work keeps strict sandbox CSP without allow-scripts or allow-same-origin.
	svgPub := publish("evil-svg", "evil.svg", []byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>`))
	svgResp, err := http.Get(ts.URL + svgPub.Work.Latest.RawURL)
	if err != nil {
		t.Fatal(err)
	}
	svgResp.Body.Close()
	svgCSP := svgResp.Header.Get("Content-Security-Policy")
	if svgResp.StatusCode != http.StatusOK || !strings.Contains(svgCSP, "sandbox;") || !strings.Contains(svgCSP, "default-src 'none'") ||
		strings.Contains(svgCSP, "allow-scripts") || strings.Contains(svgCSP, "allow-same-origin") {
		t.Fatalf("unexpected svg response: status=%d csp=%q", svgResp.StatusCode, svgCSP)
	}

	// 3. HTML work keeps sandboxed visualHTMLCSP inline and strict sandbox CSP + attachment on ?download=1.
	htmlPub := publish("proto-html", "proto.html", []byte(`<!doctype html><html><body><script>console.log(1)</script></body></html>`))
	htmlResp, err := http.Get(ts.URL + htmlPub.Work.Latest.RawURL)
	if err != nil {
		t.Fatal(err)
	}
	htmlResp.Body.Close()
	assertWorksHTMLCSP(t, htmlResp.Header.Get("Content-Security-Policy"))

	htmlDL, err := http.Get(ts.URL + htmlPub.Work.Latest.RawURL + "?download=1")
	if err != nil {
		t.Fatal(err)
	}
	htmlDL.Body.Close()
	if got := htmlDL.Header.Get("Content-Security-Policy"); got != attachmentSandboxCSP {
		t.Fatalf("html download CSP=%q want %q", got, attachmentSandboxCSP)
	}
	if got := htmlDL.Header.Get("Content-Disposition"); !strings.HasPrefix(got, "attachment") {
		t.Fatalf("html download Content-Disposition=%q want attachment", got)
	}
}
