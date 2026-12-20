package engine

import (
	"context"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

// turnRunner encapsulates the per-turn state and phased lifecycle of executeTask:
// prepare -> start stream -> attempt/retry loop -> finalize.
type turnRunner struct {
	e    *Engine
	ctx  context.Context
	slot *agentSlot
	task queuedTask

	agent           store.Agent
	tp              store.Topic
	runner          runtime.Runner
	allAgents       []store.Agent
	agentNames      map[string]string
	sess            store.AgentSession
	turnLocale      i18n.Locale
	sysPrompt       string
	concurrentPeers []ConcurrentPeerHint
	snapshot        contextSnapshot
	spec            runtime.AdapterSpec

	cwd                    string
	additionalDirs         []string
	channel                store.MessageChannel
	apiURL                 string
	binPath                string
	dataPath               string
	runEnv                 map[string]string
	stripEnv               []string
	baseTriggerAttachments []runtime.Attachment
	retryDelays            []time.Duration

	executedAccount  string
	accountBindErr   error
	cleanups         []func()
	failoverCleanups []func()

	seg       *runSegment
	stopFlush chan struct{}
	flushDone chan struct{}
	flushOnce sync.Once

	promptRes              TurnPromptResult
	seenAtStart            int64
	initialRequestedSessID string
	requestedSessID        string
	newSessID              string
	persistedSessID        string
	sessLastEffort         string
	sessLastContextHash    string
	recordedLastEffort     string

	accUsage           store.Usage
	hasAccUsage        bool
	requestedModel     string
	reroutedFromModel  string
	modelRerouted      bool
	observedModel      string
	observedEffort     string
	effectiveEffort    string
	effortSource       string
	lastPublishedUsage store.Usage

	turnStart            time.Time
	firstContentAt       time.Time
	toolUseCount         int
	attempt              int
	hasModelProgress     bool
	hasNonWhitespaceText bool
	hasThinking          bool
	retriedFresh         bool
	quotaFailoverTried   bool
	transientRetries     int
	emptyReplyRetries    int
	currentPrompt        string
	currentAttachments   []runtime.Attachment
	errText              string
	errPhase             string
	finalCls             ClassifiedError
}

func (tr *turnRunner) addCleanup(fn func()) {
	if fn != nil {
		tr.cleanups = append(tr.cleanups, fn)
	}
}

func (tr *turnRunner) addFailoverCleanup(fn func()) {
	if fn != nil {
		tr.failoverCleanups = append(tr.failoverCleanups, fn)
	}
}

func runCleanupSlice(list *[]func()) {
	fns := *list
	*list = nil
	for _, fn := range fns {
		defer fn()
	}
}

func (tr *turnRunner) runCleanups() {
	runCleanupSlice(&tr.cleanups)
}

func (tr *turnRunner) runFailoverCleanups() {
	runCleanupSlice(&tr.failoverCleanups)
}

func (tr *turnRunner) stopFlusher() {
	if tr.stopFlush == nil {
		return
	}
	tr.flushOnce.Do(func() {
		close(tr.stopFlush)
		<-tr.flushDone
	})
}

func (e *Engine) executeTask(ctx context.Context, slot *agentSlot, task queuedTask) (status store.MessageStatus, suppressReturn bool) {
	defer func() {
		if status == "" {
			if ctx.Err() != nil {
				status = store.StatusInterrupted
			} else {
				status = store.StatusError
			}
		}
	}()

	tr := &turnRunner{
		e:        e,
		ctx:      ctx,
		slot:     slot,
		task:     task,
		errPhase: "执行出错",
	}
	defer tr.runCleanups()

	if !tr.prepare() {
		return
	}

	msg, ok := tr.createMessageAndPrepareEnv()
	if !ok {
		return
	}

	tr.applyBeforeRunHook()
	tr.startStreaming(msg)
	defer tr.stopStreaming()
	defer tr.stopFlusher()
	defer tr.runFailoverCleanups()

	tr.runAttempts()
	return tr.finalize()
}

func (tr *turnRunner) prepare() bool {
	e := tr.e
	ctx := tr.ctx
	task := tr.task

	agent, err := e.store.GetResolvedAgent(ctx, task.agentID)
	if err != nil {
		e.updateTopicStatus(task.topicID, store.TopicError, fmt.Sprintf("未找到成员 %q", task.agentID))
		return false
	}
	tp, err := e.store.GetTopic(ctx, task.topicID)
	if err != nil {
		return false
	}
	runner, err := e.runners.Get(agent.Adapter)
	if err != nil {
		e.updateTopicStatus(task.topicID, store.TopicError, err.Error())
		return false
	}

	allAgents, _ := e.listResolvedAgents(ctx)
	agentNames := make(map[string]string, len(allAgents))
	for _, a := range allAgents {
		agentNames[a.ID] = a.DisplayName
	}

	sess, _ := e.store.GetAgentSession(ctx, task.topicID, agent.ID)
	apiURL, binPath, dataPath := e.getCLIEnv()
	tr.apiURL = apiURL
	tr.binPath = binPath
	tr.dataPath = dataPath
	var commonsSchema []string
	if apiURL != "" && dataPath != "" {
		schemaCtx, cancelSchema := context.WithTimeout(ctx, 2*time.Second)
		commonsSchema, _ = store.CommonsSchema(schemaCtx, dataPath)
		cancelSchema()
	}

	e.mu.Lock()
	fallbackInstrFn := e.fallbackInstructionsFn
	companionPromptFn := e.companionPromptFn
	friendsPromptFn := e.friendsPromptFn
	e.mu.Unlock()

	var fallbackInstr string
	if fallbackInstrFn != nil {
		fallbackInstr = fallbackInstrFn(agent.Adapter)
	}
	turnLocale := e.resolvedLocale(ctx)
	lineage := e.buildTopicLineage(ctx, tp)
	sysPrompt := BuildSystemPromptWithLineageAndLocale(agent, tp, allAgents, apiURL != "", commonsSchema, fallbackInstr, lineage, turnLocale)
	var compCtx string
	if companionPromptFn != nil {
		if compCtx = strings.TrimSpace(companionPromptFn(agent.ID, tp.ID)); compCtx != "" {
			sysPrompt += "\n\n" + compCtx
		}
	}
	if apiURL != "" && friendsPromptFn != nil {
		if frCtx := strings.TrimSpace(friendsPromptFn(turnLocale)); frCtx != "" {
			sysPrompt += "\n\n" + frCtx
		}
	}
	var concurrentPeers []ConcurrentPeerHint
	if apiURL != "" {
		concurrentPeers = e.SameProjectActivePeers(ctx, tp, agentNames)
	}

	spec, _ := runtime.FindSpec(agent.Adapter)

	tr.agent = agent
	tr.tp = tp
	tr.runner = runner
	tr.allAgents = allAgents
	tr.agentNames = agentNames
	tr.sess = sess
	tr.sessLastEffort = sess.LastEffort
	tr.sessLastContextHash = sess.LastContextHash
	tr.turnLocale = turnLocale
	tr.sysPrompt = sysPrompt
	tr.concurrentPeers = concurrentPeers
	tr.snapshot = BuildDynamicContextSnapshot(agent, tp, allAgents, compCtx, fallbackInstr)
	tr.spec = spec
	tr.requestedSessID = sess.CLISessionID
	tr.persistedSessID = sess.CLISessionID
	tr.requestedModel = strings.TrimSpace(agent.Model)
	tr.retryDelays = e.getTransientRetryDelays()

	tr.promptRes, tr.seenAtStart = tr.preparePrompt(tr.requestedSessID)

	if len(tp.Projects) > 0 {
		tr.cwd = tp.Projects[0].Path
		for _, p := range tp.Projects[1:] {
			if p.Path != "" && p.Path != tr.cwd {
				tr.additionalDirs = append(tr.additionalDirs, p.Path)
			}
		}
	}

	tr.channel = task.replyChannel
	if tr.channel == "" {
		tr.channel = store.ChannelPublic
	}
	return true
}

func (tr *turnRunner) preparePrompt(cliSessID string) (TurnPromptResult, int64) {
	e := tr.e
	ctx := tr.ctx
	task := tr.task

	allMsgs, _ := e.store.ListMessages(ctx, task.topicID, 0)
	var seenIDs map[string]bool
	if cliSessID != "" {
		seenIDs, _ = e.store.ListSeenMessageIDs(ctx, task.topicID, tr.agent.ID)
	}
	seenAtStart := task.trigger.Seq
	for _, m := range allMsgs {
		if m.Status != store.StatusStreaming && m.Seq > seenAtStart {
			seenAtStart = m.Seq
		}
	}
	res := BuildTurnPromptDetailedForLocale(
		tr.agent,
		tr.agentNames,
		allMsgs,
		seenIDs,
		cliSessID != "",
		task.trigger,
		task.critique,
		task.handoffGoal,
		tr.turnLocale,
		tr.concurrentPeers...,
	)
	latestTP := tr.tp
	if fresh, gErr := e.store.GetTopic(ctx, task.topicID); gErr == nil {
		latestTP = fresh
	}
	if goalPrefix := formatEndlessGoalPrefixForLocale(latestTP, tr.agent, task.trigger, tr.turnLocale); goalPrefix != "" {
		if strings.TrimSpace(res.Prompt) != "" {
			res.Prompt = goalPrefix + "\n\n" + res.Prompt
		} else {
			res.Prompt = goalPrefix
		}
	}
	if refHints := e.resolveReferencedTopicHints(ctx, task.topicID, task.trigger.Content); len(refHints) > 0 {
		if refBlock := formatReferencedTopicsBlockForLocale(refHints, tr.turnLocale); refBlock != "" {
			res.Prompt += "\n\n" + refBlock
		}
	}
	if hint := formatTopicTitleHintForLocale(latestTP, task.trigger, tr.turnLocale); hint != "" {
		res.Prompt += "\n\n" + hint
	}
	if task.endlessRound > 0 {
		res.Prompt += "\n\n" + formatEndlessContinuationHint(
			task.endlessRound,
			task.endlessFreshSession,
			strings.TrimSpace(latestTP.EndlessGoal) != "",
			tr.turnLocale,
		)
	}
	if langHint := formatTurnLanguageDirective(tr.turnLocale, task.trigger.Channel == store.ChannelDM); langHint != "" {
		if strings.TrimSpace(res.Prompt) != "" {
			res.Prompt += "\n\n" + langHint
		} else {
			res.Prompt = langHint
		}
	}
	if idAnchor := formatTurnIdentityAnchorForLocale(tr.agent, latestTP, task.trigger, tr.turnLocale); idAnchor != "" {
		if strings.TrimSpace(res.Prompt) != "" {
			res.Prompt += "\n\n" + idAnchor
		} else {
			res.Prompt = idAnchor
		}
	}
	if cliSessID == "" {
		tr.sessLastContextHash = ""
	} else {
		res.Prompt = tr.snapshot.forTurn(tr.sessLastContextHash, tr.turnLocale, tr.spec.SystemPromptMode) + res.Prompt
	}
	return res, seenAtStart
}

func (tr *turnRunner) createMessageAndPrepareEnv() (store.Message, bool) {
	e := tr.e
	task := tr.task

	createRec := store.Message{
		TopicID:          task.topicID,
		Channel:          tr.channel,
		SenderType:       store.SenderAgent,
		SenderName:       tr.agent.DisplayName,
		AgentID:          tr.agent.ID,
		RecipientAgentID: task.replyToAgentID,
		RoutingNote:      task.routingNote,
		Status:           store.StatusStreaming,
		TriggerMessageID: task.trigger.ID,
		HopDepth:         task.hopDepth,
	}
	if tr.channel == store.ChannelDM && task.replyToTopicID != "" && task.replyToTopicID != task.topicID {
		createRec.PeerTopicID = task.replyToTopicID
		createRec.PeerTopicTitle = task.replyToTopicTitle
		createRec.PeerDirection = store.PeerDirOut
	}
	msg, err := e.store.CreateMessage(context.Background(), createRec)
	if err != nil {
		return store.Message{}, false
	}

	e.mu.Lock()
	initStartedAt := tr.slot.startedAt
	e.mu.Unlock()
	workingData := map[string]any{"agentId": tr.agent.ID, "status": "working", "messageId": msg.ID}
	if !initStartedAt.IsZero() {
		workingData["startedAt"] = initStartedAt.Format(time.RFC3339Nano)
	}
	e.broker.Publish(task.topicID, SSEEvent{
		Type: "agent_status",
		Data: workingData,
	})
	e.broker.Publish(task.topicID, SSEEvent{Type: "message_created", Data: msg})

	apiURL, binPath, dataPath := tr.apiURL, tr.binPath, tr.dataPath
	if apiURL != "" {
		if binPath == "" {
			binPath = "clowder"
		}
		tr.runEnv = map[string]string{
			"CLOWDER_API_URL":    apiURL,
			"CLOWDER_TOPIC_ID":   task.topicID,
			"CLOWDER_MESSAGE_ID": msg.ID,
			"CLOWDER_AGENT_ID":   tr.agent.ID,
			"CLOWDER_BIN":        binPath,
			"CLOWDER_DATA_PATH":  dataPath,
			"CLOWDER_LOCALE":     string(tr.turnLocale),
		}
	}
	if visualDir, vErr := TopicVisualDir(dataPath, task.topicID); vErr == nil && visualDir != "" {
		if mkErr := os.MkdirAll(visualDir, 0700); mkErr == nil {
			if tr.runEnv == nil {
				tr.runEnv = map[string]string{}
			}
			tr.runEnv["CLOWDER_VISUAL_DIR"] = visualDir
			tr.runEnv["ORCA_CHAT_SCRATCH_DIR"] = visualDir
		}
	}
	if attDir, aErr := TopicAttachmentsDir(dataPath, task.topicID); aErr == nil && attDir != "" {
		if info, statErr := os.Stat(attDir); statErr == nil && info.IsDir() {
			if attDir != tr.cwd {
				tr.additionalDirs = append(tr.additionalDirs, attDir)
			}
		}
	}

	tr.baseTriggerAttachments = toRuntimeAttachments(task.trigger.Attachments)
	if task.trigger.SenderType == store.SenderUser && task.trigger.Content != "" {
		refDirs, refImgs := extractReferencedLocalPaths(task.trigger.Content, tr.cwd, tr.additionalDirs, tr.baseTriggerAttachments)
		if len(refDirs) > 0 {
			tr.additionalDirs = append(tr.additionalDirs, refDirs...)
		}
		if len(refImgs) > 0 {
			tr.baseTriggerAttachments = append(tr.baseTriggerAttachments, refImgs...)
		}
	}
	return msg, true
}

func (tr *turnRunner) applyBeforeRunHook() {
	e := tr.e
	e.mu.Lock()
	beforeHook := e.beforeRunHook
	e.mu.Unlock()
	if beforeHook == nil {
		return
	}
	binding, bErr := beforeHook(tr.ctx, tr.agent)
	if bErr != nil {
		tr.accountBindErr = bErr
		return
	}
	tr.executedAccount = strings.TrimSpace(binding.AccountLabel)
	if binding.ResetSession && tr.requestedSessID != "" {
		tr.requestedSessID = ""
		tr.promptRes, tr.seenAtStart = tr.preparePrompt("")
	}
	if len(binding.ExtraEnv) > 0 {
		if tr.runEnv == nil {
			tr.runEnv = map[string]string{}
		}
		for k, v := range binding.ExtraEnv {
			tr.runEnv[k] = v
		}
	}
	tr.stripEnv = binding.StripEnv
	tr.addCleanup(binding.Cleanup)
}

func (tr *turnRunner) startStreaming(msg store.Message) {
	e := tr.e
	sb := e.registerStream(tr.task.topicID, msg.ID)
	tr.seg = newRunSegment(e, tr.slot, tr.task, msg, tr.channel, sb)
	e.mu.Lock()
	tr.slot.activeMsgID = msg.ID
	tr.slot.activeSeg = tr.seg
	e.mu.Unlock()

	tr.stopFlush = make(chan struct{})
	tr.flushDone = make(chan struct{})
	go func() {
		defer close(tr.flushDone)
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-tr.stopFlush:
				return
			case <-ticker.C:
				tr.seg.flush()
			case <-tr.seg.flushSignal():
				tr.seg.flush()
			}
		}
	}()
}

