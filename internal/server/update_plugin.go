package server

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/i18n"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func convertPluginReleaseForServer(src *plugins.AppUpdateRelease) *updater.Release {
	if src == nil {
		return nil
	}
	assets := make([]updater.Asset, 0, len(src.Assets))
	for _, a := range src.Assets {
		assets = append(assets, updater.Asset{
			ID:                 strings.TrimSpace(a.ID),
			Name:               strings.TrimSpace(a.Name),
			BrowserDownloadURL: strings.TrimSpace(a.BrowserDownloadURL),
			SHA256:             strings.TrimSpace(a.SHA256),
		})
	}
	return &updater.Release{
		ID:          strings.TrimSpace(src.ID),
		TagName:     strings.TrimSpace(src.TagName),
		Name:        strings.TrimSpace(src.Name),
		HTMLURL:     strings.TrimSpace(src.HTMLURL),
		Body:        strings.TrimSpace(src.Body),
		PublishedAt: strings.TrimSpace(src.PublishedAt),
		Draft:       src.Draft,
		Prerelease:  src.Prerelease,
		Assets:      assets,
	}
}

func (s *Server) recordUpdateCheckAuthRequired(
	mgr *serverUpdateManager,
	prov plugins.ActiveAppUpdateProvider,
	channel updater.ReleaseChannel,
	nowStr, hint string,
) updater.UpdateStatus {
	mgr.mu.Lock()
	mgr.status.CheckedAt = nowStr
	mgr.status.Channel = channel
	mgr.status.SourceName = prov.EffectiveSourceName()
	mgr.status.State = updater.UpdateStateAuthRequired
	mgr.status.AuthRequired = true
	mgr.status.AuthLabel = prov.EffectiveAuthLabel()
	mgr.status.AuthHint = strings.TrimSpace(hint)
	mgr.status.Available = false
	mgr.status.ReleaseURL = strings.TrimSpace(prov.Spec.ReleaseURL)
	mgr.status.Progress = nil
	mgr.status.Error = ""
	snap := copyUpdateStatus(mgr.status)
	mgr.mu.Unlock()
	s.publishUpdateState(snap)
	return snap
}

func (s *Server) recordPluginUpdateCheckSuccess(
	mgr *serverUpdateManager,
	prov plugins.ActiveAppUpdateProvider,
	loc i18n.Locale,
	curVer string,
	channel updater.ReleaseChannel,
	nowStr string,
	rel *updater.Release,
	history []plugins.AppUpdateRelease,
) updater.UpdateStatus {
	isPre := rel.Prerelease || updater.IsPrereleaseVersion(rel.TagName)
	hasUpdate := updater.IsNewerVersion(curVer, rel.TagName)
	rels := make([]updater.Release, 0, len(history))
	for i := range history {
		if converted := convertPluginReleaseForServer(&history[i]); converted != nil && converted.TagName != "" {
			rels = append(rels, *converted)
		}
	}
	if len(rels) == 0 {
		rels = []updater.Release{*rel}
	}
	releaseNotes := updater.ReleaseNotesFromHistory(rels)
	canSelfUpdate, unsupportedReason := false, ""
	state := updater.UpdateStateUpToDate
	if hasUpdate {
		state = updater.UpdateStateAvailable
		canSelfUpdate, unsupportedReason = evaluatePluginSelfUpdateEligibility(mgr, loc, curVer, rel)
	}

	mgr.mu.Lock()
	mgr.pendingRelease = rel
	mgr.status.CheckedAt = nowStr
	mgr.status.Channel = channel
	mgr.status.SourceName = prov.EffectiveSourceName()
	mgr.status.AuthRequired = false
	mgr.status.AuthLabel = prov.EffectiveAuthLabel()
	mgr.status.AuthHint = ""
	mgr.status.State = state
	mgr.status.Available = hasUpdate
	mgr.status.LatestVersion = rel.TagName
	mgr.status.LatestPrerelease = isPre
	mgr.status.ReleaseName = strings.TrimSpace(rel.Name)
	mgr.status.ReleaseBody = strings.TrimSpace(rel.Body)
	mgr.status.ReleaseURL = strings.TrimSpace(rel.HTMLURL)
	mgr.status.PublishedAt = strings.TrimSpace(rel.PublishedAt)
	mgr.status.Releases = releaseNotes
	mgr.status.CanSelfUpdate = canSelfUpdate
	mgr.status.UnsupportedReason = unsupportedReason
	mgr.status.Progress = nil
	mgr.status.Error = ""
	snap := copyUpdateStatus(mgr.status)
	mgr.mu.Unlock()

	s.publishUpdateState(snap)
	return snap
}

