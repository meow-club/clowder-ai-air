package companion

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	organizerTickEvery      = 2 * time.Minute
	organizerTimeout        = 8 * time.Minute
	maxDeltaMsgs            = 90
	backlogTriggerMsgs      = 30
	earlyOrganizeCooldown   = 30 * time.Minute
	loopSourceTopicMsgLimit = 2
	maxMsgSnippetRunes      = 420
)

// Start launches the background auto-organize ticker (stopped cleanly on handover drain / shutdown).
func (m *Manager) Start() {
	m.loopMu.Lock()
	if m.started {
		m.loopMu.Unlock()
		return
	}
	m.started = true
	m.stopCh = make(chan struct{})
	loopCtx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	stopCh := m.stopCh
	m.loopMu.Unlock()

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		// Wait briefly after boot so local server HTTP/CLI endpoints are ready before checking.
		select {
		case <-stopCh:
			return
		case <-time.After(15 * time.Second):
		}
		m.tick(loopCtx)
		ticker := time.NewTicker(organizerTickEvery)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				m.tick(loopCtx)
			}
		}
	}()
}

// Stop halts the background auto-organize ticker.
func (m *Manager) Stop() {
	m.loopMu.Lock()
	if !m.started {
		m.loopMu.Unlock()
		return
	}
	m.started = false
	cancel := m.cancel
	m.cancel = nil
	close(m.stopCh)
	m.loopMu.Unlock()
	if cancel != nil {
		cancel()
	}
	m.wg.Wait()
}

func (m *Manager) tick(ctx context.Context) {
	if m.store == nil || m.runners == nil {
		return
	}
	if _, err := m.EnsureReady(ctx); err != nil {
		return
	}
	now := m.nowFn()

	m.mu.Lock()
	cfg := m.cfg
	loops := append([]OpenLoop{}, m.loops...)
	startedAt := m.startedAt
	busy := m.organizing || now.Before(m.retryAfter)
	hasBacklog := m.hasPendingBacklog
	m.mu.Unlock()

	if busy || !cfg.AutoOrganize {
		return
	}

	dueLoop := hasDuePendingLoop(loops, now)
	restarted := false
	intervalDue := true
	cooldownOK := true
	if cfg.LastOrganizedAt != "" {
		if prev, err := time.Parse(time.RFC3339, cfg.LastOrganizedAt); err == nil {
			interval := time.Duration(cfg.IntervalHours) * time.Hour
			if interval < time.Hour {
				interval = time.Hour
			}
			restarted = prev.Before(startedAt)
			elapsed := now.Sub(prev)
			intervalDue = elapsed >= interval
			cooldownOK = elapsed >= earlyOrganizeCooldown
		}
	}
	// Fast zero-DB skip when cadence has not arrived, cooldown has not elapsed,
	// and there is no unfinished backlog batch to resume.
	if !intervalDue && !cooldownOK && !hasBacklog {
		return
	}

	var since time.Time
	if cfg.LastScannedCreatedAt != "" {
		since, _ = time.Parse(time.RFC3339Nano, cfg.LastScannedCreatedAt)
	}
	pendingCount, err := m.store.CountCompletedPublicMessagesSince(ctx, since)
	if err != nil {
		return
	}
	if pendingCount == 0 && !dueLoop {
		if hasBacklog {
			m.mu.Lock()
			m.hasPendingBacklog = false
			m.mu.Unlock()
		}
		// Zero-cost skip when there is no newly finalized public message and no due open loop.
		return
	}
	if !intervalDue {
		dueTriggered := dueLoop && cooldownOK
		backlogTriggered := pendingCount >= backlogTriggerMsgs && cooldownOK
		continueBacklog := hasBacklog && pendingCount > 0
		restartTriggered := restarted && cooldownOK && pendingCount > 0 && slices.ContainsFunc(loops, func(lp OpenLoop) bool { return lp.Status != "done" })
		if !restartTriggered && !dueTriggered && !backlogTriggered && !continueBacklog {
			return
		}
	}

	_, _ = m.OrganizeNow(ctx, false)
}

func hasDuePendingLoop(loops []OpenLoop, now time.Time) bool {
	for _, lp := range loops {
		if lp.Status == "done" || strings.TrimSpace(lp.DueAt) == "" {
			continue
		}
		if due, err := time.Parse(time.RFC3339, lp.DueAt); err == nil && !due.After(now) {
			return true
		}
	}
	return false
}

