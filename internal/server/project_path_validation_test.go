package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	goruntime "runtime"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestHTTPProjectPathValidationEndpoints(t *testing.T) {
	t.Parallel()
	st, err := store.Open(filepath.Join(t.TempDir(), "validate-paths.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx := context.Background()
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "Validation Target"}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	base := t.TempDir()
	missingDir := filepath.Join(base, "nonexistent-dir")
	regularFile := filepath.Join(base, "file.txt")
	if err := os.WriteFile(regularFile, []byte("content"), 0o644); err != nil {
		t.Fatalf("write regular file: %v", err)
	}
	validDir := filepath.Join(base, "real-repo")
	if err := os.MkdirAll(validDir, 0o755); err != nil {
		t.Fatalf("mkdir validDir: %v", err)
	}

	rootPath := "/"
	if goruntime.GOOS == "windows" {
		vol := filepath.VolumeName(base)
		if vol == "" {
			vol = "C:"
		}
		rootPath = vol + `\`
	}

	badPaths := []struct {
		name string
		path string
	}{
		{"relative_word", "relproj"},
		{"relative_parent", "../outside"},
		{"relative_dot", "."},
		{"relative_drive", "C:foo"},
		{"missing_dir", missingDir},
		{"regular_file", regularFile},
		{"filesystem_root", rootPath},
	}

	doJSON := func(method, endpoint string, body any) *http.Response {
		t.Helper()
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		req, err := http.NewRequest(method, ts.URL+endpoint, bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, endpoint, err)
		}
		return resp
	}

	for _, tc := range badPaths {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			// 1. POST /api/v1/projects
			resp := doJSON(http.MethodPost, "/api/v1/projects", map[string]any{
				"name": "Bad",
				"path": tc.path,
			})
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("POST /api/v1/projects(%q) status=%d want 400", tc.path, resp.StatusCode)
			}

			// 2. POST /api/v1/topics with projectPaths
			resp = doJSON(http.MethodPost, "/api/v1/topics", map[string]any{
				"title":        "Bad Topic",
				"projectPaths": []string{tc.path},
			})
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("POST /api/v1/topics(%q) status=%d want 400", tc.path, resp.StatusCode)
			}

			// 3. PUT /api/v1/topics/{id}/projects with projectPaths
			resp = doJSON(http.MethodPut, "/api/v1/topics/"+tp.ID+"/projects", map[string]any{
				"projectPaths": []string{tc.path},
			})
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("PUT /api/v1/topics/{id}/projects(%q) status=%d want 400", tc.path, resp.StatusCode)
			}

			// 4. POST /api/v1/topics/{id}/spawn with projectPaths
			resp = doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/spawn", map[string]any{
				"title":        "Bad Subtopic",
				"projectPaths": []string{tc.path},
			})
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("POST /api/v1/topics/{id}/spawn(%q) status=%d want 400", tc.path, resp.StatusCode)
			}

			// 5. POST /api/v1/local/events with projectPath
			resp = doJSON(http.MethodPost, "/api/v1/local/events", map[string]any{
				"source":      "ci",
				"title":       "Bad Event",
				"body":        "event payload",
				"projectPath": tc.path,
			})
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("POST /api/v1/local/events(%q) status=%d want 400", tc.path, resp.StatusCode)
			}
		})
	}

	// Ensure zero invalid projects were persisted.
	projects, err := st.ListProjects(ctx)
	if err != nil {
		t.Fatalf("list projects: %v", err)
	}
	if len(projects) != 0 {
		t.Fatalf("expected 0 projects after invalid submissions, got %+v", projects)
	}

	// Valid absolute existing directory with trailing separator normalizes cleanly across all endpoints.
	uncleanValid := filepath.Join(validDir, ".") + string(filepath.Separator)
	wantPath := procutil.CanonicalPath(validDir)

	resp := doJSON(http.MethodPost, "/api/v1/projects", map[string]any{
		"name": "RealRepo",
		"path": uncleanValid,
	})
	if resp.StatusCode != http.StatusCreated {
		resp.Body.Close()
		t.Fatalf("POST /api/v1/projects valid status=%d want 201", resp.StatusCode)
	}
	var createdProj store.Project
	if err := json.NewDecoder(resp.Body).Decode(&createdProj); err != nil {
		resp.Body.Close()
		t.Fatalf("decode project: %v", err)
	}
	resp.Body.Close()
	if createdProj.Path != wantPath {
		t.Fatalf("created project path=%q, want %q", createdProj.Path, wantPath)
	}

	resp = doJSON(http.MethodPost, "/api/v1/topics", map[string]any{
		"title":        "Valid Topic",
		"projectPaths": []string{uncleanValid},
	})
	if resp.StatusCode != http.StatusCreated {
		resp.Body.Close()
		t.Fatalf("POST /api/v1/topics valid status=%d want 201", resp.StatusCode)
	}
	var createdTopic store.Topic
	if err := json.NewDecoder(resp.Body).Decode(&createdTopic); err != nil {
		resp.Body.Close()
		t.Fatalf("decode topic: %v", err)
	}
	resp.Body.Close()
	if len(createdTopic.Projects) != 1 || createdTopic.Projects[0].Path != wantPath {
		t.Fatalf("created topic projects=%+v, want path %q", createdTopic.Projects, wantPath)
	}

	resp = doJSON(http.MethodPut, "/api/v1/topics/"+tp.ID+"/projects", map[string]any{
		"projectPaths": []string{uncleanValid},
	})
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		t.Fatalf("PUT /api/v1/topics/{id}/projects valid status=%d want 200", resp.StatusCode)
	}
	var updatedTopic store.Topic
	if err := json.NewDecoder(resp.Body).Decode(&updatedTopic); err != nil {
		resp.Body.Close()
		t.Fatalf("decode updated topic: %v", err)
	}
	resp.Body.Close()
	if len(updatedTopic.Projects) != 1 || updatedTopic.Projects[0].Path != wantPath {
		t.Fatalf("updated topic projects=%+v, want path %q", updatedTopic.Projects, wantPath)
	}

	resp = doJSON(http.MethodPost, "/api/v1/topics/"+tp.ID+"/spawn", map[string]any{
		"title":        "Valid Subtopic",
		"projectPaths": []string{uncleanValid},
	})
	if resp.StatusCode != http.StatusCreated {
		resp.Body.Close()
		t.Fatalf("POST /api/v1/topics/{id}/spawn valid status=%d want 201", resp.StatusCode)
	}
	var spawned engine.SpawnSubtopicResult
	if err := json.NewDecoder(resp.Body).Decode(&spawned); err != nil {
		resp.Body.Close()
		t.Fatalf("decode spawned topic: %v", err)
	}
	resp.Body.Close()
	if len(spawned.Topic.Projects) != 1 || spawned.Topic.Projects[0].Path != wantPath {
		t.Fatalf("spawned topic projects=%+v, want path %q", spawned.Topic.Projects, wantPath)
	}
}
