package migration

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestTemplateOnlyHasZeroUserCats(t *testing.T) {
	root := t.TempDir()
	cafe := filepath.Join(root, "project", ".cat-cafe")
	put(t, filepath.Join(root, "project", "cat-template.json"), `{"breeds":[{"id":"ragdoll","displayName":"布偶猫","variants":[{"id":"v1","catId":"c1"}]}]}`)
	put(t, filepath.Join(cafe, "user-preferences.json"), `{}`)

	got := Detect(root)
	if len(got) != 1 {
		t.Fatalf("expected 1 source, got %+v", got)
	}
	if got[0].Counts["cats"] != 0 || len(got[0].Summary.Cats) != 0 {
		t.Fatalf("template-only install must report 0 user cats, got count=%d cats=%+v", got[0].Counts["cats"], got[0].Summary.Cats)
	}
}

func TestCatDeltaMergeNicknameNullAndRosterBackfill(t *testing.T) {
	root := t.TempDir()
	cafe := filepath.Join(root, "project", ".cat-cafe")
	put(t, filepath.Join(root, "project", "cat-template.json"), `{
		"breeds": [
			{
				"id": "ragdoll",
				"catId": "ragdoll-main",
				"relationshipKey": "ragdoll",
				"displayName": "布偶猫",
				"nickname": "宪宪",
				"color": {"primary": "#9B7EBD", "secondary": "#E8DFF5"},
				"roleDescription": "主架构师",
				"personality": "温柔有主见",
				"caution": "默认注意",
				"restrictions": ["不改无关文件"],
				"variants": [
					{"id": "v-inherit", "catId": "c1", "defaultModel": "claude-opus-4-6"},
					{"id": "v-null", "catId": "c2", "nickname": null, "caution": null, "restrictions": [], "color": {"primary": "#112233"}},
					{"id": "v-backfill", "catId": "c-backfill", "displayName": "回补猫"},
					{"id": "v-skip", "catId": "c-other", "displayName": "不应回补"}
				]
			},
			{
				"id": "template-only-breed",
				"displayName": "模板独有",
				"variants": [{"id": "to1", "catId": "to-cat"}]
			}
		]
	}`)
	put(t, filepath.Join(cafe, "cat-catalog.json"), `{
		"breeds": [
			{
				"id": "ragdoll",
				"variants": [
					{"id": "v-inherit", "catId": "c1", "clientId": "anthropic"},
					{"id": "v-null", "catId": "c2", "clientId": "anthropic", "nickname": null, "caution": null, "restrictions": [], "color": {"primary": "#112233"}}
				]
			}
		]
	}`)
	put(t, filepath.Join(cafe, "cat-roster.json"), `{
		"c1": {"family": "ragdoll", "evaluation": "稳重可靠"},
		"c-backfill": {"family": "ragdoll"},
		"c-other": {"family": "siamese"}
	}`)
	put(t, filepath.Join(cafe, "profiles", "c1", "capsule.md"), "喜欢简洁结论\nAPI_KEY=sk-secret-must-redact")
	put(t, filepath.Join(cafe, "profiles", "c1", "operator-capsule.md"), "旧版胶囊不应复活")
	put(t, filepath.Join(cafe, "profiles", "owner", "relationship", "ragdoll-primer.md"), "长期协作默契")

	det := Detect(root)
	if len(det) != 1 || det[0].Counts["cats"] != 3 {
		t.Fatalf("expected 3 cats (v-inherit, v-null, v-backfill), got %+v", det)
	}
	byID := map[string]CatSummary{}
	for _, c := range det[0].Summary.Cats {
		byID[c.VariantID] = c
	}
	if byID["v-inherit"].Nickname != "宪宪" || byID["v-inherit"].Color != "#9B7EBD" || byID["v-inherit"].Model != "claude-opus-4-6" {
		t.Fatalf("unexpected v-inherit: %+v", byID["v-inherit"])
	}
	if !byID["v-null"].NicknameCleared || byID["v-null"].Nickname != "" || byID["v-null"].Color != "#112233" {
		t.Fatalf("expected explicit null nickname cleared and atomic color replace, got %+v", byID["v-null"])
	}
	if byID["v-null"].Profile != nil && byID["v-null"].Profile.Cautions != "" {
		t.Fatalf("expected explicit null caution and empty restrictions to clear cautions, got %+v", byID["v-null"].Profile)
	}
	if _, ok := byID["v-skip"]; ok {
		t.Fatal("variant with mismatched roster family must not be backfilled")
	}
	if _, ok := byID["to1"]; ok {
		t.Fatal("template-only breed must not be imported")
	}

	// Regular detect must NOT include profile excerpts.
	if !det[0].Summary.HasCapsule {
		t.Fatal("expected HasCapsule=true")
	}
	for _, pf := range det[0].Summary.ProfileFiles {
		if pf.Kind == "operator-capsule" {
			t.Fatal("legacy operator-capsule.md must not resurrect alongside capsule.md")
		}
		if pf.Excerpt != "" {
			t.Fatalf("regular detect must not expose profile excerpt: %+v", pf)
		}
	}

	// Opt-in --include-profiles returns redacted excerpts.
	withProf := DetectWithOptions(root, DetectOptions{IncludeProfiles: true})
	var foundCapsule bool
	for _, pf := range withProf[0].Summary.ProfileFiles {
		if pf.Kind == "capsule" {
			foundCapsule = true
			if strings.Contains(pf.Excerpt, "sk-secret") || !strings.Contains(pf.Excerpt, "喜欢简洁结论") {
				t.Fatalf("unexpected sanitized excerpt: %q", pf.Excerpt)
			}
		}
	}
	if !foundCapsule {
		t.Fatal("expected capsule profile file")
	}
}