// OrganizeNow runs one delta-triggered (with full-history searchable) organize pass via the Main Cat.
func (m *Manager) OrganizeNow(ctx context.Context, manual bool) (res OrganizeResult, runErr error) {
	if m.store == nil || m.runners == nil {
		m.publishUpdated(context.Background())
		return OrganizeResult{}, errors.New("companion organizer dependencies are not configured")
	}
	if _, err := m.EnsureReady(ctx); err != nil {
		m.publishUpdated(context.Background())
		return OrganizeResult{}, err
	}

	m.mu.Lock()
	if m.organizing {
		m.mu.Unlock()
		return OrganizeResult{Skipped: true, SkipReason: "正在整理中，请稍候"}, nil
	}
	if !manual && m.nowFn().Before(m.retryAfter) {
		m.mu.Unlock()
		return OrganizeResult{Skipped: true}, nil
	}
	start := m.nowFn()
	version, startedAt := m.version, m.startedAt
	var scannedAt string
	m.organizing = true
	m.runUpdatedID = map[string]bool{}
	m.runUpdatedProfileID = map[string]bool{}
	m.runLoopsAdded = 0
	m.runLoopsUpdated = map[string]bool{}
	m.runLoopsClosed = map[string]bool{}
	m.runSentSay = false
	cfg := m.cfg
	mems := append([]Memory{}, m.memories...)
	loops := append([]OpenLoop{}, m.loops...)
	m.mu.Unlock()

	loc := m.resolvedLocale(ctx)
	m.publishUpdated(ctx)

	defer func() {
		now := m.nowFn()
		m.mu.Lock()
		updated := make([]string, 0, len(m.runUpdatedID))
		for id := range m.runUpdatedID {
			updated = append(updated, id)
		}
		sort.Strings(updated)
		updatedProfiles := make([]string, 0, len(m.runUpdatedProfileID))
		for id := range m.runUpdatedProfileID {
			updatedProfiles = append(updatedProfiles, id)
		}
		sort.Strings(updatedProfiles)
		loopsAdded := m.runLoopsAdded
		loopsUpdated := len(m.runLoopsUpdated)
		loopsClosed := len(m.runLoopsClosed)
		sentSay := m.runSentSay
		m.organizing = false
		m.runUpdatedID = nil
		m.runUpdatedProfileID = nil
		m.runLoopsAdded = 0
		m.runLoopsUpdated = nil
		m.runLoopsClosed = nil
		m.runSentSay = false
		interrupted := ctx.Err()
		switch {
		case interrupted != nil:
			if runErr == nil {
				runErr = interrupted
			}
		case runErr != nil:
			m.cfg.LastOrganizeError = runErr.Error()
			m.retryAfter = now.Add(earlyOrganizeCooldown)
		case !res.Skipped:
			m.retryAfter = time.Time{}
			m.hasPendingBacklog = res.HasMore
			if scannedAt != "" {
				m.cfg.LastScannedCreatedAt = scannedAt
			}
			m.cfg.LastOrganizedAt = now.UTC().Format(time.RFC3339)
			m.cfg.LastOrganizeError = ""
			m.cfg.RecentlyUpdatedIDs = updated
			res.UpdatedIDs = updated
			res.UpdatedProfileIDs = updatedProfiles
			res.LoopsAdded = loopsAdded
			res.LoopsUpdated = loopsUpdated
			res.LoopsClosed = loopsClosed
			res.ProactiveSent = sentSay
			summary := formatOrganizeSummary(loc, res.ScannedTopics, len(updated), len(updatedProfiles), loopsAdded, loopsUpdated, loopsClosed, sentSay)
			m.cfg.LastOrganizeSummary = summary
			res.Summary = summary
		}
		if interrupted == nil && !res.Skipped {
			_ = m.saveConfigLocked()
		}
		m.mu.Unlock()
		if interrupted != nil {
			applog.Info("companion", "organize_interrupted", "elapsed", now.Sub(start), "err", interrupted)
		} else if runErr != nil && !manual {
			applog.Warn("companion", "auto_organize_failed", "elapsed", now.Sub(start), "err", runErr)
		}
		m.publishUpdated(context.Background())
	}()

	var since time.Time
	if cfg.LastScannedCreatedAt != "" {
		since, _ = time.Parse(time.RFC3339Nano, cfg.LastScannedCreatedAt)
	}
	deltaMsgs, err := m.store.ListRecentPublicMessagesSince(ctx, since, maxDeltaMsgs)
	if err != nil {
		runErr = err
		return OrganizeResult{}, err
	}
	usedManualFallback := false
	// If manual run has zero delta since watermark, look back at the latest 25 messages across topics.
	if len(deltaMsgs) == 0 && manual {
		usedManualFallback = true
		deltaMsgs, err = m.store.ListRecentPublicMessagesSince(ctx, time.Time{}, 25)
		if err != nil {
			runErr = err
			return OrganizeResult{}, err
		}
	}
	dueLoop := hasDuePendingLoop(loops, m.nowFn())
	if len(deltaMsgs) == 0 && !dueLoop {
		res = OrganizeResult{Skipped: true, SkipReason: "暂无新对话或到期挂念"}
		return res, nil
	}

	// Targeted lookup: for every pending open loop bound to a source topic, always fetch
	// the latest 2 finalized public messages from that topic so completion signals never miss.
	loopTopicMsgs := map[string][]store.RecentCrossTopicMessage{}
	for _, lp := range loops {
		if lp.Status == "done" {
			continue
		}
		tid := strings.TrimSpace(lp.SourceTopicID)
		if tid == "" {
			continue
		}
		if _, seen := loopTopicMsgs[tid]; seen {
			continue
		}
		if msgs, lErr := m.store.ListLatestPublicMessagesForTopic(ctx, tid, loopSourceTopicMsgLimit); lErr == nil && len(msgs) > 0 {
			loopTopicMsgs[tid] = msgs
		} else {
			loopTopicMsgs[tid] = nil
		}
	}

	topicSeen := map[string]bool{}
	var latestEffective time.Time
	for _, dm := range deltaMsgs {
		topicSeen[dm.TopicID] = true
		eff := effectiveMessageTime(dm)
		if eff.After(latestEffective) {
			latestEffective = eff
		}
	}
	for tid, msgs := range loopTopicMsgs {
		if len(msgs) > 0 {
			topicSeen[tid] = true
		}
	}
	res.Ran = true
	res.ScannedTopics = len(topicSeen)
	res.ScannedMsgs = len(deltaMsgs)

	agent, err := m.store.GetAgent(ctx, cfg.MainAgentID)
	if err != nil {
		runErr = fmt.Errorf("未找到主猫 %q: %w", cfg.MainAgentID, err)
		return OrganizeResult{}, runErr
	}
	runner, rErr := m.runners.Get(agent.Adapter)
	if rErr != nil {
		runErr = fmt.Errorf("主猫适配器 %q 不可用: %w", agent.Adapter, rErr)
		return OrganizeResult{}, runErr
	}

	allAgents, _ := m.store.ListResolvedAgents(ctx)
	sysPrompt, userPrompt := buildOrganizerPrompts(m.nowFn(), loc, cfg, mems, loops, allAgents, deltaMsgs, loopTopicMsgs)

	userPrompt = organizerContext(loc, version, startedAt, cfg.LastOrganizedAt, loops) + userPrompt
	runCtx, cancel := context.WithTimeout(ctx, organizerTimeout)
	defer cancel()

	var cliEnv map[string]string
	var stripEnv []string
	var cleanup func()
	if m.engine != nil {
		cliEnv = m.engine.BuildCLISubprocessEnv(cfg.TopicID, agent.ID)
		binding, err := m.engine.ResolveTurnAccountBinding(runCtx, agent)
		if err != nil {
			runErr = err
			return OrganizeResult{}, err
		}
		if binding != nil {
			if cliEnv == nil {
				cliEnv = map[string]string{}
			}
			for k, v := range binding.ExtraEnv {
				cliEnv[k] = v
			}
			stripEnv = append(stripEnv, binding.StripEnv...)
			cleanup = binding.Cleanup
		}
	}
	if cleanup != nil {
		defer cleanup()
	}

	cwd := os.TempDir()
	if home, hErr := os.UserHomeDir(); hErr == nil && home != "" {
		cwd = home
	}

	handle, err := runner.Run(runCtx, runtime.RunRequest{
		AgentID:      agent.ID,
		Model:        agent.Model,
		SystemPrompt: sysPrompt,
		Prompt:       userPrompt,
		Cwd:          cwd,
		Env:          cliEnv,
		StripEnv:     stripEnv,
	})
	if err != nil {
		runErr = err
		return OrganizeResult{}, err
	}
	if err := organizerResult(runCtx, handle.Events()); err != nil {
		return OrganizeResult{}, err
	}

	newWatermark := since
	if !latestEffective.IsZero() && latestEffective.After(since) {
		newWatermark = latestEffective
	}
	hasMore := false
	if !usedManualFallback && !since.IsZero() && len(deltaMsgs) >= maxDeltaMsgs && !newWatermark.IsZero() {
		if rem, rErr := m.store.CountCompletedPublicMessagesSince(ctx, newWatermark); rErr == nil && rem > 0 {
			hasMore = true
		}
	}
	res.HasMore = hasMore
	if !newWatermark.IsZero() && newWatermark.After(since) {
		scannedAt = newWatermark.UTC().Format(time.RFC3339Nano)
	}
	return res, nil
}

