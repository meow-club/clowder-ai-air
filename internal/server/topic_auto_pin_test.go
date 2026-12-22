package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	_ "modernc.org/sqlite"
)

func TestTopicAutoPinEndpoints(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "auto-pin.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	defer srv.Close()
	const topics = "/api/v1/topics"
	const config = topics + "/auto-pin"
	request := func(method, path, body string, status int) []byte {
		t.Helper()
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		if w.Code != status {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body.String())
		}
		return w.Body.Bytes()
	}
	check := func(method, body string, want bool) {
		t.Helper()
		var cfg map[string]bool
		if err := json.Unmarshal(request(method, config, body, 200), &cfg); err != nil {
			t.Fatal(err)
		}
		if got, ok := cfg["enabled"]; !ok || got != want {
			t.Fatalf("config %v, want enabled=%v", cfg, want)
		}
	}
	create := func(body string, want bool) store.Topic {
		t.Helper()
		var topic store.Topic
		if err := json.Unmarshal(request("POST", topics, body, 201), &topic); err != nil || topic.ID == "" || topic.Pinned != want {
			t.Fatalf("create %s: %+v %v", body, topic, err)
		}
		return topic
	}
	get := func(id string) store.Topic {
		t.Helper()
		topic, err := st.GetTopic(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		return topic
	}
	check("GET", "", false)
	for _, bad := range []string{`{}`, `{"enabled":null}`, `{"enabled":"true"}`, `{`, `{"enabled":true}{}`} {
		request("PUT", config, bad, 400)
	}
	old := create("{}", false)
	a := create(`{"pinned":true}`, true)
	check("PUT", `{"enabled":true}`, true)
	check("GET", "", true)
	b := create("{}", true)
	if b.SortOrder >= a.SortOrder || get(old.ID).Pinned {
		t.Fatal("unexpected order or retroactive pin")
	}
	create(`{"pinned":false}`, false)
	create(fmt.Sprintf(`{"sourceTopicId":%q}`, a.ID), false)
	request("PUT", topics+"/reorder", fmt.Sprintf(`{"topicIds":[%q,%q]}`, a.ID, b.ID), 200)
	c := create("{}", true)
	if c.SortOrder >= get(a.ID).SortOrder || c.SortOrder >= get(b.ID).SortOrder {
		t.Fatal("new topic not first after reorder")
	}
	request("PATCH", topics+"/"+c.ID, `{"pinned":false}`, 200)
	if get(c.ID).Pinned {
		t.Fatal("manual unpin failed")
	}
	check("PUT", `{"enabled":false}`, false)
	create("{}", false)
	if !get(b.ID).Pinned {
		t.Fatal("disabling changed existing pin")
	}
}
