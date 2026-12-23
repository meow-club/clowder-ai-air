package friends

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func sanitizeGroupCats(cats []store.CatGroupCat) []store.CatGroupCat {
	if len(cats) == 0 {
		return []store.CatGroupCat{}
	}
	out := make([]store.CatGroupCat, 0, len(cats))
	for _, c := range cats {
		name := sanitizeDisplayLabel(c.Name, 48)
		if name == "" {
			continue
		}
		out = append(out, store.CatGroupCat{
			ID:      strings.TrimSpace(c.ID),
			Name:    name,
			Color:   sanitizeDisplayLabel(c.Color, 24),
			Avatar:  sanitizeFriendCatAvatar(c.Avatar),
			Adapter: sanitizeDisplayLabel(c.Adapter, 32),
			Model:   sanitizeDisplayLabel(c.Model, 64),
		})
	}
	return out
}

// BroadcastLocalProfile updates this host's member row across all joined groups and
// broadcasts a lightweight "profile" frame so peers immediately see name/avatar changes.
func (m *GroupManager) BroadcastLocalProfile(ctx context.Context) {
	groups, err := m.store.ListCatGroups(ctx)
	if err != nil || len(groups) == 0 {
		return
	}
	myID := m.myDeviceID()
	myName, myAvatar, _ := m.localProfile(ctx)
	for _, g := range groups {
		myCats := m.filterMyCats(ctx, g.MyCatIDs)
		if myID != "" {
			_ = m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
				GroupID:       g.ID,
				DeviceID:      myID,
				DisplayName:   myName,
				Avatar:        myAvatar,
				ReplaceAvatar: true,
				Cats:          myCats,
				ReplaceCats:   true,
				Online:        true,
			})
		}
		_, _ = m.sendWireMessage(ctx, g, WireMessage{
			Version:      1,
			Kind:         "profile",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			SenderCats:   myCats,
		})
	}
	m.notifyUpdated(ctx)
}

// SyncAll discovers offline invites via /relay/rooms/mine and pulls missed messages for every joined group.
func (m *GroupManager) SyncAll(ctx context.Context) error {
	m.syncMu.Lock()
	defer m.syncMu.Unlock()

	hub := m.defaultHubURL()
	if hub != "" {
		var mine struct {
			Rooms []relay.RoomSummary `json:"rooms"`
		}
		if err := m.doHubJSON(ctx, hub, http.MethodGet, "/relay/rooms/mine", nil, &mine); err == nil {
			for _, rm := range mine.Rooms {
				if strings.TrimSpace(rm.SealedInvite) != "" {
					_ = m.acceptSealedInvite(ctx, rm.SealedInvite)
				}
			}
		}
	}

	groups, err := m.store.ListCatGroups(ctx)
	if err != nil {
		return err
	}
	for _, g := range groups {
		_ = m.syncGroupLocked(ctx, g.ID)
	}
	m.reconcileRelayWatch(ctx)
	m.notifyUpdated(ctx)
	return nil
}

