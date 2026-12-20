package companion

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	managedLibraryPrefix = "companion-mem-"
)

var (
	ErrMemoryNotFound = errors.New("memory not found")
	ErrMemoryLocked   = errors.New("memory is locked for manual editing only")
	ErrLoopNotFound   = errors.New("open loop not found")
)

// Manager owns persistent living memories, open loops ("挂念"), the dedicated main-cat
// daily companion topic, and the background delta organizer loop.
type Manager struct {
	dir     string
	store   *store.Store
	engine  *engine.Engine
	runners *runtime.Registry
	library *library.Manager
	nowFn   func() time.Time

	mu                  sync.Mutex
	loaded              bool
	cfg                 Config
	memories            []Memory
	loops               []OpenLoop
	organizing          bool
	runUpdatedID        map[string]bool
	runUpdatedProfileID map[string]bool
	runLoopsAdded       int
	runLoopsUpdated     map[string]bool
	runLoopsClosed      map[string]bool
	runSentSay          bool
	hasPendingBacklog   bool
	version             string
	startedAt           time.Time
	retryAfter          time.Time

	loopMu  sync.Mutex
	started bool
	stopCh  chan struct{}
	cancel  context.CancelFunc
	wg      sync.WaitGroup
}

func NewManager(dir string, st *store.Store, eng *engine.Engine, runners *runtime.Registry, lib *library.Manager) *Manager {
	return &Manager{
		dir:     filepath.Clean(dir),
		store:   st,
		engine:  eng,
		runners: runners,
		library: lib,
		nowFn:   time.Now,
	}
}

func (m *Manager) SetLibraryManager(lib *library.Manager) {
	m.mu.Lock()
	m.library = lib
	m.mu.Unlock()
}

// RecordAgentProfileUpdated records a member profile update performed by an agent
// during an active organize pass so organize summaries accurately reflect profile writes.
func (m *Manager) RecordAgentProfileUpdated(agentID string) {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return
	}
	m.mu.Lock()
	if m.organizing {
		if m.runUpdatedProfileID == nil {
			m.runUpdatedProfileID = map[string]bool{}
		}
		m.runUpdatedProfileID[agentID] = true
	}
	m.mu.Unlock()
}

func (m *Manager) Dir() string { return m.dir }

func (m *Manager) configPath() string   { return filepath.Join(m.dir, "config.json") }
func (m *Manager) memoriesPath() string { return filepath.Join(m.dir, "memories.json") }
func (m *Manager) loopsPath() string    { return filepath.Join(m.dir, "loops.json") }

func (m *Manager) loadLocked() error {
	if m.loaded {
		return nil
	}
	m.cfg = Config{
		AutoOrganize:           true,
		IntervalHours:          DefaultIntervalHours,
		MaxProactivePerDay:     DefaultMaxProactivePerDay,
		ProactiveCooldownHours: DefaultCooldownHours,
		RecentlyUpdatedIDs:     []string{},
	}
	if raw, err := os.ReadFile(m.configPath()); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		var parsed Config
		if json.Unmarshal(raw, &parsed) == nil {
			m.cfg = parsed
		}
	}
	m.normalizeConfigLocked()

	hasMemoriesFile := false
	if raw, err := os.ReadFile(m.memoriesPath()); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		var parsed []Memory
		if json.Unmarshal(raw, &parsed) == nil {
			m.memories = parsed
			hasMemoriesFile = true
		}
	}
	if !hasMemoriesFile {
		m.memories = defaultPresetMemories(m.cfg.MainAgentID)
	}
	for i := range m.memories {
		normalizeMemory(&m.memories[i], i+1)
	}

	m.loops = []OpenLoop{}
	if raw, err := os.ReadFile(m.loopsPath()); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		var parsed []OpenLoop
		if json.Unmarshal(raw, &parsed) == nil && parsed != nil {
			m.loops = parsed
		}
	}
	for i := range m.loops {
		if m.loops[i].Status != "done" {
			m.loops[i].Status = "pending"
		}
	}
	m.loaded = true
	return nil
}

func (m *Manager) normalizeConfigLocked() {
	if m.cfg.IntervalHours <= 0 {
		m.cfg.IntervalHours = DefaultIntervalHours
	}
	if m.cfg.MaxProactivePerDay < 0 {
		m.cfg.MaxProactivePerDay = DefaultMaxProactivePerDay
	}
	if m.cfg.ProactiveCooldownHours < 0 {
		m.cfg.ProactiveCooldownHours = DefaultCooldownHours
	}
	if m.cfg.RecentlyUpdatedIDs == nil {
		m.cfg.RecentlyUpdatedIDs = []string{}
	}
}

func normalizeMemory(mem *Memory, fallbackOrder int) {
	mem.Title = strings.TrimSpace(mem.Title)
	mem.Prompt = strings.TrimSpace(mem.Prompt)
	if mem.MaxChars < MinMaxChars {
		mem.MaxChars = DefaultMaxChars
	}
	if mem.MaxChars > MaxMaxChars {
		mem.MaxChars = MaxMaxChars
	}
	if mem.VisibleAgents == nil {
		mem.VisibleAgents = []string{}
	}
	mem.VisibleAgents = dedupeStrings(mem.VisibleAgents)
	if mem.Sources == nil {
		mem.Sources = []string{}
	}
	mem.Sources = dedupeStrings(mem.Sources)
	if mem.SortOrder <= 0 {
		mem.SortOrder = fallbackOrder
	}
}

