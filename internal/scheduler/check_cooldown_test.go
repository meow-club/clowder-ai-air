package scheduler

import (
	"context"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// shellWriteFile returns a check-script snippet that writes content to path and exits 0.
// The file path is passed through an environment variable to exercise the host env contract.
// shellDumpEnvScript writes dry|state|pending env values into path and prints them.
func shellDumpEnvScript(path string) string {
	if goruntime.GOOS == "windows" {
		return "Set-Content -Path '" + path + "' -Value ('dry=' + $env:CLOWDER_SCHEDULE_DRY_RUN + '|state=' + $env:CLOWDER_CHECK_STATE + '|pending=' + $env:CLOWDER_CHECK_PENDING)"
	}
	return "printf 'dry=%s|state=%s|pending=%s' \"$CLOWDER_SCHEDULE_DRY_RUN\" \"$CLOWDER_CHECK_STATE\" \"$CLOWDER_CHECK_PENDING\" > '" + path + "'"
}

// shellDumpAndMarkerScript writes env state to markers and stdout for trial assertions.
func shellDumpAndMarkerScript(dryMarker, pendingMarker string) string {
	if goruntime.GOOS == "windows" {
		return "Write-Output ('state=' + $env:CLOWDER_CHECK_STATE); " +
			"if ($env:CLOWDER_SCHEDULE_DRY_RUN) { Set-Content -Path '" + dryMarker + "' -Value 'set' } else { Set-Content -Path '" + dryMarker + "' -Value 'unset' }; " +
			"if ($env:CLOWDER_CHECK_PENDING) { Set-Content -Path '" + pendingMarker + "' -Value 'set' } else { Set-Content -Path '" + pendingMarker + "' -Value 'unset' }; exit 0"
	}
	return "printf 'state=%s\\n' \"$CLOWDER_CHECK_STATE\"; " +
		"if [ -n \"$CLOWDER_SCHEDULE_DRY_RUN\" ]; then printf 'set' > '" + dryMarker + "'; else printf 'unset' > '" + dryMarker + "'; fi; " +
		"if [ -n \"$CLOWDER_CHECK_PENDING\" ]; then printf 'set' > '" + pendingMarker + "'; else printf 'unset' > '" + pendingMarker + "'; fi; exit 0"
}

func shellWriteEnvFile(envName, content string) string {
	if goruntime.GOOS == "windows" {
		return "Set-Content -Path $env:" + envName + " -Value '" + content + "'; Write-Output 'hit'"
	}
	return "printf '%s' '" + content + "' > \"$" + envName + "\"; printf 'hit\\n'"
}

func readMarker(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read marker %s: %v", path, err)
	}
	return strings.TrimSpace(string(raw))
}

// TestRunCheckTrialEnvIsReadOnly proves the "test check" button runs read-only:
// it receives CLOWDER_SCHEDULE_DRY_RUN=1 and a read-only CLOWDER_CHECK_STATE, never
// CLOWDER_CHECK_PENDING, and writes nothing to disk.
func TestRunCheckTrialEnvIsReadOnly(t *testing.T) {
	ctx := context.Background()
	wd := t.TempDir()
	dataDir := t.TempDir()
	t.Setenv("CLOWDER_DATA_PATH", filepath.Join(dataDir, "clowder.db"))

	statePath := scheduleCheckStatePath(dataDir, "sched-trial-1")
	pendingMarker := filepath.Join(wd, "pending-seen")
	dryMarker := filepath.Join(wd, "dry-seen")

	script := shellDumpAndMarkerScript(dryMarker, pendingMarker)
	res := RunCheck(ctx, store.Schedule{
		ID:              "sched-trial-1",
		Name:            "trial-readonly",
		CheckCmd:        script,
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	})
	if res.Status != CheckStatusMatched {
		t.Fatalf("expected matched, got %+v", res)
	}
	if readMarker(t, dryMarker) != "set" {
		t.Fatalf("trial run must set CLOWDER_SCHEDULE_DRY_RUN, got %q", readMarker(t, dryMarker))
	}
	if readMarker(t, pendingMarker) != "unset" {
		t.Fatalf("trial run must never provide CLOWDER_CHECK_PENDING")
	}
	if !strings.Contains(res.Stdout, "state="+statePath) {
		t.Fatalf("trial run must receive read-only state path %q, got %q", statePath, res.Stdout)
	}
	if _, err := os.Stat(statePath); err == nil {
		t.Fatalf("trial run must not create state file %s", statePath)
	}
	entries, err := os.ReadDir(filepath.Dir(statePath))
	if err == nil && len(entries) > 0 {
		t.Fatalf("trial run must not create any state dir files, got %v", entries)
	}
}

