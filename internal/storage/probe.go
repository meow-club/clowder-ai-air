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
	remaining := 10000
	var visit func(string, os.FileInfo)
	visit = func(path string, fi os.FileInfo) {
		remaining--
		if link(fi) {
			return
		}
		paths = append(paths, path)
		if !fi.IsDir() || remaining <= 0 || ctx.Err() != nil {
			return
		}
		dir, err := os.Open(path)
		if err != nil {
			return
		}
		defer dir.Close()
		for remaining > 0 && ctx.Err() == nil {
			batch, readErr := dir.ReadDir(min(128, remaining))
			for _, item := range batch {
				if remaining <= 0 || ctx.Err() != nil {
					return
				}
				info, err := item.Info()
				if err != nil {
					remaining--
					continue
				}
				visit(filepath.Join(path, item.Name()), info)
			}
			if readErr != nil {
				return
			}
		}
	}
	if ctx.Err() == nil {
		if fi, err := os.Lstat(root); err == nil {
			visit(root, fi)
		}
	}
	if len(paths) > 0 && ctx.Err() == nil {
		probeUsage(ctx, paths, &r)
		if r.File != "" {
			if rel, err := filepath.Rel(root, r.File); err == nil {
				r.File = rel
			}
		}
	}
	return &WorktreeError{WorktreeResult: r, Err: cause}
}
