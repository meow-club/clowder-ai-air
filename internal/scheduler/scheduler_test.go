package scheduler

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupSchedulerTest(t *testing.T) (*store.Store, *engine.Engine, *Scheduler) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "scheduler.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock",
		Name:        "mock",
		DisplayName: "MockCat",
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	sched := New(st, eng)
	return st, eng, sched
}

func TestSchedulerMissedRunSkippedAndDueRunFires(t *testing.T) {
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()

	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	sched.setNowFn(func() time.Time { return now })

	// 1. Stale schedule due 3 hours ago (> 2m grace) -> MUST skip & advance nextRunAt
	staleDue := now.Add(-3 * time.Hour)
	stale, err := st.CreateSchedule(ctx, store.Schedule{
		Name:         "missed-nightly",
		CronExpr:     "0 7 * * *",
		Timezone:     "UTC",
		Prompt:       "should be skipped",
		AgentIDs:     []string{"mock"},
		TopicMode:    store.ScheduleTopicReuse,
		FreshSession: true,
		Enabled:      true,
		NextRunAt:    &staleDue,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 2. Due 30 seconds ago (<= 2m grace) -> MUST fire!
	freshDue := now.Add(-30 * time.Second)
	fresh, err := st.CreateSchedule(ctx, store.Schedule{
		Name:         "due-now",
		CronExpr:     "0 10 * * *",
		Timezone:     "UTC",
		Prompt:       "run this prompt",
		AgentIDs:     []string{"mock"},
		TopicMode:    store.ScheduleTopicReuse,
		FreshSession: true,
		Enabled:      true,
		NextRunAt:    &freshDue,
	})
	if err != nil {
		t.Fatal(err)
	}

	sched.tick(ctx)
	eng.Wait()

	// Verify stale was skipped (LastRunAt still nil, NextRunAt advanced to tomorrow 07:00)
	gotStale, err := st.GetSchedule(ctx, stale.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotStale.LastRunAt != nil {
		t.Fatalf("expected stale schedule to be skipped, got LastRunAt=%v", gotStale.LastRunAt)
	}
	wantStaleNext := time.Date(2026, 12, 16, 7, 0, 0, 0, time.UTC)
	if gotStale.NextRunAt == nil || !gotStale.NextRunAt.Equal(wantStaleNext) {
		t.Fatalf("expected stale nextRunAt=%v, got %v", wantStaleNext, gotStale.NextRunAt)
	}

	// Verify fresh fired into a bound topic and produced a SenderSchedule message + agent reply
	deadline := time.Now().Add(3 * time.Second)
	var gotFresh store.Schedule
	for time.Now().Before(deadline) {
		gotFresh, _ = st.GetSchedule(ctx, fresh.ID)
		if gotFresh.LastTopicID != "" && gotFresh.LastStatus == "ok" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if gotFresh.LastTopicID == "" || gotFresh.TopicID == "" {
		t.Fatalf("expected fresh schedule to bind a topic, got %+v", gotFresh)
	}
	if gotFresh.LastStatus != "ok" {
		t.Fatalf("expected last_status=ok after agent completion, got %q (err=%q)", gotFresh.LastStatus, gotFresh.LastError)
	}
	msgs, err := st.ListMessages(ctx, gotFresh.TopicID, 0)
	if err != nil || len(msgs) < 2 {
		t.Fatalf("expected schedule trigger + agent reply messages, got %d (err=%v)", len(msgs), err)
	}
	if msgs[0].SenderType != store.SenderSchedule || msgs[0].ScheduleMeta == nil || msgs[0].ScheduleMeta.ScheduleID != fresh.ID {
		t.Fatalf("unexpected trigger message: %+v", msgs[0])
	}

	runs, err := st.ListScheduleRuns(ctx, fresh.ID, 10)
	if err != nil || len(runs) != 1 || runs[0].TopicID != gotFresh.TopicID {
		t.Fatalf("unexpected ListScheduleRuns: %+v err=%v", runs, err)
	}
}

func TestPaseoImportAndFreshSession(t *testing.T) {
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()

	dir := t.TempDir()
	raw := map[string]any{
		"id":     "abc123",
		"name":   "每日巡检",
		"prompt": "检查测试",
		"status": "active",
		"cadence": map[string]any{
			"type":       "cron",
			"expression": "0 3 * * *",
			"timezone":   "Asia/Shanghai",
		},
		"target": map[string]any{
			"type": "new-agent",
			"config": map[string]any{
				"provider": "mock",
				"cwd":      t.TempDir(),
			},
		},
	}
	b, _ := json.Marshal(raw)
	if err := os.WriteFile(filepath.Join(dir, "abc123.json"), b, 0o644); err != nil {
		t.Fatal(err)
	}

	imported, skipped, err := ImportPaseoSchedules(ctx, st, dir)
	if err != nil || len(imported) != 1 || skipped != 0 {
		t.Fatalf("ImportPaseoSchedules: imported=%d skipped=%d err=%v", len(imported), skipped, err)
	}
	// Re-import deduplicates by name
	imported2, skipped2, err := ImportPaseoSchedules(ctx, st, dir)
	if err != nil || len(imported2) != 0 || skipped2 != 1 {
		t.Fatalf("second ImportPaseoSchedules: imported=%d skipped=%d err=%v", len(imported2), skipped2, err)
	}

	// Verify RunNow works and creates/reuses topic
	sc := imported[0]
	tp1, _, err := sched.RunNow(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()

	// Seed a fake cli_session_id and verify freshSession clears it on second run
	if err := st.UpsertAgentSession(ctx, store.AgentSession{
		TopicID:      tp1.ID,
		AgentID:      "mock",
		CLISessionID: "stale-cli-sess",
	}); err != nil {
		t.Fatal(err)
	}
	tp2, _, err := sched.RunNow(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if tp2.ID != tp1.ID {
		t.Fatalf("expected reuse topic %s, got %s", tp1.ID, tp2.ID)
	}
	sess, err := st.GetAgentSession(ctx, tp1.ID, "mock")
	if err == nil && sess.CLISessionID == "stale-cli-sess" {
		t.Fatalf("expected stale CLI session to be cleared by freshSession")
	}
}

func TestSchedulerTickReconcilesStaleRunningStatus(t *testing.T) {
	st, _, sched := setupSchedulerTest(t)
	ctx := context.Background()

	tp, err := st.CreateTopic(ctx, store.Topic{
		Title:  "已结束的话题",
		Status: store.TopicIdle,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	future := time.Now().UTC().Add(time.Hour)
	sc, err := st.CreateSchedule(ctx, store.Schedule{
		Name:        "陈旧状态校准",
		CronExpr:    "0 3 * * *",
		Timezone:    "Asia/Shanghai",
		Prompt:      "检查状态",
		AgentIDs:    []string{"mock"},
		TopicMode:   store.ScheduleTopicReuse,
		TopicID:     tp.ID,
		LastTopicID: tp.ID,
		LastStatus:  "running",
		Enabled:     false, // Even paused schedules should reconcile stale running state
		NextRunAt:   &future,
	})
	if err != nil {
		t.Fatal(err)
	}

	sched.tick(ctx)

	got, err := st.GetSchedule(ctx, sc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.LastStatus != "ok" {
		t.Fatalf("expected stale running schedule to reconcile to ok on tick, got %q", got.LastStatus)
	}
}