func (m *GroupManager) acceptSealedInvite(ctx context.Context, sealedB64 string) error {
	if m.relayMgr == nil || m.relayMgr.Identity() == nil {
		return errors.New("missing identity")
	}
	fromDeviceID, err := PeekInviteSender(sealedB64)
	if err != nil {
		return err
	}
	if !m.IsFriend(fromDeviceID) {
		return ErrUnauthorizedPeer
	}
	friendPubB64, ok := m.friendSignPub(fromDeviceID)
	if !ok {
		return ErrUnauthorizedPeer
	}
	expectedPub, err := relay.DecodeB64U(friendPubB64)
	if err != nil || len(expectedPub) != 65 || relay.KeyIDFromPublicBytes(expectedPub) != fromDeviceID {
		return ErrUnauthorizedPeer
	}
	openedFrom, plain, err := OpenInviteFromPeer(m.relayMgr.Identity(), sealedB64, expectedPub)
	if err != nil {
		return err
	}
	if openedFrom != fromDeviceID {
		return ErrUnauthorizedPeer
	}
	var inv InvitePayload
	if err := json.Unmarshal(plain, &inv); err != nil {
		return err
	}
	inv.RoomID = strings.TrimSpace(inv.RoomID)
	if !IsSafeGroupIdentifier(inv.RoomID) || strings.TrimSpace(inv.RoomKeyB64) == "" {
		return errors.New("invalid invite payload")
	}
	hubURL, err := m.validateHubURL(inv.HubURL)
	if err != nil {
		return err
	}
	existing, gerr := m.store.GetCatGroup(ctx, inv.RoomID)
	topicID := ""
	myCatIDs := []string{}
	wakePolicy := store.GroupWakeFriends
	if gerr == nil {
		topicID = existing.TopicID
		myCatIDs = existing.MyCatIDs
		wakePolicy = existing.WakePolicy
	} else {
		_, _, allCats := m.localProfile(ctx)
		if len(allCats) > 0 {
			myCatIDs = []string{allCats[0].ID}
		}
	}
	if topicID == "" {
		m.mu.RLock()
		ensureTopic := m.ensureTopicFn
		m.mu.RUnlock()
		if ensureTopic != nil {
			tp, err := ensureTopic(ctx, inv.RoomID, cleanGroupName(inv.Name))
			if err != nil {
				return err
			}
			topicID = tp.ID
		}
	}
	g, err := m.store.UpsertCatGroup(ctx, store.CatGroup{
		ID:         inv.RoomID,
		TopicID:    topicID,
		HubURL:     hubURL,
		Name:       cleanGroupName(inv.Name),
		RoomKeyB64: inv.RoomKeyB64,
		Epoch:      inv.Epoch,
		MyCatIDs:   myCatIDs,
		WakePolicy: wakePolicy,
	})
	if err != nil {
		return err
	}
	for _, hint := range inv.Members {
		_ = m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
			GroupID:     g.ID,
			DeviceID:    hint.DeviceID,
			SignPub:     hint.SignPub,
			DisplayName: hint.DisplayName,
			Avatar:      store.SanitizeUserAvatarLenient(hint.Avatar),
			Cats:        sanitizeGroupCats(hint.Cats),
		})
	}
	myName, myAvatar, _ := m.localProfile(ctx)
	myCats := m.filterMyCats(ctx, g.MyCatIDs)
	_ = m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
		GroupID:       g.ID,
		DeviceID:      m.myDeviceID(),
		SignPub:       relay.B64U(m.relayMgr.Identity().PublicBytes()),
		DisplayName:   myName,
		Avatar:        myAvatar,
		ReplaceAvatar: true,
		Cats:          myCats,
		ReplaceCats:   true,
		Online:        true,
	})
	_ = m.doHubJSON(ctx, g.HubURL, http.MethodPost, "/relay/rooms/"+url.PathEscape(g.ID)+"/invite/ack", map[string]any{}, nil)
	// Broadcast our display name, avatar & exposed cats into the group so existing members see them immediately.
	if gerr != nil {
		_, _ = m.sendWireMessage(ctx, g, WireMessage{
			Version:      1,
			Kind:         "profile",
			SenderName:   myName,
			SenderAvatar: myAvatar,
			SenderCats:   myCats,
		})
	}
	return nil
}

func (m *GroupManager) syncGroupLocked(ctx context.Context, groupID string) error {
	if !IsSafeGroupIdentifier(groupID) {
		return ErrInvalidGroupIdentifier
	}
	g, err := m.store.GetCatGroup(ctx, groupID)
	if err != nil {
		return err
	}
	if !IsSafeGroupIdentifier(g.ID) {
		return ErrInvalidGroupIdentifier
	}
	for {
		var resp struct {
			Messages []relay.RoomMessageRecord `json:"messages"`
			Members  []relay.RoomMemberRecord  `json:"members"`
		}
		reqPath := fmt.Sprintf("/relay/rooms/%s/messages?afterSeq=%d&limit=%d", url.PathEscape(g.ID), g.LastSyncedSeq, syncPageLimit)
		if err := m.doHubJSON(ctx, g.HubURL, http.MethodGet, reqPath, nil, &resp); err != nil {
			return err
		}
		if len(resp.Members) > 0 {
			m.reconcileRoster(ctx, g.ID, resp.Members)
		}
		if len(resp.Messages) == 0 {
			return nil
		}
		for _, rec := range resp.Messages {
			_ = m.processIncomingRecord(ctx, g, rec)
			if rec.Seq > g.LastSyncedSeq {
				g.LastSyncedSeq = rec.Seq
			}
		}
		if len(resp.Messages) < syncPageLimit {
			return nil
		}
	}
}

