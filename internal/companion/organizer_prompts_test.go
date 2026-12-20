package companion

import (
	"strings"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

func TestOrganizerPromptsIncludeThreeTierActFirstBoundary(t *testing.T) {
	now := time.Date(2026, 12, 20, 21, 0, 0, 0, time.UTC)

	zhSys, zhUsr := buildOrganizerPrompts(now, i18n.LocaleZhCN, Config{}, nil, nil, nil, nil, nil)
	for _, want := range []string{
		"先做再说 · 三档边界",
		"第一档",
		"clowder companion loop done <id>",
		"第二档",
		"8 分钟",
		"clowder topic spawn",
		"--project",
		"--standalone",
		"--prompt",
		"loop update",
		"第三档",
		"git push",
		"发版/打 tag",
		"删除非临时资产",
		"对外发消息",
		"大额算力",
		"绝不擅自越界",
		`"$CLOWDER_BIN" project list`,
		`"$CLOWDER_BIN" topic spawn`,
	} {
		if !strings.Contains(zhSys, want) {
			t.Errorf("zh organizer system prompt missing %q", want)
		}
	}
	if !strings.Contains(zhUsr, "先做再说 · 三档边界") {
		t.Errorf("zh organizer user prompt missing closing three-tier instruction")
	}

	enSys, enUsr := buildOrganizerPrompts(now, i18n.LocaleEn, Config{}, nil, nil, nil, nil, nil)
	for _, want := range []string{
		"Act-first · three-tier boundary",
		"Tier 1",
		"clowder companion loop done <id>",
		"Tier 2",
		"8-minute",
		"clowder topic spawn",
		"--project",
		"--standalone",
		"--prompt",
		"loop update",
		"Tier 3",
		"git push",
		"releases/tags",
		"deleting non-temporary assets",
		"external messages",
		"heavy compute",
		"never cross the line",
		`"$CLOWDER_BIN" project list`,
		`"$CLOWDER_BIN" topic spawn`,
	} {
		if !strings.Contains(enSys, want) {
			t.Errorf("en organizer system prompt missing %q", want)
		}
	}
	if !strings.Contains(enUsr, "act-first three-tier boundary") {
		t.Errorf("en organizer user prompt missing closing three-tier instruction")
	}
}
