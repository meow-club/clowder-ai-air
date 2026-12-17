package server

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/browser"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type sessionAuth struct {
	once   sync.Once
	secret string
	mu     sync.Mutex
	links  map[string]time.Time
}

func (a *sessionAuth) key() string {
	a.once.Do(func() { a.secret = rand.Text() + rand.Text() })
	return a.secret
}

// StartSession runs only after binding the listener. A failed second start
// must never rotate the token of a running instance.
func (s *Server) StartSession(dbPath string) error {
	dir := filepath.Dir(dbPath)
	f, err := os.CreateTemp(dir, ".session.token-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if err = restrictToken(f); err != nil {
		return err
	}
	if _, err = f.WriteString(s.auth.key() + "\n"); err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(dir, "session.token"))
}

func (a *sessionAuth) mac(label string) string {
	h := hmac.New(sha256.New, []byte(a.key()))
	h.Write([]byte(label))
	return hex.EncodeToString(h.Sum(nil))
}

func (a *sessionAuth) issueLink() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.links == nil {
		a.links = make(map[string]time.Time)
	}
	now := time.Now()
	for k, v := range a.links {
		if !v.After(now) {
			delete(a.links, k)
		}
	}
	if len(a.links) >= 64 {
		return ""
	}
	token := rand.Text() + rand.Text()
	a.links[token] = now.Add(2 * time.Minute)
	return token
}

func (a *sessionAuth) consumeLink(token string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	deadline := a.links[token]
	delete(a.links, token)
	return deadline.After(time.Now())
}

func localAuthority(host string) bool {
	h, port, found := strings.Cut(strings.ToLower(host), ":")
	if strings.HasPrefix(host, "[::1]") {
		h = "[::1]"
		if host == h {
			return true
		}
		port, found = strings.CutPrefix(host, h+":")
		if !found {
			return false
		}
	}
	if h != "127.0.0.1" && h != "localhost" && h != "[::1]" {
		return false
	}
	if !found {
		return true
	}
	n, err := strconv.ParseUint(port, 10, 16)
	return err == nil && n > 0 && strconv.FormatUint(n, 10) == port
}

func sameOrigin(r *http.Request) bool {
	origins := r.Header.Values("Origin")
	if len(origins) == 0 {
		return true
	}
	if len(origins) != 1 {
		return false
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	return strings.EqualFold(origins[0], scheme+"://"+r.Host)
}

func actorID(r *http.Request) string {
	a, _ := store.ActorFromContext(r.Context())
	return a.ID
}

func (s *Server) securityMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		deny := func() { writeErr(w, http.StatusForbidden, errors.New("forbidden")) }
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		if !localAuthority(r.Host) {
			deny()
			return
		}
		path := r.URL.Path
		_, pattern := s.mux.Handler(r)
		// Check the actual ServeMux match, including escaped segments. Never
		// authorize via a raw path prefix then dispatch a different endpoint.
		extension := pattern == "GET /api/v1/browser/ws" && len(r.Header.Values("Origin")) == 1 && r.Header.Get("Origin") == browser.ExtensionOrigin
		if !sameOrigin(r) && !extension {
			deny()
			return
		}
		if !strings.HasPrefix(path, "/api/") && !strings.Contains(pattern, " /api/") {
			w.Header().Set("X-Frame-Options", "DENY")
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		if pattern == "POST /api/v1/ingest/{sourceId}" {
			next.ServeHTTP(w, r)
			return
		}
		if !isLoopbackRequest(r) {
			deny()
			return
		}
		if pattern == "GET /api/v1/health" || extension {
			next.ServeHTTP(w, r)
			return
		}
		if r.Method == "OPTIONS" {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		a := &s.auth
		cookieName := "clowder_session_" + a.mac("name:" + r.Host)[:12]
		cookieValue := a.mac("session:" + r.Host)
		csrf := a.mac("csrf:" + r.Host)
		actor := store.ActorContext{Kind: "owner", ID: "owner"}
		unauthorized := func() { writeErr(w, http.StatusUnauthorized, errors.New("local session required")) }
		if len(r.Header.Values("Authorization")) > 1 {
			deny()
			return
		}
		token, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		ownerToken := strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") && hmac.Equal([]byte(token), []byte(a.key()))
		if path == "/api/v1/auth/bootstrap" && r.Method == "POST" {
			if !ownerToken && !a.consumeLink(r.Header.Get("X-Clowder-Bootstrap")) {
				unauthorized()
				return
			}
			http.SetCookie(w, &http.Cookie{Name: cookieName, Value: cookieValue, Path: "/api/v1/", HttpOnly: true, Secure: r.TLS != nil, SameSite: http.SameSiteStrictMode})
			writeJSON(w, 200, map[string]string{"csrf": csrf})
			return
		}
		if r.Header.Get("Authorization") != "" {
			if !ownerToken {
				if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") || s.engine == nil {
					unauthorized()
					return
				}
				var ok bool
				actor, ok = s.engine.LookupActor(token)
				if !ok {
					unauthorized()
					return
				}
			}
		} else {
			c, err := r.Cookie(cookieName)
			if err != nil || !hmac.Equal([]byte(c.Value), []byte(cookieValue)) {
				unauthorized()
				return
			}
			if r.Method != "GET" && r.Method != "HEAD" && !hmac.Equal([]byte(r.Header.Get("X-Clowder-CSRF")), []byte(csrf)) {
				deny()
				return
			}
		}
		if path == "/api/v1/auth/link" && r.Method == "POST" {
			if !ownerToken {
				deny()
				return
			}
			link := a.issueLink()
			if link == "" {
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			writeJSON(w, 200, map[string]string{"link": link})
			return
		}
		if path == "/api/v1/auth/actor" && r.Method == "GET" && actor.Kind == "agent" {
			// The CLI may also publish from this turn’s managed scratch directory.
			if dir, err := s.engine.TopicVisualDir(actor.TopicID); err == nil {
				actor.ProjectRoots = append(append([]string(nil), actor.ProjectRoots...), dir)
			}
			writeJSON(w, 200, actor)
			return
		}
		if path == "/api/v1/auth/session" && r.Method == "GET" {
			if actor.Kind != "owner" {
				deny()
				return
			}
			writeJSON(w, 200, map[string]string{"csrf": csrf})
			return
		}
		r = r.WithContext(store.WithActor(r.Context(), actor))
		if actor.Kind != "owner" {
			if !s.authorizeDelegate(w, r, actor, pattern, token) {
				return
			}
		}
		if pattern == "POST /api/v1/topics/{id}/decisions/{msgId}/resolve" {
			if !bindIdentity(w, r, map[string]string{"resolvedBy": actor.ID}) {
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}
