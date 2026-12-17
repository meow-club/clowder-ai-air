package store

import "context"

// ActorContext is a verified server-side identity. Never decode it from API input.
type ActorContext struct {
	Kind         string
	ID           string
	TopicID      string
	ProjectRoots []string
}

type actorKey struct{}

func WithActor(ctx context.Context, a ActorContext) context.Context {
	return context.WithValue(ctx, actorKey{}, a)
}
func ActorFromContext(ctx context.Context) (ActorContext, bool) {
	a, ok := ctx.Value(actorKey{}).(ActorContext)
	return a, ok
}
func AgentActor(id string, t Topic) ActorContext {
	a := ActorContext{Kind: "agent", ID: id, TopicID: t.ID}
	for _, p := range t.Projects {
		a.ProjectRoots = append(a.ProjectRoots, p.Path)
	}
	return a
}

type PermissionMode string

const (
	PermissionFullAuto PermissionMode = "full_auto"
	PermissionAskUser  PermissionMode = "ask_user"
	PermissionReadOnly PermissionMode = "read_only"
)