func (m *GroupManager) reconcileRoster(ctx context.Context, groupID string, members []relay.RoomMemberRecord) {
	myID := m.myDeviceID()
	roster := make([]store.CatGroupMember, 0, len(members))
	for _, rm := range members {
		t, _ := time.Parse(time.RFC3339, rm.JoinedAt)
		roster = append(roster, store.CatGroupMember{
			GroupID:  groupID,
			DeviceID: rm.DeviceID,
			SignPub:  rm.SignPub,
			Online:   rm.DeviceID == myID,
			JoinedAt: t,
		})
	}
	_ = m.store.ReplaceCatGroupMembers(ctx, groupID, roster)
}

func (m *GroupManager) processIncomingRecord(ctx context.Context, g store.CatGroup, rec relay.RoomMessageRecord) error {
	plain, err := OpenGroupPayload(g.RoomKeyB64, g.ID, rec.Epoch, rec.Ciphertext)
	if err != nil {
		return err
	}
	var wire WireMessage
	if err := json.Unmarshal(plain, &wire); err != nil {
		return err
	}
	// Update sender profile, avatar & exposed cats from every message.
	if rec.SenderDeviceID != "" && (wire.SenderName != "" || wire.SenderAvatar != "" || len(wire.SenderCats) > 0 || wire.Kind == "profile") {
		_ = m.store.UpsertCatGroupMember(ctx, store.CatGroupMember{
			GroupID:       g.ID,
			DeviceID:      rec.SenderDeviceID,
			DisplayName:   wire.SenderName,
			Avatar:        store.SanitizeUserAvatarLenient(wire.SenderAvatar),
			ReplaceAvatar: wire.Kind == "profile",
			Cats:          sanitizeGroupCats(wire.SenderCats),
			ReplaceCats:   wire.Kind == "profile",
			Online:        true,
		})
	}
	if wire.Kind == "rename" && strings.TrimSpace(wire.GroupName) != "" {
		nextName := cleanGroupName(wire.GroupName)
		if nextName != g.Name {
			g.Name = nextName
			_, _ = m.store.UpsertCatGroup(ctx, g)
			m.mu.RLock()
			renameFn := m.renameTopicFn
			m.mu.RUnlock()
			if renameFn != nil && g.TopicID != "" {
				_ = renameFn(ctx, g.TopicID, nextName)
			}
		}
	}
	_ = m.store.UpdateCatGroupSyncSeq(ctx, g.ID, rec.Seq)

	if wire.Kind == "profile" {
		m.notifyUpdated(ctx)
		return nil
	}
	m.mu.RLock()
	ensureTopic := m.ensureTopicFn
	m.mu.RUnlock()
	if ensureTopic != nil {
		if tp, terr := ensureTopic(ctx, g.ID, g.Name); terr == nil && tp.ID != "" && tp.ID != g.TopicID {
			g.TopicID = tp.ID
		}
	}
	if len(wire.Files) > 0 && g.TopicID != "" {
		m.saveFileRefs(g.TopicID, wire.Files)
	}

	m.mu.RLock()
	onIncoming := m.onIncomingFn
	m.mu.RUnlock()
	if onIncoming != nil {
		members, _ := m.store.ListCatGroupMembers(ctx, g.ID)
		_ = onIncoming(ctx, IncomingMessageEvent{
			Group:          g,
			Members:        members,
			Seq:            rec.Seq,
			MsgID:          rec.MsgID,
			SenderDeviceID: rec.SenderDeviceID,
			FromMe:         rec.SenderDeviceID == m.myDeviceID(),
			Wire:           wire,
			CreatedAt:      rec.CreatedAt,
		})
	}
	m.notifyUpdated(ctx)
	return nil
}

