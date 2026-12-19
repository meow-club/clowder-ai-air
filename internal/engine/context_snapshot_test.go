package engine

import (
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"strings"
	"testing"
)

func TestDynamicContextSnapshot(t *testing.T) {
	a := store.Agent{Name: "A"}
	tp := store.Topic{}
	build := func() contextSnapshot { return BuildDynamicContextSnapshot(a, tp, nil, "memory", "fallback") }
	old := build()
	tp.Title = "renamed"
	a.Profile.UpdatedAt = "later"
	if build().hash != old.hash {
		t.Fatal("volatile fields")
	}
	a.Profile.Personality = "new tone"
	next := build()
	if next.forTurn(old.hash, i18n.LocaleZhCN, runtime.SystemPromptNativeMutable) != "" {
		t.Fatal("duplicate native context")
	}
	d := next.forTurn(old.hash, i18n.LocaleZhCN, "")
	if !strings.Contains(d, "new tone") || strings.Contains(d, "fallback") || next.forTurn("", i18n.LocaleZhCN, "") != "" || next.forTurn(next.hash, i18n.LocaleZhCN, "") != "" {
		t.Fatal(d)
	}
}
