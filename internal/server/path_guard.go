package server

import (
	"os"

	"github.com/meow-club/clowder-ai-air/internal/fileguard"
)

// Keep every HTTP file surface on the same policy as CLI publishing and tool snapshots.
func guardPath(root, candidate string) (string, error) { return fileguard.Resolve(root, candidate) }
func openGuardedFile(root, candidate string) (*os.File, error) {
	return fileguard.Open(root, candidate)
}
func sensitivePath(path string) bool { return fileguard.Sensitive(path) }