func dedupeStrings(in []string) []string {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

func atomicWriteJSON(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	b = append(b, '\n')
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	if err := procutil.RenameWithRetry(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func shortID(prefix string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return prefix + hex.EncodeToString(b[:])
}

func (m *Manager) saveAllLocked() error {
	if err := atomicWriteJSON(m.configPath(), m.cfg); err != nil {
		return err
	}
	if err := atomicWriteJSON(m.memoriesPath(), m.memories); err != nil {
		return err
	}
	return atomicWriteJSON(m.loopsPath(), m.loops)
}

func (m *Manager) saveConfigLocked() error {
	return atomicWriteJSON(m.configPath(), m.cfg)
}

func (m *Manager) saveMemoriesLocked() error {
	return atomicWriteJSON(m.memoriesPath(), m.memories)
}

func (m *Manager) saveLoopsLocked() error {
	return atomicWriteJSON(m.loopsPath(), m.loops)
}

func (m *Manager) publishUpdated(ctx context.Context) {
	if m.engine == nil {
		return
	}
	snap, err := m.Snapshot(ctx)
	if err != nil {
		return
	}
	m.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{
		Type: "companion_updated",
		Data: snap,
	})
}

func pickDefaultMainAgent(agents []store.Agent) (store.Agent, bool) {
	if len(agents) == 0 {
		return store.Agent{}, false
	}
	// Prefer antigravity if available, then first available agent, then first configured agent.
	for _, a := range agents {
		if a.Available && (a.ID == "antigravity" || a.Adapter == "antigravity") {
			return a, true
		}
	}
	for _, a := range agents {
		if a.Available {
			return a, true
		}
	}
	return agents[0], true
}

func (m *Manager) resolvedLocale(ctx context.Context) i18n.Locale {
	if m.store == nil {
		return i18n.HostLocale()
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return m.store.GetResolvedLocale(ctx)
}

func dailyTopicTitleForLocale(a store.Agent, loc i18n.Locale) string {
	name := strings.TrimSpace(a.DisplayName)
	if name == "" {
		name = strings.TrimSpace(a.Name)
	}
	if name == "" {
		name = i18n.Pick(loc, "主猫", "Main Cat")
	}
	return name + i18n.Pick(loc, " · 日常", " · Daily")
}

// EnsureReady ensures MainAgentID is valid and the dedicated daily companion topic exists in store.
func (m *Manager) EnsureReady(ctx context.Context) (Snapshot, error) {
	var agents []store.Agent
	if m.store != nil {
		var err error
		agents, err = m.store.ListResolvedAgents(ctx)
		if err != nil {
			return Snapshot{}, err
		}
	}
	loc := m.resolvedLocale(ctx)

	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Snapshot{}, err
	}
	oldMain := m.cfg.MainAgentID
	var mainAgent store.Agent
	foundMain := false
	for _, a := range agents {
		if a.ID == m.cfg.MainAgentID {
			mainAgent = a
			foundMain = true
			break
		}
	}
	changed := false
	if !foundMain && len(agents) > 0 {
		if picked, ok := pickDefaultMainAgent(agents); ok {
			mainAgent = picked
			foundMain = true
			m.cfg.MainAgentID = picked.ID
			changed = true
			// Populate main-only preset visibility if initialized before agent list existed.
			for i := range m.memories {
				if len(m.memories[i].VisibleAgents) == 0 && oldMain == "" {
					m.memories[i].VisibleAgents = []string{picked.ID}
				} else if oldMain != "" && len(m.memories[i].VisibleAgents) == 1 && m.memories[i].VisibleAgents[0] == oldMain {
					m.memories[i].VisibleAgents = []string{picked.ID}
				}
			}
		}
	}
	topicID := m.cfg.TopicID
	m.mu.Unlock()

	if m.store != nil {
		var topic store.Topic
		var tErr error
		if topicID != "" {
			topic, tErr = m.store.GetTopic(ctx, topicID)
		}
		if topicID == "" || tErr != nil {
			if existing, eErr := m.store.GetTopicByExternalKey(ctx, store.CompanionTopicExternalKey); eErr == nil && existing.ID != "" {
				topic = existing
				tErr = nil
			}
		}
		if tErr != nil || topic.ID == "" {
			title := i18n.Pick(loc, "主猫 · 日常", "Main Cat · Daily")
			leadID := ""
			var pref []string
			if foundMain {
				title = dailyTopicTitleForLocale(mainAgent, loc)
				leadID = mainAgent.ID
				pref = []string{mainAgent.ID}
			}
			created, cErr := m.store.CreateTopic(ctx, store.Topic{
				Title:             title,
				TitleSource:       "user",
				Status:            store.TopicIdle,
				Pinned:            true,
				LeadAgentID:       leadID,
				PreferredAgentIDs: pref,
				ExternalKey:       store.CompanionTopicExternalKey,
			}, nil)
			if cErr != nil {
				return Snapshot{}, cErr
			}
			topic = created
			changed = true
		} else if foundMain {
			// Keep lead binding and unarchived state synced, but NEVER overwrite existing daily topic title
			// on routine EnsureReady calls (e.g. after switching UI style or locale).
			needUpdate := topic.LeadAgentID != mainAgent.ID || topic.ArchivedAt != nil
			if needUpdate {
				topic.LeadAgentID = mainAgent.ID
				topic.PreferredAgentIDs = []string{mainAgent.ID}
				topic.ArchivedAt = nil
				if updated, uErr := m.store.UpdateTopic(ctx, topic); uErr == nil {
					topic = updated
				}
			}
		}

		m.mu.Lock()
		if m.cfg.TopicID != topic.ID {
			m.cfg.TopicID = topic.ID
			changed = true
		}
		if changed {
			_ = m.saveAllLocked()
		}
		m.mu.Unlock()
	} else if changed {
		m.mu.Lock()
		_ = m.saveAllLocked()
		m.mu.Unlock()
	}

	return m.Snapshot(ctx)
}

// CompanionTopicID returns the current companion daily topic ID if initialized.
func (m *Manager) CompanionTopicID() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	_ = m.loadLocked()
	return m.cfg.TopicID
}

// Snapshot returns the full UI view of companion config, memories, and open loops.
func (m *Manager) Snapshot(ctx context.Context) (Snapshot, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadLocked(); err != nil {
		return Snapshot{}, err
	}
	loc := m.resolvedLocale(ctx)
	cfg := m.cfg
	cfg.RecentlyUpdatedIDs = append([]string{}, m.cfg.RecentlyUpdatedIDs...)
	mems := make([]Memory, len(m.memories))
	for i, item := range m.memories {
		item.VisibleAgents = append([]string{}, item.VisibleAgents...)
		item.Sources = append([]string{}, item.Sources...)
		item.Title, item.Prompt = LocalizedMemoryDisplay(item, loc)
		mems[i] = item
	}
	sort.SliceStable(mems, func(i, j int) bool {
		return mems[i].SortOrder < mems[j].SortOrder
	})
	loops := make([]OpenLoop, len(m.loops))
	copy(loops, m.loops)
	return Snapshot{
		Config:     cfg,
		Organizing: m.organizing,
		Memories:   mems,
		Loops:      loops,
	}, nil
}

// UpdateConfig updates main cat, auto-organize toggle, interval, and proactive caps.
func (m *Manager) UpdateConfig(ctx context.Context, in UpdateConfigInput) (Snapshot, error) {
	if _, err := m.EnsureReady(ctx); err != nil {
		return Snapshot{}, err
	}
	var newMainAgent store.Agent
	mainChanged := false
	oldMainID := ""
	topicID := ""

	if in.MainAgentID != nil {
		targetID := strings.TrimSpace(*in.MainAgentID)
		if targetID == "" {
			return Snapshot{}, errors.New("mainAgentId cannot be empty")
		}
		if m.store != nil {
			a, err := m.store.GetResolvedAgent(ctx, targetID)
			if err != nil {
				return Snapshot{}, fmt.Errorf("agent %q not found: %w", targetID, err)
			}
			newMainAgent = a
		} else {
			newMainAgent = store.Agent{ID: targetID, DisplayName: targetID}
		}
	}

	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Snapshot{}, err
	}
	if in.MainAgentID != nil && m.cfg.MainAgentID != newMainAgent.ID {
		oldMainID = m.cfg.MainAgentID
		m.cfg.MainAgentID = newMainAgent.ID
		mainChanged = true
		for i := range m.memories {
			if len(m.memories[i].VisibleAgents) == 1 && m.memories[i].VisibleAgents[0] == oldMainID {
				m.memories[i].VisibleAgents = []string{newMainAgent.ID}
			}
		}
	}
	if in.AutoOrganize != nil {
		m.cfg.AutoOrganize = *in.AutoOrganize
	}
	if in.IntervalHours != nil {
		v := *in.IntervalHours
		if v < 1 {
			v = 1
		}
		if v > 168 {
			v = 168
		}
		m.cfg.IntervalHours = v
	}
	if in.MaxProactivePerDay != nil {
		v := *in.MaxProactivePerDay
		if v < 0 {
			v = 0
		}
		if v > 20 {
			v = 20
		}
		m.cfg.MaxProactivePerDay = v
	}
	if in.ProactiveCooldownHours != nil {
		v := *in.ProactiveCooldownHours
		if v < 0 {
			v = 0
		}
		if v > 48 {
			v = 48
		}
		m.cfg.ProactiveCooldownHours = v
	}
	topicID = m.cfg.TopicID
	err := m.saveAllLocked()
	m.mu.Unlock()
	if err != nil {
		return Snapshot{}, err
	}

	if mainChanged && m.store != nil && topicID != "" {
		if tp, gErr := m.store.GetTopic(ctx, topicID); gErr == nil {
			tp.LeadAgentID = newMainAgent.ID
			tp.PreferredAgentIDs = []string{newMainAgent.ID}
			tp.Title = dailyTopicTitleForLocale(newMainAgent, m.resolvedLocale(ctx))
			tp.TitleSource = "user"
			if updated, uErr := m.store.UpdateTopic(ctx, tp); uErr == nil && m.engine != nil {
				m.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "topic_updated", Data: updated})
				m.engine.Broker().Publish(updated.ID, engine.SSEEvent{Type: "topic_updated", Data: updated})
			}
		}
	}

	m.publishUpdated(ctx)
	return m.Snapshot(ctx)
}