func effectiveMessageTime(dm store.RecentCrossTopicMessage) time.Time {
	if !dm.EffectiveAt.IsZero() {
		return dm.EffectiveAt
	}
	if !dm.UpdatedAt.IsZero() {
		return dm.UpdatedAt
	}
	return dm.CreatedAt
}

func pluralEn(n int, singular, plural string) string {
	if n == 1 {
		return singular
	}
	return plural
}

func formatOrganizeSummary(loc i18n.Locale, scannedTopics, updatedMemories, updatedProfiles, loopsAdded, loopsUpdated, loopsClosed int, proactiveSent bool) string {
	if i18n.IsEnglish(loc) {
		parts := []string{
			fmt.Sprintf("Scanned %d %s", scannedTopics, pluralEn(scannedTopics, "topic", "topics")),
			fmt.Sprintf("updated %d %s", updatedMemories, pluralEn(updatedMemories, "memory", "memories")),
		}
		if updatedProfiles > 0 {
			parts = append(parts, fmt.Sprintf("updated %d %s", updatedProfiles, pluralEn(updatedProfiles, "profile", "profiles")))
		}
		if loopsClosed > 0 {
			parts = append(parts, fmt.Sprintf("closed %d %s", loopsClosed, pluralEn(loopsClosed, "follow-up", "follow-ups")))
		}
		if loopsUpdated > 0 {
			parts = append(parts, fmt.Sprintf("updated %d %s", loopsUpdated, pluralEn(loopsUpdated, "follow-up", "follow-ups")))
		}
		if loopsAdded > 0 {
			parts = append(parts, fmt.Sprintf("added %d %s", loopsAdded, pluralEn(loopsAdded, "follow-up", "follow-ups")))
		}
		if proactiveSent {
			parts = append(parts, "1 proactive check-in")
		}
		return strings.Join(parts, " · ")
	}
	parts := []string{
		fmt.Sprintf("扫描 %d 个话题", scannedTopics),
		fmt.Sprintf("更新 %d 条记忆", updatedMemories),
	}
	if updatedProfiles > 0 {
		parts = append(parts, fmt.Sprintf("更新 %d 份画像", updatedProfiles))
	}
	if loopsClosed > 0 {
		parts = append(parts, fmt.Sprintf("闭环 %d 条挂念", loopsClosed))
	}
	if loopsUpdated > 0 {
		parts = append(parts, fmt.Sprintf("更新 %d 条挂念", loopsUpdated))
	}
	if loopsAdded > 0 {
		parts = append(parts, fmt.Sprintf("新增 %d 条挂念", loopsAdded))
	}
	if proactiveSent {
		parts = append(parts, "主动开口 1 次")
	}
	return strings.Join(parts, " · ")
}

