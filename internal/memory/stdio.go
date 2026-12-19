package memory

import (
	"github.com/meow-club/clowder-ai-air/internal/mcpstdio"
	"io"
	"net/http"
	"os"
	"strings"
)

func ContextHeadersFromEnv() http.Header {
	h := http.Header{}
	if v := strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID")); v != "" {
		h.Set(HeaderTopicID, v)
	}
	if v := strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")); v != "" {
		h.Set(HeaderAgentID, v)
	}
	return h
}
func ServeStdio(in io.Reader, out io.Writer, baseURL string) error {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = "http://127.0.0.1:3030"
	}
	return mcpstdio.Serve(in, out, base+"/api/v1/memory/mcp", ContextHeadersFromEnv())
}