func evaluatePluginSelfUpdateEligibility(mgr *serverUpdateManager, loc i18n.Locale, curVer string, rel *updater.Release) (bool, string) {
	assetName := updater.ReleaseAssetName(rel.TagName, goruntime.GOOS, goruntime.GOARCH)
	hasAsset := rel.FindAsset(assetName) != nil
	exePath, exeErr := mgr.exePathFn()
	isGoRun := exeErr != nil || exePath == "" || strings.Contains(exePath, string(filepath.Separator)+"go-build")
	forceSelfUpdate := strings.TrimSpace(os.Getenv("CLOWDER_FORCE_SELF_UPDATE")) == "1"

	switch {
	case !forceSelfUpdate && !updater.IsReleaseSemver(curVer):
		return false, i18n.Pick(
			loc,
			"当前为源码或非发布版本，请在仓库执行 `clowder update --from-source` 或前往发布页下载。",
			"Running a source or dev build. Run `clowder update --from-source` in the repo or download a release binary.",
		)
	case isGoRun:
		return false, i18n.Pick(
			loc,
			"当前通过 `go run` 临时构建运行，无法原地替换二进制，请执行 `clowder update --from-source`。",
			"Running via temporary `go run` build; cannot replace binary in place. Run `clowder update --from-source`.",
		)
	case !hasAsset:
		return false, i18n.Pick(
			loc,
			fmt.Sprintf("Release %s 未包含当前平台的安装包（%s）。", rel.TagName, assetName),
			fmt.Sprintf("Release %s does not contain an asset for this platform (%s).", rel.TagName, assetName),
		)
	default:
		return true, ""
	}
}

func makeServerPluginDownloader(prov plugins.ActiveAppUpdateProvider) updater.AssetDownloadFunc {
	return func(rel *updater.Release, asset *updater.Asset, destPath string) (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		defer cancel()
		assets := make([]plugins.AppUpdateAsset, 0, len(rel.Assets))
		for _, a := range rel.Assets {
			assets = append(assets, plugins.AppUpdateAsset{
				ID:                 a.ID,
				Name:               a.Name,
				BrowserDownloadURL: a.BrowserDownloadURL,
				SHA256:             a.SHA256,
			})
		}
		res, err := prov.Download(ctx, plugins.AppUpdateDownloadRequest{
			Release: plugins.AppUpdateRelease{
				ID:          rel.ID,
				TagName:     rel.TagName,
				Name:        rel.Name,
				HTMLURL:     rel.HTMLURL,
				Body:        rel.Body,
				PublishedAt: rel.PublishedAt,
				Draft:       rel.Draft,
				Prerelease:  rel.Prerelease,
				Assets:      assets,
			},
			Asset: plugins.AppUpdateAsset{
				ID:                 asset.ID,
				Name:               asset.Name,
				BrowserDownloadURL: asset.BrowserDownloadURL,
				SHA256:             asset.SHA256,
			},
			DestPath:    destPath,
			RuntimeKind: "server",
			GOOS:        goruntime.GOOS,
			GOARCH:      goruntime.GOARCH,
		})
		if err != nil {
			return "", err
		}
		return res.SHA256, nil
	}
}
