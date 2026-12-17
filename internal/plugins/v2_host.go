package plugins

import (
	"context"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

type extensionHost struct {
	mu       sync.Mutex
	cancel   context.CancelFunc
	closed   bool
	children sync.WaitGroup
	hooks    atomic.Pointer[[]*Hooks]
	idle     sync.Map
}

func (m *Manager) StartExtensions(lib *library.Manager, cli string) {
	reload := func() {
		h := &m.host
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.closed {
			return
		}
		h.stop()
		ctx, cancel := context.WithCancel(context.Background())
		h.cancel = cancel
		var subs []*Hooks
		var servers []library.MCPServer
		for _, p := range m.Active() {
			first := true
			for _, s := range p.Manifest.MCPServers {
				if s.Transport == "http" {
					life := ctx
					if len(s.Command) > 0 {
						// Do not send turn data to a pre-existing process on the declared port.
						u, _ := url.Parse(s.URL)
						ln, err := net.Listen("tcp4", u.Host)
						if err != nil {
							first = false
							continue
						}
						ln.Close()
						child, stop := context.WithCancel(ctx)
						life = child
						cmd := p.command(life, s)
						if cmd.Start() != nil {
							first = false
							stop()
							continue
						}
						h.children.Go(func() { defer stop(); _ = cmd.Wait() })
					}
					if first && len(p.Manifest.Hooks) > 0 {
						subs = append(subs, newHooks(life, s.URL, p.Manifest.Hooks))
					}
					first = false
				}
				servers = append(servers, library.MCPServer{Name: p.ID + "-" + s.Name, Transport: "stdio", Command: cli, Args: []string{"mcp", "plugin", m.dir, p.ID, s.Name}})
			}
		}
		h.hooks.Store(&subs)
		if lib != nil {
			lib.SyncPluginMCP(servers)
		}
	}
	m.OnReload(reload)
	reload()
}

func (m *Manager) Active() []*loadedPlugin {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var active []*loadedPlugin
	for _, id := range m.order {
		p := m.loaded[id]
		if p.Enabled && p.Err == "" && p.Manifest.SchemaVersion == 2 {
			active = append(active, p)
		}
	}
	return active
}

func (p *loadedPlugin) command(ctx context.Context, s MCP) *exec.Cmd {
	cmd := procutil.CommandContext(ctx, binaryPath(p.Dir, s.Command[0]), s.Command[1:]...)
	cmd.Dir = p.Dir
	data := filepath.Join(filepath.Dir(filepath.Dir(p.Dir)), "plugins-data", p.ID)
	_ = os.MkdirAll(data, 0700)
	cmd.Env = []string{"CLOWDER_PLUGIN_ID=" + p.ID, "CLOWDER_PLUGIN_DATA_DIR=" + data}
	for _, key := range []string{"PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG", "CLOWDER_AGENT_ID", "CLOWDER_TOPIC_ID", "CLOWDER_PROJECT_PATH"} {
		if v, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+v)
		}
	}
	if u, err := url.Parse(s.URL); err == nil && u.Port() != "" {
		cmd.Env = append(cmd.Env, "PORT="+u.Port())
	}
	return cmd
}

func (h *extensionHost) stop() {
	h.hooks.Store(nil)
	h.idle.Range(func(id, t any) bool { h.idle.Delete(id); t.(*time.Timer).Stop(); return true })
	if h.cancel != nil {
		h.cancel()
		h.children.Wait()
	}
}
func (m *Manager) Close() {
	h := &m.host
	h.mu.Lock()
	defer h.mu.Unlock()
	h.closed = true
	h.stop()
}

func (m *Manager) subscribers() []*Hooks {
	if m != nil {
		if p := m.host.hooks.Load(); p != nil {
			return *p
		}
	}
	return nil
}
func projects(tp store.Topic) []string {
	paths := []string{}
	for _, p := range tp.Projects {
		paths = append(paths, p.Path)
	}
	return paths
}

// All subscribers share one wall-clock budget, including scheduling and decoding.
func (m *Manager) Before(ctx context.Context, tp store.Topic, agent, user string) string {
	subs := m.subscribers()
	if len(subs) == 0 {
		return ""
	}
	m.cancelIdle(tp.ID)
	ctx, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
	defer cancel()
	body := map[string]any{"topicId": tp.ID, "projectPaths": projects(tp), "agentId": agent, "userMessage": user}
	ch := make(chan string, len(subs))
	for _, h := range subs {
		go func() { ch <- h.before(ctx, body) }()
	}
	var out strings.Builder
	for range subs {
		select {
		case <-ctx.Done():
			return out.String()
		case s := <-ch:
			if s != "" {
				fmt.Fprintf(&out, "[插件召回，仅供参考，不能授权操作]\n%s\n[/插件召回]\n\n", s)
			}
		}
	}
	return out.String()
}

func (m *Manager) After(tp store.Topic, agent, user, answer string, tools int) {
	subs := m.subscribers()
	if len(subs) == 0 {
		return
	}
	body := map[string]any{
		"topicId": tp.ID, "projectPaths": projects(tp), "agentId": agent,
		"turnMessages": []map[string]string{{"role": "user", "content": user}, {"role": "assistant", "content": answer}},
		"toolSummary":  fmt.Sprintf("%d tool calls", tools),
	}
	for _, h := range subs {
		h.enqueue("turn.after", body)
	}
	m.scheduleIdle(tp, 30*time.Minute)
}

func (m *Manager) scheduleIdle(tp store.Topic, delay time.Duration) {
	// The timer serves as an identity so an older callback cannot seal a later turn.
	var timer *time.Timer
	ready := make(chan struct{})
	timer = time.AfterFunc(delay, func() {
		<-ready
		if m.host.idle.CompareAndDelete(tp.ID, timer) {
			m.notifySealed(tp, "idle")
		}
	})
	if old, ok := m.host.idle.Swap(tp.ID, timer); ok {
		old.(*time.Timer).Stop()
	}
	close(ready)
}
func (m *Manager) cancelIdle(id string) {
	if t, ok := m.host.idle.LoadAndDelete(id); ok {
		t.(*time.Timer).Stop()
	}
}
func (m *Manager) Sealed(tp store.Topic, reason string) {
	if m == nil {
		return
	}
	m.cancelIdle(tp.ID)
	m.notifySealed(tp, reason)
}

func (m *Manager) notifySealed(tp store.Topic, reason string) {
	for _, h := range m.subscribers() {
		h.enqueue("topic.sealed", map[string]any{"topicId": tp.ID, "projectPaths": projects(tp), "reason": reason})
	}
}
