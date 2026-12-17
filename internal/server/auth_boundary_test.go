package server

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func boundaryRequest(s *Server, method, path, token, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://127.0.0.1:48129"+path, strings.NewReader(body))
	r.RemoteAddr = "127.0.0.1:55991"
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w
}

func TestSecurityLoopbackSessionAndCSRF(t *testing.T) {
	s, _ := setupIngressTestServer(t)
	dir := t.TempDir()
	if err := s.StartSession(filepath.Join(dir, "isolated.db")); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, "session.token")
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	owner := strings.TrimSpace(string(b))
	if len(owner) < 40 {
		t.Fatal("short secret")
	}
	if info, err := os.Stat(p); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0600 {
		t.Fatal("invalid session token permissions")
	}
	const host = "127.0.0.1:48129"
	for _, pair := range [][2]string{
		{"rebind.invalid:48129", ""}, {"127.0.0.1.attacker.invalid", ""}, {"127.0.0.1:abc", ""}, {"localhost:48129@bad.invalid", ""},
		{host, "http://localhost:48129"}, {host, "http://127.0.0.1:9999"}, {host, "https://attacker.invalid"}, {host, "null"}, {host, "http://127.0.0.1:48129.example.org"},
	} {
		r := httptest.NewRequest("GET", "/api/v1/agents", nil)
		r.RemoteAddr = "127.0.0.1:44444"
		r.Host = pair[0]
		if pair[1] != "" {
			r.Header.Set("Origin", pair[1])
		}
		r.Header.Set("Authorization", "Bearer "+owner)
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatalf("host %q origin %q: %d", pair[0], pair[1], w.Code)
		}
		t.Logf("Host %q Origin %q -> %d", pair[0], pair[1], w.Code)
	}
	if w := boundaryRequest(s, "GET", "/api/v1/agents", "", ""); w.Code != 401 {
		t.Fatal(w.Code)
	}
	w := boundaryRequest(s, "POST", "/api/v1/auth/link", owner, "")
	var ticket struct{ Link string }
	if json.Unmarshal(w.Body.Bytes(), &ticket) != nil || ticket.Link == "" {
		t.Fatal("missing ticket")
	}
	exchange := func() *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/v1/auth/bootstrap", nil)
		r.RemoteAddr = "127.0.0.1:44444"
		r.Host = host
		r.Header.Set("X-Clowder-Bootstrap", ticket.Link)
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		return w
	}
	w = exchange()
	var session struct{ CSRF string }
	if json.Unmarshal(w.Body.Bytes(), &session) != nil || session.CSRF == "" || exchange().Code != 401 {
		t.Fatal("single-use ticket exchange failed")
	}
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode || cookies[0].Value == owner {
		t.Fatal("invalid cookie")
	}
	write := func(srv *Server, csrf string) int {
		r := httptest.NewRequest("PUT", "/api/v1/ui-style", strings.NewReader(`{"style":"minimal"}`))
		r.Host = host
		r.RemoteAddr = "127.0.0.1:45555"
		r.Header.Set("Origin", "http://"+host)
		r.AddCookie(cookies[0])
		r.Header.Set("X-Clowder-CSRF", csrf)
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, r)
		return rec.Code
	}
	if write(s, "") != 403 || write(s, "forged") != 403 || write(s, session.CSRF) != 200 {
		t.Fatal("CSRF control failed")
	}
	next := New(s.store, s.engine, s.runners)
	defer next.Close()
	if err := next.StartSession(filepath.Join(dir, "isolated.db")); err != nil {
		t.Fatal(err)
	}
	if write(next, session.CSRF) != 401 || boundaryRequest(next, "GET", "/api/v1/agents", owner, "").Code != 401 {
		t.Fatal("previous instance credential accepted")
	}
}

