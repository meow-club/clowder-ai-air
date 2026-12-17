package localserver

import (
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// SessionTransport is for trusted local clients. Never attach a credential
// to a caller-selected host/port, a redirected request, or a webhook.
type SessionTransport struct {
	Base     http.RoundTripper
	DataPath string
}

func (t SessionTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Response == nil && r.URL.Scheme == "http" && r.URL.User == nil &&
		(r.Host == "" || r.Host == r.URL.Host) && strings.HasPrefix(r.URL.Path, "/api/v1/") &&
		!strings.HasPrefix(r.URL.Path, "/api/v1/ingest/") && r.Header.Get("Authorization") == "" {
		if token := localToken(t.DataPath, r.URL); token != "" {
			r = r.Clone(r.Context())
			r.Header.Set("Authorization", "Bearer "+token)
		}
	}
	return t.Base.RoundTrip(r)
}

func localToken(dataPath string, u *url.URL) string {
	switch u.Hostname() {
	case "localhost", "127.0.0.1", "::1":
	default:
		return ""
	}
	origin := "http://" + u.Host
	if token := os.Getenv("CLOWDER_AGENT_TOKEN"); token != "" || os.Getenv("CLOWDER_AGENT_ID") != "" {
		if strings.TrimRight(os.Getenv("CLOWDER_API_URL"), "/") == origin {
			return token
		}
		return ""
	}
	st, err := ReadState(dataPath)
	if err != nil || NormalizeLoopbackURL(st.Addr) != origin {
		return ""
	}
	file := filepath.Join(filepath.Dir(dataPath), "session.token")
	info, err := os.Lstat(file)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 256 {
		return ""
	}
	b, err := os.ReadFile(file)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func InstallSessionTransport(dataPath string) {
	http.DefaultTransport = SessionTransport{Base: http.DefaultTransport, DataPath: dataPath}
}

// BrowserURL carries a short-lived, single-use ticket in the fragment only.
// Preserve the separate desktop bridge fragment when running in WebView.
func BrowserURL(raw, dataPath string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.User != nil {
		return raw
	}
	client := http.Client{Timeout: 3 * time.Second, Transport: SessionTransport{Base: http.DefaultTransport, DataPath: dataPath}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Post("http://"+u.Host+"/api/v1/auth/link", "application/json", nil)
	if err != nil {
		return raw
	}
	defer resp.Body.Close()
	var result struct{ Link string }
	if resp.StatusCode != 200 || json.NewDecoder(resp.Body).Decode(&result) != nil || result.Link == "" {
		return raw
	}
	if u.Fragment != "" {
		u.Fragment += "&"
	}
	u.Fragment += "clowder_login=" + url.QueryEscape(result.Link)
	return u.String()
}
