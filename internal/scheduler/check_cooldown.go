package scheduler

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	checkStateDirName = "schedule-checks"
	checkStateSuffix  = ".state.json"
)

// defaultDataDir mirrors localserver.DefaultDBPath so the read-only trial path
// derives the same schedule-check state file the host manages: CLOWDER_DATA_PATH
// when set, otherwise ~/.clowder-l/clowder.db.
func defaultDBPath() string {
	if v := strings.TrimSpace(os.Getenv("CLOWDER_DATA_PATH")); v != "" {
		return v
	}
	return filepath.Join(procutil.HostHomeDir(), ".clowder-l", "clowder.db")
}

// defaultDataDir resolves the host data directory (the SQLite database's parent).
func defaultDataDir() (string, error) {
	dataPath := defaultDBPath()
	if dataPath == "" || dataPath == ":memory:" {
		return "", fmt.Errorf("data path is not configured")
	}
	abs, err := filepath.Abs(dataPath)
	if err != nil {
		return "", err
	}
	return filepath.Dir(abs), nil
}

// trialCheckStatePath returns the read-only state path for the "test check" button.
// When the environment has no data dir the trial runs without a state path.
func trialCheckStatePath(scheduleID string) (string, error) {
	if strings.TrimSpace(scheduleID) == "" {
		return "", nil
	}
	dir, err := defaultDataDir()
	if err != nil {
		return "", err
	}
	return scheduleCheckStatePath(dir, scheduleID), nil
}

// scheduleDataDir returns the directory next to the SQLite database that holds
// host-owned schedule check state (never SQLite — ADR 015 keeps no schedule run table).
func (s *Scheduler) scheduleDataDir() (string, error) {
	if s.store == nil {
		return "", fmt.Errorf("scheduler store is not configured")
	}
	dataPath := strings.TrimSpace(s.store.Path())
	if dataPath == "" || dataPath == ":memory:" {
		return "", fmt.Errorf("schedule check state requires a file-backed database")
	}
	abs, err := filepath.Abs(dataPath)
	if err != nil {
		return "", err
	}
	return filepath.Dir(abs), nil
}

// scheduleCheckStatePath returns the deterministic host-owned state file path for
// one schedule inside dir. The schedule ID is hashed into the file name so arbitrary
// IDs can never escape the directory.
func scheduleCheckStatePath(dir, scheduleID string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(scheduleID)))
	return filepath.Join(dir, checkStateDirName, hex.EncodeToString(sum[:16])+checkStateSuffix)
}

// prepareCheckEnv allocates the per-run pending path for a formal check and returns
// the read-only state path. The pending file is a unique path in the same directory
// as the state file; the check script creates it directly.
func (s *Scheduler) prepareCheckEnv(scheduleID string) (statePath, pendingPath string, err error) {
	if strings.TrimSpace(scheduleID) == "" {
		return "", "", fmt.Errorf("schedule id is required for check state isolation")
	}
	dir, err := s.scheduleDataDir()
	if err != nil {
		return "", "", err
	}
	statePath = scheduleCheckStatePath(dir, scheduleID)
	stateDir := filepath.Dir(statePath)
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		return "", "", fmt.Errorf("create check state dir: %w", err)
	}
	runID := strings.ReplaceAll(uuid.NewString(), "-", "")
	pendingPath = filepath.Join(stateDir, fmt.Sprintf("pending-%s-%s.json", shortScheduleID(scheduleID), runID))
	return statePath, pendingPath, nil
}

func shortScheduleID(scheduleID string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(scheduleID)))
	return hex.EncodeToString(sum[:6])
}

// atomicReplaceFile atomically replaces target with src on the same filesystem,
// reusing the repository Windows-safe rename helper (retries transient sharing errors).
func atomicReplaceFile(src, target string) error {
	if err := procutil.RenameWithRetry(src, target); err != nil {
		return err
	}
	return nil
}

// cleanupCheckPending removes any per-run pending file left behind by a check run
// whose schedule never committed the result (cancel, timeout, delete, disable, or
// delivery failure). The pending glob is scoped to this schedule's directory and ID.
func cleanupCheckPending(dir, scheduleID string) {
	if strings.TrimSpace(dir) == "" || strings.TrimSpace(scheduleID) == "" {
		return
	}
	matches, err := filepath.Glob(filepath.Join(dir, checkStateDirName, fmt.Sprintf("pending-%s-*.json", shortScheduleID(scheduleID))))
	if err != nil {
		return
	}
	for _, match := range matches {
		if rmErr := procutil.Remove(match); rmErr != nil && !os.IsNotExist(rmErr) {
			applog.Warn("scheduler", "check.pending_cleanup_failed", "id", applog.ShortID(scheduleID), "file", filepath.Base(match), "err", rmErr)
		}
	}
}

