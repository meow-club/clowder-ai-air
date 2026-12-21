package server

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func (in repoInspection) recheck(target storage.Entry, old worktreeEntryView, base string, key storage.PRKey, proof storage.Proof) func(context.Context) error {
	return func(ctx context.Context) error {
		start := time.Now()
		defer func() { log.Printf("worktree recheck elapsed=%s", time.Since(start)) }()
		for _, v := range in.views(ctx, "", &target) {
			if v.MainBranch != base {
				continue
			}
			for _, w := range v.Worktrees {
				if w.IsMain || w.Prunable || w.Head != old.Head || w.Branch != old.Branch || removalPathKey(w.Path) != removalPathKey(old.Path) {
					continue
				}
				if old.PRNumber > 0 && !applyProof(ctx, v, &w, key, proof) {
					return storage.ErrUnsafe
				}
				if w.Removable {
					return nil
				}
			}
		}
		return storage.ErrUnsafe
	}
}

func removalMessage(err error) string {
	var failure *storage.WorktreeError
	if errors.As(err, &failure) {
		switch failure.Reason {
		case "partial_removed":
			return "Git 登记已移除，目录仍有残留，已保留分支"
		case "remove_timeout":
			return "移除超时，请刷新确认结果"
		case "junction_blocked":
			return "无法安全解除链接，已停止清理：" + failure.File
		case "in_use":
			return "文件被占用：" + failure.File
		}
	}
	return "无法安全移除工位，请刷新并检查工位状态"
}

func removalFailure(reason, file string, err error) error {
	return &storage.WorktreeError{WorktreeResult: storage.WorktreeResult{Reason: reason, File: file}, Err: err}
}

func removeWorktree(ctx context.Context, main, base string, wt worktreeEntryView, branch *storage.BranchResult, check func(context.Context) error) error {
	if wt.IsMain || !wt.Removable || ctx.Err() != nil {
		return storage.ErrUnsafe
	}
	if wt.Prunable {
		_, err := runGit(ctx, main, "worktree", "prune")
		return err
	}
	runCtx := ctx
	ctx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	root, err := os.Lstat(wt.Path)
	if err != nil {
		return err
	}
	if !root.IsDir() || root.Mode()&os.ModeSymlink != 0 {
		return storage.ErrUnsafe
	}
	validate := func() error {
		fi, err := os.Lstat(wt.Path)
		if err != nil {
			return err
		}
		if !os.SameFile(root, fi) {
			return storage.ErrUnsafe
		}
		head, err := runGit(ctx, wt.Path, "rev-parse", "HEAD")
		if err != nil {
			return err
		}
		if strings.TrimSpace(string(head)) != wt.Head {
			return storage.ErrUnsafe
		}
		if check != nil {
			return check(ctx)
		}
		return nil
	}
	start := time.Now()
	changed, err := unlinkJunctions(ctx, wt.Path, validate)
	log.Printf("worktree junctions elapsed=%s changed=%t", time.Since(start), changed)
	if err == nil {
		err = validate()
	}
	if err != nil {
		if changed {
			file := ""
			var failure *storage.WorktreeError
			if errors.As(err, &failure) {
				file = failure.File
			}
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return removalFailure("remove_timeout", file, errors.Join(err, ctx.Err()))
			}
			return removalFailure("remove_failed", file, err)
		}
		return err
	}
	start = time.Now()
	cmd := procutil.CommandContextTree(ctx, "git", "-C", main, "-c", "core.fsmonitor=false", "worktree", "remove", wt.Path)
	cmd.Env = gitCommandEnv()
	cmd.WaitDelay = 2 * time.Second
	err = cmd.Run()
	if ctx.Err() != nil {
		err = errors.Join(ctx.Err(), err)
	}
	log.Printf("worktree remove elapsed=%s err=%v", time.Since(start), err)
	return confirmRemoval(runCtx, main, base, wt, branch, err)
}

func confirmRemoval(ctx context.Context, main, base string, wt worktreeEntryView, branch *storage.BranchResult, cause error) error {
	_, diskErr := os.Lstat(wt.Path)
	git, list, err := listProjectGitWorktrees(ctx, main)
	registered := !git || len(list) == 0
	for _, w := range list {
		if procutil.SamePath(w.Path, wt.Path) || removalPathKey(w.Path) == removalPathKey(wt.Path) {
			registered = true
			break
		}
	}
	if err == nil && !registered && os.IsNotExist(diskErr) {
		finishBranch(ctx, main, base, wt, branch)
		return nil
	}
	if errors.Is(cause, context.DeadlineExceeded) {
		return removalFailure("remove_timeout", "", cause)
	}
	cause = fmt.Errorf("git worktree remove: %w", errors.Join(cause, err, diskErr, storage.ErrUnsafe))
	if err == nil && !registered && diskErr == nil {
		return removalFailure("partial_removed", "", cause)
	}
	return storage.DiagnoseRemoval(ctx, wt.Path, cause)
}