func (m *GroupManager) handleRelayRoomEvent(op string, payload json.RawMessage) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	switch op {
	case "room_invite":
		var ev struct {
			RoomID       string `json:"roomId"`
			SealedInvite string `json:"sealedInvite"`
		}
		if json.Unmarshal(payload, &ev) == nil && strings.TrimSpace(ev.SealedInvite) != "" {
			if err := m.acceptSealedInvite(ctx, ev.SealedInvite); err == nil {
				if IsSafeGroupIdentifier(ev.RoomID) {
					m.syncMu.Lock()
					_ = m.syncGroupLocked(ctx, ev.RoomID)
					m.syncMu.Unlock()
				}
				m.reconcileRelayWatch(ctx)
				m.notifyUpdated(ctx)
			}
		}
	case "room_msg":
		var rec relay.RoomMessageRecord
		if json.Unmarshal(payload, &rec) == nil && IsSafeGroupIdentifier(rec.RoomID) {
			if g, err := m.store.GetCatGroup(ctx, rec.RoomID); err == nil {
				if rec.Seq > g.LastSyncedSeq+1 {
					m.syncMu.Lock()
					_ = m.syncGroupLocked(ctx, g.ID)
					m.syncMu.Unlock()
				} else {
					_ = m.processIncomingRecord(ctx, g, rec)
				}
			}
		}
	case "room_member":
		var ev struct {
			RoomID  string                   `json:"roomId"`
			Members []relay.RoomMemberRecord `json:"members"`
		}
		if json.Unmarshal(payload, &ev) == nil && IsSafeGroupIdentifier(ev.RoomID) && len(ev.Members) > 0 {
			m.reconcileRoster(ctx, ev.RoomID, ev.Members)
			m.reconcileRelayWatch(ctx)
			m.notifyUpdated(ctx)
		}
	case "room_working":
		var ev struct {
			RoomID         string `json:"roomId"`
			SenderDeviceID string `json:"senderDeviceId"`
			Ct             string `json:"ct"`
		}
		if json.Unmarshal(payload, &ev) != nil || !IsSafeGroupIdentifier(ev.RoomID) || ev.Ct == "" {
			return
		}
		g, err := m.store.GetCatGroup(ctx, ev.RoomID)
		if err != nil {
			return
		}
		plain, err := OpenGroupPayload(g.RoomKeyB64, g.ID, g.Epoch, ev.Ct)
		if err != nil {
			return
		}
		var wp WorkingPayload
		if json.Unmarshal(plain, &wp) != nil {
			return
		}
		wp.DeviceID = ev.SenderDeviceID
		m.updateWorking(ev.RoomID, wp)
	}
}

func (m *GroupManager) updateWorking(groupID string, wp WorkingPayload) {
	key := wp.DeviceID + "|" + strings.ToLower(strings.TrimSpace(wp.CatName))
	m.mu.Lock()
	if m.workingByGroup[groupID] == nil {
		m.workingByGroup[groupID] = make(map[string]workingEntry)
	}
	if wp.Working {
		m.workingByGroup[groupID][key] = workingEntry{payload: wp, updatedAt: time.Now()}
	} else {
		delete(m.workingByGroup[groupID], key)
	}
	fn := m.onWorkingFn
	m.mu.Unlock()
	if fn != nil {
		fn(groupID, m.activeWorking(groupID))
	}
}

func (m *GroupManager) activeWorking(groupID string) []WorkingPayload {
	m.mu.Lock()
	defer m.mu.Unlock()
	entries := m.workingByGroup[groupID]
	if len(entries) == 0 {
		return nil
	}
	now := time.Now()
	out := make([]WorkingPayload, 0, len(entries))
	for k, e := range entries {
		if now.Sub(e.updatedAt) > workingTTL {
			delete(entries, k)
			continue
		}
		out = append(out, e.payload)
	}
	return out
}