// CreateMemory appends a new custom living memory definition.
func (m *Manager) CreateMemory(ctx context.Context, in CreateMemoryInput) (Memory, error) {
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return Memory{}, errors.New("记忆名称不能为空")
	}
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Memory{}, err
	}
	maxOrder := 0
	for _, existing := range m.memories {
		if existing.SortOrder > maxOrder {
			maxOrder = existing.SortOrder
		}
	}
	autoUpd := true
	if in.AutoUpdate != nil {
		autoUpd = *in.AutoUpdate
	}
	syncCLI := false
	if in.SyncCLI != nil {
		syncCLI = *in.SyncCLI
	}
	vis := dedupeStrings(in.VisibleAgents)
	if vis == nil {
		vis = []string{}
	}
	prompt := strings.TrimSpace(in.Prompt)
	if prompt == "" {
		prompt = "从平时聊天中自然提炼关键规律，无依据时保持留空。"
	}
	nowStr := m.nowFn().UTC().Format(time.RFC3339)
	mem := Memory{
		ID:            shortID("mem_"),
		Title:         title,
		Prompt:        prompt,
		MaxChars:      in.MaxChars,
		VisibleAgents: vis,
		AutoUpdate:    autoUpd,
		SyncCLI:       syncCLI,
		Content:       truncateRunes(strings.TrimSpace(in.Content), clampMaxChars(in.MaxChars)),
		Sources:       []string{},
		UpdatedAt:     nowStr,
		SortOrder:     maxOrder + 1,
	}
	normalizeMemory(&mem, maxOrder+1)
	m.memories = append(m.memories, mem)
	err := m.saveMemoriesLocked()
	m.mu.Unlock()
	if err != nil {
		return Memory{}, err
	}
	if mem.SyncCLI {
		m.syncMemoryToLibrary(ctx, mem)
	}
	m.publishUpdated(ctx)
	return mem, nil
}