func TestLegacyBuiltinAvatarsExistInPublicDir(t *testing.T) {
	if len(LegacyBuiltinAvatars) != 25 {
		t.Fatalf("expected 25 legacy builtin avatar mappings, got %d", len(LegacyBuiltinAvatars))
	}
	publicDir := filepath.Join("..", "..", "web", "public")
	for src, m := range LegacyBuiltinAvatars {
		full := filepath.Join(publicDir, filepath.FromSlash(strings.TrimPrefix(m.Target, "/")))
		if info, err := os.Stat(full); err != nil || !info.Mode().IsRegular() {
			t.Fatalf("avatar mapping %q -> %q missing at %s: %v", src, m.Target, full, err)
		}
	}
	if !LegacyBuiltinAvatars["/avatars/gpt52.png"].Approx || !LegacyBuiltinAvatars["/avatars/sliced-finial/codex_box.png"].Approx {
		t.Fatal("expected approx flags on gpt52.png and codex_box.png")
	}
}

func TestSkillClassification57ExactCounts(t *testing.T) {
	total := len(officialSkillsOptional) + len(officialSkillsLegacy) + len(officialSkillsBlocked)
	if len(officialSkillsOptional) != 20 || len(officialSkillsLegacy) != 15 || len(officialSkillsBlocked) != 22 || total != 57 {
		t.Fatalf("unexpected bucket sizes: opt=%d legacy=%d blocked=%d total=%d",
			len(officialSkillsOptional), len(officialSkillsLegacy), len(officialSkillsBlocked), total)
	}
	for name := range officialSkillsOptional {
		if officialSkillsLegacy[name] || officialSkillsBlocked[name] {
			t.Fatalf("duplicate skill %q in buckets", name)
		}
	}
	for name := range officialSkillsLegacy {
		if officialSkillsBlocked[name] {
			t.Fatalf("duplicate skill %q in legacy & blocked", name)
		}
	}

	// Simulate G:\ClowderAI official dir (56 skills = 20 optional + 15 legacy + 21 blocked) + 1 user skill.
	root := t.TempDir()
	cafe := filepath.Join(root, "project", ".cat-cafe")
	officialDir := filepath.Join(root, "project", "cat-cafe-skills")
	for name := range officialSkillsOptional {
		put(t, filepath.Join(officialDir, name, "SKILL.md"), "# "+name)
	}
	for name := range officialSkillsLegacy {
		put(t, filepath.Join(officialDir, name, "SKILL.md"), "# "+name)
	}
	skippedOne := false
	for name := range officialSkillsBlocked {
		if !skippedOne {
			skippedOne = true
			continue
		}
		put(t, filepath.Join(officialDir, name, "SKILL.md"), "# "+name)
	}
	put(t, filepath.Join(cafe, "skills", "my-custom-skill", "SKILL.md"), "# custom")
	put(t, filepath.Join(cafe, "user-preferences.json"), `{}`)

	det := Detect(root)
	if len(det) != 1 {
		t.Fatalf("expected 1 source, got %+v", det)
	}
	c := det[0].Counts
	if c["skills"] != 1 || c["skillsOptional"] != 20 || c["skillsSkipped"] != 36 {
		t.Fatalf("unexpected skill counts: %+v", c)
	}
}