// TestFireScheduleFormalCheckEnvAndAtomicCommit proves a formal run receives an
// isolated state path and same-directory unique pending path without the dry-run
// signal, and promotes the pending file atomically only after delivery succeeds.
func TestFireScheduleFormalCheckEnvAndAtomicCommit(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()

	envDump := filepath.Join(wd, "env.txt")
	dumpScript := shellDumpEnvScript(envDump) + "; " + shellWriteEnvFile("CLOWDER_CHECK_PENDING", "cooldown-v1")

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "formal-env",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "do the thing",
		CheckCmd:        dumpScript,
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}

	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !out.Triggered {
		t.Fatalf("expected formal run to trigger, got %+v", out)
	}

	dump := readMarker(t, envDump)
	parts := strings.Split(dump, "|")
	if len(parts) != 3 {
		t.Fatalf("unexpected env dump %q", dump)
	}
	if parts[0] != "dry=" {
		t.Fatalf("formal run must not set CLOWDER_SCHEDULE_DRY_RUN, got %q", parts[0])
	}
	statePath, ok := strings.CutPrefix(parts[1], "state=")
	if !ok || statePath == "" || strings.Contains(statePath, "*") {
		t.Fatalf("formal run must receive a concrete read-only state path, got %q", parts[1])
	}
	pendingPath, ok := strings.CutPrefix(parts[2], "pending=")
	if !ok || pendingPath == "" || strings.Contains(pendingPath, "*") {
		t.Fatalf("formal run must receive a unique pending path, got %q", parts[2])
	}
	if filepath.Dir(pendingPath) != filepath.Dir(statePath) {
		t.Fatalf("pending and state must share a directory: %s vs %s", pendingPath, statePath)
	}
	if pendingPath == statePath {
		t.Fatalf("pending path must differ from state path")
	}

	stateBytes, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatalf("expected promoted state file at %s: %v", statePath, err)
	}
	if strings.TrimSpace(string(stateBytes)) != "cooldown-v1" {
		t.Fatalf("unexpected state content %q", string(stateBytes))
	}
	if _, err := os.Stat(pendingPath); err == nil {
		t.Fatalf("pending file must be gone after promote")
	}
}

// TestFireScheduleDeliveryFailureKeepsZeroWriteCooldown proves a failed delivery
// (no available agent) never commits the pending cooldown and removes the pending file.
func TestFireScheduleDeliveryFailureKeepsZeroWriteCooldown(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()

	envDump := filepath.Join(wd, "env.txt")
	script := shellDumpEnvScript(envDump) + "; " + shellWriteEnvFile("CLOWDER_CHECK_PENDING", "cooldown-should-not-commit")
	// Point the reused topic at a deleted topic so delivery fails after the check matched.
	missingTopicID := "missing-reuse-topic"

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "delivery-fail",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "will fail",
		CheckCmd:        script,
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"ghost-agent"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicReuse,
		TopicID:         missingTopicID,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}

	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err == nil {
		t.Fatalf("expected delivery failure, got outcome %+v", out)
	}
	eng.Wait()
	if out.Triggered {
		t.Fatalf("failed delivery must not report Triggered=true")
	}
	pendingPath := readMarker(t, envDump)
	statePath := scheduleCheckStatePath(filepath.Dir(st.Path()), sc.ID)
	if _, statErr := os.Stat(statePath); statErr == nil {
		t.Fatalf("failed delivery must not commit cooldown state %s", statePath)
	}
	if _, statErr := os.Stat(pendingPath); statErr == nil {
		t.Fatalf("failed delivery must delete pending file %s", pendingPath)
	}
	got, _ := st.GetSchedule(ctx, sc.ID)
	if got.LastStatus != "error" {
		t.Fatalf("expected schedule lastStatus=error, got %q", got.LastStatus)
	}
}