// formalCheckRun owns the coalescing lock, the host-isolated state/pending paths,
// and their cleanup for one conditional fireSchedule invocation. The lock spans
// check -> trigger -> pending commit so a second manual/tick trigger cannot race
// into duplicate delivery.
type formalCheckRun struct {
	s          *Scheduler
	scheduleID string
	entry      *runningCheck
	statePath  string
	pendingDir string
	stage      string
}

func (r *formalCheckRun) begin(parent context.Context, scheduleID string) (context.Context, bool) {
	if r == nil {
		return parent, false
	}
	r.scheduleID = scheduleID
	checkCtx, entry, ok := r.s.beginCheck(parent, scheduleID)
	if !ok {
		return nil, false
	}
	r.entry = entry
	return checkCtx, true
}

func (r *formalCheckRun) reason() CheckCancelReason {
	if r == nil || r.entry == nil {
		return ""
	}
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	return r.entry.reason
}

func (r *formalCheckRun) prepare(statePath, pendingPath, pendingDir string) {
	if r == nil {
		return
	}
	r.statePath, r.pendingDir = statePath, pendingDir
	r.stage = pendingPath
}

func (r *formalCheckRun) release() {
	if r == nil || r.entry == nil {
		return
	}
	r.s.endCheck(r.scheduleID, r.entry)
	r.entry = nil
	cleanupCheckPending(r.pendingDir, r.scheduleID)
}

// hostEnvPairs returns the variable names among names that the host process
// already defines, so a caller can warn that the host will override them.
func hostEnvPairs(names ...string) []string {
	var set []string
	for _, name := range names {
		if _, ok := os.LookupEnv(name); ok {
			set = append(set, name)
		}
	}
	return set
}

// commitFormalCheckCooldown promotes the run's pending cooldown state to the
// schedule's state file after delivery succeeded. Any failure is logged and
// surfaced as a warning; it never re-delivers the already-published message.
func commitFormalCheckCooldown(sc store.Schedule, tp store.Topic, statePath, pendingPath string) {
	if _, statErr := os.Stat(pendingPath); statErr != nil {
		applog.Warn("scheduler", "check.pending_missing", "id", applog.ShortID(sc.ID), "name", sc.Name, "topic", applog.ShortID(tp.ID))
		return
	}
	if promoteErr := atomicReplaceFile(pendingPath, statePath); promoteErr != nil {
		applog.Error("scheduler", "check.pending_promote_failed", "id", applog.ShortID(sc.ID), "name", sc.Name, "topic", applog.ShortID(tp.ID), "err", promoteErr)
		// The message is already delivered; keep Triggered=true and never re-send.
		return
	}
	applog.Info("scheduler", "check.pending_promoted", "id", applog.ShortID(sc.ID), "name", sc.Name, "topic", applog.ShortID(tp.ID))
}