// UpdateMemory updates a living memory item (from UI or agent CLI).
func (m *Manager) UpdateMemory(ctx context.Context, id string, in UpdateMemoryInput) (Memory, error) {
	id = strings.TrimSpace(id)
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return Memory{}, err
	}
	idx := -1
	for i := range m.memories {
		if m.memories[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		m.mu.Unlock()
		return Memory{}, ErrMemoryNotFound
	}
	cur := m.memories[idx]
	if in.ByAgent && !cur.AutoUpdate {
		m.mu.Unlock()
		return Memory{}, ErrMemoryLocked
	}
	prevSync := cur.SyncCLI
	if in.Title != nil {
		if t := strings.TrimSpace(*in.Title); t != "" {
			cur.Title = t
		}
	}
	if in.Prompt != nil {
		cur.Prompt = strings.TrimSpace(*in.Prompt)
	}
	if in.MaxChars != nil {
		cur.MaxChars = clampMaxChars(*in.MaxChars)
	}
	if in.VisibleAgents != nil {
		cur.VisibleAgents = dedupeStrings(*in.VisibleAgents)
	}
	if in.AutoUpdate != nil {
		cur.AutoUpdate = *in.AutoUpdate
	}
	if in.SyncCLI != nil {
		cur.SyncCLI = *in.SyncCLI
	}
	contentChanged := false
	if in.Content != nil {
		trimmed := strings.TrimSpace(*in.Content)
		trimmed = truncateRunes(trimmed, clampMaxChars(cur.MaxChars))
		if trimmed != cur.Content {
			contentChanged = true
		}
		cur.Content = trimmed
		cur.UpdatedAt = m.nowFn().UTC().Format(time.RFC3339)
	}
	if in.Sources != nil {
		cur.Sources = dedupeStrings(*in.Sources)
	}
	normalizeMemory(&cur, idx+1)
	m.memories[idx] = cur
	if in.ByAgent && contentChanged && m.organizing {
		if m.runUpdatedID == nil {
			m.runUpdatedID = map[string]bool{}
		}
		m.runUpdatedID[cur.ID] = true
	}
	err := m.saveMemoriesLocked()
	m.mu.Unlock()
	if err != nil {
		return Memory{}, err
	}
	if cur.SyncCLI {
		m.syncMemoryToLibrary(ctx, cur)
	} else if prevSync {
		m.removeMemoryFromLibrary(cur.ID)
	}
	m.publishUpdated(ctx)
	return cur, nil
}

// DeleteMemory deletes a living memory item and removes any synced Library block.
func (m *Manager) DeleteMemory(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return err
	}
	idx := -1
	var removed Memory
	for i := range m.memories {
		if m.memories[i].ID == id {
			idx = i
			removed = m.memories[i]
			break
		}
	}
	if idx < 0 {
		m.mu.Unlock()
		return ErrMemoryNotFound
	}
	m.memories = slices.Delete(m.memories, idx, idx+1)
	err := m.saveMemoriesLocked()
	m.mu.Unlock()
	if err != nil {
		return err
	}
	if removed.SyncCLI {
		m.removeMemoryFromLibrary(removed.ID)
	}
	m.publishUpdated(ctx)
	return nil
}

func (m *Manager) syncMemoryToLibrary(ctx context.Context, mem Memory) {
	m.mu.Lock()
	lib := m.library
	m.mu.Unlock()
	if lib == nil {
		return
	}
	setID := managedLibraryPrefix + mem.ID
	if strings.TrimSpace(mem.Content) == "" {
		_, _ = lib.RemoveManagedInstructionSet(setID)
		return
	}
	var adapters []string
	if !slices.Contains(mem.VisibleAgents, AllAgentsToken) && m.store != nil {
		if agents, err := m.store.ListAgents(ctx); err == nil {
			byID := map[string]string{}
			for _, a := range agents {
				byID[a.ID] = a.Adapter
			}
			for _, aid := range mem.VisibleAgents {
				if ad := strings.TrimSpace(byID[aid]); ad != "" {
					adapters = append(adapters, ad)
				}
			}
		}
	}
	body := fmt.Sprintf("## %s\n\n%s\n", mem.Title, strings.TrimSpace(mem.Content))
	_, _ = lib.UpsertManagedInstructionSet(setID, "主猫记忆 · "+mem.Title, body, adapters, true)
}

func (m *Manager) removeMemoryFromLibrary(memID string) {
	m.mu.Lock()
	lib := m.library
	m.mu.Unlock()
	if lib == nil {
		return
	}
	_, _ = lib.RemoveManagedInstructionSet(managedLibraryPrefix + memID)
}

