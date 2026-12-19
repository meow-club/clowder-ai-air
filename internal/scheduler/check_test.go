package scheduler

import (
	"context"
	goruntime "runtime"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func shellEchoExit(msg string, code int) string {
	if goruntime.GOOS == "windows" {
		if msg == "" {
			return "exit " + itoa(code)
		}
		return "Write-Output '" + msg + "'; exit " + itoa(code)
	}
	if msg == "" {
		return "exit " + itoa(code)
	}
	return "printf '%s\\n' '" + msg + "'; exit " + itoa(code)
}

func shellStderrExit(msg string, code int) string {
	if goruntime.GOOS == "windows" {
		return "[Console]::Error.WriteLine('" + msg + "'); exit " + itoa(code)
	}
	return "printf '%s\\n' '" + msg + "' >&2; exit " + itoa(code)
}

func shellSleepSec(sec int) string {
	if goruntime.GOOS == "windows" {
		return "Start-Sleep -Seconds " + itoa(sec)
	}
	return "sleep " + itoa(sec)
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func TestRunCheckExitCodeContract(t *testing.T) {
	ctx := context.Background()
	wd := t.TempDir()

	// 1. exit 0 -> matched with stdout
	res := RunCheck(ctx, store.Schedule{
		Name:            "match-test",
		CheckCmd:        shellEchoExit("ALERT: build failed", 0),
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	})
	if res.Status != CheckStatusMatched || res.ExitCode != 0 || res.Stdout != "ALERT: build failed" {
		t.Fatalf("expected matched exit 0, got %+v", res)
	}
	if res.WorkingDir != wd {
		t.Fatalf("expected workingDir %q, got %q", wd, res.WorkingDir)
	}

	// 2. exit 1 -> skipped
	res = RunCheck(ctx, store.Schedule{
		Name:            "skip-test",
		CheckCmd:        shellEchoExit("nothing new", 1),
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	})
	if res.Status != CheckStatusSkipped || res.ExitCode != 1 {
		t.Fatalf("expected skipped exit 1, got %+v", res)
	}

	// 3. exit 2 -> error with stderr
	res = RunCheck(ctx, store.Schedule{
		Name:            "err-test",
		CheckCmd:        shellStderrExit("syntax oops", 2),
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	})
	if res.Status != CheckStatusError || res.ExitCode != 2 || !strings.Contains(res.Summary, "syntax oops") {
		t.Fatalf("expected error exit 2 with stderr summary, got %+v", res)
	}

	// 4. timeout -> error + timedOut
	res = RunCheck(ctx, store.Schedule{
		Name:            "timeout-test",
		CheckCmd:        shellSleepSec(5),
		CheckTimeoutSec: 1,
		ProjectPaths:    []string{wd},
	})
	if res.Status != CheckStatusError || !res.TimedOut || res.ExitCode != 124 {
		t.Fatalf("expected timeout error, got %+v", res)
	}

	// 5. large stdout gets cleanly truncated without blocking
	bigCmd := "head -c 24000 /dev/zero | tr '\\0' 'x'"
	if goruntime.GOOS == "windows" {
		bigCmd = "Write-Output ('x' * 24000)"
	}
	res = RunCheck(ctx, store.Schedule{
		Name:            "truncate-test",
		CheckCmd:        bigCmd,
		CheckTimeoutSec: 10,
		ProjectPaths:    []string{wd},
	})
	if res.Status != CheckStatusMatched || !res.Truncated || !strings.Contains(res.Stdout, "已截断") {
		t.Fatalf("expected truncated matched output, got status=%s truncated=%v len=%d", res.Status, res.Truncated, len(res.Stdout))
	}
}

func TestSchedulerConditionalTriggerAndOutputInjection(t *testing.T) {
	st, eng, sched := setupSchedulerTest(t)
	ctx := context.Background()

	// A. Condition exit 1 -> silent skip, no topic or message created, LastRunAt stays nil.
	skipSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "cond-skip",
		CronExpr:        "*/5 * * * *",
		Timezone:        "UTC",
		Prompt:          "排查告警",
		CheckCmd:        shellEchoExit("all clear", 1),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicReuse,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	outSkip, err := sched.RunNowWithOptions(ctx, skipSched.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	if outSkip.Triggered || outSkip.CheckResult == nil || outSkip.CheckResult.Status != CheckStatusSkipped {
		t.Fatalf("expected skipped outcome, got %+v", outSkip)
	}
	gotSkip, _ := st.GetSchedule(ctx, skipSched.ID)
	if gotSkip.LastRunAt != nil || gotSkip.TopicID != "" || gotSkip.LastCheckStatus != CheckStatusSkipped {
		t.Fatalf("skipped check must not wake or create topic: %+v", gotSkip)
	}

	// Force run bypasses check and wakes agent.
	outForce, err := sched.RunNowWithOptions(ctx, skipSched.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !outForce.Triggered || outForce.Topic.ID == "" {
		t.Fatalf("expected force run to trigger topic, got %+v", outForce)
	}

	// B. Condition exit 2 -> check error, does not wake agent.
	errSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "cond-err",
		CronExpr:        "*/5 * * * *",
		Timezone:        "UTC",
		Prompt:          "排查告警",
		CheckCmd:        shellStderrExit("bad command", 2),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicReuse,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	outErr, err := sched.RunNowWithOptions(ctx, errSched.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	if outErr.Triggered || outErr.CheckResult == nil || outErr.CheckResult.Status != CheckStatusError {
		t.Fatalf("expected check error outcome, got %+v", outErr)
	}
	gotErr, _ := st.GetSchedule(ctx, errSched.ID)
	if gotErr.LastRunAt != nil || gotErr.LastCheckStatus != CheckStatusError {
		t.Fatalf("check error must not wake agent: %+v", gotErr)
	}

	// C. Condition exit 0 (no placeholder) -> wakes agent, attaches CheckOutput to ScheduleMeta.
	matchSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "cond-match-attach",
		CronExpr:        "*/5 * * * *",
		Timezone:        "UTC",
		Prompt:          "请分析异常原因",
		CheckCmd:        shellEchoExit("disk usage 95%", 0),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicReuse,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	outMatch, err := sched.RunNowWithOptions(ctx, matchSched.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !outMatch.Triggered || outMatch.Message.Content != "请分析异常原因" {
		t.Fatalf("unexpected match message content: %+v", outMatch.Message)
	}
	if outMatch.Message.ScheduleMeta == nil || outMatch.Message.ScheduleMeta.CheckOutput != "disk usage 95%" {
		t.Fatalf("expected ScheduleMeta.CheckOutput attached, got %+v", outMatch.Message.ScheduleMeta)
	}

	// D. Condition exit 0 with {{check_output}} placeholder -> inline replacement, no duplicate meta output.
	tplSched, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "cond-match-inline",
		CronExpr:        "*/5 * * * *",
		Timezone:        "UTC",
		Prompt:          "发现待审 PR：\n{{check_output}}\n请立刻审校。",
		CheckCmd:        shellEchoExit("PR #42 fix auth", 0),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicNew,
		Enabled:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	outTpl, err := sched.RunNowWithOptions(ctx, tplSched.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	if !outTpl.Triggered || outTpl.Message.Content != "发现待审 PR：\nPR #42 fix auth\n请立刻审校。" {
		t.Fatalf("unexpected inline rendered prompt: %q", outTpl.Message.Content)
	}
	if outTpl.Message.ScheduleMeta != nil && outTpl.Message.ScheduleMeta.CheckOutput != "" {
		t.Fatalf("expected empty meta CheckOutput when inline placeholder used, got %q", outTpl.Message.ScheduleMeta.CheckOutput)
	}

	// E. Tick with due conditional schedule (exit 1) advances nextRunAt without creating messages.
	now := time.Date(2026, 12, 19, 11, 0, 0, 0, time.UTC)
	sched.setNowFn(func() time.Time { return now })
	due := now.Add(-10 * time.Second)
	tickSkip, err := st.CreateSchedule(ctx, store.Schedule{
		Name:            "tick-cond-skip",
		CronExpr:        "0 * * * *",
		Timezone:        "UTC",
		Prompt:          "不应触发",
		CheckCmd:        shellEchoExit("", 1),
		CheckTimeoutSec: 10,
		AgentIDs:        []string{"mock"},
		TopicMode:       store.ScheduleTopicReuse,
		Enabled:         true,
		NextRunAt:       &due,
	})
	if err != nil {
		t.Fatal(err)
	}
	sched.tick(ctx)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		cur, _ := st.GetSchedule(ctx, tickSkip.ID)
		if cur.LastCheckStatus == CheckStatusSkipped {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	cur, _ := st.GetSchedule(ctx, tickSkip.ID)
	if cur.LastCheckStatus != CheckStatusSkipped || cur.LastRunAt != nil || cur.TopicID != "" {
		t.Fatalf("expected tick conditional skip with no wake, got %+v", cur)
	}
}