// runFormalCheck executes the host-observed formal pre-flight check for a schedule
// and returns the CheckResult plus whether the check matched (wake allowed).
func (s *Scheduler) runFormalCheck(ctx context.Context, sc store.Schedule, manual bool, runAt time.Time, run *formalCheckRun) (CheckResult, bool, store.Schedule, error) {
	formalCheckCtx, ok := run.begin(ctx, sc.ID)
	if !ok {
		res := CheckResult{Status: CheckStatusSkipped, Summary: "上一次检查尚未结束，已跳过"}
		applog.Info("scheduler", "check.skipped_overlap", "id", applog.ShortID(sc.ID), "name", sc.Name)
		return res, false, sc, nil
	}

	// Re-check store after registering in runningChecks so a delete/pause that
	// landed right before begin avoids spawning the check subprocess at all.
	if abort, _, summary, latest, err := s.checkScheduleAbortState(ctx, sc, manual, ""); err != nil {
		run.release()
		return CheckResult{}, false, sc, err
	} else if abort {
		run.release()
		res := CheckResult{Status: CheckStatusSkipped, Summary: summary}
		return res, false, sc, nil
	} else if latest.ID != "" {
		sc = latest
	}

	statePath, pendingPath, prepErr := s.prepareCheckEnv(sc.ID)
	if prepErr != nil {
		run.release()
		msg := "前置检查状态目录不可用：" + prepErr.Error()
		applog.Error("scheduler", "check.state_dir_failed", "id", applog.ShortID(sc.ID), "name", sc.Name, "err", prepErr)
		_ = s.store.UpdateScheduleCheckState(ctx, sc.ID, runAt, CheckStatusError, msg)
		_ = s.store.UpdateScheduleRunState(ctx, sc.ID, &runAt, "error", msg, sc.LastTopicID, "")
		s.publishChanged()
		return CheckResult{}, false, sc, prepErr
	}
	run.prepare(statePath, pendingPath, filepath.Dir(statePath))

	// Formal runs get the host-isolated read-only state and a unique pending path;
	// they never receive the dry-run signal. The trial/test path uses RunCheck.
	res := runCheckWithEnv(formalCheckCtx, sc, checkEnvOptions{statePath: statePath, pendingPath: pendingPath})
	if cancelReason := run.reason(); cancelReason != "" {
		deleted := cancelReason == CheckCancelDeleted
		summary := "任务已暂停，已取消"
		if deleted {
			summary = "任务已删除，已取消"
		}
		run.release()
		res.Status = CheckStatusSkipped
		res.Summary = summary
		if !deleted {
			_ = s.store.UpdateScheduleCheckState(ctx, sc.ID, runAt, CheckStatusSkipped, summary)
			s.publishChanged()
			applog.Info("scheduler", "check.canceled_disabled", "id", applog.ShortID(sc.ID), "name", sc.Name, "durMs", res.DurationMS)
		}
		return res, false, sc, nil
	}

	abort, _, summary, latest, err := s.checkScheduleAbortState(ctx, sc, manual, "")
	if err != nil {
		run.release()
		return res, false, sc, err
	}
	if abort {
		run.release()
		res.Status = CheckStatusSkipped
		res.Summary = summary
		return res, false, sc, nil
	}
	if latest.ID != "" {
		sc = latest
	}
	return res, res.Status == CheckStatusMatched, sc, nil
}

// checkBusySkipOutcome skips a recurring conditional trigger while the previous
// wake is still actively running in its topic. Manual triggers and infinite mode
// are never limited by this guard.
func (s *Scheduler) checkBusySkipOutcome(ctx context.Context, sc store.Schedule, manual bool, runAt time.Time) *RunOutcome {
	if manual || s.engine == nil {
		return nil
	}
	activeTopicID := strings.TrimSpace(sc.TopicID)
	if activeTopicID == "" {
		activeTopicID = strings.TrimSpace(sc.LastTopicID)
	}
	if activeTopicID == "" || len(s.engine.ActiveAgents(activeTopicID)) == 0 {
		return nil
	}
	const summary = "上一轮仍在执行，已跳过"
	res := CheckResult{Status: CheckStatusSkipped, Summary: summary}
	_ = s.store.UpdateScheduleCheckState(ctx, sc.ID, runAt, CheckStatusSkipped, summary)
	s.publishChanged()
	applog.Info("scheduler", "check.skipped_busy", "id", applog.ShortID(sc.ID), "name", sc.Name, "topic", applog.ShortID(activeTopicID))
	return &RunOutcome{Triggered: false, CheckResult: &res}
}

// recordCheckOutcome persists the check result and emits the matching failure or
// recovery notice for a non-matched check. Matched runs only persist state here.
func (s *Scheduler) recordCheckOutcome(ctx context.Context, sc store.Schedule, runAt time.Time, res CheckResult) {
	prevStatus, prevSummary := sc.LastCheckStatus, sc.LastCheckSummary
	_ = s.store.UpdateScheduleCheckState(ctx, sc.ID, runAt, res.Status, res.Summary)
	s.publishChanged()
	if res.Status == CheckStatusMatched {
		applog.Info("scheduler", "check.matched", "id", applog.ShortID(sc.ID), "name", sc.Name, "durMs", res.DurationMS, "outBytes", len(res.Stdout))
		return
	}
	if res.Status == CheckStatusError {
		applog.Warn("scheduler", "check.error", "id", applog.ShortID(sc.ID), "name", sc.Name, "exit", res.ExitCode, "summary", res.Summary)
		if s.engine != nil && shouldNotifyScheduleFailure(prevStatus, prevSummary, res.Summary) {
			s.engine.NotifyScheduleFailure(ctx, resolveScheduleFailureTopicID(sc), sc, engine.ScheduleFailureStageCheck, res.Summary, checkFailureDetail(res))
		}
		return
	}
	applog.Info("scheduler", "check.skipped", "id", applog.ShortID(sc.ID), "name", sc.Name, "exit", res.ExitCode, "durMs", res.DurationMS)
	if prevStatus == CheckStatusError && s.engine != nil {
		s.engine.ClearScheduleFailureStatus(ctx, resolveScheduleFailureTopicID(sc), sc)
	}
}
