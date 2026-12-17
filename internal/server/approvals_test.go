package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func setupApprovalServerTest(t *testing.T) (*store.Store, *engine.Engine, *httptest.Server, store.Topic) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "approvals.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	ctx := context.Background()
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "mock-cat",
		Name:        "mock-cat",
		DisplayName: "斑斑",
		Adapter:     "mock",
		Model:       "mock-v1",
		Available:   true,
	}); err != nil {
		t.Fatal(err)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "审批测试话题"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	t.Cleanup(func() { srv.Close() })
	ts := httptest.NewServer(srv.ownerHandler())
	t.Cleanup(ts.Close)
	return st, eng, ts, tp
}

func TestStructuredDecisionApprovalFlowAndIdempotency(t *testing.T) {
	st, _, ts, tp := setupApprovalServerTest(t)
	ctx := context.Background()

	// 1. Submit structured decision card.
	createBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "decision",
		"title":       "超时策略选哪一档？",
		"summary":     "外部插件 Hook 超时上限",
		"options": []map[string]any{
			{"id": "opt-1", "label": "15秒硬超时（推荐）", "recommended": true},
			{"id": "opt-2", "label": "30秒超时"},
		},
	})
	resp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(createBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", resp.StatusCode)
	}
	var created store.Approval
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	if created.Status != store.ApprovalPending || created.CardMessageID == "" {
		t.Fatalf("expected pending approval with cardMessageId, got %+v", created)
	}

	// 2. Verify GET /api/v1/inbox surfaces the pending approval.
	inboxResp, err := http.Get(ts.URL + "/api/v1/inbox")
	if err != nil {
		t.Fatal(err)
	}
	defer inboxResp.Body.Close()
	var inbox struct {
		PendingApprovals []store.Approval `json:"pendingApprovals"`
		HandledApprovals []store.Approval `json:"handledApprovals"`
	}
	if err := json.NewDecoder(inboxResp.Body).Decode(&inbox); err != nil {
		t.Fatal(err)
	}
	if len(inbox.PendingApprovals) != 1 || inbox.PendingApprovals[0].ID != created.ID {
		t.Fatalf("expected 1 pending approval in inbox, got %+v", inbox.PendingApprovals)
	}

	// 3. Resolve decision with option + human note.
	resBody, _ := json.Marshal(map[string]any{
		"decision":  "choose",
		"decidedBy": "forged",
		"option":    "opt-1",
		"reason":    "优先保护主服务稳定性",
	})
	resResp, err := http.Post(ts.URL+"/api/v1/approvals/"+created.ID+"/resolve", "application/json", bytes.NewReader(resBody))
	if err != nil {
		t.Fatal(err)
	}
	defer resResp.Body.Close()
	if resResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on resolve, got %d", resResp.StatusCode)
	}
	var settled store.Approval
	if err := json.NewDecoder(resResp.Body).Decode(&settled); err != nil {
		t.Fatal(err)
	}
	if settled.DecidedBy != "owner" || settled.Status != store.ApprovalApproved || settled.ChosenOption != "15秒硬超时（推荐）" || settled.DecisionReason != "优先保护主服务稳定性" {
		t.Fatalf("unexpected settled decision: %+v", settled)
	}

	// 4. Duplicate resolve must be idempotent.
	dupBody, _ := json.Marshal(map[string]any{"decision": "reject", "reason": "should be ignored"})
	dupResp, err := http.Post(ts.URL+"/api/v1/approvals/"+created.ID+"/resolve", "application/json", bytes.NewReader(dupBody))
	if err != nil {
		t.Fatal(err)
	}
	defer dupResp.Body.Close()
	var dupSettled store.Approval
	_ = json.NewDecoder(dupResp.Body).Decode(&dupSettled)
	if dupSettled.Status != store.ApprovalApproved || dupSettled.ChosenOption != "15秒硬超时（推荐）" {
		t.Fatalf("expected idempotent approved state, got %+v", dupSettled)
	}

	// 5. Verify receipt message written and proposing mock agent woken.
	deadline := time.Now().Add(3 * time.Second)
	foundReceipt, foundReply := false, false
	for time.Now().Before(deadline) {
		msgs, _ := st.ListMessages(ctx, tp.ID, 0)
		for _, m := range msgs {
			if m.SenderType == store.SenderSystem && strings.Contains(m.Content, "【拍板回执】") {
				foundReceipt = true
			}
			if m.SenderType == store.SenderAgent && m.Status == store.StatusComplete && m.AgentID == "mock-cat" {
				foundReply = true
			}
		}
		if foundReceipt && foundReply {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !foundReceipt || !foundReply {
		t.Fatalf("expected both receipt and agent wakeup reply (receipt=%v, reply=%v)", foundReceipt, foundReply)
	}
}

func TestScheduleSideEffectGateApproveRejectAndCancel(t *testing.T) {
	st, _, ts, tp := setupApprovalServerTest(t)
	ctx := context.Background()

	// 1. Invalid cron must be rejected upfront before persisting an approval.
	badBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		"payload": map[string]any{
			"name":     "坏表达式",
			"cronExpr": "not-a-cron",
			"prompt":   "hello",
		},
	})
	badResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(badBody))
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid cron, got %d", badResp.StatusCode)
	}

	// 2. Valid schedule.create proposal MUST NOT create schedule before human approval.
	goodBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.create",
		"payload": map[string]any{
			"name":     "每日早报巡检",
			"cronExpr": "30 8 * * 1-5",
			"prompt":   "拉取昨日构建状态",
		},
	})
	createResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(goodBody))
	if err != nil {
		t.Fatal(err)
	}
	defer createResp.Body.Close()
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", createResp.StatusCode)
	}
	var prop store.Approval
	_ = json.NewDecoder(createResp.Body).Decode(&prop)
	if len(prop.Preview) == 0 || prop.ActionLabel != "定时任务" {
		t.Fatalf("expected auto-populated preview and label, got %+v", prop)
	}
	if list, _ := st.ListSchedules(ctx); len(list) != 0 {
		t.Fatalf("gate violated: schedule created before approval: %+v", list)
	}

	// 3. Approve -> server executes schedule creation exactly once.
	approveBody, _ := json.Marshal(map[string]any{"decision": "approve"})
	apResp, err := http.Post(ts.URL+"/api/v1/approvals/"+prop.ID+"/resolve", "application/json", bytes.NewReader(approveBody))
	if err != nil {
		t.Fatal(err)
	}
	defer apResp.Body.Close()
	var settled store.Approval
	_ = json.NewDecoder(apResp.Body).Decode(&settled)
	if settled.Status != store.ApprovalApproved || settled.ExecStatus != store.ApprovalExecSucceeded {
		t.Fatalf("expected approved+succeeded, got %+v", settled)
	}
	schedules, err := st.ListSchedules(ctx)
	if err != nil || len(schedules) != 1 || schedules[0].Name != "每日早报巡检" {
		t.Fatalf("expected 1 created schedule, got %+v (err=%v)", schedules, err)
	}

	// Second approve call must NOT duplicate the schedule.
	apResp2, _ := http.Post(ts.URL+"/api/v1/approvals/"+prop.ID+"/resolve", "application/json", bytes.NewReader(approveBody))
	if apResp2 != nil {
		_ = apResp2.Body.Close()
	}
	if list, _ := st.ListSchedules(ctx); len(list) != 1 {
		t.Fatalf("expected idempotent 1 schedule, got %d", len(list))
	}

	// 4. Propose schedule.delete and REJECT it -> schedule remains intact.
	delBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.delete",
		"payload":     map[string]any{"scheduleId": schedules[0].ID},
	})
	delCreateResp, err := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(delBody))
	if err != nil {
		t.Fatal(err)
	}
	defer delCreateResp.Body.Close()
	var delProp store.Approval
	_ = json.NewDecoder(delCreateResp.Body).Decode(&delProp)

	rejBody, _ := json.Marshal(map[string]any{"decision": "reject", "reason": "保留早报任务"})
	rejResp, err := http.Post(ts.URL+"/api/v1/approvals/"+delProp.ID+"/resolve", "application/json", bytes.NewReader(rejBody))
	if err != nil {
		t.Fatal(err)
	}
	defer rejResp.Body.Close()
	var delSettled store.Approval
	_ = json.NewDecoder(rejResp.Body).Decode(&delSettled)
	if delSettled.Status != store.ApprovalRejected || delSettled.DecisionReason != "保留早报任务" {
		t.Fatalf("expected rejected with reason, got %+v", delSettled)
	}
	if list, _ := st.ListSchedules(ctx); len(list) != 1 {
		t.Fatalf("rejected delete must not remove schedule, got %d", len(list))
	}

	// 5. Propose schedule.update and CANCEL it -> status becomes canceled and topic returns to idle.
	updBody, _ := json.Marshal(map[string]any{
		"topicId":     tp.ID,
		"fromAgentId": "mock-cat",
		"kind":        "action",
		"actionType":  "schedule.update",
		"payload":     map[string]any{"scheduleId": schedules[0].ID, "cronExpr": "0 9 * * 1"},
	})
	updCreateResp, _ := http.Post(ts.URL+"/api/v1/approvals", "application/json", bytes.NewReader(updBody))
	var updProp store.Approval
	_ = json.NewDecoder(updCreateResp.Body).Decode(&updProp)
	_ = updCreateResp.Body.Close()

	canResp, err := http.Post(ts.URL+"/api/v1/approvals/"+updProp.ID+"/cancel", "application/json", bytes.NewReader([]byte(`{"reason":"撤回"}`)))
	if err != nil {
		t.Fatal(err)
	}
	defer canResp.Body.Close()
	var canceled store.Approval
	_ = json.NewDecoder(canResp.Body).Decode(&canceled)
	if canceled.Status != store.ApprovalCanceled {
		t.Fatalf("expected canceled status, got %+v", canceled)
	}
}
