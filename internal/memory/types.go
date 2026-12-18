// Package memory implements Clowder-L's built-in long-term memory service.
// It stores memories in an independent memory.db beside the host database and
// never modifies the host business database schema.
package memory

import (
	"context"
	"errors"
	"time"
)

const (
	ScopeGlobal  = "global"
	ScopeProject = "project"
	ScopeAgent   = "agent"

	KindProfile    = "profile"
	KindPreference = "preference"
	KindRule       = "rule"
	KindReference  = "reference"
	KindFact       = "fact"
	KindProcedure  = "procedure"
	KindEpisode    = "episode"
)

// Kinds is the complete ordered list of supported memory kinds.
var Kinds = []string{KindProfile, KindPreference, KindRule, KindReference, KindFact, KindProcedure, KindEpisode}

var (
	ErrDenied   = errors.New("access denied")
	ErrInvalid  = errors.New("invalid input")
	ErrBudget   = errors.New("budget exhausted")
	ErrNotFound = errors.New("not found")
	ErrConflict = errors.New("conflict")
)

// Config is the persisted memory configuration exposed by the management API.
type Config struct {
	Enabled           bool   `json:"enabled"`
	ProviderBindingID string `json:"providerBindingID"`
	Model             string `json:"model"`
	HourlyTokens      int    `json:"hourlyTokens"`
	DailyTokens       int    `json:"dailyTokens"`
}

// DefaultConfig keeps automatic extraction and dreaming off by default.
func DefaultConfig() Config {
	return Config{
		Enabled:           false,
		ProviderBindingID: "",
		Model:             "",
		HourlyTokens:      32000,
		DailyTokens:       180000,
	}
}

// Actor is the trusted identity derived from host context (stdio environment
// headers); tool arguments may only narrow it, never replace it.
type Actor struct {
	Agent   string `json:"agent"`
	Project string `json:"project"`
}

// Event is the lightweight non-blocking notification sent by the engine.
type Event struct {
	Kind          string `json:"kind,omitempty"` // turn | archive
	TopicID       string `json:"topicId,omitempty"`
	AgentID       string `json:"agentId,omitempty"`
	Project       string `json:"project,omitempty"`
	Channel       string `json:"channel,omitempty"`
	MessageID     string `json:"messageId,omitempty"`
	UserText      string `json:"userText,omitempty"`
	AssistantText string `json:"assistantText,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

// TopicContext is resolved by the host from a trusted topic id.
type TopicContext struct {
	Project string
	Agent   string
}

// TopicResolver resolves a topic id to its primary project/agent context.
type TopicResolver func(ctx context.Context, topicID string) (TopicContext, error)

// Input is the normalized save/update input.
type Input struct {
	ID       string   `json:"id,omitempty"`
	Text     string   `json:"text"`
	Kind     string   `json:"kind"`
	Scope    string   `json:"scope"`
	Project  string   `json:"project,omitempty"`
	Tags     []string `json:"tags,omitempty"`
	Entities []string `json:"entities,omitempty"`
	Key      string   `json:"key,omitempty"`
	Why      string   `json:"why,omitempty"`
}

// Query is the normalized search query.
type Query struct {
	Query   string   `json:"query"`
	Kind    string   `json:"kind"`
	Scope   string   `json:"scope"`
	Project string   `json:"project"`
	Tags    []string `json:"tags"`
	Limit   int      `json:"limit"`
}

// Memory is one persisted memory row payload.
type Memory struct {
	ID          string   `json:"id"`
	Scope       string   `json:"scope"`
	Owner       string   `json:"owner,omitempty"`
	Kind        string   `json:"kind"`
	Text        string   `json:"text"`
	ProjectID   string   `json:"projectId"`
	AgentID     string   `json:"agentId"`
	Tags        []string `json:"tags,omitempty"`
	Entities    []string `json:"entities,omitempty"`
	Key         string   `json:"key,omitempty"`
	Why         string   `json:"why,omitempty"`
	Topic       string   `json:"topic,omitempty"`
	Updated     int64    `json:"updated"`             // UTC milliseconds
	UpdatedAt   string   `json:"updatedAt,omitempty"` // RFC3339
	Version     int64    `json:"version"`
	Archived    string   `json:"archived,omitempty"`
	Strength    int      `json:"strength"`
	Source      string   `json:"source"`
	Observation int64    `json:"observation,omitempty"`
}

// ItemView is the management API item shape.
type ItemView struct {
	ID        string `json:"id"`
	Scope     string `json:"scope"`
	Kind      string `json:"kind"`
	Text      string `json:"text"`
	ProjectID string `json:"projectId"`
	AgentID   string `json:"agentId"`
	UpdatedAt string `json:"updatedAt"`
}

// RevocationView is the management API revocation row.
type RevocationView struct {
	ProjectID string `json:"projectId"`
	AgentID   string `json:"agentId"`
}

// DreamRunView is the management API dream run shape.
type DreamRunView struct {
	ID         string `json:"id"`
	CreatedAt  string `json:"createdAt"`
	Summary    string `json:"summary"`
	RolledBack bool   `json:"rolledBack"`
}

// ProviderOption is one selectable provider/key binding from the accounts pool.
type ProviderOption struct {
	BindingID string   `json:"bindingID"`
	Label     string   `json:"label"`
	Models    []string `json:"models"`
}

// ProviderConfig is the runtime-resolved provider binding. APIKey is never
// persisted in memory.db or exposed in HTTP responses.
type ProviderConfig struct {
	BindingID string
	Label     string
	BaseURL   string
	APIKey    string
	Protocol  string
	Models    []string
}

// ProviderPool abstracts internal/accounts provider key resolution.
type ProviderPool interface {
	ProviderBindings() []ProviderOption
	ResolveProviderBinding(bindingID string) (ProviderConfig, error)
}

// Fact is one LLM-extracted atomic fact.
type Fact struct {
	Text     string   `json:"text"`
	Kind     string   `json:"kind"`
	Key      string   `json:"key"`
	Tags     []string `json:"tags"`
	Entities []string `json:"entities"`
	Why      string   `json:"why"`
}

// Analysis is the LLM extraction result.
type Analysis struct {
	Summary string `json:"summary"`
	Facts   []Fact `json:"facts"`
}

// Proposal is one LLM dream consolidation hint.
type Proposal struct {
	Older  string `json:"older"`
	Newer  string `json:"newer"`
	Reason string `json:"reason"`
}

func nowRFC3339(ms int64) string {
	if ms == 0 {
		return time.Time{}.UTC().Format(time.RFC3339)
	}
	return time.UnixMilli(ms).UTC().Format(time.RFC3339)
}
