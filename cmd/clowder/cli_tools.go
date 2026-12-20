package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/cliupdate"
)

func runCLIToolsCommand(args []string, out io.Writer) error {
	asJSON := false
	updateAll := false
	var rest []string
	for _, a := range args {
		switch a {
		case "--json":
			asJSON = true
		case "--all", "-a":
			updateAll = true
		case "-h", "--help", "help":
			printCLIToolsHelp(out)
			return nil
		default:
			rest = append(rest, a)
		}
	}

	sub := "status"
	if len(rest) > 0 {
		sub = strings.ToLower(strings.TrimSpace(rest[0]))
		rest = rest[1:]
	}

	mgr := cliupdate.NewManager(cliupdate.Options{})
	switch sub {
	case "status", "list", "ls", "check":
		return runCLIToolsStatus(mgr, asJSON, out)
	case "install", "add":
		return runCLIToolsInstall(mgr, rest, asJSON, out)
	case "update", "upgrade":
		return runCLIToolsUpdate(mgr, rest, updateAll, asJSON, out)
	default:
		printCLIToolsHelp(out)
		return fmt.Errorf("未知子命令 %q", sub)
	}
}

func runCLIToolsStatus(mgr *cliupdate.Manager, asJSON bool, out io.Writer) error {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	snap := mgr.CheckAll(ctx, true)
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(snap)
	}
	for _, c := range snap.CLIs {
		if !c.Installed {
			fmt.Fprintf(out, "  %-14s 未安装  (%s)\n", c.Label, c.InstallHint)
			continue
		}
		ver := c.Version
		if ver == "" {
			ver = "unknown"
		}
		switch {
		case c.UpdateAvailable:
			fmt.Fprintf(out, "↑ %-14s %-10s → %-10s [%s]  %s\n", c.Label, ver, c.Latest, c.ViaLabel, c.Command)
		case c.Via == "unknown" || c.Via == "":
			fmt.Fprintf(out, "· %-14s %-10s [需手动更新]\n", c.Label, ver)
		case c.Latest == "":
			fmt.Fprintf(out, "· %-14s %-10s [%s]  可执行 %s\n", c.Label, ver, c.ViaLabel, c.Command)
		default:
			fmt.Fprintf(out, "✓ %-14s %-10s [%s]  已最新\n", c.Label, ver, c.ViaLabel)
		}
	}
	if snap.UpdatableCount > 0 {
		fmt.Fprintf(out, "\n发现 %d 个 CLI 可升级，运行 `clowder cli update --all` 或 `clowder cli update <id>` 升级。\n", snap.UpdatableCount)
	}
	return nil
}

func runCLIToolsInstall(mgr *cliupdate.Manager, rest []string, asJSON bool, out io.Writer) error {
	if len(rest) == 0 {
		return errors.New("用法: clowder cli install <id>")
	}
	targetID := strings.ToLower(strings.TrimSpace(rest[0]))
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Minute)
	defer cancel()
	if !asJSON {
		var lastStep string
		mgr = cliupdate.NewManager(cliupdate.Options{
			OnChange: func(snap cliupdate.Snapshot) {
				for _, c := range snap.CLIs {
					if c.ID == targetID && c.Step != "" && c.Step != lastStep {
						lastStep = c.Step
						fmt.Fprintf(out, "  %s: %s\n", c.Label, c.Step)
					}
				}
			},
		})
	}
	after, err := mgr.InstallOne(ctx, targetID)
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		_ = enc.Encode(after)
		return err
	}
	if err != nil {
		if after.ErrorOutput != "" {
			fmt.Fprintf(out, "%s\n", after.ErrorOutput)
		}
		return err
	}
	ver := after.Version
	if ver == "" {
		ver = after.Path
	}
	fmt.Fprintf(out, "✓ %s 已安装（%s）\n", after.Label, ver)
	return nil
}

func runCLIToolsUpdate(mgr *cliupdate.Manager, rest []string, updateAll, asJSON bool, out io.Writer) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	if updateAll || (len(rest) > 0 && rest[0] == "all") {
		mgr.CheckAll(ctx, true)
		snap := mgr.UpdateAll(ctx, true)
		if asJSON {
			enc := json.NewEncoder(out)
			enc.SetIndent("", "  ")
			return enc.Encode(snap)
		}
		if snap.Batch == nil {
			fmt.Fprintln(out, "所有已安装的受支持 CLI 均为最新版本。")
			return nil
		}
		for _, ch := range snap.Batch.Changed {
			fmt.Fprintf(out, "✓ 已升级：%s\n", ch)
		}
		for _, sk := range snap.Batch.Skipped {
			fmt.Fprintf(out, "- 已跳过：%s\n", sk)
		}
		for _, f := range snap.Batch.Failed {
			fmt.Fprintf(out, "✗ 失败：%s — %s\n", f.Label, f.Error)
		}
		if len(snap.Batch.Failed) > 0 {
			return fmt.Errorf("%d 个 CLI 升级失败", len(snap.Batch.Failed))
		}
		return nil
	}
	if len(rest) == 0 {
		return errors.New(cliT("用法: clowder cli update <id|--all>", "Usage: clowder cli update <id|--all>"))
	}
	targetID := strings.ToLower(strings.TrimSpace(rest[0]))
	mgr.CheckAll(ctx, false)
	after, err := mgr.UpdateOne(ctx, targetID, true)
	if asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		_ = enc.Encode(after)
		return err
	}
	if err != nil {
		if after.ErrorOutput != "" {
			fmt.Fprintf(out, "%s\n", after.ErrorOutput)
		}
		return err
	}
	fmt.Fprintf(out, "✓ %s 已升级至 %s\n", after.Label, after.Version)
	return nil
}

func printCLIToolsHelp(out io.Writer) {
	fmt.Fprint(out, cliT(`clowder cli — 检测本机内置 Agent CLI 版本并一键安装/升级

用法:
  clowder cli [status] [--json]           检测全部内置 CLI 当前版本、安装来源与最新版本
  clowder cli install <id> [--json]       自动下载并安装指定 CLI（如 claude / codex / gemini）
  clowder cli update <id> [--json]        按原安装方式升级指定 CLI（如 claude / codex / deepseek）
  clowder cli update --all [--json]       升级全部有新版本的 CLI（不同包管理器并行、同类排队）
`, `clowder cli — Check versions and install or upgrade built-in Agent CLIs

Usage:
  clowder cli [status] [--json]           Check installed version, source, and latest release for all CLIs
  clowder cli install <id> [--json]       Download and install a CLI (e.g. claude / codex / gemini)
  clowder cli update <id> [--json]        Upgrade a CLI via its original package manager
  clowder cli update --all [--json]       Upgrade all outdated CLIs (parallel across package managers)
`))
}