// CreateLoop adds a new open loop ("挂念").
// Scheduling time is strictly driven by structured DueAt (RFC3339 or relative offset like "2h", "3d", "1w"),
// never guessed from natural-language WhenLabel strings.
func (m *Manager) CreateLoop(ctx context.Context, in CreateLoopInput) (OpenLoop, error) {
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return OpenLoop{}, errors.New("挂念标题不能为空")
	}
	now := m.nowFn()
	whenLabel := strings.TrimSpace(in.WhenLabel)
	rawDue := strings.TrimSpace(in.DueAt)
	var dueTime time.Time
	if rawDue != "" {
		parsed, err := ParseDueAt(now, rawDue)
		if err != nil {
			return OpenLoop{}, err
		}
		dueTime = parsed
	} else {
		dueTime = now.Add(24 * time.Hour)
	}
	dueAt := dueTime.UTC().Format(time.RFC3339)
	nowStr := now.UTC().Format(time.RFC3339)
	srcTopicID := strings.TrimSpace(in.SourceTopicID)
	srcTopicTitle := strings.TrimSpace(in.SourceTopicTitle)
	if srcTopicID != "" && srcTopicTitle == "" && m.store != nil {
		if tp, err := m.store.GetTopic(ctx, srcTopicID); err == nil {
			srcTopicTitle = strings.TrimSpace(tp.Title)
		}
	}
	lp := OpenLoop{
		ID:               shortID("loop_"),
		Title:            title,
		Desc:             strings.TrimSpace(in.Desc),
		WhenLabel:        whenLabel,
		DueAt:            dueAt,
		Status:           "pending",
		SourceMemoryID:   strings.TrimSpace(in.SourceMemoryID),
		SourceTopicID:    srcTopicID,
		SourceTopicTitle: srcTopicTitle,
		CreatedAt:        nowStr,
		UpdatedAt:        nowStr,
	}
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return OpenLoop{}, err
	}
	m.loops = append([]OpenLoop{lp}, m.loops...)
	if m.organizing {
		m.runLoopsAdded++
	}
	err := m.saveLoopsLocked()
	m.mu.Unlock()
	if err != nil {
		return OpenLoop{}, err
	}
	m.publishUpdated(ctx)
	return lp, nil
}

// UpdateLoop modifies an open loop (mark done/pending, snooze, edit).
func (m *Manager) UpdateLoop(ctx context.Context, id string, in UpdateLoopInput) (OpenLoop, error) {
	id = strings.TrimSpace(id)
	var resolvedTopicTitle string
	var hasResolvedTopicTitle bool
	if in.SourceTopicID != nil {
		tid := strings.TrimSpace(*in.SourceTopicID)
		if tid != "" && (in.SourceTopicTitle == nil || strings.TrimSpace(*in.SourceTopicTitle) == "") && m.store != nil {
			if tp, err := m.store.GetTopic(ctx, tid); err == nil {
				resolvedTopicTitle = strings.TrimSpace(tp.Title)
				hasResolvedTopicTitle = true
			}
		}
	}
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return OpenLoop{}, err
	}
	idx := -1
	for i := range m.loops {
		if m.loops[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		m.mu.Unlock()
		return OpenLoop{}, ErrLoopNotFound
	}
	lp := m.loops[idx]
	prevStatus := lp.Status
	now := m.nowFn()
	if in.Title != nil {
		if t := strings.TrimSpace(*in.Title); t != "" {
			lp.Title = t
		}
	}
	if in.Desc != nil {
		lp.Desc = strings.TrimSpace(*in.Desc)
	}
	if in.WhenLabel != nil {
		lp.WhenLabel = strings.TrimSpace(*in.WhenLabel)
	}
	if in.DueAt != nil {
		rawDue := strings.TrimSpace(*in.DueAt)
		parsed, err := ParseDueAt(now, rawDue)
		if err != nil {
			m.mu.Unlock()
			return OpenLoop{}, err
		}
		lp.DueAt = parsed.UTC().Format(time.RFC3339)
	}
	if in.SourceTopicID != nil {
		tid := strings.TrimSpace(*in.SourceTopicID)
		lp.SourceTopicID = tid
		if tid == "" {
			lp.SourceTopicTitle = ""
		} else if in.SourceTopicTitle != nil {
			lp.SourceTopicTitle = strings.TrimSpace(*in.SourceTopicTitle)
		} else if hasResolvedTopicTitle {
			lp.SourceTopicTitle = resolvedTopicTitle
		} else {
			lp.SourceTopicTitle = ""
		}
	} else if in.SourceTopicTitle != nil {
		lp.SourceTopicTitle = strings.TrimSpace(*in.SourceTopicTitle)
	}
	if in.Status != nil {
		st := strings.TrimSpace(*in.Status)
		if st == "done" {
			lp.Status = "done"
		} else {
			lp.Status = "pending"
		}
	}
	lp.UpdatedAt = now.UTC().Format(time.RFC3339)
	m.loops[idx] = lp
	if m.organizing {
		if lp.Status == "done" && prevStatus != "done" {
			if m.runLoopsClosed == nil {
				m.runLoopsClosed = map[string]bool{}
			}
			m.runLoopsClosed[lp.ID] = true
			delete(m.runLoopsUpdated, lp.ID)
		} else if !m.runLoopsClosed[lp.ID] {
			if m.runLoopsUpdated == nil {
				m.runLoopsUpdated = map[string]bool{}
			}
			m.runLoopsUpdated[lp.ID] = true
		}
	}
	err := m.saveLoopsLocked()
	m.mu.Unlock()
	if err != nil {
		return OpenLoop{}, err
	}
	m.publishUpdated(ctx)
	return lp, nil
}

// DeleteLoop removes an open loop.
func (m *Manager) DeleteLoop(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return err
	}
	idx := -1
	for i := range m.loops {
		if m.loops[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		m.mu.Unlock()
		return ErrLoopNotFound
	}
	m.loops = slices.Delete(m.loops, idx, idx+1)
	err := m.saveLoopsLocked()
	m.mu.Unlock()
	if err != nil {
		return err
	}
	m.publishUpdated(ctx)
	return nil
}

// MemoryVisibleTo reports whether agentID is allowed to read mem.
func MemoryVisibleTo(mem Memory, agentID string) bool {
	if slices.Contains(mem.VisibleAgents, AllAgentsToken) {
		return true
	}
	return agentID != "" && slices.Contains(mem.VisibleAgents, agentID)
}

