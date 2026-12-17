package store

import (
	"database/sql"
	"sort"
	"testing"
)

func TestVisibilityCanViewMessageMatrix(t *testing.T) {
	owner := ActorContext{Kind: "owner"}
	agentA1 := ActorContext{Kind: "agent", ID: "a", TopicID: "t1"}
	agentB1 := ActorContext{Kind: "agent", ID: "b", TopicID: "t1"}
	agentA2 := ActorContext{Kind: "agent", ID: "a", TopicID: "t2"}
	agentB2 := ActorContext{Kind: "agent", ID: "b", TopicID: "t2"}
	unboundAgent := ActorContext{Kind: "agent", ID: "a"}
	guest := ActorContext{Kind: "guest", ID: "a", TopicID: "t1"}

	sameDM := Message{TopicID: "t1", Channel: ChannelDM, AgentID: "a", RecipientAgentID: "b"}
	outCopy := Message{
		TopicID: "t1", Channel: ChannelDM,
		AgentID: "a", RecipientAgentID: "b",
		PeerTopicID: "t2", PeerDirection: PeerDirOut,
	}
	inCopy := Message{
		TopicID: "t2", Channel: ChannelDM,
		AgentID: "a", RecipientAgentID: "b",
		PeerTopicID: "t1", PeerDirection: PeerDirIn,
	}
	otherTopicSameID := Message{TopicID: "t3", Channel: ChannelDM, AgentID: "a", RecipientAgentID: "b"}

	tests := []struct {
		name  string
		actor ActorContext
		msg   Message
		want  bool
	}{
		{"public visible to absent actor", ActorContext{}, Message{TopicID: "t1", Channel: ChannelPublic}, true},
		{"empty channel treated as public", ActorContext{}, Message{TopicID: "t1"}, true},
		{"owner sees global DM", owner, sameDM, true},
		{"same-topic sender sees DM", agentA1, sameDM, true},
		{"same-topic recipient sees DM", agentB1, sameDM, true},
		{"third party denied same-topic DM", ActorContext{Kind: "agent", ID: "c", TopicID: "t1"}, sameDM, false},
		{"guest denied DM", guest, sameDM, false},
		{"unbound agent denied DM", unboundAgent, sameDM, false},
		{"empty actor denied DM", ActorContext{}, sameDM, false},
		{"local outbound copy visible to sender", agentA1, outCopy, true},
		{"local outbound copy denied to recipient", agentB1, outCopy, false},
		{"remote outbound copy visible to recipient", agentB2, outCopy, true},
		{"remote outbound copy denied to sender same id other topic", agentA2, outCopy, false},
		{"third party denied cross-topic copy", ActorContext{Kind: "agent", ID: "c", TopicID: "t1"}, outCopy, false},
		{"remote inbound copy visible to sender", agentA1, inCopy, true},
		{"remote inbound copy denied to recipient in sender topic", agentB1, inCopy, false},
		{"local inbound copy visible to recipient", agentB2, inCopy, true},
		{"local inbound copy denied to sender", agentA2, inCopy, false},
		{"same agent id in unrelated topic denied", agentA1, otherTopicSameID, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := CanViewMessage(tt.actor, tt.msg); got != tt.want {
				t.Fatalf("CanViewMessage(%+v, %s) = %v, want %v", tt.actor, tt.msg.ID, got, tt.want)
			}
		})
	}
}