func (tr *turnRunner) stopStreaming() {
	if tr.seg == nil {
		return
	}
	tr.e.unregisterStream(tr.seg.currentMsgID())
	tr.e.mu.Lock()
	if tr.slot.activeSeg == tr.seg {
		tr.slot.activeSeg = nil
	}
	tr.e.mu.Unlock()
}

func (tr *turnRunner) runAttempts() {
	tr.initialRequestedSessID = tr.requestedSessID
	tr.newSessID = tr.requestedSessID
	tr.turnStart = time.Now()
	tr.currentPrompt = tr.promptRes.Prompt
	tr.currentAttachments = append([]runtime.Attachment(nil), tr.baseTriggerAttachments...)

	applog.Info("engine", "turn.start",
		"topic", applog.ShortID(tr.task.topicID),
		"agent", tr.agent.ID,
		"adapter", tr.agent.Adapter,
		"model", tr.agent.Model,
		"trigger", tr.task.trigger.SenderType,
		"channel", tr.channel,
		"resume", tr.requestedSessID != "",
		"account", tr.executedAccount,
	)

	for {
		if tr.accountBindErr != nil {
			tr.errText = tr.accountBindErr.Error()
			tr.errPhase = "账号准备失败"
			break
		}
		tr.errText = ""
		tr.seg.resetActiveThinking()
		runReqSessID := tr.requestedSessID
		var runEffort string
		runEffort, tr.recordedLastEffort, tr.effectiveEffort, tr.effortSource = tr.e.resolveTurnEffort(
			tr.ctx, tr.tp, tr.agent, runReqSessID, tr.sessLastEffort, tr.task.effortOverride,
		)
		tr.publishLiveUsage(nil)

		handle, runErr := tr.runner.Run(tr.ctx, runtime.RunRequest{
			AgentID:          tr.agent.ID,
			Model:            tr.agent.Model,
			ReasoningEffort:  runEffort,
			CodexServiceTier: tr.agent.CodexServiceTier,
			Cwd:              tr.cwd,
			AdditionalDirs:   tr.additionalDirs,
			SessionID:        runReqSessID,
			SystemPrompt:     tr.sysPrompt,
			Prompt:           tr.currentPrompt,
			Attachments:      tr.currentAttachments,
			Env:              tr.runEnv,
			StripEnv:         tr.stripEnv,
		})
		if runErr != nil {
			if tr.handleStartError(runReqSessID, runErr) {
				tr.attempt++
				continue
			}
			break
		}

		tr.bindActiveHandle(handle)
		attemptUsage := tr.consumeAttemptEvents(handle, tr.attempt)
		tr.clearActiveHandle(handle)
		tr.mergeUsage(attemptUsage)

		if tr.ctx.Err() != nil {
			break
		}
		if tr.errText == "" {
			if tr.handleEmptyReplyGuard() {
				tr.attempt++
				continue
			}
			break
		}

		cls := ClassifyRuntimeError(nil, tr.errText)
		if tr.tryQuotaFailover(cls) || tr.tryStreamSessionRebuild(runReqSessID, cls) || tr.tryTransientErrorRetry(runReqSessID, cls) {
			tr.attempt++
			continue
		}

		tr.errPhase = "执行出错"
		tr.finalCls = cls
		break
	}
}

