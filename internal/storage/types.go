package storage

import (
	"context"
	"os"
	"time"
)

type ScanProgress struct {
	Current string `json:"current,omitempty"`
	Files   int    `json:"files"`
	Bytes   int64  `json:"bytes"`
}

type CleanupProgress struct {
	Phase           string `json:"phase"`
	Total           int    `json:"total"`
	Completed       int    `json:"completed"`
	Removed         int    `json:"removed"`
	Skipped         int    `json:"skipped"`
	Stopping        bool   `json:"stopping,omitempty"`
	CurrentTargetID string `json:"currentTargetId,omitempty"`
	CurrentPath     string `json:"currentPath,omitempty"`
}
type Snapshot struct {
	CleanupResults []WorktreeResult `json:"cleanupResults,omitempty"`
	Cleanup        *CleanupProgress `json:"cleanup,omitempty"`
	PRHint
	WorktreeCheckFailed bool          `json:"worktreeCheckFailed,omitempty"`
	Status              string        `json:"status"`
	Current             string        `json:"current"`
	Error               string        `json:"error"`
	Truncated           bool          `json:"truncated"`
	Volumes             []Volume      `json:"volumes"`
	Entries             []Entry       `json:"entries"`
	CleanBytes          int64         `json:"cleanBytes"`
	ScannedAt           *time.Time    `json:"scannedAt,omitempty"`
	Cached              bool          `json:"cached,omitempty"`
	Scan                *ScanProgress `json:"scan,omitempty"`
	Counts
}

type Counts struct {
	Bytes           int64 `json:"bytes"`
	Files           int   `json:"files"`
	Dirs            int   `json:"dirs"`
	SkippedCount    int   `json:"skippedCount"`
	UnreadableCount int   `json:"unreadableCount"`
}

type Volume struct {
	Name  string `json:"name"`
	Total uint64 `json:"total"`
	Free  uint64 `json:"free"`
}

type Child struct {
	Name  string `json:"name"`
	Bytes int64  `json:"bytes"`
}

const (
	SizeComplete   = "complete"
	SizePartial    = "partial"
	SizeUnmeasured = "unmeasured"
)

type Entry struct {
	PathExists    *bool    `json:"pathExists,omitempty"`
	PRKey         PRKey    `json:"-"`
	PRNumber      int      `json:"prNumber,omitempty"`
	MergeOID      string   `json:"-"`
	Orphan        bool     `json:"orphan,omitempty"`
	RepoName      string   `json:"repoName,omitempty"`
	RepoPath      string   `json:"repoPath,omitempty"`
	SizeState     string   `json:"sizeState"`
	Group         string   `json:"group"`
	Category      string   `json:"category"`
	Name          string   `json:"name"`
	Path          string   `json:"path"`
	TopChildren   []Child  `json:"topChildren"`
	CleanKind     string   `json:"cleanKind"`
	CleanTargetID string   `json:"cleanTargetId"`
	ProjectID     string   `json:"projectId"`
	Lifecycle     string   `json:"lifecycle"`
	TopicID       string   `json:"topicId"`
	AgentIDs      []string `json:"agentIds"`
	Counts
	original os.FileInfo
}

type Target struct {
	Kind      string `json:"kind"`
	TargetID  string `json:"targetId"`
	ProjectID string `json:"projectId"`
}

type PRKey struct{ Repo, Owner, Base, Head string }
type Proof struct {
	Number   int
	MergeOID string
}
type PRHint struct {
	PRVerifyHint      string `json:"prVerifyHint,omitempty"`
	PRUnverifiedCount int    `json:"prUnverifiedCount,omitempty"`
}
type Verification struct {
	PRHint
	Proofs map[PRKey]Proof
}
type BranchResult struct {
	BranchStatus string `json:"branchStatus,omitempty"`
	BranchReason string `json:"branchReason,omitempty"`
}
type Sources struct {
	Verify         func(context.Context, []PRKey) Verification
	PriorityPath   string
	DataPath       string
	Worktrees      func(context.Context) ([]Entry, error)
	RemoveWorktree func(context.Context, Entry, *BranchResult) error
	Orphan         func(context.Context, string, string) bool
	DSHIdle        func(context.Context) bool
}