// BuildPromptContext returns the injected living memory section for a given agent and topic.
// In normal project topics, only non-empty memories visible to agentID are included.
// In the main-cat daily topic, pending open loops and companion CLI hints are also included.
func (m *Manager) BuildPromptContext(agentID, topicID string) string {
	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return ""
	}
	cfg := m.cfg
	mems := append([]Memory{}, m.memories...)
	loops := append([]OpenLoop{}, m.loops...)
	m.mu.Unlock()

	sort.SliceStable(mems, func(i, j int) bool {
		return mems[i].SortOrder < mems[j].SortOrder
	})
	isDaily := topicID != "" && cfg.TopicID != "" && topicID == cfg.TopicID
	isMain := agentID != "" && agentID == cfg.MainAgentID

	var visible []Memory
	for _, mem := range mems {
		if strings.TrimSpace(mem.Content) == "" {
			continue
		}
		if (isDaily && isMain) || MemoryVisibleTo(mem, agentID) {
			visible = append(visible, mem)
		}
	}

	loc := m.resolvedLocale(context.Background())
	en := i18n.IsEnglish(loc)

	var b strings.Builder
	if len(visible) > 0 {
		if en {
			b.WriteString("# About the User (Living Memory)\n")
			b.WriteString("Maintained continuously by the Main Cat from cross-topic conversations and user edits. Use naturally without reciting mechanically:\n")
		} else {
			b.WriteString("# 关于用户（活记忆）\n")
			b.WriteString("以下内容由日常主猫从跨话题对话中持续提炼并经用户可控维护，供你理解用户目标、风格与边界（请自然运用，不要机械复述）：\n")
		}
		for _, mem := range visible {
			title, _ := LocalizedMemoryDisplay(mem, loc)
			if en {
				fmt.Fprintf(&b, "- **%s**: %s\n", title, strings.TrimSpace(mem.Content))
			} else {
				fmt.Fprintf(&b, "- **%s**：%s\n", title, strings.TrimSpace(mem.Content))
			}
		}
	}

	if isDaily && isMain {
		if b.Len() > 0 {
			b.WriteString("\n")
		}
		if en {
			b.WriteString("# Main Cat Daily Companion & Follow-ups\n")
			b.WriteString("- **Daily topic role**: This is your persistent daily conversation with the user (unbound to any code repo) for casual chat, follow-ups, quick Q&A, light organization, and task triage. Speak naturally like a thoughtful friend—no stiff corporate memos.\n")
			b.WriteString("- **Spawn a project topic for concrete repo work**: When the user asks for code edits, bug/issue fixes, multi-step engineering, research experiments, or heavy deliverables in a repo, **do not pile coding, test runs, or long debugging into this daily chat**—proactively spawn a dedicated topic under the target project and briefly tell the user the new topic title and where it lives. Keep only casual chat, short Q&A, or cross-project notes here.\n")
			b.WriteString("  - Spawn a project topic: `\"$CLOWDER_BIN\" topic spawn \"Short Title\" --project <name-or-path> [--to <agentId>] --prompt \"Clear full task background and requirements\"` (topics spawned from daily chat stay clean and do not tag the daily chat)\n")
			b.WriteString("  - List registered projects: `\"$CLOWDER_BIN\" project list`\n")
			if m.store != nil {
				if projects, pErr := m.store.ListProjects(context.Background()); pErr == nil && len(projects) > 0 {
					const maxListedProjects = 20
					b.WriteString("- Registered local projects (pass directly to `--project`):\n")
					limit := len(projects)
					if limit > maxListedProjects {
						limit = maxListedProjects
					}
					for _, p := range projects[:limit] {
						fmt.Fprintf(&b, "  - `%s` (`%s`)\n", p.Name, p.Path)
					}
					if len(projects) > maxListedProjects {
						fmt.Fprintf(&b, "  - ... %d projects total; run `\"$CLOWDER_BIN\" project list` for all\n", len(projects))
					}
				}
			}
			var pending []OpenLoop
			for _, lp := range loops {
				if lp.Status != "done" {
					pending = append(pending, lp)
				}
			}
			if len(pending) > 0 {
				b.WriteString("- Pending follow-ups:\n")
				for _, lp := range pending {
					dueTag := formatLoopDueForPrompt(lp)
					topicTag := ""
					if lp.SourceTopicID != "" {
						if lp.SourceTopicTitle != "" {
							topicTag = fmt.Sprintf(" (source topic: %q / topic:%s)", lp.SourceTopicTitle, lp.SourceTopicID)
						} else {
							topicTag = fmt.Sprintf(" (topic:%s)", lp.SourceTopicID)
						}
					}
					if lp.Desc != "" {
						fmt.Fprintf(&b, "  - `%s` [%s] %s%s: %s\n", lp.ID, dueTag, lp.Title, topicTag, lp.Desc)
					} else {
						fmt.Fprintf(&b, "  - `%s` [%s] %s%s\n", lp.ID, dueTag, lp.Title, topicTag)
					}
				}
			}
			b.WriteString("- When you notice a worthwhile new cue, user correction, or something to follow up on later, maintain it via local CLI:\n")
			b.WriteString("  - List all memory slots: `\"$CLOWDER_BIN\" companion list`\n")
			b.WriteString("  - Update a memory slot (stay within char limit; never fabricate): `\"$CLOWDER_BIN\" companion memory set <id> --content \"...\" [--sources \"Topic1,Topic2\"]`\n")
			b.WriteString("  - View/update member profiles (unlocked & evidence-backed only): `\"$CLOWDER_BIN\" agent profile list` / `\"$CLOWDER_BIN\" agent profile set <id> [--summary \"...\"] [--strengths \"...\"] [--cautions \"...\"] [--personality \"...\"] [--moments \"...\"] [--sources \"Topic1\"]`\n")
			b.WriteString("  - Add/update/complete a follow-up (always pass structured `--due` RFC3339 or relative offset `2h`/`1d`/`3d`): `\"$CLOWDER_BIN\" companion loop add \"Title\" --due \"<RFC3339|24h|3d>\" [--desc \"Details\"] [--topic <topicId>]` / `\"$CLOWDER_BIN\" companion loop update <id> [--title \"...\"] [--desc \"...\"] [--due \"...\"] [--topic <topicId>]` / `\"$CLOWDER_BIN\" companion loop done <id>`\n")
		} else {
			b.WriteString("# 主猫日常陪伴与挂念管理\n")
			b.WriteString("- **日常话题定位**：当前话题是你与用户的常驻「日常对话」（不绑定代码仓库），定位为**自然聊天、提醒挂念、快速答疑、轻量信息整理与任务分诊入口**。像真正懂用户的老友一样自然聊天，不端着、不写官话长文。\n")
			b.WriteString("- **具体项目任务主动开对应项目新会话**：一旦用户提出涉及具体代码仓库改动、修 Bug / Issue、多步研发、科研实验或重型交付的任务，**不要把改代码、跑测试、长程排障堆在日常对话里**——默认主动在目标项目下开一个独立新会话去执行，再在日常对话里简短告知用户新会话已开好（标清标题与去向即可）；只有纯聊天、几句能答完的轻量问答或跨项目信息整理才留在日常里直接处理。\n")
			b.WriteString("  - 跨项目开新会话并派活：`\"$CLOWDER_BIN\" topic spawn \"简短标题\" --project <项目名或路径> [--to <成员ID>] --prompt \"清晰完整的任务背景与要求\"`（从日常开出的项目会话会自动保持干净，不给日常对话打标签）\n")
			b.WriteString("  - 查看本机全部已注册项目：`\"$CLOWDER_BIN\" project list`\n")
			if m.store != nil {
				if projects, pErr := m.store.ListProjects(context.Background()); pErr == nil && len(projects) > 0 {
					const maxListedProjects = 20
					b.WriteString("- 当前本机已注册项目（分诊时可直接填 `--project`）：\n")
					limit := len(projects)
					if limit > maxListedProjects {
						limit = maxListedProjects
					}
					for _, p := range projects[:limit] {
						fmt.Fprintf(&b, "  - `%s`（`%s`）\n", p.Name, p.Path)
					}
					if len(projects) > maxListedProjects {
						fmt.Fprintf(&b, "  - ……共 %d 个项目，完整清单运行 `\"$CLOWDER_BIN\" project list`\n", len(projects))
					}
				}
			}
			var pending []OpenLoop
			for _, lp := range loops {
				if lp.Status != "done" {
					pending = append(pending, lp)
				}
			}
			if len(pending) > 0 {
				b.WriteString("- 当前待跟进挂念：\n")
				for _, lp := range pending {
					dueTag := formatLoopDueForPrompt(lp)
					topicTag := ""
					if lp.SourceTopicID != "" {
						if lp.SourceTopicTitle != "" {
							topicTag = fmt.Sprintf("（来源话题：「%s」/ topic:%s）", lp.SourceTopicTitle, lp.SourceTopicID)
						} else {
							topicTag = fmt.Sprintf("（topic:%s）", lp.SourceTopicID)
						}
					}
					if lp.Desc != "" {
						fmt.Fprintf(&b, "  - `%s` [%s] %s%s：%s\n", lp.ID, dueTag, lp.Title, topicTag, lp.Desc)
					} else {
						fmt.Fprintf(&b, "  - `%s` [%s] %s%s\n", lp.ID, dueTag, lp.Title, topicTag)
					}
				}
			}
			b.WriteString("- 聊天中若捕获到值得记住的新线索、用户的纠偏或需要改日回访的挂念，可直接调用本机 CLI 顺手维护：\n")
			b.WriteString("  - 查看全部记忆项：`\"$CLOWDER_BIN\" companion list`\n")
			b.WriteString("  - 更新某条记忆（遵守字数上限，无依据勿编造）：`\"$CLOWDER_BIN\" companion memory set <id> --content \"...\" [--sources \"话题1,话题2\"]`\n")
			b.WriteString("  - 查看/更新猫猫画像（仅限未锁定且有实证的成员）：`\"$CLOWDER_BIN\" agent profile list` / `\"$CLOWDER_BIN\" agent profile set <id> [--summary \"...\"] [--strengths \"...\"] [--cautions \"...\"] [--personality \"...\"] [--moments \"...\"] [--sources \"话题1\"]`\n")
			b.WriteString("  - 新增/更新/闭环挂念（一律传结构化 `--due` RFC3339 时间戳或相对偏移 `2h`/`1d`/`3d`）：`\"$CLOWDER_BIN\" companion loop add \"标题\" --due \"<RFC3339|24h|3d>\" [--desc \"说明\"] [--topic <话题ID>]` / `\"$CLOWDER_BIN\" companion loop update <id> [--title \"...\"] [--desc \"...\"] [--due \"...\"] [--topic <话题ID>]` / `\"$CLOWDER_BIN\" companion loop done <id>`\n")
		}
	}

	return strings.TrimSpace(b.String())
}

