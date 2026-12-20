package plugins

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/accounts"
	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
	"github.com/meow-club/clowder-ai-air/internal/usage"
)

func resetPluginRegistries(t *testing.T, runners *runtime.Registry) {
	t.Helper()
	t.Cleanup(func() {
		runtime.RegisterPluginSpecs(nil)
		if runners != nil {
			runners.SyncPluginRunners(nil)
		}
		store.RegisterPluginCatCafePresets(nil)
		library.RegisterPluginTargets(nil)
		accounts.RegisterPluginDrivers(nil)
		accounts.RegisterPluginProviderSyncers(nil)
		usage.RegisterPluginQuotaSpecs(nil)
		cliupdate.RegisterPluginSpecs(nil)
	})
}

func TestDeclarativePluginFullPipelineAndAssetSafety(t *testing.T) {
	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetPluginRegistries(t, runners)

	pdir := filepath.Join(pluginsDir, "demoacp")
	if err := os.MkdirAll(filepath.Join(pdir, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "assets", "icon.png"), []byte("pngdata"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "assets", "cat.jpg"), []byte("jpgdata"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pdir, "secret.txt"), []byte("nope"), 0o600); err != nil {
		t.Fatal(err)
	}

	mf := Manifest{
		SchemaVersion: 1,
		ID:            "demoacp",
		Version:       "1.2.3",
		Name:          "Demo ACP",
		Description:   "Pure declarative ACP harness",
		Color:         "#123456",
		Icon:          "assets/icon.png",
		CatCafe: &CatCafeSpec{
			Nickname:    "小试",
			Breed:       "测试猫",
			Avatar:      "assets/cat.jpg",
			AccentColor: "#123456",
		},
		Binary: BinarySpec{Name: "demoacp-cli"},
		Runtime: RuntimeSpec{
			Protocol:       "acp",
			Args:           []string{"--acp"},
			FallbackModels: []string{"demo-pro"},
			ACP:            &ACPConfig{Mode: "bypass"},
		},
		Library: &LibrarySpec{
			ConfigDir:    ConfigDirSpec{Unix: "~/.demoacp", Windows: "%APPDATA%/demoacp"},
			Instructions: "AGENTS.md",
			MCPPath:      "mcp.json",
			MCPFormat:    "claude",
			SkillsDir:    "skills",
			Project: &ProjectLibrarySpec{
				Instructions: []string{"AGENTS.md"},
				MCPPath:      ".demoacp/mcp.json",
				MCPFormat:    "claude",
				SkillsDir:    ".demoacp/skills",
			},
		},
		Accounts: &AccountsSpec{
			Kind:             "account",
			CanTokenAdd:      true,
			ConfigDirEnv:     "DEMOACP_HOME",
			CredentialFile:   "cred.json",
			SymlinkHostItems: []string{"settings.json"},
		},
		Usage: &UsageSpec{
			Mode:          "delegated",
			DelegatedNote: "Demo delegated quota",
		},
		CLIUpdate: &CLIUpdateSpec{
			InstallHint: "npm install -g demoacp-cli",
			NPM:         []string{"demoacp-cli"},
		},
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	// Add a broken plugin alongside to ensure isolation.
	brokenDir := filepath.Join(pluginsDir, "brokenone")
	if err := os.MkdirAll(brokenDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(brokenDir, ManifestFileName), []byte("{invalid"), 0o644)

	mgr := NewManager(pluginsDir, runners)
	reloads := 0
	mgr.OnReload(func() { reloads++ })
	list := mgr.Reload()
	if reloads != 1 {
		t.Fatalf("expected 1 reload callback, got %d", reloads)
	}
	if len(list) != 2 {
		t.Fatalf("expected 2 plugins listed (1 active + 1 error), got %d", len(list))
	}

	// Verify 6 subsystems received demoacp.
	if sp, ok := runtime.FindSpec("demoacp"); !ok || sp.IconURL != "/api/v1/plugins/demoacp/assets/icon.png" {
		t.Fatalf("runtime spec missing or wrong iconURL: ok=%v spec=%+v", ok, sp)
	}
	if _, err := runners.Get("demoacp"); err != nil {
		t.Fatalf("runner not registered: %v", err)
	}
	if pr, ok := store.CatCafePresetFor("demoacp"); !ok || pr.Nickname != "小试" || pr.Avatar != "/api/v1/plugins/demoacp/assets/cat.jpg" {
		t.Fatalf("cat cafe preset mismatch: ok=%v preset=%+v", ok, pr)
	}
	targets := library.DetectTargets(t.TempDir(), false)
	foundLib := false
	for _, tg := range targets {
		if tg.ID == "demoacp" {
			foundLib = true
			if tg.IconURL != "/api/v1/plugins/demoacp/assets/icon.png" {
				t.Fatalf("library target iconUrl mismatch: %q", tg.IconURL)
			}
			info := tg.ToInfo()
			if info.ProjectMCP != ".demoacp/mcp.json" || info.ProjectSkills != ".demoacp/skills" || info.ProjectInstr != "AGENTS.md" {
				t.Fatalf("library project info mismatch: %+v", info)
			}
		}
	}
	if !foundLib {
		t.Fatalf("demoacp missing from library.DetectTargets")
	}

	accMgr := accounts.NewManager(filepath.Join(t.TempDir(), "accounts.json"))
	drv, ok := accMgr.Driver("demoacp")
	if !ok {
		t.Fatalf("demoacp account driver not registered")
	}
	acc, err := drv.AddToken(context.Background(), accMgr, `{"email":"tester@demo.dev","token":"tok-1"}`, "测试账号")
	if err != nil {
		t.Fatalf("declarative AddToken failed: %v", err)
	}
	if acc.User != "tester@demo.dev" {
		t.Fatalf("unexpected user: %q", acc.User)
	}
	profDir := filepath.Join(t.TempDir(), "prof")
	env, _, syncBack, err := drv.PrepareRuntime(context.Background(), accMgr, acc, profDir)
	if err != nil {
		t.Fatalf("declarative PrepareRuntime failed: %v", err)
	}
	if env["DEMOACP_HOME"] != profDir || syncBack == nil {
		t.Fatalf("unexpected PrepareRuntime env=%v syncBack=%v", env, syncBack != nil)
	}

	foundQuota := false
	for _, qs := range usage.AllQuotaSpecs() {
		if qs.SpecID == "demoacp" {
			foundQuota = true
		}
	}
	if !foundQuota {
		t.Fatalf("demoacp missing from usage.AllQuotaSpecs")
	}

	foundUpd := false
	for _, cs := range cliupdate.AllSpecs() {
		if cs.ID == "demoacp" && cs.InstallHint == "npm install -g demoacp-cli" {
			foundUpd = true
		}
	}
	if !foundUpd {
		t.Fatalf("demoacp missing from cliupdate.AllSpecs")
	}

	// Verify asset path safety.
	if got, err := mgr.ResolveAssetPath("demoacp", "assets/icon.png"); err != nil || !strings.HasSuffix(got, "icon.png") {
		t.Fatalf("ResolveAssetPath valid asset failed: path=%q err=%v", got, err)
	}
	if _, err := mgr.ResolveAssetPath("demoacp", "../secret.txt"); err == nil {
		t.Fatalf("expected traversal rejection")
	}
	if _, err := mgr.ResolveAssetPath("demoacp", "clowder-plugin.json"); err == nil {
		t.Fatalf("expected non-image file rejection")
	}

	// Disable -> removed from active registries.
	if info, err := mgr.SetEnabled("demoacp", false); err != nil || info.Status != "disabled" {
		t.Fatalf("SetEnabled(false) failed: info=%+v err=%v", info, err)
	}
	if _, ok := runtime.FindSpec("demoacp"); ok {
		t.Fatalf("disabled plugin should not remain in runtime.AllSpecs")
	}
	if _, err := runners.Get("demoacp"); err == nil {
		t.Fatalf("disabled plugin runner should be unregistered")
	}

	// Re-enable and remove.
	if _, err := mgr.SetEnabled("demoacp", true); err != nil {
		t.Fatal(err)
	}
	if err := mgr.Remove("demoacp"); err != nil {
		t.Fatal(err)
	}
	if _, ok := runtime.FindSpec("demoacp"); ok {
		t.Fatalf("removed plugin still in runtime.AllSpecs")
	}
}

func TestLanguageAgnosticHookProtocol(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil || nodePath == "" {
		t.Skip("node not available in PATH")
	}

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetPluginRegistries(t, runners)

	pdir := filepath.Join(pluginsDir, "hookedcli")
	if err := os.MkdirAll(pdir, 0o755); err != nil {
		t.Fatal(err)
	}
	hookScript := `
import fs from "node:fs";
import path from "node:path";

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const req = JSON.parse(Buffer.concat(chunks).toString("utf8"));

if (req.action === "check_auth") {
  console.log(JSON.stringify({ ok: true, result: { state: "logged_in", account: "hook-user" } }));
} else if (req.action === "probe_models") {
  console.log(JSON.stringify({ ok: true, result: {
    defaultModel: "m1",
    defaultModelLabel: "Model One",
    options: [{ id: "m1", label: "Model One", isDefault: true }]
  }}));
} else if (req.action === "sync_providers") {
  const dir = req.configDir;
  fs.mkdirSync(dir, { recursive: true });
  const owned = [];
  for (const p of (req.payload.providers || [])) {
    if (p.targets && p.targets[req.payload.targetId]) {
      const f = "clowder-" + p.id + ".txt";
      fs.writeFileSync(path.join(dir, f), "synced");
      owned.push(f);
    }
  }
  console.log(JSON.stringify({ ok: true, result: { owned } }));
} else {
  console.log(JSON.stringify({ ok: false, error: "unsupported action " + req.action }));
}
`
	if err := os.WriteFile(filepath.Join(pdir, "hook.mjs"), []byte(hookScript), 0o644); err != nil {
		t.Fatal(err)
	}
	cfgDir := filepath.Join(t.TempDir(), "hooked-cfg")
	t.Setenv("HOOKEDCLI_DIR", cfgDir)

	mf := Manifest{
		SchemaVersion: 1,
		ID:            "hookedcli",
		Version:       "0.1.0",
		Name:          "Hooked CLI",
		Binary:        BinarySpec{Name: "hookedcli"},
		Runtime:       RuntimeSpec{Protocol: "acp"},
		Accounts: &AccountsSpec{
			Kind:                "byok",
			AcceptsAPIProviders: true,
			ProviderConfigHint:  "~/.hookedcli/",
			ConfigDir:           ConfigDirSpec{Env: "HOOKEDCLI_DIR"},
		},
		Hook: &HookSpec{
			Command: []string{"node", "hook.mjs"},
			Actions: []string{"check_auth", "probe_models", "sync_providers"},
		},
	}
	raw, _ := json.MarshalIndent(mf, "", "  ")
	if err := os.WriteFile(filepath.Join(pdir, ManifestFileName), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(pluginsDir, runners)
	mgr.Reload()

	sp, ok := runtime.FindSpec("hookedcli")
	if !ok {
		t.Fatal("hookedcli spec not found")
	}
	authSt := sp.Auth.CheckAuth(context.Background(), "")
	if authSt.State != runtime.AuthStateLoggedIn || authSt.Account != "hook-user" {
		t.Fatalf("unexpected hook check_auth result: %+v", authSt)
	}
	probed, ok := sp.ProbeModels(context.Background(), "")
	if !ok || len(probed.Options) != 1 || probed.DefaultModel != "m1" {
		t.Fatalf("unexpected hook probe_models result: ok=%v res=%+v", ok, probed)
	}

	accMgr := accounts.NewManager(filepath.Join(t.TempDir(), "accounts.json"))
	targets := accMgr.ProviderTargets()
	foundTarget := false
	for _, tg := range targets {
		if tg.ID == "hookedcli" {
			foundTarget = true
		}
	}
	if !foundTarget {
		t.Fatalf("hookedcli missing from accounts.ProviderTargets()")
	}
	created, err := accMgr.CreateProvider(context.Background(), accounts.CreateAPIProviderRequest{
		Preset:   "custom",
		Name:     "Custom Test",
		Protocol: accounts.ProviderProtocolOpenAI,
		BaseURL:  "https://api.example.com/v1",
		APIKey:   "sk-test-1234567890",
		Targets:  map[string]bool{"hookedcli": true},
	})
	if err != nil {
		t.Fatalf("CreateProvider targeting hookedcli failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(cfgDir, "clowder-"+created.ID+".txt")); err != nil {
		t.Fatalf("expected hook sync_providers to create file: %v", err)
	}
}

func TestGitCollectionInstallCheckAndUpdate(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available")
	}

	runGit := func(dir string, args ...string) {
		t.Helper()
		cmd := procutil.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}

	// Build a real local git repository containing 5 plugins + 1 colliding builtin ID ("claude").
	repoDir := t.TempDir()
	runGit(repoDir, "init")
	writePlugin := func(subdir, id, version string) {
		p := filepath.Join(repoDir, subdir)
		if err := os.MkdirAll(p, 0o755); err != nil {
			t.Fatal(err)
		}
		mf := Manifest{
			SchemaVersion: 1,
			ID:            id,
			Version:       version,
			Name:          strings.ToUpper(id),
			Binary:        BinarySpec{Name: id},
			Runtime:       RuntimeSpec{Protocol: "acp"},
		}
		b, _ := json.MarshalIndent(mf, "", "  ")
		if err := os.WriteFile(filepath.Join(p, ManifestFileName), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writePlugin("plugins/alpha", "alpha", "1.0.0")
	writePlugin("plugins/beta", "beta", "1.0.0")
	for _, id := range []string{"gamma", "delta", "epsilon"} {
		writePlugin("plugins/"+id, id, "1.0.0")
	}
	writePlugin("plugins/claude", "claude", "1.0.0") // must be skipped!

	col := CollectionManifest{
		SchemaVersion: 1,
		Name:          "Test Collection",
		Plugins: []CollectionPluginItem{
			{ID: "alpha", Path: "plugins/alpha"},
			{ID: "beta", Path: "plugins/beta"},
			{ID: "claude", Path: "plugins/claude"},
			{ID: "gamma", Path: "plugins/gamma"}, {ID: "delta", Path: "plugins/delta"}, {ID: "epsilon", Path: "plugins/epsilon"},
		},
	}
	colBytes, _ := json.MarshalIndent(col, "", "  ")
	if err := os.WriteFile(filepath.Join(repoDir, CollectionFileName), colBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	runGit(repoDir, "add", ".")
	runGit(repoDir, "commit", "-m", "initial v1.0.0")

	pluginsDir := t.TempDir()
	runners := runtime.NewDefaultRegistry()
	resetPluginRegistries(t, runners)
	mgr := NewManager(pluginsDir, runners)

	repoURL := "file://" + filepath.ToSlash(repoDir)
	res, err := mgr.Install(context.Background(), InstallRequest{Source: repoURL})
	if err != nil {
		t.Fatalf("Install from git collection failed: %v", err)
	}
	if len(res.Installed) != 5 || len(res.Skipped) != 1 {
		t.Fatalf("expected 5 installed & 1 skipped (builtin collision), got installed=%d skipped=%v", len(res.Installed), res.Skipped)
	}

	ctx := context.Background()
	check := func(want int, kind string) {
		t.Helper()
		checks := mgr.CheckUpdates(ctx, "")
		count := 0
		for _, c := range checks {
			if c.Error != "" || !c.Checkable {
				t.Fatalf("unexpected check %+v", c)
			}
			if c.UpdateAvailable {
				count++
				if c.ChangeType != kind {
					t.Fatalf("unexpected change %+v", c)
				}
			}
		}
		if len(checks) != 5 || count != want {
			t.Fatalf("want %d changes: %+v", want, checks)
		}
	}
	commit := func(msg string) { runGit(repoDir, "add", "."); runGit(repoDir, "commit", "-m", msg) }
	check(0, "none")
	before := mgr.List()[0]
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("docs"), 0644); err != nil {
		t.Fatal(err)
	}
	commit("docs only")
	check(0, "none")
	after := mgr.List()[0]
	if before.Commit == after.Commit || before.UpdatedAt != after.UpdatedAt {
		t.Fatalf("baseline: %+v -> %+v", before, after)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "plugins", "alpha", "hook.txt"), []byte("line\n"), 0644); err != nil {
		t.Fatal(err)
	}
	commit("same version revision")
	check(1, "content")
	updatedList, errs, results := mgr.UpdateAll(ctx)
	if len(updatedList) != 1 || updatedList[0].ID != "alpha" || len(errs) != 0 || len(results) != 5 {
		t.Fatalf("%+v %v", results, errs)
	}
	data, err := os.ReadFile(filepath.Join(pluginsDir, "alpha", "hook.txt"))
	if err != nil || string(data) != "line\n" {
		t.Fatalf("checkout: %q %v", data, err)
	}
	writePlugin("plugins/alpha", "alpha", "1.1.0")
	writePlugin("plugins/beta", "beta", "1.1.0")
	commit("two version upgrades")
	check(2, "version")
	updatedList, errs, results = mgr.UpdateAll(ctx, " Alpha ", "alpha", "unknown")
	if len(updatedList) != 1 || updatedList[0].ID != "alpha" || len(results) != 2 || len(errs) != 1 || results[1].ID != "unknown" || results[1].Status != "failed" {
		t.Fatalf("scoped update: %+v %v", results, errs)
	}
	check(1, "version")
	updated, _, err := mgr.Update(context.Background(), "alpha")
	if err != nil {
		t.Fatalf("Update alpha failed: %v", err)
	}
	if updated.Version != "1.1.0" {
		t.Fatalf("expected alpha version 1.1.0 after update, got %q", updated.Version)
	}
	if err := os.Remove(filepath.Join(repoDir, "plugins", "gamma", ManifestFileName)); err != nil {
		t.Fatal(err)
	}
	commit("broken sibling")
	updatedList, errs, results = mgr.UpdateAll(ctx)
	if len(updatedList) != 1 || updatedList[0].ID != "beta" || len(errs) != 1 || !strings.Contains(errs[0], "gamma") {
		t.Fatalf("%+v %v", results, errs)
	}
}

func TestExtensionIcon(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "qext")
	if err := os.MkdirAll(filepath.Join(dir, "assets"), 0755); err != nil {
		t.Fatal(err)
	}
	write := func(rel, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, rel), []byte(body), 0644); err != nil {
			t.Fatal(err)
		}
	}
	raw := `{"schemaVersion":2,"kind":"extension","id":"qext","name":"Quick","icon":"assets/icon.png","color":" #0F766E ","uiSlots":[{"slot":"composer_toolbar","entry":"dist/index.html","title":"Quick"}]}`
	write("clowder-plugin.json", raw)
	write("icon.png", "shadow")
	write("assets/other.png", "private")
	m := NewManager(root, nil)
	m.Reload()
	if got := m.List()[0].IconURL; got != "" {
		t.Fatalf("missing icon: %q", got)
	}
	write("assets/icon.png", "icon")
	m.Reload()
	if p := m.List()[0]; p.IconURL != "/api/v1/plugins/qext/assets/icon.png" || p.Color != "#0F766E" {
		t.Fatalf("bad icon metadata: %+v", p)
	}
	for _, rel := range []string{"icon.png", "assets/icon.png"} {
		if got, err := m.ResolveAssetPath("qext", rel); err != nil || got != filepath.Join(dir, "assets", "icon.png") {
			t.Errorf("%s: %q %v", rel, got, err)
		}
	}
	for _, rel := range []string{"other.png", "../icon.png", "assets/other.png"} {
		if _, err := m.ResolveAssetPath("qext", rel); err == nil {
			t.Errorf("served %s", rel)
		}
	}
	write("clowder-plugin.json", strings.Replace(raw, "assets/icon.png", "icon.png", 1))
	m.Reload()
	if got, err := m.ResolveAssetPath("qext", "icon.png"); err != nil || got != filepath.Join(dir, "icon.png") {
		t.Fatalf("top-level icon shadowed: %q %v", got, err)
	}
	dp, ok := buildDiscoveredFromManifest([]byte(raw), DiscoveredPlugin{Repo: "owner/repo", DefaultBranch: "main"}, "plugins/qext", "", nil)
	if !ok || !strings.HasSuffix(dp.IconURL, "/plugins/qext/assets/icon.png") || strings.Join(dp.Capabilities, ",") != "ui-slot" {
		t.Fatalf("bad discovery: %+v", dp)
	}
	for _, rel := range []string{"../icon.png", "/icon.png", "dist/index.html"} {
		write("clowder-plugin.json", strings.Replace(raw, "assets/icon.png", rel, 1))
		if _, err := ParseManifest(dir); err == nil {
			t.Errorf("accepted %s", rel)
		}
	}
	m.Reload()
	if _, err := m.ResolveAssetPath("qext", "other.png"); err == nil {
		t.Fatal("served asset from a plugin with an invalid manifest")
	}
}