func (tr *turnRunner) bindActiveHandle(handle runtime.RunHandle) {
	tr.e.mu.Lock()
	tr.slot.handle = handle
	if tr.slot.handleReady != nil {
		select {
		case <-tr.slot.handleReady:
		default:
			close(tr.slot.handleReady)
		}
	}
	tr.e.mu.Unlock()
}

func (tr *turnRunner) clearActiveHandle(handle runtime.RunHandle) {
	tr.e.mu.Lock()
	if tr.slot.handle == handle {
		tr.slot.handle = nil
	}
	tr.e.mu.Unlock()
}

func (tr *turnRunner) handleStartError(runReqSessID string, runErr error) bool {
	if tr.ctx.Err() != nil {
		return false
	}
	cls := ClassifyRuntimeError(runErr, "")
	if runReqSessID != "" && !tr.retriedFresh && !tr.hasModelProgress && cls.SessionExpired {
		_ = tr.e.store.ClearAgentSession(context.Background(), tr.task.topicID, tr.agent.ID)
		tr.requestedSessID = ""
		tr.newSessID = ""
		tr.persistedSessID = ""
		tr.sessLastEffort = ""
		tr.retriedFresh = true
		tr.promptRes, tr.seenAtStart = tr.preparePrompt("")
		tr.currentPrompt = tr.promptRes.Prompt
		tr.currentAttachments = append([]runtime.Attachment(nil), tr.baseTriggerAttachments...)
		tr.recordRecoveryStep("session-rebuild-1", "会话重建", "历史会话不可恢复，已自动用完整上下文重建", runErr.Error(), 0)
		applog.Warn("engine", "session.rebuild", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "phase", "start", "err", runErr)
		return true
	}
	resumeMidTurn := tr.hasModelProgress && tr.newSessID != ""
	if !tr.hasModelProgress || tr.newSessID != "" || tr.e.isTopicEndlessActive(tr.ctx, tr.task.topicID) {
		if delay, stepInput, ok := tr.nextRetryDecision(cls, runErr.Error(), resumeMidTurn, tr.transientRetries); ok {
			tr.transientRetries++
			applog.Warn("engine", "turn.retry", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "attempt", tr.transientRetries, "kind", cls.Kind, "delay", delay, "resumeMid", resumeMidTurn, "err", runErr)
			if !tr.recordRecoveryStep(fmt.Sprintf("retry-%d", tr.transientRetries), "自动重试", stepInput, runErr.Error(), delay) {
				return false
			}
			if resumeMidTurn {
				tr.requestedSessID = tr.newSessID
				tr.currentPrompt = buildTransientContinuePrompt(cls, runErr.Error())
				tr.currentAttachments = nil
				tr.seg.markSegSep()
			}
			return true
		}
	}
	tr.errText = runErr.Error()
	tr.errPhase = "启动失败"
	tr.finalCls = cls
	return false
}