func buildOrganizerPrompts(now time.Time, loc i18n.Locale, cfg Config, mems []Memory, loops []OpenLoop, agents []store.Agent, deltaMsgs []store.RecentCrossTopicMessage, loopTopicMsgs map[string][]store.RecentCrossTopicMessage) (string, string) {
	if i18n.IsEnglish(loc) {
		return buildOrganizerPromptsEn(now, cfg, mems, loops, agents, deltaMsgs, loopTopicMsgs)
	}
	var sys strings.Builder
	sys.WriteString("你是猫咖（Clowder）的日常主猫，当前正在执行一次静默后台「记忆整理与主动性判断」。\n")
	sys.WriteString("你的目标不是写流水账摘要，而是穿透用户的跨话题对话，更新精炼的活记忆、维护挂念清单与各成员的猫猫画像，并在真正值得时克制地主动说一句自然短消息。\n\n")
	sys.WriteString("# 硬性纪律\n")
	sys.WriteString("1. **无依据绝不瞎编**：没有明确对话证据的记忆与猫猫画像必须保持原样或留空，严禁凑字数写空泛客套话或按模型名称硬猜能力。\n")
	sys.WriteString("2. **尊重锁定**：标为 `[锁定·只读]` 的记忆或成员画像绝对不要修改。\n")
	sys.WriteString("3. **终态原地重写**：每条记忆和猫猫画像都要精炼、删旧留新，严格控制在字数上限内；猫猫画像既要写擅长方向与真实短板，也可沉淀这只猫真实的性格口吻与 2–3 条带原话体温的相处片段/共同梗（不要压成干巴巴的规则总结）。\n")
	sys.WriteString("4. 按仓库、PR、来源和最新要求核对实际交付目标。跨话题同一目标只保留一条，补齐后关闭重复项。同话题独立任务分开。合入或取消即关开发项，不为泛泛等重启、顺手观察或等反馈建项或续期。明确要求的部署、实测、定时提醒、复现和后续修复独立保留。摘要不全或冲突时用 clowder session read 查原文。**逐条核查并闭环待跟进挂念**：每轮整理必须逐条核对「当前待跟进挂念」与下方附带的来源话题最新进展及跨话题增量消息——若对应事项已合入、完成、取消或不再需要跟进，**必须立刻调用** `clowder companion loop done <id>` 闭环；若已有新推进但尚未结案，必须调用 `clowder companion loop update <id> --desc \"最新进展\"` 原地刷新描述（必要时调整 `--due`）；新增与具体话题相关的挂念时，务必传 `--topic <话题ID>` 绑定来源话题以便后续每轮自动定点核销。\n")
	sys.WriteString("5. **差量触发，全史可查**：如发现有趣线索（例如反复出现的借口、跨项目共同目标、过往身体不适或某只猫的典型强项/踩坑），可以自由调用 `clowder session search \"关键词\"` 和 `clowder session read <ref>` 翻查历史旧话题交叉印证。\n")
	sys.WriteString("6. **默认闭嘴门禁**：绝大多数整理回合只需要静默更新记忆/画像/挂念即可结束！**仅当**存在到期挂念回访、抓到明确行为模式/借口线索、或有真正让用户眼前一亮的跨项目穿透洞察时，才调用 `clowder companion say` 发一条 **30～100 字、像熟人一样的自然短消息**；禁止鸡汤、禁止说教、禁止打卡问候。\n\n")
	sys.WriteString("# 可用 CLI 命令\n")
	sys.WriteString("- 更新记忆：`\"$CLOWDER_BIN\" companion memory set <id> --content \"精炼正文\" [--sources \"话题1,话题2\"]`\n")
	sys.WriteString("- 更新猫猫画像（仅限有实证且未锁定成员）：`\"$CLOWDER_BIN\" agent profile set <成员ID> [--summary \"40字内分工\"] [--strengths \"160字内擅长\"] [--cautions \"160字内短板与避坑\"] [--personality \"120字内性格与口吻\"] [--moments \"240字内相处片段与共同梗\"] [--sources \"话题1,话题2\"]`\n")
	sys.WriteString("- 新增挂念（结合顶部当前本地时间，传结构化 `--due` RFC3339 或相对偏移 `2h`/`1d`/`3d`/`1w`；与具体话题相关时务必传 `--topic <话题ID>`）：`\"$CLOWDER_BIN\" companion loop add \"简短标题\" --due \"<RFC3339|24h|3d>\" [--desc \"具体关心/跟进内容\"] [--topic <话题ID>] [--memory <记忆ID>]`\n")
	sys.WriteString("- 刷新挂念进展/内容：`\"$CLOWDER_BIN\" companion loop update <id> [--title \"新标题\"] [--desc \"最新进展\"] [--due \"<RFC3339|2d>\"] [--when \"备注\"] [--topic <话题ID>]`\n")
	sys.WriteString("- 闭环/推迟挂念：`\"$CLOWDER_BIN\" companion loop done <id>` / `\"$CLOWDER_BIN\" companion loop snooze <id> --due \"<RFC3339|2d>\"`\n")
	sys.WriteString("- 主动向用户开口（仅真值得说时）：`\"$CLOWDER_BIN\" companion say \"30~100字自然短消息\" [--cue \"简短来源标签\"]`\n")

	var usr strings.Builder
	fmt.Fprintf(&usr, "当前本地时间：%s\n\n", now.In(time.Local).Format("2006-01-02 15:04 (Mon)"))

	usr.WriteString("## 一、当前全部记忆槽位\n")
	for _, mem := range mems {
		title, prompt := LocalizedMemoryDisplay(mem, loc)
		lockNote := "可自动更新"
		if !mem.AutoUpdate {
			lockNote = "锁定·只读"
		}
		content := strings.TrimSpace(mem.Content)
		if content == "" {
			content = "（当前为空）"
		}
		fmt.Fprintf(&usr, "- `%s` **%s**（上限 %d 字 · %s）\n  - 整理要求：%s\n  - 现有内容：%s\n",
			mem.ID, title, mem.MaxChars, lockNote, prompt, content)
	}

	if len(agents) > 0 {
		usr.WriteString("\n## 二、当前猫猫画像（用于团队协作参考）\n")
		for _, ag := range agents {
			lockNote := "可自动更新"
			if !ag.Profile.AutoUpdate {
				lockNote = "锁定·只读"
			}
			spec := ag.Adapter
			if ag.Model != "" {
				spec += " × " + ag.Model
			}
			fmt.Fprintf(&usr, "- `%s` **%s**（`%s` · %s）\n", ag.ID, ag.DisplayName, spec, lockNote)
			if !ag.Profile.HasContent() {
				usr.WriteString("  - 现有画像：（当前为空）\n")
				continue
			}
			if ag.Profile.Summary != "" {
				fmt.Fprintf(&usr, "  - 一句话分工：%s\n", ag.Profile.Summary)
			}
			if ag.Profile.Strengths != "" {
				fmt.Fprintf(&usr, "  - 擅长方向：%s\n", strings.ReplaceAll(ag.Profile.Strengths, "\n", " "))
			}
			if ag.Profile.Cautions != "" {
				fmt.Fprintf(&usr, "  - 短板与避坑：%s\n", strings.ReplaceAll(ag.Profile.Cautions, "\n", " "))
			}
			if ag.Profile.Personality != "" {
				fmt.Fprintf(&usr, "  - 性格与口吻：%s\n", strings.ReplaceAll(ag.Profile.Personality, "\n", " "))
			}
			if ag.Profile.Moments != "" {
				fmt.Fprintf(&usr, "  - 相处片段与梗：%s\n", strings.ReplaceAll(ag.Profile.Moments, "\n", " / "))
			}
		}
	}

	usr.WriteString("\n## 三、当前待跟进挂念\n")
	pendingCnt := 0
	for _, lp := range loops {
		if lp.Status == "done" {
			continue
		}
		pendingCnt++
		dueNote := formatLoopDueForPrompt(lp)
		if lp.DueAt != "" {
			if due, err := time.Parse(time.RFC3339, lp.DueAt); err == nil {
				if !due.After(now) {
					dueNote += " · 已到期"
				}
			}
		}
		topicSuffix := ""
		if tid := strings.TrimSpace(lp.SourceTopicID); tid != "" {
			topicTitle := strings.TrimSpace(lp.SourceTopicTitle)
			if msgs := loopTopicMsgs[tid]; len(msgs) > 0 && strings.TrimSpace(msgs[len(msgs)-1].TopicTitle) != "" {
				topicTitle = strings.TrimSpace(msgs[len(msgs)-1].TopicTitle)
			}
			if topicTitle != "" {
				topicSuffix = fmt.Sprintf("（来源话题：「%s」 / topic:%s）", topicTitle, tid)
			} else {
				topicSuffix = fmt.Sprintf("（来源话题：topic:%s）", tid)
			}
		}
		fmt.Fprintf(&usr, "- `%s` [%s] **%s**%s：%s\n", lp.ID, dueNote, lp.Title, topicSuffix, lp.Desc)
		if tid := strings.TrimSpace(lp.SourceTopicID); tid != "" {
			if msgs := loopTopicMsgs[tid]; len(msgs) > 0 {
				usr.WriteString("  - 来源话题最新进展：\n")
				for _, tm := range msgs {
					role := "用户"
					if tm.SenderType == store.SenderAgent {
						role = tm.SenderName
						if role == "" {
							role = tm.AgentID
						}
					}
					snip := organizerSnippet(tm.Content)
					fmt.Fprintf(&usr, "    - [%s] %s：%s\n",
						effectiveMessageTime(tm).In(time.Local).Format("01-02 15:04"),
						role, snip)
				}
			}
		}
	}
	if pendingCnt == 0 {
		usr.WriteString("- （当前无待跟进挂念）\n")
	}

	usr.WriteString("\n## 四、近期跨话题增量消息\n")
	if len(deltaMsgs) == 0 {
		usr.WriteString("（本次由到期挂念触发，无新增跨话题消息）\n")
	} else {
		for _, dm := range deltaMsgs {
			role := "用户"
			if dm.SenderType == store.SenderAgent {
				role = dm.SenderName
				if role == "" {
					role = dm.AgentID
				}
			}
			snip := organizerSnippet(dm.Content)
			fmt.Fprintf(&usr, "- [%s]「%s」(topic:%s) %s：%s\n",
				effectiveMessageTime(dm).In(time.Local).Format("01-02 15:04"),
				dm.TopicTitle, dm.TopicID, role, snip)
		}
	}

	usr.WriteString("\n先核销再新增，无变化不写。独立命令可在一次工具调用中顺序执行，逐项检查结果，部分失败不得报全成功。请按上述纪律执行整理：先逐条核查待跟进挂念（已结案立刻 `loop done`，有进展及时 `loop update`），再按需调用 `clowder companion ...` 与 `clowder agent profile set ...` 命令（若近期对话里有某位未锁定成员的协作实证，顺手沉淀其猫猫画像），完成后简短输出一行总结即可。")
	return sys.String(), usr.String()
}