// localFilePath returns the sandboxed local attachment file path for a downloaded group file.
func (m *GroupManager) localFilePath(topicID, fileID, name string) (string, error) {
	base := strings.TrimSpace(m.attachmentsDir)
	topicID = strings.TrimSpace(topicID)
	fileID = strings.TrimSpace(fileID)
	if base == "" {
		return "", errors.New("attachments directory unavailable")
	}
	if !IsSafeIdentifier(topicID) || !IsSafeGroupIdentifier(fileID) {
		return "", ErrInvalidGroupIdentifier
	}
	baseAbs, err := filepath.Abs(base)
	if err != nil {
		return "", err
	}
	baseClean := filepath.Clean(baseAbs)
	topicDir := filepath.Clean(filepath.Join(baseClean, topicID))
	if !procutil.HasPathPrefix(topicDir, baseClean) || procutil.SamePath(topicDir, baseClean) {
		return "", ErrInvalidGroupIdentifier
	}
	full := filepath.Clean(filepath.Join(topicDir, "gf_"+fileID+"_"+SanitizeFileName(name)))
	if !procutil.HasPathPrefix(full, topicDir) || procutil.SamePath(full, topicDir) || !procutil.HasPathPrefix(full, baseClean) {
		return "", ErrInvalidGroupIdentifier
	}
	return full, nil
}

func (m *GroupManager) fileIndexPath(topicID string) (string, error) {
	base := strings.TrimSpace(m.attachmentsDir)
	topicID = strings.TrimSpace(topicID)
	if base == "" || !IsSafeIdentifier(topicID) {
		return "", ErrInvalidGroupIdentifier
	}
	baseAbs, err := filepath.Abs(base)
	if err != nil {
		return "", err
	}
	baseClean := filepath.Clean(baseAbs)
	topicDir := filepath.Clean(filepath.Join(baseClean, topicID))
	if !procutil.HasPathPrefix(topicDir, baseClean) || procutil.SamePath(topicDir, baseClean) {
		return "", ErrInvalidGroupIdentifier
	}
	return filepath.Join(topicDir, ".group_files.json"), nil
}

func (m *GroupManager) saveFileRefs(topicID string, refs []GroupFileRef) {
	if strings.TrimSpace(m.attachmentsDir) == "" || len(refs) == 0 {
		return
	}
	idxPath, err := m.fileIndexPath(topicID)
	if err != nil {
		return
	}
	m.fileIndexMu.Lock()
	defer m.fileIndexMu.Unlock()

	_ = os.MkdirAll(filepath.Dir(idxPath), 0o700)
	index := make(map[string]GroupFileRef)
	if raw, err := os.ReadFile(idxPath); err == nil {
		_ = json.Unmarshal(raw, &index)
	}
	changed := false
	for _, r := range refs {
		fid := strings.TrimSpace(r.FileID)
		if !IsSafeGroupIdentifier(fid) {
			continue
		}
		r.FileID = fid
		index[fid] = r
		changed = true
	}
	if !changed {
		return
	}
	if b, err := json.Marshal(index); err == nil {
		_ = os.WriteFile(idxPath, b, 0o600)
	}
}

func (m *GroupManager) lookupFileRef(topicID, fileID string) (GroupFileRef, bool) {
	fid := strings.TrimSpace(fileID)
	if strings.TrimSpace(m.attachmentsDir) == "" || !IsSafeGroupIdentifier(fid) {
		return GroupFileRef{}, false
	}
	idxPath, err := m.fileIndexPath(topicID)
	if err != nil {
		return GroupFileRef{}, false
	}
	m.fileIndexMu.Lock()
	defer m.fileIndexMu.Unlock()
	raw, err := os.ReadFile(idxPath)
	if err != nil {
		return GroupFileRef{}, false
	}
	index := make(map[string]GroupFileRef)
	if err := json.Unmarshal(raw, &index); err != nil {
		return GroupFileRef{}, false
	}
	ref, ok := index[fid]
	if !ok || !IsSafeGroupIdentifier(ref.FileID) {
		return GroupFileRef{}, false
	}
	ref.FileID = strings.TrimSpace(ref.FileID)
	return ref, true
}