func TestLocalContentAndUnsupportedUpdates(t *testing.T) {
	ctx := context.Background()
	src := t.TempDir()
	mf := []byte(`{"schemaVersion":1,"id":"sample","binary":{"name":"sample"},"runtime":{"protocol":"acp"},"version":"1.0.0","name":"Sample"}`)
	if err := os.WriteFile(filepath.Join(src, ManifestFileName), mf, 0644); err != nil {
		t.Fatal(err)
	}
	mgr := NewManager(t.TempDir(), nil)
	resetPluginRegistries(t, mgr.runners)
	if _, err := mgr.Install(ctx, InstallRequest{Source: src}); err != nil {
		t.Fatal(err)
	}
	hook := filepath.Join(src, "sample.txt")
	if err := os.WriteFile(hook, []byte("new"), 0644); err != nil {
		t.Fatal(err)
	}
	if got := mgr.CheckUpdates(ctx, "sample"); len(got) != 1 || got[0].ChangeType != "content" {
		t.Fatalf("%+v", got)
	}
	results := make(chan PluginUpdateResult, 2)
	for i := 0; i < 2; i++ {
		go func() { _, r, _ := mgr.Update(ctx, "sample"); results <- r }()
	}
	a, b := <-results, <-results
	if !(a.Status == "updated" && b.Status == "unchanged" || a.Status == "unchanged" && b.Status == "updated") {
		t.Fatalf("%+v %+v", a, b)
	}
	if err := os.Remove(hook); err != nil {
		t.Fatal(err)
	}
	if got := mgr.CheckUpdates(ctx, "sample"); got[0].ChangeType != "content" {
		t.Fatalf("deletion: %+v", got)
	}
	reg := mgr.readRegistryLocked()
	for _, kind := range []string{"archive", "manual"} {
		e := reg.Plugins["sample"]
		e.SourceType = kind
		e.Source = "https://example.invalid/plugin.zip"
		reg.Plugins["sample"] = e
		if kind == "manual" {
			delete(reg.Plugins, "sample")
		}
		if err := mgr.writeRegistryLocked(reg); err != nil {
			t.Fatal(err)
		}
		mgr.Reload()
		got := mgr.CheckUpdates(ctx, "sample")
		if len(got) != 1 || got[0].Checkable || got[0].UpdateAvailable || got[0].ChangeType != "none" || got[0].Error != "" {
			t.Fatalf("%+v", got)
		}
		_, errs, results := mgr.UpdateAll(ctx, "sample")
		if len(errs) != 1 || len(results) != 1 || results[0].Status != "failed" {
			t.Fatalf("%s: %+v %v", kind, results, errs)
		}
		if _, _, err := mgr.Update(ctx, "sample"); err == nil || !strings.Contains(err.Error(), "重新安装") {
			t.Fatalf("%v", err)
		}
	}
}

func TestPluginQuotaHookCapabilities(t *testing.T) {
	for _, tc := range []struct {
		actions         []string
		account, direct bool
	}{
		{[]string{"probe_quota"}, true, false},
		{[]string{"fetch_usage"}, false, true},
		{[]string{"probe_quota", "fetch_usage"}, true, true},
	} {
		p := loadedPlugin{Manifest: Manifest{ID: "quota-plugin", Accounts: &AccountsSpec{SupportsQuota: true}, Usage: &UsageSpec{Mode: "direct"}, Hook: &HookSpec{Command: []string{"quota-plugin"}, Actions: tc.actions}}}
		cap := p.toAccountDriver().Capability(runtime.AdapterSpec{ID: p.Manifest.ID}, true)
		if cap.SupportsQuota != tc.account || (p.toQuotaSpec().Probe != nil) != tc.direct {
			t.Errorf("unexpected quota capabilities for %v", tc.actions)
		}
	}
}
