package updater

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func downloadDesktopPackageAndVerify(opts DesktopReleaseOptions, rel *Release, asset, sumAsset *Asset, tmpDir string) (string, error) {
	pkgPath := filepath.Join(tmpDir, asset.Name)
	expectedSum := strings.TrimSpace(asset.SHA256)

	if opts.DownloadAsset != nil {
		dlSum, err := opts.DownloadAsset(rel, asset, pkgPath)
		if err != nil {
			return "", fmt.Errorf("下载桌面安装包 %s 失败: %w", asset.Name, err)
		}
		if strings.TrimSpace(dlSum) != "" {
			expectedSum = strings.TrimSpace(dlSum)
		}
		if expectedSum == "" && sumAsset != nil {
			sumPath := filepath.Join(tmpDir, sumAsset.Name)
			if _, err := opts.DownloadAsset(rel, sumAsset, sumPath); err != nil {
				return "", fmt.Errorf("下载校验文件失败: %w", err)
			}
			var err error
			expectedSum, err = readChecksumEntry(sumPath, asset.Name)
			if err != nil {
				return "", err
			}
		}
	} else {
		sumPath := filepath.Join(tmpDir, sumAsset.Name)
		if err := DownloadToFile(sumAsset.BrowserDownloadURL, sumPath, opts.CurrentVersion); err != nil {
			return "", fmt.Errorf("下载校验文件失败: %w", err)
		}
		if err := DownloadToFile(asset.BrowserDownloadURL, pkgPath, opts.CurrentVersion); err != nil {
			return "", fmt.Errorf("下载桌面安装包 %s 失败: %w", asset.Name, err)
		}
		var err error
		expectedSum, err = readChecksumEntry(sumPath, asset.Name)
		if err != nil {
			return "", err
		}
	}

	if expectedSum != "" {
		if err := VerifyFileSHA256(pkgPath, expectedSum); err != nil {
			return "", err
		}
	}
	return pkgPath, nil
}

func readChecksumEntry(sumPath, assetName string) (string, error) {
	sumBytes, err := os.ReadFile(sumPath)
	if err != nil {
		return "", err
	}
	checksums := ParseChecksums(string(sumBytes))
	expectedSum, ok := checksums[assetName]
	if !ok {
		expectedSum, ok = checksums[""]
	}
	if !ok || expectedSum == "" {
		return "", fmt.Errorf("校验文件中缺少 %s 的 SHA-256 校验值", assetName)
	}
	return expectedSum, nil
}
