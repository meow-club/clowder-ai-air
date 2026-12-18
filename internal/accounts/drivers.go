package accounts

import (
	"context"
	"encoding/json"
	"time"

	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
)

// AccountDriver encapsulates one built-in CLI harness's multi-account discovery,
// single-holder atomic credential swap, isolated login, token import, Magpie import,
// and per-account quota probe. Every AdapterSpec in runtime.BuiltinSpecs() MUST have
// a registered driver (enforced by TestAllBuiltinHarnessesAccountParity).
type AccountDriver interface {
	ID() string
	Capability(spec clowderruntime.AdapterSpec, installed bool) AdapterCapability

	// ReadLive inspects the host CLI's live credential store and returns discovered
	// account(s) plus the canonical ID of the currently active account (if any).
	ReadLive(ctx context.Context, m *Manager) (live []Account, activeID string)

	// WriteLive atomically writes acc's credentials into the host CLI's native store.
	WriteLive(ctx context.Context, m *Manager, acc Account) error

	// PrepareIsolatedLogin creates an isolated temp directory + env overrides so the CLI
	// login flow can authorize an additional account without disturbing the host sign-in.
	PrepareIsolatedLogin(m *Manager) (dir string, extraEnv map[string]string, stripEnv []string, err error)

	// ImportFromIsolatedDir reads credentials produced inside the temp login directory.
	ImportFromIsolatedDir(ctx context.Context, m *Manager, dir, alias string) (Account, error)

	// AddToken validates and wraps a pasted setup-token / API key / credential JSON into an Account.
	AddToken(ctx context.Context, m *Manager, token, alias string) (Account, error)

	// ImportMagpieEntry converts a Magpie logins.json entry into an Account when applicable.
	ImportMagpieEntry(e magpieSavedLogin) (Account, bool)

	// ProbeQuota fetches live usage/balance windows for a single account.
	// markLapsed signals that the upstream explicitly rejected the credential (401/403).
	ProbeQuota(ctx context.Context, m *Manager, acc Account, isActive bool, now time.Time) (q AccountQuota, markLapsed bool)

	// PrepareRuntime materializes an isolated persistent execution environment for acc
	// under profileDir so a member independently bound to acc can run concurrently with
	// other members of the same CLI without touching host credentials.
	// syncBack is invoked after the turn ends to persist any rotated credentials back to the vault.
	PrepareRuntime(ctx context.Context, m *Manager, acc Account, profileDir string) (
		extraEnv map[string]string,
		stripEnv []string,
		syncBack func(ctx context.Context) (updatedAuth, updatedProfile json.RawMessage, changed bool),
		err error,
	)
}

// BuiltinDrivers returns the exhaustive set of multi-account drivers aligned with
// runtime.BuiltinSpecs(). Adding a new CLI to runtime.BuiltinSpecs() without adding
// its driver here immediately fails TestAllBuiltinHarnessesAccountParity.
func BuiltinDrivers() []AccountDriver {
	return []AccountDriver{
		claudeDriver{},
		codexDriver{},
		antigravityDriver{},
		piDriver{},
		kimiDriver{},
		opencodeDriver{},
		deepseekDriver{},
		grokDriver{},
		devinDriver{},
		geminiDriver{},
	}
}

func isHarnessInstalled(spec clowderruntime.AdapterSpec) bool {
	p, ok := clowderruntime.ResolveSpecBinary(spec)
	return ok && p != ""
}
