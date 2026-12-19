package storage

import (
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestJunction(t *testing.T) {
	root := t.TempDir()
	file(t, filepath.Join(root, "file"))
	alias := filepath.Join(root, "link")
	if out, err := procutil.Command("cmd", "/c", "mklink", "/J", alias, root).CombinedOutput(); err != nil {
		t.Fatal(string(out), err)
	}
	v := scanRoots(t.Context(), Sources{}, []Entry{{Path: root}, {Path: alias}}, 100, nil)
	if v.Files != 1 || v.SkippedCount != 1 {
		t.Fatal(v)
	}
}