func buildOrganizerPromptsEn(now time.Time, cfg Config, mems []Memory, loops []OpenLoop, agents []store.Agent, deltaMsgs []store.RecentCrossTopicMessage, loopTopicMsgs map[string][]store.RecentCrossTopicMessage) (string, string) {
	var sys strings.Builder
	sys.WriteString("You are the Main Cat of Clowder, running a silent background pass for living memory organization and proactive check-in judgment.\n")
	sys.WriteString("Your goal is not to write chronological logs, but to distill cross-topic conversations into concise living memories, maintain follow-ups and member profiles, and only speak proactively when genuinely worthwhile.\n\n")
	sys.WriteString("# Rules\n")
	sys.WriteString("1. **Never fabricate**: Leave memories and member profiles untouched or empty when there is no concrete conversational evidence. Never pad with generic fluff or guess strengths from model names.\n")
	sys.WriteString("2. **Respect locks**: Never modify memories or member profiles marked `[Locked · Read-only]`.\n")
	sys.WriteString("3. **Rewrite in place**: Keep each memory and profile crisp, current-state only, and within its character limit; include real strengths and pitfalls, and capture authentic personality/tone plus 2–3 verbatim-warmth shared moments or running jokes when backed by real conversation (do not flatten them into dry rules).\n")
	sys.WriteString("4. Match deliverables by repo, PR, source and latest instructions. Consolidate cross-topic duplicates before closing extras. Keep distinct tasks separate. Close merged or canceled development work. Never create or renew passive restart, observation or feedback checks. Keep explicitly requested deployments, tests, reminders, reproductions and fixes separate. Use clowder session read for incomplete or conflicting evidence. **Audit & close pending follow-ups**: On every pass, check each pending follow-up against its attached source-topic latest updates and the delta messages—if the task is merged, completed, canceled, or no longer relevant, **immediately run** `clowder companion loop done <id>`; if progress moved forward without finishing, run `clowder companion loop update <id> --desc \"latest status\"` (and adjust `--due` if needed). When creating a topic-related follow-up, always bind `--topic <topicId>` so future passes automatically inspect that topic.\n")
	sys.WriteString("5. **Delta-triggered, full history searchable**: When you spot an intriguing pattern, feel free to call `clowder session search \"keyword\"` and `clowder session read <ref>` to verify against older topics.\n")
	sys.WriteString("6. **Stay quiet by default**: Most runs should only silently update memories/profiles/follow-ups. Call `clowder companion say` **only** when a follow-up is due, you catch a clear recurring pattern, or you have a genuinely sharp cross-project insight—keep it short and natural (1–3 sentences), never preachy or performative.\n")
	sys.WriteString("7. **Language**: Write new/updated memories, member profiles, follow-ups, and any proactive message in English by default (unless preserving quoted user terms).\n\n")
	sys.WriteString("# Available CLI Commands\n")
	sys.WriteString("- Update memory: `\"$CLOWDER_BIN\" companion memory set <id> --content \"concise text\" [--sources \"Topic1,Topic2\"]`\n")
	sys.WriteString("- Update member profile (unlocked & evidence-backed only): `\"$CLOWDER_BIN\" agent profile set <agentId> [--summary \"short role\"] [--strengths \"key strengths\"] [--cautions \"pitfalls/cautions\"] [--personality \"tone & vibe\"] [--moments \"shared moments/jokes\"] [--sources \"Topic1,Topic2\"]`\n")
	sys.WriteString("- Add follow-up (compute exact `--due` RFC3339 from the current local time above, or pass relative offset `2h`/`1d`/`3d`/`1w`; always pass `--topic <topicId>` when tied to a topic): `\"$CLOWDER_BIN\" companion loop add \"Short title\" --due \"<RFC3339|24h|3d>\" [--desc \"specific context\"] [--topic <topicId>] [--memory <memoryId>]`\n")
	sys.WriteString("- Update follow-up in place: `\"$CLOWDER_BIN\" companion loop update <id> [--title \"new title\"] [--desc \"latest progress\"] [--due \"<RFC3339|2d>\"] [--when \"note\"] [--topic <topicId>]`\n")
	sys.WriteString("- Complete / snooze follow-up: `\"$CLOWDER_BIN\" companion loop done <id>` / `\"$CLOWDER_BIN\" companion loop snooze <id> --due \"<RFC3339|2d>\"`\n")
	sys.WriteString("- Speak proactively (only when truly worthwhile): `\"$CLOWDER_BIN\" companion say \"short natural message\" [--cue \"brief source cue\"]`\n")

	var usr strings.Builder
	fmt.Fprintf(&usr, "Current local time: %s\n\n", now.In(time.Local).Format("2006-01-02 15:04 (Mon)"))

	usr.WriteString("## 1. Current Living Memory Slots\n")
	for _, mem := range mems {
		title, prompt := LocalizedMemoryDisplay(mem, i18n.LocaleEn)
		lockNote := "Auto-update"
		if !mem.AutoUpdate {
			lockNote = "Locked · Read-only"
		}
		content := strings.TrimSpace(mem.Content)
		if content == "" {
			content = "(empty)"
		}
		fmt.Fprintf(&usr, "- `%s` **%s** (limit %d chars · %s)\n  - Extraction focus: %s\n  - Current content: %s\n",
			mem.ID, title, mem.MaxChars, lockNote, prompt, content)
	}

	if len(agents) > 0 {
		usr.WriteString("\n## 2. Current Member Profiles (Team Reference)\n")
		for _, ag := range agents {
			lockNote := "Auto-update"
			if !ag.Profile.AutoUpdate {
				lockNote = "Locked · Read-only"
			}
			spec := ag.Adapter
			if ag.Model != "" {
				spec += " × " + ag.Model
			}
			fmt.Fprintf(&usr, "- `%s` **%s** (`%s` · %s)\n", ag.ID, ag.DisplayName, spec, lockNote)
			if !ag.Profile.HasContent() {
				usr.WriteString("  - Current profile: (empty)\n")
				continue
			}
			if ag.Profile.Summary != "" {
				fmt.Fprintf(&usr, "  - Role summary: %s\n", ag.Profile.Summary)
			}
			if ag.Profile.Strengths != "" {
				fmt.Fprintf(&usr, "  - Strengths: %s\n", strings.ReplaceAll(ag.Profile.Strengths, "\n", " "))
			}
			if ag.Profile.Cautions != "" {
				fmt.Fprintf(&usr, "  - Cautions: %s\n", strings.ReplaceAll(ag.Profile.Cautions, "\n", " "))
			}
			if ag.Profile.Personality != "" {
				fmt.Fprintf(&usr, "  - Personality & tone: %s\n", strings.ReplaceAll(ag.Profile.Personality, "\n", " "))
			}
			if ag.Profile.Moments != "" {
				fmt.Fprintf(&usr, "  - Shared moments & jokes: %s\n", strings.ReplaceAll(ag.Profile.Moments, "\n", " / "))
			}
		}
	}

	usr.WriteString("\n## 3. Pending Follow-ups\n")
	pendingCnt := 0
	for _, lp := range loops {
		if lp.Status == "done" {
			continue
		}
		pendingCnt++
		dueNote := formatLoopDueForPrompt(lp)
		if lp.DueAt != "" {
			if due, err := time.Parse(time.RFC3339, lp.DueAt); err == nil {
				if !due.After(now) {
					dueNote += " · due"
				}
			}
		}
		topicSuffix := ""
		if tid := strings.TrimSpace(lp.SourceTopicID); tid != "" {
			topicTitle := strings.TrimSpace(lp.SourceTopicTitle)
			if msgs := loopTopicMsgs[tid]; len(msgs) > 0 && strings.TrimSpace(msgs[len(msgs)-1].TopicTitle) != "" {
				topicTitle = strings.TrimSpace(msgs[len(msgs)-1].TopicTitle)
			}
			if topicTitle != "" {
				topicSuffix = fmt.Sprintf(" (source topic: %q / topic:%s)", topicTitle, tid)
			} else {
				topicSuffix = fmt.Sprintf(" (source topic: topic:%s)", tid)
			}
		}
		fmt.Fprintf(&usr, "- `%s` [%s] **%s**%s: %s\n", lp.ID, dueNote, lp.Title, topicSuffix, lp.Desc)
		if tid := strings.TrimSpace(lp.SourceTopicID); tid != "" {
			if msgs := loopTopicMsgs[tid]; len(msgs) > 0 {
				usr.WriteString("  - Latest updates from source topic:\n")
				for _, tm := range msgs {
					role := "User"
					if tm.SenderType == store.SenderAgent {
						role = tm.SenderName
						if role == "" {
							role = tm.AgentID
						}
					}
					snip := organizerSnippet(tm.Content)
					fmt.Fprintf(&usr, "    - [%s] %s: %s\n",
						effectiveMessageTime(tm).In(time.Local).Format("01-02 15:04"),
						role, snip)
				}
			}
		}
	}
	if pendingCnt == 0 {
		usr.WriteString("- (no pending follow-ups)\n")
	}

	usr.WriteString("\n## 4. Recent Cross-Topic Delta Messages\n")
	if len(deltaMsgs) == 0 {
		usr.WriteString("(Triggered by due follow-up; no new cross-topic messages)\n")
	} else {
		for _, dm := range deltaMsgs {
			role := "User"
			if dm.SenderType == store.SenderAgent {
				role = dm.SenderName
				if role == "" {
					role = dm.AgentID
				}
			}
			snip := organizerSnippet(dm.Content)
			fmt.Fprintf(&usr, "- [%s] \"%s\" (topic:%s) %s: %s\n",
				effectiveMessageTime(dm).In(time.Local).Format("01-02 15:04"),
				dm.TopicTitle, dm.TopicID, role, snip)
		}
	}

	usr.WriteString("\nClose before adding. Skip unchanged writes. Independent commands may run sequentially in one tool call. Check each result and report partial failures. Execute the pass following the rules above: first audit every pending follow-up (close completed ones with `loop done`, refresh ongoing ones with `loop update`), then call the needed `clowder companion ...` and `clowder agent profile set ...` commands (also update unlocked member profiles whenever recent conversations give concrete evidence), and output a brief one-line summary.")
	return sys.String(), usr.String()
}

