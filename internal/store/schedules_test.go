package store

import (
	"context"
	"testing"
)

func TestListScheduleRunsIsolatesHistoryInReusedTopic(t *testing.T) {
	st, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	sc, err := st.CreateSchedule(ctx, Schedule{
		Name:      "持续学习与自主生长",
		CronExpr:  "*/20 * * * *",
		Timezone:  "Asia/Shanghai",
		Prompt:    "继续推进实验",
		TopicMode: ScheduleTopicReuse,
		Enabled:   true,
	})
	if err != nil {
		t.Fatal(err)
	}

	tp, err := st.CreateTopic(ctx, Topic{
		Title:      sc.Name,
		ScheduleID: sc.ID,
		Status:     TopicWorking,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}

	meta := &ScheduleMeta{
		ScheduleID:   sc.ID,
		ScheduleName: sc.Name,
		CronExpr:     sc.CronExpr,
	}

	// Run 1: completed normally (including an empty intermediate agent message + final reply)
	run1, err := st.CreateMessage(ctx, Message{
		TopicID:      tp.ID,
		Channel:      ChannelPublic,
		SenderType:   SenderSchedule,
		SenderName:   sc.Name,
		Content:      sc.Prompt,
		ScheduleMeta: meta,
		Status:       StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "antigravity",
		SenderName: "斑斑",
		Content:    "",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "codex",
		SenderName: "砚砚",
		Content:    "第一轮验证通过，已入库",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}

	// Run 2: failed with error
	run2, err := st.CreateMessage(ctx, Message{
		TopicID:      tp.ID,
		Channel:      ChannelPublic,
		SenderType:   SenderSchedule,
		SenderName:   sc.Name,
		Content:      sc.Prompt,
		ScheduleMeta: meta,
		Status:       StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "codex",
		SenderName: "砚砚",
		Status:     StatusError,
		ErrorText:  "上游 API 超时",
	}); err != nil {
		t.Fatal(err)
	}

	// Run 3: had no reply before Run 4 arrived (must NOT borrow Run 4's reply or status)
	run3, err := st.CreateMessage(ctx, Message{
		TopicID:      tp.ID,
		Channel:      ChannelPublic,
		SenderType:   SenderSchedule,
		SenderName:   sc.Name,
		Content:      sc.Prompt,
		ScheduleMeta: meta,
		Status:       StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Run 4 (latest): agent 1 completed, agent 2 still streaming
	run4, err := st.CreateMessage(ctx, Message{
		TopicID:      tp.ID,
		Channel:      ChannelPublic,
		SenderType:   SenderSchedule,
		SenderName:   sc.Name,
		Content:      sc.Prompt,
		ScheduleMeta: meta,
		Status:       StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "codex",
		SenderName: "砚砚",
		Content:    "已交接斑斑跑全量实验",
		Status:     StatusComplete,
	}); err != nil {
		t.Fatal(err)
	}
	run4Stream, err := st.CreateMessage(ctx, Message{
		TopicID:    tp.ID,
		Channel:    ChannelPublic,
		SenderType: SenderAgent,
		AgentID:    "antigravity",
		SenderName: "斑斑",
		Content:    "正在运行全量 6 格实验",
		Status:     StatusStreaming,
	})
	if err != nil {
		t.Fatal(err)
	}

	runs, err := st.ListScheduleRuns(ctx, sc.ID, 15)
	if err != nil {
		t.Fatal(err)
	}
	if len(runs) != 4 {
		t.Fatalf("expected 4 runs, got %d", len(runs))
	}

	// Ordered newest first: run4, run3, run2, run1
	if runs[0].MessageID != run4.ID || runs[0].Status != "running" || runs[0].Summary != "成员正在执行…" {
		t.Fatalf("expected run4 running, got %+v", runs[0])
	}
	if runs[1].MessageID != run3.ID || runs[1].Status != "ok" || runs[1].Summary != "已触发" {
		t.Fatalf("expected run3 ok/已触发 without borrowing run4, got %+v", runs[1])
	}
	if runs[2].MessageID != run2.ID || runs[2].Status != "error" || runs[2].Summary != "上游 API 超时" {
		t.Fatalf("expected run2 error, got %+v", runs[2])
	}
	if runs[3].MessageID != run1.ID || runs[3].Status != "ok" || runs[3].Summary != "第一轮验证通过，已入库" {
		t.Fatalf("expected run1 ok with final reply excerpt, got %+v", runs[3])
	}

	// Finish run4 streaming message and mark topic idle -> run4 becomes ok
	run4Stream.Status = StatusComplete
	run4Stream.Content = "全量 6 格实验通过"
	if err := st.UpdateMessage(ctx, run4Stream); err != nil {
		t.Fatal(err)
	}
	tp.Status = TopicIdle
	if _, err := st.UpdateTopic(ctx, tp); err != nil {
		t.Fatal(err)
	}

	runsAfterDone, err := st.ListScheduleRuns(ctx, sc.ID, 15)
	if err != nil {
		t.Fatal(err)
	}
	if runsAfterDone[0].Status != "ok" || runsAfterDone[0].Summary != "全量 6 格实验通过" {
		t.Fatalf("expected run4 ok after completion, got %+v", runsAfterDone[0])
	}

	// Run 5: newly triggered while topic is working (no reply message yet) -> only run5 is running
	tp.Status = TopicWorking
	if _, err := st.UpdateTopic(ctx, tp); err != nil {
		t.Fatal(err)
	}
	run5, err := st.CreateMessage(ctx, Message{
		TopicID:      tp.ID,
		Channel:      ChannelPublic,
		SenderType:   SenderSchedule,
		SenderName:   sc.Name,
		Content:      sc.Prompt,
		ScheduleMeta: meta,
		Status:       StatusComplete,
	})
	if err != nil {
		t.Fatal(err)
	}

	runsWithRun5, err := st.ListScheduleRuns(ctx, sc.ID, 15)
	if err != nil {
		t.Fatal(err)
	}
	if len(runsWithRun5) != 5 {
		t.Fatalf("expected 5 runs, got %d", len(runsWithRun5))
	}
	if runsWithRun5[0].MessageID != run5.ID || runsWithRun5[0].Status != "running" {
		t.Fatalf("expected latest pending run5 running, got %+v", runsWithRun5[0])
	}
	if runsWithRun5[1].MessageID != run4.ID || runsWithRun5[1].Status != "ok" {
		t.Fatalf("expected previous run4 to remain ok, got %+v", runsWithRun5[1])
	}
}

func TestRFC3339NanoTrailingZeroOrdering(t *testing.T) {
	ctx := context.Background()
	st, err := Open(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	sc, err := st.CreateSchedule(ctx, Schedule{
		Name:     "秒级排序回归",
		CronExpr: "0 9 * * *",
		Prompt:   "check",
		Enabled:  true,
	})
	if err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, Topic{Title: "时间戳测试", ScheduleID: sc.ID, Status: TopicIdle}, nil)
	if err != nil {
		t.Fatal(err)
	}
	meta := &ScheduleMeta{ScheduleID: sc.ID, ScheduleName: sc.Name}
	m0, err := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderSchedule, ScheduleMeta: meta, Content: "t0", Status: StatusComplete})
	if err != nil {
		t.Fatal(err)
	}
	m1, err := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderSchedule, ScheduleMeta: meta, Content: "t1", Status: StatusComplete})
	if err != nil {
		t.Fatal(err)
	}
	m2, err := st.CreateMessage(ctx, Message{TopicID: tp.ID, SenderType: SenderSchedule, ScheduleMeta: meta, Content: "t2", Status: StatusComplete})
	if err != nil {
		t.Fatal(err)
	}
	// Force RFC3339Nano strings with trimmed trailing zeros where raw ASCII order would invert ('Z' > '.' and 'Z' > '1').
	for id, ts := range map[string]string{
		m0.ID: "2026-12-19T12:03:30Z",
		m1.ID: "2026-12-19T12:03:30.59Z",
		m2.ID: "2026-12-19T12:03:30.591234Z",
	} {
		if _, err := st.db.ExecContext(ctx, `UPDATE messages SET created_at = ? WHERE id = ?`, ts, id); err != nil {
			t.Fatal(err)
		}
	}

	runs, err := st.ListScheduleRuns(ctx, sc.ID, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(runs) != 3 || runs[0].MessageID != m2.ID || runs[1].MessageID != m1.ID || runs[2].MessageID != m0.ID {
		t.Fatalf("expected newest-first [m2, m1, m0], got %+v", runs)
	}
}
