package store

import "strings"

const (
	visibilityActorKindOwner = "owner"
	visibilityActorKindAgent = "agent"
)

// CanViewMessage is the single visibility rule used by search, peek, and peer summaries.
// Public messages are visible to everyone. Only an explicit owner may see all DMs.
// An agent may only see DMs bound to its actor ID and topic:
//   - in its own topic: outbound copies only to the local sender, inbound copies only to
//     the local recipient, and same-topic DMs to both participants;
//   - in another topic: only cross-topic DM copies exchanged with the actor's bound topic,
//     in either peer direction.
//
// Unbound agents, other actor kinds, and missing actor contexts see public messages only.
func CanViewMessage(actor ActorContext, m Message) bool {
	if m.Channel != ChannelDM {
		return true
	}

	kind := strings.ToLower(strings.TrimSpace(actor.Kind))
	if kind == visibilityActorKindOwner {
		return true
	}
	if kind != visibilityActorKindAgent {
		return false
	}

	agentID := strings.TrimSpace(actor.ID)
	actorTopicID := strings.TrimSpace(actor.TopicID)
	messageTopicID := strings.TrimSpace(m.TopicID)
	if agentID == "" || actorTopicID == "" {
		return false
	}

	if actorTopicID == messageTopicID {
		switch m.PeerDirection {
		case PeerDirOut:
			// Outbound cross-topic DM copy stored in the sender's topic.
			return m.AgentID == agentID
		case PeerDirIn:
			// Inbound cross-topic DM copy stored in the recipient's topic.
			return m.RecipientAgentID == agentID
		case "":
			// Same-topic DM: both sender and recipient own it.
			return m.AgentID == agentID || m.RecipientAgentID == agentID
		}
	}

	if strings.TrimSpace(m.PeerTopicID) != actorTopicID {
		return false
	}
	switch m.PeerDirection {
	case PeerDirIn:
		// In the other topic this is an inbound copy; the local actor was the sender.
		return m.AgentID == agentID
	case PeerDirOut:
		// In the other topic this is an outbound copy; the local actor was the recipient.
		return m.RecipientAgentID == agentID
	default:
		return false
	}
}

// messageVisibilitySQL returns a SQLite WHERE predicate over messages aliased as m.
// It mirrors CanViewMessage exactly and uses positional ? arguments.
func messageVisibilitySQL(actor ActorContext) (string, []any) {
	publicCond := `COALESCE(m.channel, '') <> 'dm'`

	kind := strings.ToLower(strings.TrimSpace(actor.Kind))
	if kind == visibilityActorKindOwner {
		return `1=1`, nil
	}
	if kind != visibilityActorKindAgent {
		return publicCond, nil
	}

	agentID := strings.TrimSpace(actor.ID)
	topicID := strings.TrimSpace(actor.TopicID)
	if agentID == "" || topicID == "" {
		return publicCond, nil
	}

	cond := "(" + publicCond + " OR (" +
		"(m.topic_id = ? AND (" +
		"(m.peer_direction = 'out' AND m.agent_id = ?)" +
		" OR (m.peer_direction = 'in' AND m.recipient_agent_id = ?)" +
		" OR ((m.peer_direction IS NULL OR m.peer_direction = '') AND (m.agent_id = ? OR m.recipient_agent_id = ?))" +
		"))" +
		" OR (m.topic_id <> ? AND m.peer_topic_id = ? AND (" +
		"(m.peer_direction = 'in' AND m.agent_id = ?)" +
		" OR (m.peer_direction = 'out' AND m.recipient_agent_id = ?)" +
		"))" +
		"))"

	args := []any{
		topicID, // own topic: m.topic_id = ?
		agentID, // own topic outbound: m.agent_id = ?
		agentID, // own topic inbound: m.recipient_agent_id = ?
		agentID, // own topic same-topic sender: m.agent_id = ?
		agentID, // own topic same-topic recipient: m.recipient_agent_id = ?
		topicID, // other topic: m.topic_id <> ?
		topicID, // other topic peer: m.peer_topic_id = ?
		agentID, // other topic inbound copy: m.agent_id = ?
		agentID, // other topic outbound copy: m.recipient_agent_id = ?
	}
	return cond, args
}