func TestMCPAntiResurrectionAndOverlap(t *testing.T) {
	root := t.TempDir()
	cafe := filepath.Join(root, "project", ".cat-cafe")
	put(t, filepath.Join(cafe, "capabilities.json"), `{
		"version": 2,
		"capabilities": [
			{"id": "disabled-ext", "type": "mcp", "source": "external", "enabled": true, "globalEnabled": false},
			{"id": "plugin-ext", "type": "mcp", "source": "plugin", "enabled": true},
			{"id": "cat-cafe-internal", "type": "mcp", "source": "cat-cafe", "enabled": true},
			{"id": "clowder-memory", "type": "mcp", "source": "external", "enabled": true},
			{"id": "magpie-memory", "type": "mcp", "source": "external", "enabled": true, "mcpServer": {"env": {"SECRET": "top-secret"}}},
			{"id": "magpie-artifacts", "type": "mcp", "source": "external", "enabled": true},
			{"id": "custom-mcp", "type": "mcp", "source": "external", "enabled": true}
		]
	}`)
	// mcp-resolved.json tries to resurrect disabled-ext and plugin-ext.
	put(t, filepath.Join(cafe, "mcp-resolved.json"), `{
		"disabled-ext": {"command": "node", "args": ["srv.js"]},
		"plugin-ext": {"command": "node", "args": ["p.js"]},
		"only-resolved": {"command": "npx", "args": ["tool"], "env": {"TOKEN": "secret-token"}}
	}`)

	det := Detect(root)
	if len(det) != 1 {
		t.Fatalf("expected 1 source, got %+v", det)
	}
	c := det[0].Counts
	if c["mcps"] != 1 || c["mcpsOptional"] != 3 || c["mcpsSkipped"] != 4 {
		t.Fatalf("unexpected MCP counts: rec=%d opt=%d skip=%d items=%+v",
			c["mcps"], c["mcpsOptional"], c["mcpsSkipped"], det[0].Summary.MCPItems)
	}
	if !slices.Equal(det[0].Summary.MCPs, []string{"custom-mcp"}) {
		t.Fatalf("unexpected recommended MCPs: %+v", det[0].Summary.MCPs)
	}
	raw, _ := json.Marshal(det)
	if strings.Contains(string(raw), "top-secret") || strings.Contains(string(raw), "secret-token") {
		t.Fatal("leaked MCP secret")
	}
}

