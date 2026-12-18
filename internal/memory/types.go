// Package memory implements Clowder-L's built-in long-term memory service
// with an independent memory.db beside the host database.
package memory

import (
	"context"
	"errors"
	"time"
)

const (
	ScopeGlobal, ScopeProject, ScopeAgent               = "global", "project", "agent"
	KindProfile, KindPreference, KindRule               = "profile", "preference", "rule"
	KindReference, KindFact, KindProcedure, KindEpisode = "reference", "fact", "procedure", "episode"
	HeaderTopicID, HeaderAgentID                        = "X-Clowder-Topic-Id", "X-Clowder-Agent-Id"
)

var Kinds = []string{KindProfile, KindPreference, KindRule, KindReference, KindFact, KindProcedure, KindEpisode}
var (
	ErrDenied        = errors.New("access denied")
	ErrInvalid       = errors.New("invalid input")
	ErrNotFound      = errors.New("not found")
	ErrAgentRequired = errors.New("memory agent not selected")
)

type Config struct {
	Enabled              bool   `json:"enabled"`
	DreamEnabled         bool   `json:"dreamEnabled"`
	DreamIntervalMinutes int    `json:"dreamIntervalMinutes"`
	AgentID              string `json:"agentId"`
}

func DefaultConfig() Config { return Config{DreamIntervalMinutes: 60} }

type Completer func(ctx context.Context, agentID, systemPrompt, userPrompt string) (string, error)
type Actor struct {
	Agent   string `json:"agent"`
	Project string `json:"project"`
}
type Event struct {
	Kind          string `json:"kind,omitempty"`
	TopicID       string `json:"topicId,omitempty"`
	AgentID       string `json:"agentId,omitempty"`
	Project       string `json:"project,omitempty"`
	Channel       string `json:"channel,omitempty"`
	MessageID     string `json:"messageId,omitempty"`
	UserText      string `json:"userText,omitempty"`
	AssistantText string `json:"assistantText,omitempty"`
}
type Input struct {
	Text  string `json:"text"`
	Kind  string `json:"kind"`
	Scope string `json:"scope"`
	Key   string `json:"key,omitempty"`
}
type Query struct {
	Query   string `json:"query"`
	Kind    string `json:"kind"`
	Scope   string `json:"scope"`
	Project string `json:"project"`
	Limit   int    `json:"limit"`
}
type Memory struct {
	ID        string `json:"id"`
	Scope     string `json:"scope"`
	Owner     string `json:"owner,omitempty"`
	Kind      string `json:"kind"`
	Text      string `json:"text"`
	ProjectID string `json:"projectId"`
	AgentID   string `json:"agentId"`
	Key       string `json:"key,omitempty"`
	Updated   int64  `json:"updated"`
	Version   int64  `json:"version"`
	Archived  string `json:"archived,omitempty"`
}
type ItemView struct {
	ID        string `json:"id"`
	Scope     string `json:"scope"`
	Kind      string `json:"kind"`
	Text      string `json:"text"`
	ProjectID string `json:"projectId"`
	AgentID   string `json:"agentId"`
	UpdatedAt string `json:"updatedAt"`
}
type DreamRunView struct {
	ID         string `json:"id"`
	CreatedAt  string `json:"createdAt"`
	Summary    string `json:"summary"`
	RolledBack bool   `json:"rolledBack"`
}
type Fact struct {
	Text string `json:"text"`
	Kind string `json:"kind"`
	Key  string `json:"key"`
}
type Analysis struct {
	Summary string `json:"summary"`
	Facts   []Fact `json:"facts"`
}

func nowRFC3339(ms int64) string { return time.UnixMilli(ms).UTC().Format(time.RFC3339) }