func TestVisibilityMessageSQLMatchesCanView(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)

	if _, err := db.Exec(`
CREATE TABLE messages (
	id TEXT PRIMARY KEY,
	topic_id TEXT NOT NULL,
	channel TEXT,
	agent_id TEXT,
	recipient_agent_id TEXT,
	peer_topic_id TEXT,
	peer_direction TEXT
)`); err != nil {
		t.Fatalf("create messages: %v", err)
	}

	type spec struct {
		msg     Message
		channel any
		peerDir any
	}
	specs := []spec{
		{msg: Message{ID: "pub", TopicID: "t1", Channel: ChannelPublic, AgentID: "x", RecipientAgentID: "y"}, channel: "public", peerDir: ""},
		{msg: Message{ID: "pub_empty", TopicID: "t1", Channel: "", AgentID: "x", RecipientAgentID: "y"}, channel: "", peerDir: ""},
		{msg: Message{ID: "pub_null", TopicID: "t1", Channel: "", AgentID: "x", RecipientAgentID: "y"}, channel: nil, peerDir: ""},
		{msg: Message{ID: "dm_same_ab", TopicID: "t1", Channel: ChannelDM, AgentID: "a", RecipientAgentID: "b"}, channel: "dm", peerDir: ""},
		{msg: Message{ID: "dm_same_third", TopicID: "t1", Channel: ChannelDM, AgentID: "x", RecipientAgentID: "c"}, channel: "dm", peerDir: ""},
		{msg: Message{ID: "dm_out_sender", TopicID: "t1", Channel: ChannelDM, AgentID: "a", RecipientAgentID: "b", PeerTopicID: "t2", PeerDirection: PeerDirOut}, channel: "dm", peerDir: "out"},
		{msg: Message{ID: "dm_out_wrong_rec", TopicID: "t1", Channel: ChannelDM, AgentID: "x", RecipientAgentID: "a", PeerTopicID: "t2", PeerDirection: PeerDirOut}, channel: "dm", peerDir: "out"},
		{msg: Message{ID: "dm_in_recipient", TopicID: "t1", Channel: ChannelDM, AgentID: "x", RecipientAgentID: "a", PeerTopicID: "t2", PeerDirection: PeerDirIn}, channel: "dm", peerDir: "in"},
		{msg: Message{ID: "dm_in_wrong", TopicID: "t1", Channel: ChannelDM, AgentID: "a", RecipientAgentID: "x", PeerTopicID: "t2", PeerDirection: PeerDirIn}, channel: "dm", peerDir: "in"},
		{msg: Message{ID: "dm_remote_from_agent", TopicID: "t2", Channel: ChannelDM, AgentID: "a", RecipientAgentID: "b", PeerTopicID: "t1", PeerDirection: PeerDirIn}, channel: "dm", peerDir: "in"},
		{msg: Message{ID: "dm_remote_to_agent", TopicID: "t2", Channel: ChannelDM, AgentID: "x", RecipientAgentID: "a", PeerTopicID: "t1", PeerDirection: PeerDirOut}, channel: "dm", peerDir: "out"},
		{msg: Message{ID: "dm_remote_third", TopicID: "t2", Channel: ChannelDM, AgentID: "x", RecipientAgentID: "y", PeerTopicID: "t1", PeerDirection: PeerDirIn}, channel: "dm", peerDir: "in"},
		{msg: Message{ID: "dm_remote_wrong_dir", TopicID: "t2", Channel: ChannelDM, AgentID: "x", RecipientAgentID: "a", PeerTopicID: "t1", PeerDirection: PeerDirIn}, channel: "dm", peerDir: "in"},
		{msg: Message{ID: "dm_other_topic_same_agent", TopicID: "t3", Channel: ChannelDM, AgentID: "a", RecipientAgentID: "b"}, channel: "dm", peerDir: ""},
		{msg: Message{ID: "dm_other_topic_same_agent_peer", TopicID: "t3", Channel: ChannelDM, AgentID: "a", RecipientAgentID: "b", PeerTopicID: "t2", PeerDirection: PeerDirOut}, channel: "dm", peerDir: "out"},
		{msg: Message{ID: "dm_null_direction", TopicID: "t1", Channel: ChannelDM, AgentID: "a", RecipientAgentID: "c"}, channel: "dm", peerDir: nil},
	}

	for _, sp := range specs {
		if _, err := db.Exec(
			`INSERT INTO messages (id, topic_id, channel, agent_id, recipient_agent_id, peer_topic_id, peer_direction) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			sp.msg.ID, sp.msg.TopicID, sp.channel, sp.msg.AgentID, sp.msg.RecipientAgentID, sp.msg.PeerTopicID, sp.peerDir,
		); err != nil {
			t.Fatalf("insert %s: %v", sp.msg.ID, err)
		}
	}

	actors := []struct {
		name  string
		actor ActorContext
	}{
		{"owner", ActorContext{Kind: "owner"}},
		{"agent a in t1", ActorContext{Kind: "agent", ID: "a", TopicID: "t1"}},
		{"agent b in t1", ActorContext{Kind: "agent", ID: "b", TopicID: "t1"}},
		{"agent a in t2", ActorContext{Kind: "agent", ID: "a", TopicID: "t2"}},
		{"agent missing id", ActorContext{Kind: "agent", ID: "", TopicID: "t1"}},
		{"agent missing topic", ActorContext{Kind: "agent", ID: "a", TopicID: ""}},
		{"guest", ActorContext{Kind: "guest", ID: "a", TopicID: "t1"}},
		{"absent", ActorContext{}},
	}

	for _, tt := range actors {
		t.Run(tt.name, func(t *testing.T) {
			predicate, args := messageVisibilitySQL(tt.actor)
			if predicate == "" {
				t.Fatal("messageVisibilitySQL returned empty predicate")
			}
			resultRows, err := db.Query(`SELECT id FROM messages m WHERE `+predicate+` ORDER BY id`, args...)
			if err != nil {
				t.Fatalf("query visibility SQL: %v\npredicate: %s\nargs: %#v", err, predicate, args)
			}

			var got []string
			for resultRows.Next() {
				var id string
				if err := resultRows.Scan(&id); err != nil {
					resultRows.Close()
					t.Fatalf("scan id: %v", err)
				}
				got = append(got, id)
			}
			if err := resultRows.Err(); err != nil {
				resultRows.Close()
				t.Fatalf("iterate visibility rows: %v", err)
			}
			resultRows.Close()

			var want []string
			for _, sp := range specs {
				if CanViewMessage(tt.actor, sp.msg) {
					want = append(want, sp.msg.ID)
				}
			}
			sort.Strings(got)
			sort.Strings(want)

			if len(got) != len(want) {
				t.Fatalf("visible ids mismatch: got %v, want %v\npredicate: %s\nargs: %#v", got, want, predicate, args)
			}
			for i := range got {
				if got[i] != want[i] {
					t.Fatalf("visible ids mismatch at %d: got %v, want %v", i, got, want)
				}
			}
		})
	}
}
