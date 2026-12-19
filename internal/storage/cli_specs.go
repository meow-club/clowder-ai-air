package storage

import (
	"os"
	"path/filepath"
	"sync"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
)

var plugins struct {
	sync.RWMutex
	dirs map[string]string
}

func RegisterPluginCLISpecs(dirs map[string]string) {
	plugins.Lock()
	defer plugins.Unlock()
	plugins.dirs = dirs
}

func builtinDirs() map[string][]string {
	dirs := map[string][]string{
		"claude":      {runtime.ClaudeConfigDir()},
		"codex":       {runtime.CodexHomeDir()},
		"gemini":      {runtime.GeminiConfigDir()},
		"pi":          {runtime.PiAgentDir()},
		"deepseek":    {runtime.DSHHomeDir()},
		"grok":        {runtime.GrokHomeDir()},
		"devin":       {filepath.Dir(runtime.DevinCredPath())},
		"kimi":        {runtime.KimiHomeDir()},
		"opencode":    {filepath.Dir(runtime.OpenCodeAuthPath())},
		"antigravity": {filepath.Dir(runtime.AgyTokenPath())},
	}
	matches, _ := filepath.Glob(filepath.Join(runtime.GeminiConfigDir(), "antigravity*"))
	for _, p := range matches {
		if fi, err := os.Stat(p); err == nil && fi.IsDir() {
			dirs["antigravity"] = append(dirs["antigravity"], p)
		}
	}
	return dirs
}

func cliEntries() (out []Entry) {
	dirs := builtinDirs()
	for _, spec := range runtime.BuiltinSpecs() {
		for _, p := range dirs[spec.ID] {
			out = append(out, Entry{Group: "cli", Category: spec.ID, Name: spec.Label, Path: p})
		}
	}
	plugins.RLock()
	defer plugins.RUnlock()
	for id, p := range plugins.dirs {
		out = append(out, Entry{Group: "cli", Category: id, Name: id, Path: p})
	}
	return
}