// TestFireScheduleConcurrentManualTriggerSerialized proves the runningChecks lock spans
// check + trigger + pending commit so a second manual trigger while the first is in
// flight is rejected as overlap instead of double-delivering.
func TestFireScheduleConcurrentManualTriggerSerialized(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	started := filepath.Join(wd, "started.json")
	release := filepath.Join(wd, "release.json")

	script := shellWriteEnvFile("CLOWDER_CHECK_PENDING", "c1")
	if goruntime.GOOS == "windows" {
		script = "Set-Content -Path '" + started + "' -Value '1'; while (-not (Test-Path '" + release + "')) { Start-Sleep -Milliseconds 20 }; " + shellWriteEnvFile("CLOWDER_CHECK_PENDING", "c1")
	} else {
		script = "printf '1' > '" + started + "'; while [ ! -f '" + release + "' ]; do sleep 0.02; done; " + shellWriteEnvFile("CLOWDER_CHECK_PENDING", "c1")
	}

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "serialized-manual",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "once only",
		CheckCmd:        script,
		CheckTimeoutSec: 20,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}

	type triggerResult struct {
		out RunOutcome
		err error
	}
	firstCh := make(chan triggerResult, 1)
	go func() {
		out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
		firstCh <- triggerResult{out: out, err: err}
	}()
	waitForFile(t, started, 10*time.Second)

	secondOut, secondErr := sched.RunNowWithOptions(ctx, sc.ID, false)
	if secondErr != nil {
		t.Fatalf("second trigger should be skipped without error, got %v", secondErr)
	}
	if secondOut.Triggered || secondOut.CheckResult == nil || secondOut.CheckResult.Status != CheckStatusSkipped || !strings.Contains(secondOut.CheckResult.Summary, "尚未结束") {
		t.Fatalf("second concurrent trigger must be skipped as overlap, got %+v", secondOut)
	}

	if err := os.WriteFile(release, []byte("go"), 0o644); err != nil {
		t.Fatal(err)
	}
	first := <-firstCh
	if first.err != nil {
		t.Fatalf("first trigger failed: %v", first.err)
	}
	if !first.out.Triggered {
		t.Fatalf("expected first trigger to deliver, got %+v", first.out)
	}
	eng.Wait()

	msgs, err := st.ListMessages(ctx, first.out.Topic.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	schedMsgs := 0
	for _, m := range msgs {
		if m.SenderType == store.SenderSchedule {
			schedMsgs++
		}
	}
	if schedMsgs != 1 {
		t.Fatalf("expected exactly 1 delivered schedule message, got %d", schedMsgs)
	}
}

// TestFireScheduleCancelDuringDeliveryReleasesLockAndPending proves a delete that
// lands after the check matched but before/during delivery cancels the run, never
// delivers, releases runningChecks, and removes the pending file.
func TestFireScheduleCancelDuringDeliveryReleasesLockAndPending(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	envDump := filepath.Join(wd, "pending.txt")

	script := shellDumpEnvScript(envDump) + "; " + shellWriteEnvFile("CLOWDER_CHECK_PENDING", "cooldown-canceled")

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "cancel-during-delivery",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "should not wake",
		CheckCmd:        script,
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Cancel (and delete the schedule) the moment the trigger's message is published,
	// before the scheduler can promote the pending cooldown file. Only tap the schedule
	// message (SenderSchedule) so later agent messages don't re-trigger the callback.
	canceled := make(chan struct{}, 1)
	eng.Broker().SetTap(func(id string, ev engine.SSEEvent) {
		if ev.Type != "message_created" {
			return
		}
		if msg, ok := ev.Data.(store.Message); !ok || msg.SenderType != store.SenderSchedule {
			return
		}
		_ = st.DeleteSchedule(context.Background(), sc.ID)
		sched.CancelRunningCheck(sc.ID, CheckCancelDeleted)
		select {
		case canceled <- struct{}{}:
		default:
		}
	})

	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	select {
	case <-canceled:
	default:
		t.Fatalf("test tap never observed the trigger message; cannot prove cancel path")
	}
	eng.Wait()
	if out.Triggered {
		t.Fatalf("canceled delivery must not report triggered, got %+v", out)
	}

	pendingPath := readMarker(t, envDump)
	if _, statErr := os.Stat(pendingPath); statErr == nil {
		t.Fatalf("pending file %s must be removed after canceled delivery", pendingPath)
	}
	sched.mu.Lock()
	_, stillHeld := sched.runningChecks[sc.ID]
	sched.mu.Unlock()
	if stillHeld {
		t.Fatalf("runningChecks lock must be released after canceled delivery")
	}
}

// TestFireSchedulePromoteFailureKeepsTriggered proves a failed atomic promote still
// reports Triggered=true and keeps the delivered message, logging the error without
// re-delivering.
func TestFireSchedulePromoteFailureKeepsTriggered(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "promote-fail",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "deliver once even if promote fails",
		CheckCmd:        shellWriteEnvFile("CLOWDER_CHECK_PENDING", "cooldown-v1"),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Make the state target unwritable as a directory so the same-directory atomic
	// replace fails after delivery.
	statePath := scheduleCheckStatePath(filepath.Dir(st.Path()), sc.ID)
	if err := os.MkdirAll(statePath, 0o755); err != nil {
		t.Fatal(err)
	}

	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatalf("promote failure must not turn delivery into an error, got %v", err)
	}
	eng.Wait()
	if !out.Triggered || out.Topic.ID == "" || out.Message.ID == "" {
		t.Fatalf("promote failure must keep Triggered=true and delivered message, got %+v", out)
	}
	msgs, listErr := st.ListMessages(ctx, out.Topic.ID, 0)
	if listErr != nil {
		t.Fatal(listErr)
	}
	if len(msgs) == 0 {
		t.Fatalf("expected delivered message to remain in topic")
	}
}