// PostProactiveMessage delivers a proactive short message from the main cat into the daily companion topic,
// enforcing daily cap and cooldown gates.
func (m *Manager) PostProactiveMessage(ctx context.Context, content, cue string) (SayResult, error) {
	content = strings.TrimSpace(content)
	if content == "" {
		return SayResult{}, errors.New("主动消息内容不能为空")
	}
	if _, err := m.EnsureReady(ctx); err != nil {
		return SayResult{}, err
	}

	now := m.nowFn()
	today := now.In(time.Local).Format("2006-01-02")

	m.mu.Lock()
	if err := m.loadLocked(); err != nil {
		m.mu.Unlock()
		return SayResult{}, err
	}
	if m.cfg.ProactiveDay != today {
		m.cfg.ProactiveDay = today
		m.cfg.ProactiveSentToday = 0
	}
	if m.cfg.MaxProactivePerDay > 0 && m.cfg.ProactiveSentToday >= m.cfg.MaxProactivePerDay {
		reason := fmt.Sprintf("今日主动开口已达上限（%d/%d）", m.cfg.ProactiveSentToday, m.cfg.MaxProactivePerDay)
		m.mu.Unlock()
		return SayResult{Sent: false, Gated: true, GateReason: reason}, nil
	}
	if m.cfg.ProactiveCooldownHours > 0 && m.cfg.LastProactiveAt != "" {
		if prev, err := time.Parse(time.RFC3339, m.cfg.LastProactiveAt); err == nil {
			cooldown := time.Duration(m.cfg.ProactiveCooldownHours) * time.Hour
			if now.Sub(prev) < cooldown {
				rem := cooldown - now.Sub(prev)
				reason := fmt.Sprintf("距上次主动开口冷却中（剩余约 %d 分钟）", int(rem.Minutes())+1)
				m.mu.Unlock()
				return SayResult{Sent: false, Gated: true, GateReason: reason}, nil
			}
		}
	}
	topicID := m.cfg.TopicID
	mainID := m.cfg.MainAgentID
	m.mu.Unlock()

	if m.store == nil || topicID == "" {
		return SayResult{}, errors.New("companion topic is not ready")
	}
	senderName := mainID
	if a, err := m.store.GetAgent(ctx, mainID); err == nil && a.DisplayName != "" {
		senderName = a.DisplayName
	}
	routingNote := "proactive"
	if c := strings.TrimSpace(cue); c != "" {
		routingNote = "proactive:" + c
	}
	msg, err := m.store.CreateMessage(ctx, store.Message{
		TopicID:     topicID,
		SenderType:  store.SenderAgent,
		SenderName:  senderName,
		AgentID:     mainID,
		Content:     content,
		RoutingNote: routingNote,
		Status:      store.StatusComplete,
		Channel:     store.ChannelPublic,
	})
	if err != nil {
		return SayResult{}, err
	}
	tp, _ := m.store.TouchTopicActivity(ctx, topicID)

	m.mu.Lock()
	m.cfg.ProactiveDay = today
	m.cfg.ProactiveSentToday++
	m.cfg.LastProactiveAt = now.UTC().Format(time.RFC3339)
	if m.organizing {
		m.runSentSay = true
	}
	_ = m.saveConfigLocked()
	m.mu.Unlock()

	if m.engine != nil {
		m.engine.Broker().Publish(topicID, engine.SSEEvent{Type: "message_created", Data: msg})
		if tp.ID != "" {
			m.engine.Broker().Publish(topicID, engine.SSEEvent{Type: "topic_updated", Data: tp})
			m.engine.Broker().Publish(engine.GlobalTopicKey, engine.SSEEvent{Type: "topic_updated", Data: tp})
		}
	}
	m.publishUpdated(ctx)

	return SayResult{
		Sent:      true,
		TopicID:   topicID,
		MessageID: msg.ID,
	}, nil
}

