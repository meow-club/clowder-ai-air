package updater

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// CheckDesktopRelease fetches the latest (or requested) GitHub Release and reports
// whether an update is available along with the matched desktop asset.
func CheckDesktopRelease(opts DesktopReleaseOptions) (*Release, *Asset, bool, error) {
	goos := opts.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := opts.GOARCH
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	rel := opts.Release
	if rel == nil {
		var err error
		rel, err = FetchReleaseForChannel(opts.APIBase, opts.Repo, opts.TargetVersion, opts.CurrentVersion, opts.Channel)
		if err != nil {
			return nil, nil, false, err
		}
	}
	assetName := DesktopAssetName(rel.TagName, goos, goarch)
	asset := rel.FindAsset(assetName)
	hasUpdate := opts.Force || IsNewerVersion(opts.CurrentVersion, rel.TagName)
	return rel, asset, hasUpdate, nil
}

// UpdateDesktopFromGitHubRelease downloads, SHA-256 verifies, and atomically installs
// a desktop update from GitHub Releases.
func UpdateDesktopFromGitHubRelease(opts DesktopReleaseOptions) (string, error) {
	if opts.Install == nil {
		return "", errors.New("desktop install path is empty")
	}
	goos := opts.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := opts.GOARCH
	if goarch == "" {
		goarch = runtime.GOARCH
	}

	startedAt := opts.StartedAt
	if startedAt.IsZero() {
		startedAt = time.Now()
	}
	ctx := opts.Context
	if ctx == nil {
		ctx = context.Background()
	}
	if opts.Release == nil {
		emitPhaseProgress(opts.OnProgress, UpdateTargetDesktop, UpdatePhaseRelease, startedAt, 0, 0)
	}
	rel, asset, hasUpdate, err := CheckDesktopRelease(opts)
	if err != nil {
		return "", err
	}
	if !hasUpdate {
		return "", nil
	}
	if asset == nil {
		return "", fmt.Errorf("desktop asset %s not found in %s", DesktopAssetName(rel.TagName, goos, goarch), rel.TagName)
	}

	// Require a SHA-256 checksum sidecar (<asset>.sha256) or checksums.txt entry.
	sumAsset := rel.FindAsset(asset.Name + ".sha256")
	if sumAsset == nil {
		sumAsset = rel.FindAsset("checksums.txt")
	}
	if sumAsset == nil {
		return "", fmt.Errorf("checksum asset not found for %s in %s", asset.Name, rel.TagName)
	}

	tmpDir, err := os.MkdirTemp("", "clowder-desktop-update-*")
	if err != nil {
		return "", err
	}
	defer procutil.RemoveAll(tmpDir)

	if opts.Out != nil {
		fmt.Fprintf(opts.Out, "正在下载桌面版 %s (%s)...\n", rel.TagName, asset.Name)
	}
	sumPath := filepath.Join(tmpDir, sumAsset.Name)
	if err := DownloadToFileWithProgress(ctx, sumAsset.BrowserDownloadURL, sumPath, opts.CurrentVersion, DownloadOptions{
		Target:     UpdateTargetDesktop,
		IsChecksum: true,
		StartedAt:  startedAt,
		OnProgress: opts.OnProgress,
	}); err != nil {
		return "", fmt.Errorf("checksum download failed: %w", err)
	}
	pkgPath := filepath.Join(tmpDir, asset.Name)
	if err := DownloadToFileWithProgress(ctx, asset.BrowserDownloadURL, pkgPath, opts.CurrentVersion, DownloadOptions{
		Target:     UpdateTargetDesktop,
		IsChecksum: false,
		StartedAt:  startedAt,
		OnProgress: opts.OnProgress,
	}); err != nil {
		return "", fmt.Errorf("desktop package download failed (%s): %w", asset.Name, err)
	}

	var pkgSize int64
	if fi, statErr := os.Stat(pkgPath); statErr == nil {
		pkgSize = fi.Size()
	}
	emitPhaseProgress(opts.OnProgress, UpdateTargetDesktop, UpdatePhaseVerifying, startedAt, pkgSize, pkgSize)
	sumBytes, err := os.ReadFile(sumPath)
	if err != nil {
		return "", err
	}
	checksums := ParseChecksums(string(sumBytes))
	expectedSum, ok := checksums[asset.Name]
	if !ok {
		expectedSum, ok = checksums[""]
	}
	if !ok || expectedSum == "" {
		return "", fmt.Errorf("missing SHA-256 entry for %s in checksum file", asset.Name)
	}
	if err := VerifyFileSHA256(pkgPath, expectedSum); err != nil {
		return "", err
	}

	emitPhaseProgress(opts.OnProgress, UpdateTargetDesktop, UpdatePhaseInstalling, startedAt, pkgSize, pkgSize)
	switch opts.Install.Kind {
	case DesktopKindMacApp:
		if err := installMacAppFromDMG(pkgPath, opts.Install.Path, opts.Out); err != nil {
			return "", err
		}
	case DesktopKindWinDir:
		if err := installDesktopFromZip(pkgPath, opts.Install); err != nil {
			return "", err
		}
	case DesktopKindLinuxBin:
		if err := installDesktopFromTarGz(pkgPath, opts.Install); err != nil {
			return "", err
		}
	default:
		return "", fmt.Errorf("unsupported desktop install kind: %s", opts.Install.Kind)
	}

	if opts.Out != nil {
		fmt.Fprintf(opts.Out, "已更新桌面版至 %s（%s）\n", rel.TagName, opts.Install.Path)
	}
	return rel.TagName, nil
}