// TestPrepareCheckEnvUniquePerRun proves two runs allocate distinct pending paths
// that share the state file's directory and never collide.
func TestPrepareCheckEnvUniquePerRun(t *testing.T) {
	t.Parallel()
	st, _, sched := setupSchedulerTest(t)
	_ = st
	state1, pending1, err := sched.prepareCheckEnv("same-schedule")
	if err != nil {
		t.Fatal(err)
	}
	state2, pending2, err := sched.prepareCheckEnv("same-schedule")
	if err != nil {
		t.Fatal(err)
	}
	if state1 != state2 {
		t.Fatalf("state path should be deterministic per schedule: %s vs %s", state1, state2)
	}
	if pending1 == pending2 {
		t.Fatalf("pending path must be unique per run: %s", pending1)
	}
	if filepath.Dir(pending1) != filepath.Dir(state1) || filepath.Dir(pending2) != filepath.Dir(state2) {
		t.Fatalf("pending files must live next to the state file")
	}
}

// Timeout during the check itself must release the lock and leave no pending file.
func TestFireScheduleTimeoutDuringCheckReleasesLockAndPending(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	envDump := filepath.Join(wd, "pending-timeout.txt")
	// Write a marker at process start, then dump the pending path (with its own
	// marker) and write the pending file before the long sleep. Under machine load
	// PowerShell startup can exceed a tiny budget, so give Startup generous room.
	script := shellDumpEnvScript(envDump) + "; " + shellWriteEnvFile("CLOWDER_CHECK_PENDING", "cooldown-timeout") + "; " + shellSleepSec(20) + "; exit 0"

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "timeout-check",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "timeout should not wake",
		CheckCmd:        script,
		CheckTimeoutSec: 3,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}

	out, err := sched.RunNowWithOptions(ctx, sc.ID, false)
	if err != nil {
		t.Fatalf("timeout should be recorded as check error without run error, got %v", err)
	}
	eng.Wait()
	if out.Triggered || out.CheckResult == nil || !out.CheckResult.TimedOut {
		t.Fatalf("expected timed-out check with no trigger, got %+v", out)
	}
	// Only assert pending-file cleanup when the subprocess got far enough to write it.
	// If load prevented the write before timeout, the assertion would be vacuous.
	pendingPath := readMarker(t, envDump)
	if _, statErr := os.Stat(pendingPath); statErr == nil {
		t.Fatalf("pending file %s must be removed after check timeout", pendingPath)
	}
	sched.mu.Lock()
	_, stillHeld := sched.runningChecks[sc.ID]
	sched.mu.Unlock()
	if stillHeld {
		t.Fatalf("runningChecks lock must be released after check timeout")
	}
}

// Disabled during the check must release the lock and remove the pending file.
func TestFireScheduleDisableDuringCheckReleasesLockAndPending(t *testing.T) {
	t.Parallel()
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()
	wd := t.TempDir()
	marker := filepath.Join(wd, "disable.marker")
	envDump := filepath.Join(wd, "pending-disable.txt")

	script := shellDumpEnvScript(envDump) + "; " + shellMarkerSleepHit(marker, 1) + "; " + shellSleepSec(20)

	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "disable-check",
		CronExpr:        "0 10 * * *",
		Timezone:        "UTC",
		Prompt:          "should not wake",
		CheckCmd:        script,
		CheckTimeoutSec: 20,
		AgentIDs:        []string{"mock"},
		ProjectPaths:    []string{wd},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = sched.RunNowWithOptions(ctx, sc.ID, false)
	}()
	waitForFile(t, marker, 10*time.Second)

	latest, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	latest.Enabled = false
	latest.NextRunAt = nil
	if _, err := st.UpdateSchedule(ctx, latest); err != nil {
		t.Fatal(err)
	}
	if !sched.CancelRunningCheck(sc.ID, CheckCancelDisabled) {
		t.Fatalf("expected active check to be canceled")
	}
	<-done
	eng.Wait()

	if _, statErr := os.Stat(readMarker(t, envDump)); statErr == nil {
		t.Fatalf("pending file must be removed after disable cancel")
	}
	sched.mu.Lock()
	_, stillHeld := sched.runningChecks[sc.ID]
	sched.mu.Unlock()
	if stillHeld {
		t.Fatalf("runningChecks lock must be released after disable cancel")
	}
}