// handleEmptyReplyGuard checks for silent premature STOP where the model finishes
// with no visible reply text and no explicit non-prose side effect.
// Returns true if an automatic retry attempt should proceed.
func (tr *turnRunner) handleEmptyReplyGuard() bool {
	if tr.channel != store.ChannelPublic || tr.hasNonWhitespaceText {
		return false
	}
	tr.e.mu.Lock()
	hasSideEffect := tr.slot.pendingAction != nil ||
		tr.slot.pingReason != "" ||
		tr.slot.proposedApproval ||
		len(tr.slot.dmSentTargets) > 0
	tr.e.mu.Unlock()
	if !hasSideEffect {
		if curID := tr.seg.currentMsgID(); curID != "" {
			if fresh, gErr := tr.e.store.GetMessage(context.Background(), curID); gErr == nil && len(fresh.WorkRefs) > 0 {
				hasSideEffect = true
			}
		}
	}
	if hasSideEffect {
		return false
	}

	const maxEmptyReplyRetries = 1
	canResume := tr.newSessID != ""
	canRetryFresh := !tr.hasModelProgress && !canResume
	if tr.emptyReplyRetries < maxEmptyReplyRetries && (canResume || canRetryFresh) {
		tr.emptyReplyRetries++
		stepInput := "模型未输出回复正文即提前结束，立即自动续跑 (1/1)"
		rawDetail := "模型未输出有效正文即返回结束信号（仅空白或空回复）"
		applog.Warn("engine", "turn.empty_retry",
			"topic", applog.ShortID(tr.task.topicID),
			"agent", tr.agent.ID,
			"adapter", tr.agent.Adapter,
			"attempt", tr.emptyReplyRetries,
			"resumeMid", canResume,
			"tools", tr.toolUseCount,
			"hasThinking", tr.hasThinking,
		)
		if !tr.recordRecoveryStep(fmt.Sprintf("empty-retry-%d", tr.emptyReplyRetries), "空回复自动续跑", stepInput, rawDetail, 0) {
			return false
		}
		tr.seg.clearWhitespaceOnlyContent()
		if canResume {
			tr.requestedSessID = tr.newSessID
			tr.currentPrompt = buildEmptyReplyContinuePrompt(tr.hasThinking || tr.toolUseCount > 0)
			tr.currentAttachments = nil
		}
		tr.seg.markSegSep()
		return true
	}

	tr.errText = "模型未输出回复正文即提前结束回合"
	tr.errPhase = "空回复异常"
	tr.finalCls = ClassifiedError{
		Kind:    ErrorKindTransient,
		Summary: "模型空回复中断",
		Hint:    "发送「继续」即可接着当前进度续跑",
	}
	return false
}

