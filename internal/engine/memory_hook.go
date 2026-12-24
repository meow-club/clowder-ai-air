package engine

import (
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// TurnRecord captures a completed public agent turn for external observers (e.g. long-term memory).
type TurnRecord struct {
	Kind             string
	TopicID          string
	AgentID          string
	Project          string
	Channel          string
	MessageID        string
	TriggerMessageID string
	UserText         string
	AssistantText    string
}

// localPublicUserTrigger reports whether msg is a real local user public message:
// persisted SenderUser, public channel, no friend/schedule/external-event metadata.
// It is a secondary consistency check; the authoritative signal that a turn came
// from genuine local user input is queuedTask.localUserInput, set only by
// PostUserMessage and by materializing a QueueSourceUser entry.
func isLocalPublicUserTrigger(msg store.Message) bool {
	if msg.ID == "" || msg.SenderType != store.SenderUser || msg.Channel == store.ChannelDM {
		return false
	}
	if msg.EventMeta != nil || msg.ScheduleMeta != nil {
		return false
	}
	return true
}

// shouldRecordTurnRecord decides whether a completed turn may be handed to the
// long-term memory extractor. Only ordinary local topics whose public reply was
// triggered by a persisted local user public message qualify; friend/group topics,
// external events, scheduled runs, agent-spawned subtopics and agent-to-agent
// chain turns must stay out (localUserInput is the authoritative origin flag).
func shouldRecordTurnRecord(tp store.Topic, channel store.MessageChannel, trigger store.Message, assistantText string, localUserInput bool) bool {
	if !localUserInput {
		return false
	}
	if channel == store.ChannelDM {
		return false
	}
	if store.IsFriendTopicExternalKey(tp.ExternalKey) || store.IsGroupTopicExternalKey(tp.ExternalKey) {
		return false
	}
	if !isLocalPublicUserTrigger(trigger) {
		return false
	}
	if fd, tid := extractFriendTriggerContext(trigger); fd != "" || tid != "" {
		return false
	}
	return strings.TrimSpace(trigger.Content) != "" || strings.TrimSpace(assistantText) != ""
}
