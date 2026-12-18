package mcpstdio

import (
	"bufio"
	"bytes"
	"encoding/json"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"io"
	"net/http"
	"time"
)

// Serve relays newline-delimited JSON-RPC messages from in to the local MCP
// endpoint and writes the responses to out.
func Serve(in io.Reader, out io.Writer, endpoint string, headers http.Header) error {
	client := netproxy.NewHTTPClient(45 * time.Second)
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 64*1024), 4<<20)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		if err := relayLine(client, endpoint, line, out, headers); err != nil {
			return err
		}
	}
	return sc.Err()
}
func relayLine(client *http.Client, endpoint string, line []byte, out io.Writer, headers http.Header) error {
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(line))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	for k, vals := range headers {
		for _, v := range vals {
			req.Header.Set(k, v)
		}
	}
	resp, err := client.Do(req)
	if err != nil {
		var r struct{ ID json.RawMessage }
		if json.Unmarshal(line, &r) == nil && len(r.ID) > 0 && string(r.ID) != "null" {
			b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": r.ID, "error": map[string]any{"code": -32000, "message": "Cannot reach Clowder server"}})
			_, werr := io.WriteString(out, string(b)+"\n")
			return werr
		}
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusAccepted || resp.StatusCode == http.StatusNoContent {
		return nil
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return err
	}
	if len(bytes.TrimSpace(body)) > 0 {
		_, err = out.Write(append(bytes.TrimSpace(body), '\n'))
	}
	return err
}
