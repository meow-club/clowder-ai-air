package companion

import (
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
)

type presetMemoryLocale struct {
	zhTitle  string
	enTitle  string
	zhPrompt string
	enPrompt string
}

var presetMemoryLocales = map[string]presetMemoryLocale{
	"persona": {
		zhTitle:  "人物画像",
		enTitle:  "User Profile",
		zhPrompt: "提炼性格底色、思维与决策风格、审美和沟通偏好，原地重写不堆过程。",
		enPrompt: "Distill core traits, thinking and decision style, aesthetic taste, and communication preferences; rewrite in place without logging process.",
	},
	"projects": {
		zhTitle:  "近期项目与看法",
		enTitle:  "Active Projects & Views",
		zhPrompt: "记录当前活跃主线、进度以及聊天中流露的真实评价与纠结点。",
		enPrompt: "Track active projects, current progress, candid opinions, and trade-offs expressed in conversation.",
	},
	"northstar": {
		zhTitle:  "跨项目北极星",
		enTitle:  "North Star & Principles",
		zhPrompt: "穿透多个项目与历次推倒重来，提炼共通的终极期待与不可妥协的红线。",
		enPrompt: "Capture the overarching long-term goals and non-negotiable red lines that span across projects.",
	},
	"boundary": {
		zhTitle:  "相处边界",
		enTitle:  "Working Boundaries",
		zhPrompt: "记录偏好的沟通节奏、反感的催促或说教口吻以及明确不想被管的事。",
		enPrompt: "Note preferred communication cadence, tones to avoid (nagging/lecturing), and areas the user explicitly wants left alone.",
	},
	"life-goals": {
		zhTitle:  "生活目标与念想",
		enTitle:  "Personal Goals & Wishes",
		zhPrompt: "记录工作之外长期想做成的生活目标、习惯改善与真实进展。",
		enPrompt: "Record personal life goals, habit improvements, and genuine progress outside of work.",
	},
	"body": {
		zhTitle:  "身体与精力线索",
		enTitle:  "Health & Energy Cues",
		zhPrompt: "追踪作息波动、饮食与运动线索、近期不适（如头疼）及交叉印证的潜在诱因。",
		enPrompt: "Track sleep/schedule shifts, diet/exercise cues, recent discomfort, and cross-referenced potential triggers.",
	},
	"hypotheses": {
		zhTitle:  "行为模式与猜想",
		enTitle:  "Patterns & Hypotheses",
		zhPrompt: "捕捉言行落差、反复出现的借口与隐性诱因，标明证据来源与下次待求证的问题。",
		enPrompt: "Spot recurring patterns, excuses, or hidden triggers with concrete evidence and open questions to verify later.",
	},
	"people": {
		zhTitle:  "关键人物与关系",
		enTitle:  "Key People & Relationships",
		zhPrompt: "记录聊天里反复出现的重要人物、协作角色与近期交集。",
		enPrompt: "Note important collaborators, family members, and recent interactions mentioned across conversations.",
	},
	"radar": {
		zhTitle:  "关注领域与兴趣",
		enTitle:  "Interests & Radar",
		zhPrompt: "记录长期关注的前沿生态、产品参考与生活兴趣。",
		enPrompt: "Track long-term areas of curiosity, product inspirations, and personal interests.",
	},
}

// LocalizedMemoryDisplay returns the localized (title, prompt) for display/prompt injection
// without ever mutating persisted memory records. User-edited titles/prompts are always preserved as-is.
func LocalizedMemoryDisplay(mem Memory, loc i18n.Locale) (string, string) {
	meta, ok := presetMemoryLocales[mem.ID]
	if !ok {
		return mem.Title, mem.Prompt
	}
	title := mem.Title
	trimmedTitle := strings.TrimSpace(mem.Title)
	if trimmedTitle == meta.zhTitle || trimmedTitle == meta.enTitle {
		title = i18n.Pick(loc, meta.zhTitle, meta.enTitle)
	}
	prompt := mem.Prompt
	trimmedPrompt := strings.TrimSpace(mem.Prompt)
	if trimmedPrompt == meta.zhPrompt || trimmedPrompt == meta.enPrompt {
		prompt = i18n.Pick(loc, meta.zhPrompt, meta.enPrompt)
	}
	return title, prompt
}

