package engine

import (
	"context"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestSpawnSubtopicInheritanceAutoTagAndGuardrails(t *testing.T) {
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "ok"})
	})

	proj, err := st.EnsureProject(ctx, "clowder-ai", t.TempDir())
	if err != nil {
		t.Fatalf("ensure project: %v", err)
	}

	// Start with an UNTAGGED source topic carrying project & lead.
	src, err := st.CreateTopic(ctx, store.Topic{
		Title:       "账号系统重构",
		LeadAgentID: "claude",
	}, []string{proj.ID})
	if err != nil {
		t.Fatalf("create source topic: %v", err)
	}
	srcMsg, err := st.CreateMessage(ctx, store.Message{
		TopicID:    src.ID,
		SenderType: store.SenderAgent,
		SenderName: "Claude",
		AgentID:    "claude",
		Content:    "我们把后端同步拆出去并行做",
		Status:     store.StatusComplete,
	})
	if err != nil {
		t.Fatalf("create src msg: %v", err)
	}

	// 1. Spawn from agent without explicit tags: auto-tags source & child, inherits project/lead.
	res, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID:   src.ID,
		SourceMessageID: srcMsg.ID,
		Title:           "后端保险库",
		FromAgent:       true,
		FromAgentID:     "claude",
	})
	if err != nil {
		t.Fatalf("spawn subtopic 1: %v", err)
	}
	if res.SourceTopic == nil || len(res.SourceTopic.Tags) != 1 || res.SourceTopic.Tags[0] != "账号系统重构" {
		t.Fatalf("expected source topic auto-tagged with 账号系统重构, got %#v", res.SourceTopic)
	}
	if len(res.Topic.Tags) != 1 || res.Topic.Tags[0] != "账号系统重构/后端保险库" {
		t.Fatalf("expected child tag 账号系统重构/后端保险库, got %#v", res.Topic.Tags)
	}
	if len(res.Topic.Projects) != 1 || res.Topic.Projects[0].ID != proj.ID {
		t.Fatalf("expected child to inherit project, got %#v", res.Topic.Projects)
	}
	if res.Topic.LeadAgentID != "claude" || res.Topic.SourceTopicID != src.ID || res.Topic.SourceMessageID != srcMsg.ID || res.Topic.SpawnDepth != 1 {
		t.Fatalf("unexpected inherited metadata: %#v", res.Topic)
	}

	// 2. Verify L0 lineage injection includes parent, source excerpt, and tag family.
	lineage := eng.buildTopicLineage(ctx, res.Topic)
	self := store.Agent{ID: "claude", Name: "claude", DisplayName: "Claude", Adapter: "mock", Available: true}
	sys := BuildSystemPromptWithLineage(self, res.Topic, []store.Agent{self}, true, nil, "", lineage)
	for _, want := range []string{
		"# 话题血缘与关联",
		"`#账号系统重构/后端保险库`",
		"我们把后端同步拆出去并行做",
		src.ID,
		"topic spawn",
	} {
		if !strings.Contains(sys, want) {
			t.Fatalf("expected system prompt to contain %q\n---\n%s", want, sys)
		}
	}

	// 3. Breadth guardrail: up to MaxAgentSpawnPerRound (5) per round on same source.
	for i := 2; i <= MaxAgentSpawnPerRound; i++ {
		if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
			SourceTopicID: src.ID,
			Title:         "支线",
			FromAgent:     true,
		}); err != nil {
			t.Fatalf("spawn #%d failed unexpectedly: %v", i, err)
		}
	}
	if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: src.ID,
		Title:         "超限支线",
		FromAgent:     true,
	}); err == nil {
		t.Fatalf("expected 6th agent spawn in same round to be rejected")
	}

	// 4. Depth guardrail: agent cannot recursively spawn past MaxAgentSpawnDepth (3).
	parent := res.Topic // depth 1
	for d := 2; d <= MaxAgentSpawnDepth; d++ {
		next, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
			SourceTopicID: parent.ID,
			Title:         "深层支线",
			FromAgent:     true,
		})
		if err != nil {
			t.Fatalf("spawn depth %d failed: %v", d, err)
		}
		parent = next.Topic
	}
	if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: parent.ID,
		Title:         "过深支线",
		FromAgent:     true,
	}); err == nil {
		t.Fatalf("expected agent spawn beyond depth %d to be rejected", MaxAgentSpawnDepth)
	}

	// 5. Subtree archive + cross-line skip + batch unarchive.
	dual, err := st.CreateTopic(ctx, store.Topic{
		Title: "双挂任务",
		Tags:  []string{"账号系统重构/后端保险库/win", "Windows治理/路径"},
	}, nil)
	if err != nil {
		t.Fatalf("create dual: %v", err)
	}
	archRes, err := eng.ArchiveTopicSubtree(ctx, src.ID, "")
	if err != nil {
		t.Fatalf("archive subtree: %v", err)
	}
	if len(archRes.ArchivedIDs) < 2 {
		t.Fatalf("expected root and exclusive children archived, got %#v", archRes)
	}
	if len(archRes.SkippedIDs) != 1 || archRes.SkippedIDs[0] != dual.ID {
		t.Fatalf("expected dual topic skipped during subtree archive, got %#v", archRes.SkippedIDs)
	}
	dualAfter, _ := st.GetTopic(ctx, dual.ID)
	if dualAfter.Archived {
		t.Fatalf("dual topic should remain active")
	}

	// Undo batch archive
	restored, err := eng.UnarchiveTopics(ctx, archRes.ArchivedIDs)
	if err != nil {
		t.Fatalf("unarchive batch: %v", err)
	}
	if len(restored) != len(archRes.ArchivedIDs) {
		t.Fatalf("expected %d restored, got %d", len(archRes.ArchivedIDs), len(restored))
	}
	srcAfter, _ := st.GetTopic(ctx, src.ID)
	if srcAfter.Archived {
		t.Fatalf("source topic should be restored")
	}
}