func TestPrepareCatAvatarResizeWebPAndCanon(t *testing.T) {
	root := t.TempDir()
	cafe := filepath.Join(root, "project", ".cat-cafe")
	uploads := filepath.Join(root, "uploads")
	if err := os.MkdirAll(uploads, 0700); err != nil {
		t.Fatal(err)
	}

	// Create 320x240 opaque JPEG and 320x240 transparent PNG.
	img := image.NewNRGBA(image.Rect(0, 0, 320, 240))
	for y := range 240 {
		for x := range 320 {
			img.SetNRGBA(x, y, color.NRGBA{R: uint8(x), G: uint8(y), B: 180, A: 255})
		}
	}
	var jpgBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(uploads, "avatar-jpg.jpg"), jpgBuf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}

	alphaImg := image.NewNRGBA(image.Rect(0, 0, 200, 200))
	alphaImg.SetNRGBA(10, 10, color.NRGBA{R: 120, G: 80, B: 200, A: 128})
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, alphaImg); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(uploads, "avatar-png.png"), pngBuf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}

	// Small valid WebP header.
	smallWebP := append([]byte("RIFF\x20\x00\x00\x00WEBP"), bytes.Repeat([]byte{0x42}, 32)...)
	if err := os.WriteFile(filepath.Join(uploads, "avatar-small.webp"), smallWebP, 0600); err != nil {
		t.Fatal(err)
	}
	// Oversized WebP (> 64 KiB after base64).
	bigWebP := append([]byte("RIFF\x20\x00\x00\x00WEBP"), bytes.Repeat([]byte{0x42}, 60*1024)...)
	if err := os.WriteFile(filepath.Join(uploads, "avatar-big.webp"), bigWebP, 0600); err != nil {
		t.Fatal(err)
	}

	put(t, filepath.Join(cafe, "cat-catalog.json"), `{
		"breeds": [{
			"id": "test",
			"variants": [
				{"id": "j", "catId": "j", "avatar": "/uploads/avatar-jpg.jpg"},
				{"id": "p", "catId": "p", "avatar": "/uploads/avatar-png.png"},
				{"id": "ws", "catId": "ws", "avatar": "/uploads/avatar-small.webp"},
				{"id": "wb", "catId": "wb", "avatar": "/uploads/avatar-big.webp"},
				{"id": "cn", "catId": "cn", "avatar": "/api/cats/abc/avatar"},
				{"id": "tr", "catId": "tr", "avatar": "/uploads/../secret.png"}
			]
		}]
	}`)

	jPrep, err := PrepareCatAvatar(root, "j")
	if err != nil || jPrep.Status != AvatarStatusUpload || jPrep.Width != 160 || jPrep.Height != 160 || len(jPrep.DataURL) > MaxAvatarDataURLBytes {
		t.Fatalf("unexpected jpeg prep: err=%v prep=%+v", err, jPrep)
	}
	if !strings.HasPrefix(jPrep.DataURL, "data:image/jpeg;base64,") {
		t.Fatalf("expected jpeg data URL, got prefix %q", jPrep.DataURL[:min(30, len(jPrep.DataURL))])
	}

	pPrep, err := PrepareCatAvatar(root, "p")
	if err != nil || pPrep.Status != AvatarStatusUpload || pPrep.Width != 160 || pPrep.Height != 160 || len(pPrep.DataURL) > MaxAvatarDataURLBytes {
		t.Fatalf("unexpected png prep: err=%v prep=%+v", err, pPrep)
	}
	if !strings.HasPrefix(pPrep.DataURL, "data:image/png;base64,") {
		t.Fatalf("expected png data URL")
	}

	wsPrep, err := PrepareCatAvatar(root, "ws")
	if err != nil || wsPrep.Status != AvatarStatusUpload || !strings.HasPrefix(wsPrep.DataURL, "data:image/webp;base64,") {
		t.Fatalf("unexpected small webp prep: err=%v prep=%+v", err, wsPrep)
	}

	wbPrep, err := PrepareCatAvatar(root, "wb")
	if err != nil || wbPrep.Status != AvatarStatusWebPLarg || wbPrep.DataURL != "" {
		t.Fatalf("unexpected oversized webp prep: err=%v prep=%+v", err, wbPrep)
	}

	cnPrep, err := PrepareCatAvatar(root, "cn")
	if err != nil || cnPrep.Status != AvatarStatusCanon || cnPrep.DataURL != "" {
		t.Fatalf("unexpected canon prep: err=%v prep=%+v", err, cnPrep)
	}

	if _, err := PrepareCatAvatar(root, "tr"); err == nil {
		t.Fatal("expected traversal avatar path to fail")
	}
}

func TestRedactDataURLs(t *testing.T) {
	raw := `{"id":"a1","avatar":"data:image/png;base64,` + strings.Repeat("A", 120) + `"}`
	out := RedactDataURLs(raw)
	if strings.Contains(out, strings.Repeat("A", 120)) || !strings.Contains(out, "[data-image-redacted:") {
		t.Fatalf("expected base64 redacted, got %s", out)
	}
}
