package engine

import (
	"encoding/json"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"path/filepath"
	goruntime "runtime"
	"testing"
)

func TestExtractPathsFromToolInput(t *testing.T) {
	root := "/Users/dev/repos"
	if goruntime.GOOS == "windows" {
		root = `C:\Users\dev\repos`
	}
	cwd := filepath.Join(root, "clowder-ai")
	wtApp := filepath.Join(root, "clowder-ai-wt1", "web", "src", "App.tsx")
	wtQuoted := filepath.Join(root, "clowder-ai-quoted")

	jsonRaw := func(m map[string]string) string {
		b, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}

	cases := []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "json file_path",
			raw:  jsonRaw(map[string]string{"file_path": wtApp}),
			want: wtApp,
		},
		{
			name: "shell cd relative sibling",
			raw:  `{"command":"cd ../clowder-ai-browser && go test ./..."}`,
			want: filepath.Join(root, "clowder-ai-browser"),
		},
		{
			name: "shell git worktree add with -b",
			raw:  `{"command":"git worktree add -b feat/ui ../clowder-ai-ui v2"}`,
			want: filepath.Join(root, "clowder-ai-ui"),
		},
		{
			name: "shell git -C quoted path",
			raw:  jsonRaw(map[string]string{"command": `git -C "` + wtQuoted + `" status`}),
			want: wtQuoted,
		},
		{
			name: "plain non-json command",
			raw:  `cd ../clowder-ai-plain && npm run build`,
			want: filepath.Join(root, "clowder-ai-plain"),
		},
	}
	if goruntime.GOOS == "windows" {
		cases = append(cases, struct {
			name string
			raw  string
			want string
		}{
			name: "windows backslash relative sibling",
			raw:  `{"command":"cd ..\\clowder-ai-win && go test ./..."}`,
			want: filepath.Join(root, "clowder-ai-win"),
		})
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := extractPathsFromToolInput("Bash", tc.raw, cwd)
			found := false
			for _, p := range got {
				if p == tc.want {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("expected %q in %v", tc.want, got)
			}
		})
	}
}

func TestWorktreeTopicDriveCase(t *testing.T) {
	if goruntime.GOOS != "windows" {
		t.Skip("Windows drive paths")
	}
	_, topics := selectRelatedWorktreeTopics([]store.Topic{{Projects: []store.Project{{Path: "e:/Repo"}}}}, buildWorktreeRootSet([]string{"E:/repo"}))
	if len(topics) != 1 {
		t.Fatal(topics)
	}
}
