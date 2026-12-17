package plugins

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// ServeMCP is run by the CLI, never by a resident plugin worker.
func ServeMCP(args []string, in io.Reader, out io.Writer) error {
	if len(args) != 3 || !validPluginIDRe.MatchString(args[1]) {
		return errors.New("invalid plugin MCP arguments")
	}
	root, id, name := args[0], args[1], args[2]
	dir := filepath.Join(root, id)
	mf, err := ParseManifest(dir)
	if err != nil || mf.ID != id || mf.SchemaVersion != 2 {
		return errors.New("invalid plugin")
	}
	digest, err := scanPackage(dir, mf)
	if err != nil {
		return err
	}
	p := loadedPlugin{Dir: dir, ID: id}
	for _, s := range mf.MCPServers {
		if s.Name != name {
			continue
		}
		alive := func() bool {
			var reg RegistryFile
			raw, err := os.ReadFile(filepath.Join(root, RegistryFileName))
			if err != nil || json.Unmarshal(raw, &reg) != nil {
				return false
			}
			e, ok := reg.Plugins[id]
			return ok && e.Enabled && e.Digest == digest && (e.InstalledVersion == "" || e.InstalledVersion == mf.Version)
		}
		if !alive() {
			break
		}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		if s.Transport == "stdio" {
			cmd := p.command(ctx, s)
			cmd.Stdin, cmd.Stdout = in, out
			go func() {
				t := time.NewTicker(time.Second)
				defer t.Stop()
				for {
					select {
					case <-ctx.Done():
						return
					case <-t.C:
						if !alive() {
							cancel()
							return
						}
					}
				}
			}()
			return cmd.Run()
		}
		client := *loopbackClient
		client.Timeout = 45 * time.Second
		lines := bufio.NewScanner(in)
		lines.Buffer(nil, 8<<20)
		var session string
		for lines.Scan() {
			if !alive() {
				return errors.New("plugin disabled")
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.URL, bytes.NewReader(lines.Bytes()))
			if err != nil {
				return err
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Accept", "application/json")
			if session != "" {
				req.Header.Set("Mcp-Session-Id", session)
			}
			req.Header.Set("X-Clowder-Agent-ID", os.Getenv("CLOWDER_AGENT_ID"))
			req.Header.Set("X-Clowder-Project-Path", os.Getenv("CLOWDER_PROJECT_PATH"))
			req.Header.Set("X-Clowder-Topic-ID", os.Getenv("CLOWDER_TOPIC_ID"))
			resp, err := client.Do(req)
			if err != nil {
				return err
			}
			raw, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
			resp.Body.Close()
			if resp.StatusCode/100 != 2 || err != nil {
				return fmt.Errorf("MCP: %s", resp.Status)
			}
			if value := resp.Header.Get("Mcp-Session-Id"); value != "" {
				session = value
			}
			if len(bytes.TrimSpace(raw)) == 0 {
				continue
			}
			var line bytes.Buffer
			if err := json.Compact(&line, raw); err != nil {
				return err
			}
			if _, err := fmt.Fprintln(out, line.String()); err != nil {
				return err
			}
		}
		return lines.Err()
	}
	return errors.New("plugin MCP unavailable")
}