// defaultPresetMemories returns the 9 starter living memory definitions.
// All contents intentionally start empty: never fabricate facts before real conversations.
func defaultPresetMemories(mainAgentID string) []Memory {
	mainOnly := []string{}
	if mainAgentID != "" {
		mainOnly = []string{mainAgentID}
	}
	all := []string{AllAgentsToken}
	return []Memory{
		{
			ID:            "persona",
			Title:         "人物画像",
			Prompt:        "提炼性格底色、思维与决策风格、审美和沟通偏好，原地重写不堆过程。",
			MaxChars:      200,
			VisibleAgents: append([]string{}, all...),
			AutoUpdate:    true,
			SyncCLI:       false,
			Content:       "",
			Sources:       []string{},
			SortOrder:     1,
		},
		{
			ID:            "projects",
			Title:         "近期项目与看法",
			Prompt:        "记录当前活跃主线、进度以及聊天中流露的真实评价与纠结点。",
			MaxChars:      250,
			VisibleAgents: append([]string{}, all...),
			AutoUpdate:    true,
			SyncCLI:       false,
			Content:       "",
			Sources:       []string{},
			SortOrder:     2,
		},
		{
			ID:            "northstar",
			Title:         "跨项目北极星",
			Prompt:        "穿透多个项目与历次推倒重来，提炼共通的终极期待与不可妥协的红线。",
			MaxChars:      200,
			VisibleAgents: append([]string{}, all...),
			AutoUpdate:    true,
			SyncCLI:       false,
			Content:       "",
			Sources:       []string{},
			SortOrder:     3,
		},
		{
			ID:            "boundary",
			Title:         "相处边界",
			Prompt:        "记录偏好的沟通节奏、反感的催促或说教口吻以及明确不想被管的事。",
			MaxChars:      150,
			VisibleAgents: append([]string{}, all...),
			AutoUpdate:    true,
			SyncCLI:       false,
			Content:       "",
			Sources:       []string{},
			SortOrder:     4,
		},
		{
			ID:            "life-goals",
			Title:         "生活目标与念想",
			Prompt:        "记录工作之外长期想做成的生活目标、习惯改善与真实进展。",
			MaxChars:      150,
			VisibleAgents: append([]string{}, mainOnly...),
			AutoUpdate:    true,
			SyncCLI:       false,
			Content:       "",
			Sources:       []string{},
			SortOrder:     5,
		},
		{
			ID:            "body",
			Title:         "身体与精力线索",
			Prompt:        "追踪作息波动、饮食与运动线索、近期不适（如头疼）及交叉印证的潜在诱因。",
			MaxChars:      180,
			VisibleAgents: append([]string{}, mainOnly...),
			AutoUpdate:    true,
			SyncCLI:       false,
			Content:       "",
			Sources:       []string{},
			SortOrder:     6,
		},
		{
			ID:            "hypotheses",
			Title:         "行为模式与猜想",
			Prompt:        "捕捉言行落差、反复出现的借口与隐性诱因，标明证据来源与下次待求证的问题。",
			MaxChars:      220,
			VisibleAgents: append([]string{}, mainOnly...),
			AutoUpdate:    true,
			SyncCLI:       false,
			Content:       "",
			Sources:       []string{},
			SortOrder:     7,
		},
		{
			ID:            "people",
			Title:         "关键人物与关系",
			Prompt:        "记录聊天里反复出现的重要人物、协作角色与近期交集。",
			MaxChars:      150,
			VisibleAgents: append([]string{}, mainOnly...),
			AutoUpdate:    true,
			SyncCLI:       false,
			Content:       "",
			Sources:       []string{},
			SortOrder:     8,
		},
		{
			ID:            "radar",
			Title:         "关注领域与兴趣",
			Prompt:        "记录长期关注的前沿生态、产品参考与生活兴趣。",
			MaxChars:      150,
			VisibleAgents: append([]string{}, mainOnly...),
			AutoUpdate:    true,
			SyncCLI:       false,
			Content:       "",
			Sources:       []string{},
			SortOrder:     9,
		},
	}
}