// tryQuotaFailover performs one reactive backup-account switch when an unbound
// member hits HTTP 429 / quota exhaustion before emitting final text.
func (tr *turnRunner) tryQuotaFailover(cls ClassifiedError) bool {
	if cls.Kind != ErrorKindQuotaExhausted || tr.quotaFailoverTried || tr.hasNonWhitespaceText {
		return false
	}
	tr.quotaFailoverTried = true
	tr.e.mu.Lock()
	qHook := tr.e.onQuotaExhaustedHook
	tr.e.mu.Unlock()
	if qHook == nil {
		return false
	}
	newBinding, switched := qHook(tr.ctx, tr.agent)
	if !switched {
		return false
	}
	tr.addFailoverCleanup(newBinding.Cleanup)
	if strings.TrimSpace(newBinding.AccountLabel) != "" {
		tr.executedAccount = strings.TrimSpace(newBinding.AccountLabel)
	}
	if len(newBinding.ExtraEnv) > 0 {
		if tr.runEnv == nil {
			tr.runEnv = map[string]string{}
		}
		for k, v := range newBinding.ExtraEnv {
			tr.runEnv[k] = v
		}
	}
	if len(newBinding.StripEnv) > 0 {
		tr.stripEnv = newBinding.StripEnv
	}
	_ = tr.e.store.ClearAgentSession(context.Background(), tr.task.topicID, tr.agent.ID)
	tr.requestedSessID = ""
	tr.newSessID = ""
	tr.persistedSessID = ""
	tr.promptRes, tr.seenAtStart = tr.preparePrompt("")
	tr.currentPrompt = tr.promptRes.Prompt
	tr.currentAttachments = append([]runtime.Attachment(nil), tr.baseTriggerAttachments...)
	stepMsg := "当前账号额度已耗尽，已自动切换至备用账号重试"
	if tr.executedAccount != "" {
		stepMsg = fmt.Sprintf("当前账号额度已耗尽，已自动切换至「%s」重试", tr.executedAccount)
	}
	tr.recordRecoveryStep("quota-failover-1", "自动切号重试", stepMsg, tr.errText, 0)
	applog.Warn("engine", "quota.failover", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "account", tr.executedAccount)
	return true
}

