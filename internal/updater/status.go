package updater

import "strings"

// UpdateState represents the lifecycle state of client/server self-updating.
type UpdateState string

const (
	UpdateStateIdle         UpdateState = "idle"
	UpdateStateChecking     UpdateState = "checking"
	UpdateStateAuthRequired UpdateState = "auth_required"
	UpdateStateUpToDate     UpdateState = "up_to_date"
	UpdateStateAvailable    UpdateState = "available"
	UpdateStateDownloading  UpdateState = "downloading"
	UpdateStateInstalling   UpdateState = "installing"
	UpdateStateRestarting   UpdateState = "restarting"
	UpdateStateWaitingIdle  UpdateState = "waiting_idle"
	UpdateStateError        UpdateState = "error"
)

// UpdateReleaseNote captures one release's changelog metadata for the UI modal.
type UpdateReleaseNote struct {
	Tag         string          `json:"tag"`
	Name        string          `json:"name,omitempty"`
	Body        string          `json:"body,omitempty"`
	Items       []ChangelogItem `json:"items,omitempty"`
	HTMLURL     string          `json:"htmlUrl,omitempty"`
	PublishedAt string          `json:"publishedAt,omitempty"`
	Prerelease  bool            `json:"prerelease,omitempty"`
}

// UpdateStatus is the unified JSON payload shared by desktop bridge and server update APIs.
type UpdateStatus struct {
	Managed             bool                `json:"managed"`
	RuntimeKind         string              `json:"runtimeKind"` // "desktop" | "server"
	SupportsHotHandover bool                `json:"supportsHotHandover"`
	SourceName          string              `json:"sourceName,omitempty"`
	CurrentVersion      string              `json:"currentVersion"`
	Channel             ReleaseChannel      `json:"channel,omitempty"`
	State               UpdateState         `json:"state"`
	AuthRequired        bool                `json:"authRequired,omitempty"`
	AuthLabel           string              `json:"authLabel,omitempty"`
	AuthHint            string              `json:"authHint,omitempty"`
	Available           bool                `json:"available"`
	LatestVersion       string              `json:"latestVersion,omitempty"`
	LatestPrerelease    bool                `json:"latestPrerelease,omitempty"`
	ReleaseName         string              `json:"releaseName,omitempty"`
	ReleaseBody         string              `json:"releaseBody,omitempty"`
	ReleaseURL          string              `json:"releaseUrl,omitempty"`
	PublishedAt         string              `json:"publishedAt,omitempty"`
	Releases            []UpdateReleaseNote `json:"releases,omitempty"`
	CanSelfUpdate       bool                `json:"canSelfUpdate"`
	UnsupportedReason   string              `json:"unsupportedReason,omitempty"`
	WorkingTopics       []string            `json:"workingTopics,omitempty"`
	Error               string              `json:"error,omitempty"`
	CheckedAt           string              `json:"checkedAt,omitempty"`
}

// ReleaseNotesFromHistory converts Release objects into trimmed UI release notes.
func ReleaseNotesFromHistory(releases []Release) []UpdateReleaseNote {
	if len(releases) == 0 {
		return nil
	}
	out := make([]UpdateReleaseNote, 0, len(releases))
	for _, rel := range releases {
		tag := strings.TrimSpace(rel.TagName)
		if tag == "" {
			continue
		}
		out = append(out, UpdateReleaseNote{
			Tag:         tag,
			Name:        strings.TrimSpace(rel.Name),
			Body:        strings.TrimSpace(rel.Body),
			HTMLURL:     strings.TrimSpace(rel.HTMLURL),
			PublishedAt: strings.TrimSpace(rel.PublishedAt),
			Prerelease:  rel.Prerelease || IsPrereleaseVersion(tag),
		})
	}
	return out
}
