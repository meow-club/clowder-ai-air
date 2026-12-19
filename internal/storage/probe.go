package storage

import (
	"context"
	"os"
	"path/filepath"
	"time"
)

// DiagnoseRemoval only runs after Git failed. Never infer occupancy from a generic permission error.
func DiagnoseRemoval(ctx context.Context, root string, cause error) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	r := WorktreeResult{Reason: "remove_failed"}
	var paths []string
	visited := 0
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if ctx.Err() != nil || visited >= 10000 {
			return filepath.SkipAll
		}
		if err != nil {
			return err
		}
		visited++
		fi, err := d.Info()
		if err != nil {
			return err
		}
		if link(fi) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		paths = append(paths, path)
		return nil
	})
	if err == nil && ctx.Err() == nil {
		probeUsage(ctx, paths, &r)
		if r.File != "" {
			if rel, err := filepath.Rel(root, r.File); err == nil {
				r.File = rel
			}
		}
	}
	return &WorktreeError{WorktreeResult: r, Err: cause}
}