// tryStreamSessionRebuild handles async resume failure fallback (e.g. stale
// `--resume <id>` exiting with error before emitting output) by rebuilding once.
func (tr *turnRunner) tryStreamSessionRebuild(runReqSessID string, cls ClassifiedError) bool {
	if runReqSessID == "" || tr.retriedFresh || tr.hasModelProgress || !cls.SessionExpired {
		return false
	}
	_ = tr.e.store.ClearAgentSession(context.Background(), tr.task.topicID, tr.agent.ID)
	tr.requestedSessID = ""
	tr.newSessID = ""
	tr.persistedSessID = ""
	tr.retriedFresh = true
	tr.promptRes, tr.seenAtStart = tr.preparePrompt("")
	tr.currentPrompt = tr.promptRes.Prompt
	tr.currentAttachments = append([]runtime.Attachment(nil), tr.baseTriggerAttachments...)
	tr.recordRecoveryStep("session-rebuild-1", "会话重建", "历史会话不可恢复，已自动用完整上下文重建", tr.errText, 0)
	applog.Warn("engine", "session.rebuild", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "phase", "stream", "err", tr.errText)
	return true
}

// tryTransientErrorRetry handles bounded transient error recovery for both
// pre-output failures and mid-turn failures (when a valid CLI session ID exists).
func (tr *turnRunner) tryTransientErrorRetry(runReqSessID string, cls ClassifiedError) bool {
	if !tr.hasModelProgress {
		delay, stepInput, ok := tr.nextRetryDecision(cls, tr.errText, false, tr.transientRetries)
		if !ok {
			return false
		}
		tr.transientRetries++
		applog.Warn("engine", "turn.retry", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "attempt", tr.transientRetries, "kind", cls.Kind, "delay", delay, "resumeMid", false, "err", tr.errText)
		if !tr.recordRecoveryStep(fmt.Sprintf("retry-%d", tr.transientRetries), "自动重试", stepInput, tr.errText, delay) {
			return false
		}
		// Don't adopt a session ID from a zero-progress failed attempt.
		if tr.persistedSessID != runReqSessID {
			if runReqSessID == "" {
				_ = tr.e.store.ClearAgentSession(context.Background(), tr.task.topicID, tr.agent.ID)
			} else {
				_ = tr.e.store.UpsertAgentSession(context.Background(), store.AgentSession{
					TopicID:      tr.task.topicID,
					AgentID:      tr.agent.ID,
					CLISessionID: runReqSessID,
					LastSeenSeq:  tr.sess.LastSeenSeq,
					LastEffort:   tr.sessLastEffort,
				})
			}
			tr.persistedSessID = runReqSessID
		}
		tr.newSessID = runReqSessID
		tr.requestedSessID = runReqSessID
		return true
	}

	if tr.newSessID != "" || tr.e.isTopicEndlessActive(tr.ctx, tr.task.topicID) {
		resumeMidTurn := tr.newSessID != ""
		delay, stepInput, ok := tr.nextRetryDecision(cls, tr.errText, resumeMidTurn, tr.transientRetries)
		if !ok {
			return false
		}
		tr.transientRetries++
		applog.Warn("engine", "turn.retry", "topic", applog.ShortID(tr.task.topicID), "agent", tr.agent.ID, "adapter", tr.agent.Adapter, "attempt", tr.transientRetries, "kind", cls.Kind, "delay", delay, "resumeMid", resumeMidTurn, "err", tr.errText)
		if !tr.recordRecoveryStep(fmt.Sprintf("retry-%d", tr.transientRetries), "自动重试", stepInput, tr.errText, delay) {
			return false
		}
		if resumeMidTurn {
			tr.requestedSessID = tr.newSessID
			tr.currentPrompt = buildTransientContinuePrompt(cls, tr.errText)
			tr.currentAttachments = nil
		}
		tr.seg.markSegSep()
		return true
	}
	return false
}