func TestSecurityDMSearchPeekAndSSE(t *testing.T) {
	s, eng := setupIngressTestServer(t)
	ctx := context.Background()
	tp, err := s.store.CreateTopic(ctx, store.Topic{Title: "private"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	other, err := s.store.CreateTopic(ctx, store.Topic{Title: "another"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	msg, err := s.store.CreateMessage(ctx, store.Message{TopicID: tp.ID, Channel: store.ChannelDM, AgentID: "alice", RecipientAgentID: "bob", SenderType: store.SenderAgent, Content: "hidden-needle distinct-private-body"})
	if err != nil {
		t.Fatal(err)
	}
	third, revoke := eng.GrantActor(store.AgentActor("eve", tp))
	defer revoke()
	for _, a := range []store.ActorContext{store.AgentActor("eve", tp), store.AgentActor("alice", other), store.AgentActor("bob", tp), {Kind: "plugin", ID: "example"}} {
		tok, stop := eng.GrantActor(a)
		defer stop()
		for _, path := range []string{"/api/v1/search?q=hidden-needle&viewerAgentId=alice", "/api/v1/peers/topics/" + tp.ID + "?viewerTopicId=" + tp.ID + "&viewerAgentId=alice"} {
			w := boundaryRequest(s, "GET", path, tok, "")
			if a.Kind == "plugin" && strings.Contains(path, "peers") {
				if w.Code != 403 {
					t.Fatal(w.Code)
				}
				continue
			}
			if w.Code != 200 || strings.Contains(w.Body.String(), "distinct-private-body") != (a.ID == "bob") {
				t.Fatalf("unexpected DM result %s: %d %s", a.ID, w.Code, w.Body)
			}
			if a.ID == "eve" {
				t.Logf("third-party %s DM hits = 0", path)
			}
		}
	}
	if w := boundaryRequest(s, "GET", "/api/v1/search?q=hidden-needle", s.auth.key(), ""); !strings.Contains(w.Body.String(), "distinct-private-body") {
		t.Fatal("owner search lost DM")
	}
	for _, p := range []string{"/api/v1/schedules", "/api/v1/approvals/fake/resolve", "/api/v1/local/events", "/api/v1/ingress/sources"} {
		if w := boundaryRequest(s, "POST", p, third, `{"decidedBy":"owner"}`); w.Code != 403 {
			t.Fatalf("agent wrote %s: %d", p, w.Code)
		}
	}
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	req, err := http.NewRequest("GET", ts.URL+"/api/v1/topics/"+tp.ID+"/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+third)
	res, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		t.Fatal(res.Status)
	}
	eng.Broker().Publish(tp.ID, engine.SSEEvent{Type: "message_done", Data: msg})
	eng.Broker().Publish(tp.ID, engine.SSEEvent{Type: "message_delta", Data: map[string]string{"text": "hidden-needle"}})
	eng.Broker().Publish(tp.ID, engine.SSEEvent{Type: "message_done", Data: store.Message{TopicID: tp.ID, Channel: store.ChannelPublic, Content: "public-fence"}})
	scanner := bufio.NewScanner(res.Body)
	for scanner.Scan() {
		line := scanner.Text()
		if strings.Contains(line, "hidden-needle") {
			t.Fatal("DM leaked on SSE")
		}
		if strings.Contains(line, "public-fence") {
			revoke()
			if boundaryRequest(s, "GET", "/api/v1/search?q=hidden", third, "").Code != 401 {
				t.Fatal("revoked grant accepted")
			}
			return
		}
	}
	t.Fatal("missing public event", scanner.Err())
}

func TestSecurityTopicFileAndGitGuard(t *testing.T) {
	s, eng := setupIngressTestServer(t)
	ctx := context.Background()
	dir := t.TempDir()
	eng.SetCLIEnv("", "", filepath.Join(dir, "test.db"))
	root, other := filepath.Join(dir, "attached"), filepath.Join(dir, "unrelated")
	for _, p := range []string{root, other} {
		if err := os.MkdirAll(p, 0700); err != nil {
			t.Fatal(err)
		}
	}
	proj, err := s.store.EnsureProject(ctx, "attached", root)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.store.EnsureProject(ctx, "unrelated", other); err != nil {
		t.Fatal(err)
	}
	tp, err := s.store.CreateTopic(ctx, store.Topic{Title: "files"}, []string{proj.ID})
	if err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, root, "init")
	for _, p := range []string{filepath.Join(other, "public.txt"), filepath.Join(root, ".env.local"), filepath.Join(root, "private.key"), filepath.Join(root, "cert.pem"), filepath.Join(root, "id_rsa.bak")} {
		if err := os.WriteFile(p, []byte("private-data"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(other, "public.txt"), filepath.Join(root, "escape.txt")); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, root, "add", "private.key")
	for _, name := range []string{filepath.Join(other, "public.txt"), ".env.local", "private.key", "id_rsa.bak", "cert.pem", ".git/config", "escape.txt"} {
		for _, route := range []string{"file", "git/diff"} {
			if route == "git/diff" && filepath.IsAbs(name) {
				continue
			}
			path := fmt.Sprintf("/api/v1/topics/%s/%s?path=%s", tp.ID, route, url.QueryEscape(name))
			w := boundaryRequest(s, "GET", path, s.auth.key(), "")
			if w.Code != 403 || strings.Contains(w.Body.String(), "private-data") {
				t.Fatalf("%s: %s %d", route, name, w.Code)
			}
			t.Logf("%s %s -> %d", route, filepath.Base(name), w.Code)
		}
	}

}

func TestSecurityAttachmentAndWorkFiles(t *testing.T) {
	s, _, e, _, db := newAttachmentTestServer(t)
	ts := httptest.NewServer(s.ownerHandler())
	defer ts.Close()
	e.SetCLIEnv(ts.URL, "clowder", db)
	for _, name := range []string{".env.development", "identity.KEY", "id_rsa.bak", "secret.pem"} {
		if w := uploadMultipartFile(t, s.ownerHandler(), "", name, []byte("secret")); w.Code != 403 {
			t.Fatalf("attachment %s: %d", name, w.Code)
		}
		res := uploadMultipartWork(t, ts.URL, nil, name, []byte("secret"))
		res.Body.Close()
		if res.StatusCode != 403 {
			t.Fatalf("work %s: %d", name, res.StatusCode)
		}
		t.Logf("attachment and work %s -> 403", name)
	}
	dir, err := e.StagingAttachmentsDir()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "aaaaaaaa__.env"), []byte("secret"), 0600); err != nil {
		t.Fatal(err)
	}
	if w := boundaryRequest(s, "GET", "/api/v1/attachments/aaaaaaaa", s.auth.key(), ""); w.Code != 403 {
		t.Fatal(w.Code)
	}
	res := uploadMultipartWork(t, ts.URL, map[string]string{"slug": "safe-name"}, "untyped", []byte("<!doctype html><title>untrusted</title>"))
	defer res.Body.Close()
	var pub struct{ Work store.Work }
	if res.StatusCode != 201 || json.NewDecoder(res.Body).Decode(&pub) != nil || pub.Work.Latest == nil {
		t.Fatal(res.StatusCode)
	}
	raw := boundaryRequest(s, "GET", pub.Work.Latest.RawURL, s.auth.key(), "")
	if raw.Code != 200 || !strings.Contains(raw.Header().Get("Content-Security-Policy"), "sandbox") {
		t.Fatal("unsandboxed document", raw.Code)
	}
}
