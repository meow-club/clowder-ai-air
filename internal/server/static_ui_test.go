package server

import (
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func TestStaticAssetPathAlwaysPOSIX(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"/", "index.html"},
		{"", "index.html"},
		{"/assets/index-ABC.js", "assets/index-ABC.js"},
		{"/assets/sub/chunk.css", "assets/sub/chunk.css"},
		{"/avatars/cat.png", "avatars/cat.png"},
		{"/../../etc/passwd", "etc/passwd"},
		{"assets/no-leading-slash.js", "assets/no-leading-slash.js"},
	}
	for _, tc := range cases {
		got := staticAssetPath(tc.in)
		if got != tc.want {
			t.Errorf("staticAssetPath(%q) = %q, want %q", tc.in, got, tc.want)
		}
		if !fs.ValidPath(got) {
			t.Errorf("staticAssetPath(%q) = %q is not a valid io/fs path", tc.in, got)
		}
	}
}

func TestStaticUIHandlerServesAssetsAndSPAFallback(t *testing.T) {
	sub := fstest.MapFS{
		"index.html":          {Data: []byte("<!doctype html><div id='root'></div>")},
		"assets/index-app.js": {Data: []byte("console.log('ok');")},
		"assets/style.css":    {Data: []byte("body{margin:0}")},
	}
	h := newStaticUIHandler(sub)

	t.Run("nested js asset returns js not index.html", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/assets/index-app.js", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if !strings.Contains(rec.Body.String(), "console.log('ok')") {
			t.Fatalf("expected js body, got %q", rec.Body.String())
		}
		ct := rec.Header().Get("Content-Type")
		if strings.Contains(ct, "text/html") {
			t.Fatalf("js asset must not be served as text/html, got Content-Type=%q", ct)
		}
	})

	t.Run("unknown SPA route falls back to index.html", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/topics/123", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		if !strings.Contains(rec.Body.String(), "<div id='root'>") {
			t.Fatalf("expected index.html fallback, got %q", rec.Body.String())
		}
	})

	t.Run("unknown api route returns 404 json", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/nope", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", rec.Code)
		}
	})
}