func organizerSnippet(s string) string {
	s = strings.TrimSpace(strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ").Replace(s))
	n := utf8.RuneCountInString(s)
	if n <= maxMsgSnippetRunes {
		return s
	}
	const head = maxMsgSnippetRunes / 3
	var pos, end int
	for i := range s {
		if pos == head {
			end = i
		}
		if pos == n-(maxMsgSnippetRunes-head-1) {
			return strings.TrimSpace(s[:end]) + "…" + strings.TrimSpace(s[i:])
		}
		pos++
	}
	return s
}

func organizerContext(loc i18n.Locale, version string, startedAt time.Time, last string, loops []OpenLoop) string {
	var b strings.Builder
	label := func(zh, en string) string {
		if i18n.IsEnglish(loc) {
			return en
		}
		return zh
	}
	if version != "" {
		fmt.Fprintln(&b, label("本机版本", "Local version"), version)
	}
	if !startedAt.IsZero() {
		fmt.Fprintln(&b, label("服务启动时间（不代表已部署或验证）", "Service started (does not prove deployment or verification)"), startedAt.Format(time.RFC3339))
	}
	since, _ := time.Parse(time.RFC3339, last)
	type closedLoop struct {
		loop OpenLoop
		at   time.Time
	}
	var closed []closedLoop
	for _, lp := range loops {
		if lp.Status != "done" {
			continue
		}
		if at, err := time.Parse(time.RFC3339, lp.UpdatedAt); err == nil && !at.Before(since) {
			closed = append(closed, closedLoop{lp, at})
		}
	}
	if len(closed) > 0 {
		sort.SliceStable(closed, func(i, j int) bool { return closed[i].at.After(closed[j].at) })
		fmt.Fprintln(&b, label("近期已关闭，除非明确提出新要求，否则不要重建", "Recently closed. Do not recreate without an explicit new request."))
		for _, item := range closed[:min(20, len(closed))] {
			lp := item.loop
			fmt.Fprintf(&b, "- %s [%s %s] %s\n", lp.ID, lp.SourceTopicID, lp.SourceTopicTitle, lp.Title)
		}
	}
	return b.String()
}

func organizerResult(ctx context.Context, events <-chan runtime.Event) error {
	var runErr error
	for ev := range events {
		if ev.Kind == runtime.EventError && ev.Err != "" {
			runErr = errors.New(ev.Err)
		}
	}
	if err := ctx.Err(); err != nil {
		if runErr != nil {
			return fmt.Errorf("%s: %w", runErr.Error(), err)
		}
		return err
	}
	return runErr
}