func TestSpawnSubtopicDailyCrossProjectAndStandalone(t *testing.T) {
	ctx := context.Background()
	eng, st := setupTestEngine(t, func(ctx context.Context, req runtime.RunRequest, emit func(runtime.Event)) {
		emit(runtime.Event{Kind: runtime.EventTextDelta, Text: "received"})
	})
	defer eng.Wait()

	projADir := t.TempDir()
	projBDir := t.TempDir()
	dupDir1 := t.TempDir()
	dupDir2 := t.TempDir()

	projA, err := st.EnsureProject(ctx, "clowder-ai-air", projADir)
	if err != nil {
		t.Fatal(err)
	}
	projB, err := st.EnsureProject(ctx, "heinote", projBDir)
	if err != nil {
		t.Fatal(err)
	}
	dup1, err := st.EnsureProject(ctx, "same-name", dupDir1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureProject(ctx, "same-name", dupDir2); err != nil {
		t.Fatal(err)
	}

	// Create a realistic main-cat daily companion topic (untagged, no projects, lead=claude, preferred=[claude]).
	daily, err := st.CreateTopic(ctx, store.Topic{
		Title:             "斑斑 · 日常",
		TitleSource:       store.TitleSourceManual,
		Status:            store.TopicIdle,
		LeadAgentID:       "claude",
		PreferredAgentIDs: []string{"claude"},
		ExternalKey:       store.CompanionTopicExternalKey,
	}, nil)
	if err != nil {
		t.Fatalf("create daily topic: %v", err)
	}

	// 1. Spawn from daily topic to project by name (case-insensitive) for a teammate:
	// must NOT auto-tag daily topic or invent parent/child tag, must NOT force daily lead/preferred.
	res1, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: daily.ID,
		Title:         "修复 Issue #39",
		ProjectIDs:    []string{"CLOWDER-AI-AIR"},
		Targets:       []string{"codex"},
		Prompt:        "请排查自动更新提示问题",
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatalf("daily cross-project spawn failed: %v", err)
	}
	if res1.SourceTopic != nil {
		t.Fatalf("daily topic must not be auto-tagged, got sourceTopic=%+v", res1.SourceTopic)
	}
	dailyAfter, _ := st.GetTopic(ctx, daily.ID)
	if len(dailyAfter.Tags) != 0 {
		t.Fatalf("daily topic tags polluted: %#v", dailyAfter.Tags)
	}
	if len(res1.Topic.Tags) != 0 {
		t.Fatalf("expected no auto-generated tags on daily-spawned project topic, got %#v", res1.Topic.Tags)
	}
	if len(res1.Topic.Projects) != 1 || res1.Topic.Projects[0].ID != projA.ID {
		t.Fatalf("expected project %s attached, got %#v", projA.ID, res1.Topic.Projects)
	}
	if res1.Topic.LeadAgentID != "" || len(res1.Topic.PreferredAgentIDs) != 0 || res1.Topic.SpawnDepth != 0 {
		t.Fatalf("daily-spawned topic should not inherit daily lead/preferred/depth: %+v", res1.Topic)
	}
	if res1.Topic.SourceTopicID != daily.ID {
		t.Fatalf("expected lightweight provenance to daily topic, got %q", res1.Topic.SourceTopicID)
	}
	if len(res1.WokeTargets) != 1 || res1.WokeTargets[0] != "codex" {
		t.Fatalf("expected codex woken, got %#v", res1.WokeTargets)
	}
	msgs1, _ := st.ListMessages(ctx, res1.Topic.ID, 0)
	if len(msgs1) == 0 || !strings.Contains(msgs1[0].SenderName, "日常转派") {
		t.Fatalf("expected daily transfer sender label, got %+v", msgs1)
	}

	// 2. Spawn from daily topic without explicit --to falls back to calling agent (FromAgentID),
	// and matches project by directory path.
	res2, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: daily.ID,
		Title:         "小黑笔记搜索优化",
		ProjectIDs:    []string{projBDir},
		Prompt:        "检查 FTS5 查询延迟",
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatalf("daily spawn by path failed: %v", err)
	}
	if len(res2.Topic.Projects) != 1 || res2.Topic.Projects[0].ID != projB.ID {
		t.Fatalf("expected project %s attached by path, got %#v", projB.ID, res2.Topic.Projects)
	}
	if len(res2.WokeTargets) != 1 || res2.WokeTargets[0] != "claude" {
		t.Fatalf("expected fallback wake of calling agent claude, got %#v", res2.WokeTargets)
	}

	// 3. Cross-project spawn from a regular untagged project topic must NOT auto-tag source or child.
	srcProjTopic, err := st.CreateTopic(ctx, store.Topic{
		Title:       "猫咖日常迭代",
		LeadAgentID: "claude",
	}, []string{projA.ID})
	if err != nil {
		t.Fatal(err)
	}
	res3, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: srcProjTopic.ID,
		Title:         "同步小黑笔记规范",
		ProjectIDs:    []string{projB.ID},
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatalf("cross-project spawn failed: %v", err)
	}
	if res3.SourceTopic != nil {
		t.Fatalf("cross-project spawn must not auto-tag source topic, got %+v", res3.SourceTopic)
	}
	srcProjAfter, _ := st.GetTopic(ctx, srcProjTopic.ID)
	if len(srcProjAfter.Tags) != 0 || len(res3.Topic.Tags) != 0 {
		t.Fatalf("expected clean tags on cross-project spawn, src=%#v child=%#v", srcProjAfter.Tags, res3.Topic.Tags)
	}
	if len(res3.Topic.Projects) != 1 || res3.Topic.Projects[0].ID != projB.ID {
		t.Fatalf("expected project B attached, got %#v", res3.Topic.Projects)
	}

	// 4. Standalone spawn strips provenance, tags, lead, and inherited projects unless specified.
	explicitLead := "codex"
	res4, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: srcProjTopic.ID,
		Title:         "完全独立任务",
		ProjectIDs:    []string{dup1.ID},
		LeadAgentID:   &explicitLead,
		Standalone:    true,
		FromAgent:     true,
		FromAgentID:   "claude",
	})
	if err != nil {
		t.Fatalf("standalone spawn failed: %v", err)
	}
	if res4.Topic.SourceTopicID != "" || res4.Topic.SourceMessageID != "" || res4.Topic.SpawnDepth != 0 {
		t.Fatalf("standalone topic must have empty provenance and depth 0: %+v", res4.Topic)
	}
	if res4.Topic.LeadAgentID != "codex" {
		t.Fatalf("expected explicit lead codex, got %q", res4.Topic.LeadAgentID)
	}
	if len(res4.Topic.Projects) != 1 || res4.Topic.Projects[0].ID != dup1.ID {
		t.Fatalf("expected project %s by ID, got %#v", dup1.ID, res4.Topic.Projects)
	}

	// 5. Invalid and ambiguous project references fail fast without polluting source topic.
	if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: daily.ID,
		Title:         "不存在的项目",
		ProjectIDs:    []string{"no-such-project"},
		FromAgent:     true,
		FromAgentID:   "claude",
	}); err == nil {
		t.Fatalf("expected unknown project reference to fail")
	}
	if _, err := eng.SpawnSubtopic(ctx, SpawnSubtopicRequest{
		SourceTopicID: daily.ID,
		Title:         "重名项目",
		ProjectIDs:    []string{"same-name"},
		FromAgent:     true,
		FromAgentID:   "claude",
	}); err == nil || !strings.Contains(err.Error(), "多个同名项目") {
		t.Fatalf("expected ambiguous project name error, got %v", err)
	}
}
