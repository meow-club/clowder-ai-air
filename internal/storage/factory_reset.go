package storage

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

const resetFile = "factory-reset.json"
const resetTTL = 2 * time.Minute

type resetTicket struct {
	CreatedAt      time.Time `json:"createdAt"`
	TargetDataDir  string    `json:"targetDataDir"`
	DBBase         string    `json:"dbBase"`
	PredecessorPID int       `json:"predecessorPid"`
	Nonce          string    `json:"nonce"`
}

func resetDir(db string) (string, error) {
	dir := filepath.Dir(db)
	if !filepath.IsAbs(db) || filepath.Clean(db) != db || dir == filepath.Dir(dir) || procutil.SamePath(filepath.Base(db), resetFile) {
		return "", ErrUnsafe
	}
	if testing.Testing() && procutil.SamePath(dir, filepath.Join(procutil.HostHomeDir(), ".clowder-l")) {
		return "", ErrUnsafe
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return "", err
	}
	if !fi.IsDir() || link(fi) {
		return "", ErrUnsafe
	}
	return dir, nil
}

// FactoryResetPending prevents a second launcher from opening the database
// while the authorized successor waits for the predecessor or retries a lock.
// An abandoned ticket expires without triggering any deletion.
func FactoryResetPending(db string) bool {
	info, err := os.Lstat(filepath.Join(filepath.Dir(db), resetFile))
	return err == nil && info.Mode().IsRegular() && time.Since(info.ModTime()) < resetTTL
}

// WriteFactoryReset binds the ticket to the cold successor. A normal launch
// must never execute a stale marker left behind by a failed relaunch.
func WriteFactoryReset(db string) (string, error) {
	dir, err := resetDir(db)
	if err != nil {
		return "", err
	}
	path := filepath.Join(dir, resetFile)
	if fi, err := os.Lstat(path); err == nil {
		if link(fi) || !fi.Mode().IsRegular() {
			return "", ErrUnsafe
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return "", err
	}
	ticket := resetTicket{time.Now(), dir, filepath.Base(db), os.Getpid(), rand.Text()}
	b, err := json.Marshal(ticket)
	if err != nil {
		return "", err
	}
	if err := procutil.WriteFileAtomic(path, b, 0600); err != nil {
		return "", err
	}
	return ticket.Nonce, nil
}

func CancelFactoryReset(db string) error {
	dir, err := resetDir(db)
	if err != nil {
		return err
	}
	return procutil.Remove(filepath.Join(dir, resetFile))
}

func RunFactoryReset(db, nonce string) error {
	dir, err := resetDir(db)
	if err != nil {
		return err
	}
	if nonce == "" {
		return ErrUnsafe
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	fi, err := root.Lstat(resetFile)
	if err != nil {
		return err
	}
	if link(fi) || !fi.Mode().IsRegular() {
		return ErrUnsafe
	}
	b, err := root.ReadFile(resetFile)
	if err != nil {
		return err
	}
	var ticket resetTicket
	if err := json.Unmarshal(b, &ticket); err != nil {
		return err
	}
	age := time.Since(ticket.CreatedAt)
	if age < 0 || age >= resetTTL || ticket.Nonce != nonce || ticket.PredecessorPID <= 0 || ticket.DBBase != filepath.Base(db) || !procutil.SamePath(ticket.TargetDataDir, dir) {
		return ErrUnsafe
	}
	if err := waitResetExit(ticket.PredecessorPID, min(20*time.Second, resetTTL-age)); err != nil {
		return fmt.Errorf("PID %d: %w", ticket.PredecessorPID, err)
	}
	if time.Since(ticket.CreatedAt) >= resetTTL {
		return ErrUnsafe
	}
	if err := removeResetItems(root, ticket.DBBase); err != nil {
		return err
	}
	return root.Remove(resetFile)
}

var rotatedLog = regexp.MustCompile(`^server\.log\.[0-9]+$`)

func removeResetItems(root *os.Root, base string) error {
	files := []string{base, base + "-wal", base + "-shm", "memory.db", "memory.db-wal", "memory.db-shm", "accounts.json", "friends.json", "relay.json", "feedback.json", "server.json", "server.log", "quiet-restart.json", "handover.json"}
	dirs := []string{base + ".commons", base + ".attachments", base + ".works", base + ".visuals", "account-profiles", "library", "companion", "plugins"}
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if rotatedLog.MatchString(entry.Name()) {
			files = append(files, entry.Name())
		}
	}
	// Preflight every top-level entry before making any change. In particular,
	// never treat a directory named like a database or log as a removable tree.
	var targets []string
	for i, name := range append(files, dirs...) {
		fi, err := root.Lstat(name)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if link(fi) || (i < len(files) && !fi.Mode().IsRegular()) || (i >= len(files) && !fi.IsDir()) {
			return fmt.Errorf("%s: %w", name, ErrUnsafe)
		}
		targets = append(targets, name)
	}
	for _, name := range targets {
		if err := root.RemoveAll(name); err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
	}
	return nil
}
