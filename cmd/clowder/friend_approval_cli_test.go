package main

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestFriendSendCLIPendingApproval202Succeeds(t *testing.T) {
	const raw = `{"status":"pending_approval","approvalId":"apr_test","friendDeviceId":"peer123","topicId":"topic123","delivered":false}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/friends/send" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusAccepted)
		_, _ = io.WriteString(w, raw)
	}))
	defer srv.Close()

	var out bytes.Buffer
	if err := runFriendSendCLI([]string{"--api", srv.URL, "泽丰", "hello"}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("202 pending approval must exit cleanly, got error: %v", err)
	}
	const wantText = "已提交给主人审批，消息尚未发送。等待审批回执即可，请勿重复发送。"
	if got := strings.TrimSpace(out.String()); got != wantText {
		t.Fatalf("pending approval text = %q, want %q", got, wantText)
	}

	out.Reset()
	if err := runFriendSendCLI([]string{"--api", srv.URL, "--json", "泽丰", "hello"}, "", strings.NewReader(""), &out); err != nil {
		t.Fatalf("202 --json must exit cleanly, got error: %v", err)
	}
	if got := strings.TrimSpace(out.String()); got != raw {
		t.Fatalf("202 --json must pass raw response through, got %q", got)
	}
}