func clampMaxChars(v int) int {
	if v < MinMaxChars {
		return DefaultMaxChars
	}
	if v > MaxMaxChars {
		return MaxMaxChars
	}
	return v
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	var b strings.Builder
	count := 0
	for _, r := range s {
		if count >= maxRunes {
			break
		}
		b.WriteRune(r)
		count++
	}
	return strings.TrimSpace(b.String())
}

func formatLoopDueForPrompt(lp OpenLoop) string {
	dueStr := ""
	if strings.TrimSpace(lp.DueAt) != "" {
		if t, err := time.Parse(time.RFC3339, lp.DueAt); err == nil {
			dueStr = t.In(time.Local).Format("2006-01-02 15:04")
		} else {
			dueStr = strings.TrimSpace(lp.DueAt)
		}
	}
	label := strings.TrimSpace(lp.WhenLabel)
	switch {
	case dueStr != "" && label != "":
		return dueStr + " · " + label
	case dueStr != "":
		return dueStr
	default:
		return label
	}
}

var reRelativeDueOffset = regexp.MustCompile(`^\+?(\d+)([mhdw])$`)

// ParseDueAt strictly parses a structured follow-up due time:
// either RFC3339 / RFC3339Nano timestamp, or a machine-readable relative offset
// such as "30m", "2h", "1d", "3d", "2w". Returns an error for any invalid input
// instead of silently falling back or guessing natural language.
func ParseDueAt(now time.Time, raw string) (time.Time, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, errors.New("dueAt cannot be empty")
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t, nil
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t, nil
	}
	if m := reRelativeDueOffset.FindStringSubmatch(strings.ToLower(s)); len(m) == 3 {
		n, err := strconv.Atoi(m[1])
		if err != nil || n <= 0 || n > 3650 {
			return time.Time{}, fmt.Errorf("invalid relative dueAt %q", raw)
		}
		switch m[2] {
		case "m":
			return now.Add(time.Duration(n) * time.Minute), nil
		case "h":
			return now.Add(time.Duration(n) * time.Hour), nil
		case "d":
			return now.Add(time.Duration(n) * 24 * time.Hour), nil
		case "w":
			return now.Add(time.Duration(n) * 7 * 24 * time.Hour), nil
		}
	}
	return time.Time{}, fmt.Errorf("invalid dueAt %q: expected RFC3339 timestamp or relative offset (e.g. 2h, 1d, 3d, 1w)", raw)
}

func (m *Manager) SetRuntimeInfo(version string, startedAt time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.version = strings.TrimSpace(version)
	m.startedAt = startedAt.UTC().Truncate(time.Second)
}
