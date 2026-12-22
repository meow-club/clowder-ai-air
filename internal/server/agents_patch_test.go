package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestPatchAgentPartialMergePreservesOmittedFieldsAndRouting(t *testing.T) {
	tmp := isolateAccountsTestEnv(t)
	st, err := store.Open(filepath.Join(tmp, "agents-patch.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	mgr := accounts.NewManager(filepath.Join(tmp, "accounts.json"))
	srv.SetAccountsManager(mgr)
	h := srv.Handler()

	// Create a Claude token account so accountId binding is exercised end-to-end.
	accRec := httptest.NewRecorder()
	h.ServeHTTP(accRec, httptest.NewRequest(
		http.MethodPost,
		"/api/v1/accounts/claude-token",
		strings.NewReader(`{"token":"sk-ant-oat01-PartialPatchTestToken123","alias":"测试账号"}`),
	))
	if accRec.Code != http.StatusCreated {
		t.Fatalf("create account: status=%d body=%s", accRec.Code, accRec.Body.String())
	}
	var accCreated struct {
		Account accounts.AccountView `json:"account"`
	}
	if err := json.Unmarshal(accRec.Body.Bytes(), &accCreated); err != nil {
		t.Fatalf("decode account: %v", err)
	}
	claudeAccountID := accCreated.Account.ID

	ctx := context.Background()
	target, err := st.CreateAgent(ctx, store.Agent{
		ID:              "member-target",
		Name:            "测试成员",
		DisplayName:     "测试成员",
		CustomName:      true,
		Avatar:          "cat-avatar-1",
		Color:           "#123456",
		Adapter:         "claude",
		AccountID:       claudeAccountID,
		Model:           "claude-sonnet-4-6",
		ReasoningEffort: "low",
		Aliases:         []string{"别名", "小测"},
		Available:       true,
		Profile: store.AgentProfile{
			Summary:    "严谨审校手",
			Strengths:  "边界测试",
			Cautions:   "不跳过验证",
			AutoUpdate: true,
		},
	})
	if err != nil {
		t.Fatalf("create target agent: %v", err)
	}
	if _, err := st.CreateAgent(ctx, store.Agent{
		ID:          "member-other",
		Name:        "兜底成员",
		DisplayName: "兜底成员",
		CustomName:  true,
		Adapter:     "mock",
		Available:   true,
	}); err != nil {
		t.Fatalf("create fallback agent: %v", err)
	}

	topic, err := st.CreateTopic(ctx, store.Topic{
		Title:       "路由回归话题",
		Status:      store.TopicIdle,
		LeadAgentID: target.ID,
	}, nil)
	if err != nil {
		t.Fatalf("create topic: %v", err)
	}

	patchAgent := func(body string) store.Agent {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+target.ID, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("PATCH %s failed: status=%d body=%s", body, rec.Code, rec.Body.String())
		}
		var out store.Agent
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode agent: %v", err)
		}
		return out
	}

	previewTargets := func() []string {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/topics/"+topic.ID+"/routing/preview", bytes.NewBufferString(`{"content":"帮我看一下这个问题"}`))
		req.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("routing preview failed: status=%d body=%s", rec.Code, rec.Body.String())
		}
		var dec struct {
			TargetAgentIDs []string `json:"targetAgentIds"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &dec); err != nil {
			t.Fatalf("decode routing preview: %v", err)
		}
		return dec.TargetAgentIDs
	}

	if got := previewTargets(); !reflect.DeepEqual(got, []string{target.ID}) {
		t.Fatalf("before PATCH expected routing to %q, got %v", target.ID, got)
	}

	// 1. PATCH with only displayName must keep all omitted fields intact and keep routing on target.
	afterRename := patchAgent(`{"displayName":"测试成员-改名"}`)
	if afterRename.DisplayName != "测试成员-改名" {
		t.Fatalf("expected displayName updated, got %q", afterRename.DisplayName)
	}
	if afterRename.Name != "测试成员" || !afterRename.CustomName {
		t.Fatalf("expected name/customName preserved, got name=%q customName=%v", afterRename.Name, afterRename.CustomName)
	}
	if !afterRename.Available ||
		afterRename.Model != "claude-sonnet-4-6" ||
		afterRename.ReasoningEffort != "low" ||
		!reflect.DeepEqual(afterRename.Aliases, []string{"别名", "小测"}) ||
		afterRename.Avatar != "cat-avatar-1" ||
		afterRename.Color != "#123456" ||
		afterRename.Adapter != "claude" ||
		afterRename.AccountID != claudeAccountID {
		t.Fatalf("partial displayName PATCH clobbered omitted fields: %+v", afterRename)
	}
	if afterRename.Profile.Summary != "严谨审校手" || afterRename.Profile.Strengths != "边界测试" {
		t.Fatalf("partial displayName PATCH altered profile: %+v", afterRename.Profile)
	}
	if got := previewTargets(); !reflect.DeepEqual(got, []string{target.ID}) {
		t.Fatalf("after displayName PATCH expected routing to stay on %q, got %v", target.ID, got)
	}

	// 2. PATCH with empty object {} must be a strict no-op.
	afterEmpty := patchAgent(`{}`)
	if afterEmpty.DisplayName != "测试成员-改名" ||
		!afterEmpty.Available ||
		afterEmpty.Model != "claude-sonnet-4-6" ||
		afterEmpty.ReasoningEffort != "low" ||
		!reflect.DeepEqual(afterEmpty.Aliases, []string{"别名", "小测"}) ||
		afterEmpty.Avatar != "cat-avatar-1" ||
		afterEmpty.AccountID != claudeAccountID ||
		afterEmpty.Profile.Summary != "严谨审校手" {
		t.Fatalf("empty PATCH {} altered fields: %+v", afterEmpty)
	}
	if got := previewTargets(); !reflect.DeepEqual(got, []string{target.ID}) {
		t.Fatalf("after empty PATCH {} expected routing to stay on %q, got %v", target.ID, got)
	}

	// 3. ADR 019: routine PATCH carrying profile must NOT overwrite profile_json while applying valid fields.
	afterProfileAttempt := patchAgent(`{"displayName":"测试成员-二次改名","profile":{"summary":"恶意覆盖","strengths":"覆盖"}}`)
	if afterProfileAttempt.DisplayName != "测试成员-二次改名" {
		t.Fatalf("expected displayName updated, got %q", afterProfileAttempt.DisplayName)
	}
	if afterProfileAttempt.Profile.Summary != "严谨审校手" || afterProfileAttempt.Profile.Strengths != "边界测试" {
		t.Fatalf("ADR 019 violation: routine PATCH overwrote profile: %+v", afterProfileAttempt.Profile)
	}

	// 4. Explicit clearing of fields must still work.
	afterClear := patchAgent(`{"model":"","reasoningEffort":"","aliases":[],"avatar":"","accountId":"","available":false}`)
	if afterClear.Model != "" ||
		afterClear.ReasoningEffort != "" ||
		len(afterClear.Aliases) != 0 ||
		afterClear.Avatar != "" ||
		afterClear.AccountID != "" ||
		afterClear.Available {
		t.Fatalf("explicit clear fields did not take effect: %+v", afterClear)
	}
	if afterClear.DisplayName != "测试成员-二次改名" || afterClear.Color != "#123456" || afterClear.Profile.Summary != "严谨审校手" {
		t.Fatalf("explicit clear altered unrelated fields: %+v", afterClear)
	}
	// Since available was explicitly set to false, routing must now fall back away from target to another available agent.
	if got := previewTargets(); len(got) != 1 || got[0] == target.ID {
		t.Fatalf("after explicit available=false expected fallback routing away from %q, got %v", target.ID, got)
	}

	// 5. Partial PATCH restoring available=true must not resurrect cleared fields and restores lead routing.
	afterReenable := patchAgent(`{"available":true}`)
	if !afterReenable.Available || afterReenable.Model != "" || len(afterReenable.Aliases) != 0 || afterReenable.AccountID != "" {
		t.Fatalf("re-enabling available altered cleared fields: %+v", afterReenable)
	}
	if got := previewTargets(); !reflect.DeepEqual(got, []string{target.ID}) {
		t.Fatalf("after re-enabling available expected routing back to %q, got %v", target.ID, got)
	}
}

func TestPatchAgentSwitchAdapterClearsStaleAccountAndTierWhilePreservingOtherFields(t *testing.T) {
	tmp := isolateAccountsTestEnv(t)
	st, err := store.Open(filepath.Join(tmp, "agents-adapter-switch.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()

	mgr := accounts.NewManager(filepath.Join(tmp, "accounts.json"))
	srv.SetAccountsManager(mgr)
	h := srv.Handler()

	accRec := httptest.NewRecorder()
	h.ServeHTTP(accRec, httptest.NewRequest(
		http.MethodPost,
		"/api/v1/accounts/claude-token",
		strings.NewReader(`{"token":"sk-ant-oat01-AdapterSwitchToken456","alias":"Claude 号"}`),
	))
	if accRec.Code != http.StatusCreated {
		t.Fatalf("create account: status=%d body=%s", accRec.Code, accRec.Body.String())
	}
	var accCreated struct {
		Account accounts.AccountView `json:"account"`
	}
	if err := json.Unmarshal(accRec.Body.Bytes(), &accCreated); err != nil {
		t.Fatalf("decode account: %v", err)
	}

	ctx := context.Background()
	ag, err := st.CreateAgent(ctx, store.Agent{
		ID:              "switch-member",
		Name:            "切换测试",
		DisplayName:     "切换测试",
		CustomName:      true,
		Avatar:          "cat-2",
		Color:           "#654321",
		Adapter:         "claude",
		AccountID:       accCreated.Account.ID,
		Model:           "claude-sonnet-4-6",
		ReasoningEffort: "high",
		Aliases:         []string{"小切"},
		Available:       true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	// Switch adapter from claude -> codex with a partial PATCH; stale Claude accountId must clear,
	// while available/model/reasoningEffort/aliases/avatar remain preserved.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+ag.ID, strings.NewReader(`{"adapter":"codex","codexServiceTier":"priority"}`))
	req.Header.Set("Content-Type", "application/json")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("switch to codex failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
	var switched store.Agent
	if err := json.Unmarshal(rec.Body.Bytes(), &switched); err != nil {
		t.Fatalf("decode switched: %v", err)
	}
	if switched.Adapter != "codex" || switched.AccountID != "" || switched.CodexServiceTier != "priority" {
		t.Fatalf("unexpected adapter/account/tier after switch to codex: %+v", switched)
	}
	if !switched.Available || switched.Avatar != "cat-2" || switched.Model != "claude-sonnet-4-6" || switched.ReasoningEffort != "high" || !reflect.DeepEqual(switched.Aliases, []string{"小切"}) {
		t.Fatalf("switching adapter clobbered unrelated fields: %+v", switched)
	}

	// Switch away from codex -> mock with only {"adapter":"mock"}: codexServiceTier must clear while available stays true.
	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodPatch, "/api/v1/agents/"+ag.ID, strings.NewReader(`{"adapter":"mock"}`))
	req2.Header.Set("Content-Type", "application/json")
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("switch to mock failed: status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	var switched2 store.Agent
	if err := json.Unmarshal(rec2.Body.Bytes(), &switched2); err != nil {
		t.Fatalf("decode switched2: %v", err)
	}
	if switched2.Adapter != "mock" || switched2.CodexServiceTier != "" || !switched2.Available {
		t.Fatalf("unexpected state after switch to mock: %+v", switched2)
	}
}
