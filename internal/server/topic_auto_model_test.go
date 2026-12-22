package server

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestAutoGroupEffort(t *testing.T) {
	s := &Server{}
	for _, spec := range runtime.BuiltinSpecs() {
		for _, e := range []string{"", "low", "minimal", "off", "none"} {
			got, err := s.autoGroupEffort(context.Background(), store.Agent{Adapter: spec.ID, ReasoningEffort: e})
			if got != e || err != nil {
				t.Fatalf("%s %q: %q %v", spec.ID, e, got, err)
			}
		}
	}
	a := store.Agent{Adapter: "codex", Model: "test", ReasoningEffort: "high"}
	if got, err := s.autoGroupEffort(context.Background(), a); got != "low" || err != nil {
		t.Fatalf("cold cache: %q %v", got, err)
	}
	for _, tc := range []struct {
		levels []string
		want   string
	}{
		{nil, "minimal"}, {[]string{"high"}, ""}, {[]string{"off", "medium"}, "off"}, {[]string{"none"}, "none"},
	} {
		s.harnessesCache = []runtime.DetectedHarness{{ID: a.Adapter, DefaultEffortLevels: []string{"minimal"}, ModelOptions: []runtime.ModelOption{{ID: a.Model, EffortLevels: tc.levels}}}}
		got, err := s.autoGroupEffort(context.Background(), a)
		if got != tc.want || errors.Is(err, errAutoEffort) != (tc.want == "") {
			t.Fatalf("%v: %q %v", tc, got, err)
		}
	}
}

func TestAutoGroupColdProbe(t *testing.T) {
	s := &Server{detectHarnessesFn: func(context.Context) []runtime.DetectedHarness {
		return []runtime.DetectedHarness{{ID: "deepseek", ModelOptions: []runtime.ModelOption{{ID: "probe", EffortLevels: []string{"low", "high"}}}}}
	}}
	got, err := s.autoGroupEffort(context.Background(), store.Agent{Adapter: "deepseek", Model: "probe", ReasoningEffort: "high"})
	if got != "low" || err != nil {
		t.Fatal(got, err)
	}
}

func TestAutoGroupModel(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	_, err = st.CreateAgent(ctx, store.Agent{ID: "tester", Name: "tester", DisplayName: "Tester", Adapter: "mock", Available: true, ReasoningEffort: "high"})
	if err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	mock := runtime.NewMockRunner()
	reg.Register("mock", mock)
	s := New(st, engine.New(st, reg), reg)
	defer s.Close()
	s.harnessesMu.Lock()
	s.harnessesCache = []runtime.DetectedHarness{{ID: "mock", DefaultEffortLevels: []string{"low", "high"}}}
	s.harnessesMu.Unlock()
	mock.Handler = func(_ context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		if req.ReasoningEffort != "low" {
			t.Errorf("effort %q", req.ReasoningEffort)
		}
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: `{"groups":[{"name":"Existing","ids":[1]},{"name":"New","ids":[2]}]}`})
	}
	got, err := s.classifyAuto(ctx, "tester", []string{"Existing"}, map[string]string{"a": "A", "b": "B"})
	if err != nil || len(got) != 1 || (got["a"] != "Existing" && got["b"] != "Existing") {
		t.Fatal(got, err)
	}
}
