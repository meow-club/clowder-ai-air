package plugins

import (
	"os"
	"path/filepath"

	"github.com/meow-club/clowder-ai-air/internal/updater"
)

// Bootstrap only trusts the installation's adjacent payload, never bundledDefault
// on an ordinary install. User-owned directories and locally changed copies win.
func (m *Manager) Bootstrap(root string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	entries, _ := os.ReadDir(root)
	reg := m.readRegistryLocked()
	for _, e := range entries {
		if !e.IsDir() || !validPluginIDRe.MatchString(e.Name()) {
			continue
		}
		id := e.Name()
		src, dst := filepath.Join(root, id), filepath.Join(m.dir, id)
		mf, err := ParseManifest(src)
		if err != nil || mf.SchemaVersion != 2 || !mf.BundledDefault || mf.ID != id || builtinIDSet()[id] {
			continue
		}
		old, exists := reg.Plugins[id]
		if exists {
			if old.SourceType != "bundled" || !old.Enabled || !updater.IsNewerVersion(old.InstalledVersion, mf.Version) {
				continue
			}
			prev, err := ParseManifest(dst)
			if err != nil {
				continue
			}
			if sum, err := scanPackage(dst, prev); err != nil || sum != old.Digest {
				continue
			}
		} else if _, err := os.Lstat(dst); !os.IsNotExist(err) {
			continue
		}
		digest, err := scanPackage(src, mf)
		if err != nil || installPluginDirAtomic(m.dir, id, src, digest) != nil {
			continue
		}
		reg.Plugins[id] = RegistryEntry{ID: id, Enabled: true, SourceType: "bundled", InstalledVersion: mf.Version, Digest: digest}
		if m.writeRegistryLocked(reg) != nil {
			return
		}
	}
}
