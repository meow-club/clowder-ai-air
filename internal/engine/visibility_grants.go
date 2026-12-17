package engine

import (
	"crypto/rand"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

// GrantActor gives a child process an opaque, revocable capability. Owner
// credentials are never propagated to children or accepted in this registry.
func (e *Engine) GrantActor(a store.ActorContext) (string, func()) {
	if a.ID == "" || (a.Kind != "agent" && a.Kind != "plugin") || (a.Kind == "agent" && a.TopicID == "") {
		panic("invalid delegated actor")
	}
	token := rand.Text() + rand.Text()
	e.actorGrants.Store(token, a)
	return token, func() { e.actorGrants.Delete(token) }
}
func (e *Engine) LookupActor(token string) (store.ActorContext, bool) {
	v, _ := e.actorGrants.Load(token)
	a, ok := v.(store.ActorContext)
	return a, ok
}
