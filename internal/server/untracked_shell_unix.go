//go:build !windows

package server

import (
	"context"
	"os"
	"path/filepath"

	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func (s *Server) storageRemoveUntrackedShell(ctx context.Context, e storage.Entry) error {
	if err := s.verifyUntrackedShellTarget(ctx, e); err != nil {
		return err
	}
	fi, err := os.Lstat(e.Path)
	if err != nil {
		return storage.ErrUnsafe
	}
	if e.Category == storage.UntrackedEmptyDir {
		if storage.IsLink(fi) || !fi.IsDir() {
			return storage.ErrUnsafe
		}
		items, err := os.ReadDir(e.Path)
		if err != nil || len(items) != 0 {
			return storage.ErrUnsafe
		}
		return os.Remove(e.Path)
	}
	if e.Category != storage.UntrackedLinkShell {
		return storage.ErrUnsafe
	}
	if storage.IsLink(fi) {
		return os.Remove(e.Path)
	}
	if !fi.IsDir() {
		return storage.ErrUnsafe
	}
	items, err := os.ReadDir(e.Path)
	if err != nil || len(items) != 1 {
		return removalFailure("junction_blocked", ".", storage.ErrUnsafe)
	}
	var linkPath string
	var emptyDirs []string
	switch items[0].Name() {
	case "node_modules":
		linkPath = filepath.Join(e.Path, "node_modules")
		emptyDirs = []string{e.Path}
	case "web":
		webDir := filepath.Join(e.Path, "web")
		wfi, err := os.Lstat(webDir)
		if err != nil || storage.IsLink(wfi) || !wfi.IsDir() {
			return removalFailure("junction_blocked", "web", storage.ErrUnsafe)
		}
		webItems, err := os.ReadDir(webDir)
		if err != nil || len(webItems) != 1 || webItems[0].Name() != "node_modules" {
			return removalFailure("junction_blocked", "web", storage.ErrUnsafe)
		}
		linkPath = filepath.Join(webDir, "node_modules")
		emptyDirs = []string{webDir, e.Path}
	default:
		return removalFailure("junction_blocked", items[0].Name(), storage.ErrUnsafe)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	lfi, err := os.Lstat(linkPath)
	if err != nil || !storage.IsLink(lfi) {
		return removalFailure("junction_blocked", linkPath, storage.ErrUnsafe)
	}
	if err := os.Remove(linkPath); err != nil {
		return err
	}
	for _, dir := range emptyDirs {
		if err := os.Remove(dir); err != nil {
			return err
		}
	}
	return nil
}
