package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func checkCLIPluginUpdate(opts updateOptions, ch updater.ReleaseChannel) (*updater.Release, updater.AssetDownloadFunc, string, error) {
	if opts.Repo != releaseRepo || opts.APIBase != updater.DefaultAPIBase {
		return nil, nil, "", nil
	}
	prov, ok := plugins.LoadActiveAppUpdateProvider(opts.DataPath)
	if !ok {
		return nil, nil, "", nil
	}
	res, err := prov.Check(context.Background(), plugins.AppUpdateCheckRequest{
		CurrentVersion: version,
		TargetVersion:  opts.Version,
		Channel:        string(ch),
		RuntimeKind:    "cli",
		GOOS:           opts.GOOS,
		GOARCH:         opts.GOARCH,
	})
	var authErr *plugins.ErrAppUpdateAuthRequired
	if errors.As(err, &authErr) {
		return nil, nil, "", fmt.Errorf(
			"%s（请在桌面端点击「%s」，或设置对应凭据环境变量后重试）",
			authErr.Error(),
			prov.EffectiveAuthLabel(),
		)
	}
	if err != nil {
		return nil, nil, "", err
	}
	rel := convertPluginReleaseForCLI(res.Release)
	if rel == nil || rel.TagName == "" {
		return nil, nil, "", fmt.Errorf("更新源 %s 未返回有效版本信息", prov.EffectiveSourceName())
	}
	return rel, makeCLIPluginDownloader(prov, opts.GOOS, opts.GOARCH), "，更新源：" + prov.EffectiveSourceName(), nil
}

func convertPluginReleaseForCLI(src *plugins.AppUpdateRelease) *updater.Release {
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

func makeCLIPluginDownloader(prov plugins.ActiveAppUpdateProvider, goos, goarch string) updater.AssetDownloadFunc {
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
			RuntimeKind: "cli",
			GOOS:        goos,
			GOARCH:      goarch,
		})
		if err != nil {
			return "", err
		}
		return res.SHA256, nil
	}
}