func (tr *turnRunner) nextRetryDecision(cls ClassifiedError, rawErr string, resumeMidTurn bool, curRetries int) (time.Duration, string, bool) {
	if !cls.Retryable {
		return 0, "", false
	}
	if tr.e.isTopicEndlessActive(tr.ctx, tr.task.topicID) {
		nextAttempt := curRetries + 1
		delay := tr.e.endlessRetryDelay(nextAttempt)
		return delay, formatEndlessRetryStepInput(cls, rawErr, nextAttempt, delay, resumeMidTurn), true
	}
	if curRetries < len(tr.retryDelays) {
		nextAttempt := curRetries + 1
		delay := tr.retryDelays[nextAttempt-1]
		return delay, formatRetryStepInput(cls, rawErr, nextAttempt, len(tr.retryDelays), delay, resumeMidTurn), true
	}
	return 0, "", false
}

func (tr *turnRunner) recordRecoveryStep(stepID, toolName, input, rawDetail string, delay time.Duration) bool {
	startNow := time.Now().UTC()
	useEv := store.ToolEvent{
		ID:        stepID,
		Type:      "tool_use",
		ToolName:  toolName,
		Input:     input,
		Status:    "pending",
		Timestamp: startNow,
	}
	useMsgID, useRev, stampedUse := tr.seg.appendToolUse(useEv)
	tr.e.mu.Lock()
	tr.slot.lastActivity = input
	tr.e.mu.Unlock()
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{
		Type: "tool_event",
		Data: map[string]any{"messageId": useMsgID, "agentId": tr.agent.ID, "event": stampedUse, "rev": useRev},
	})

	if delay > 0 {
		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-tr.ctx.Done():
			timer.Stop()
			doneNow := time.Now().UTC()
			resEv := store.ToolEvent{
				ID:         stepID,
				Type:       "tool_result",
				ToolName:   toolName,
				Output:     "已取消自动重试",
				Status:     "error",
				DurationMS: doneNow.Sub(startNow).Milliseconds(),
				Timestamp:  doneNow,
			}
			resMsgID, resRev, stampedRes := tr.seg.appendToolResult(resEv)
			tr.e.broker.Publish(tr.task.topicID, SSEEvent{
				Type: "tool_event",
				Data: map[string]any{"messageId": resMsgID, "agentId": tr.agent.ID, "event": stampedRes, "rev": resRev},
			})
			return false
		}
	}

	doneNow := time.Now().UTC()
	durMS := doneNow.Sub(startNow).Milliseconds()
	if durMS < 0 {
		durMS = 0
	}
	resEv := store.ToolEvent{
		ID:         stepID,
		Type:       "tool_result",
		ToolName:   toolName,
		Output:     rawDetail,
		Status:     "ok",
		DurationMS: durMS,
		Timestamp:  doneNow,
	}
	resMsgID, resRev, stampedRes := tr.seg.appendToolResult(resEv)
	tr.e.broker.Publish(tr.task.topicID, SSEEvent{
		Type: "tool_event",
		Data: map[string]any{"messageId": resMsgID, "agentId": tr.agent.ID, "event": stampedRes, "rev": resRev},
	})
	return true
}
