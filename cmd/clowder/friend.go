package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/friends"
)

func runFriendCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printFriendUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list", "ls":
		return runFriendListCLI(rest, defaultDB, out)
	case "send":
		return runFriendSendCLI(rest, defaultDB, stdin, out)
	case "invite":
		return runFriendInviteCLI(rest, defaultDB, out)
	case "add":
		return runFriendAddCLI(rest, defaultDB, out)
	case "rm", "remove", "delete", "del":
		return runFriendRemoveCLI(rest, defaultDB, out)
	case "probe", "ping":
		return runFriendProbeCLI(rest, defaultDB, out)
	default:
		printFriendUsage(out)
		return fmt.Errorf("unknown friend subcommand %q (expected: list | send | invite | add | rm | probe)", sub)
	}
}

func printFriendUsage(w io.Writer) {
	fmt.Fprintln(w, "usage:")
	fmt.Fprintln(w, "  clowder friend list [--json]")
	fmt.Fprintln(w, "  clowder friend send <friendNameOrId> [--cat <catName>] [--thread <id>] <message>")
	fmt.Fprintln(w, "  clowder friend invite [--json]")
	fmt.Fprintln(w, "  clowder friend add <inviteCode> [--alias <name>] [--json]")
	fmt.Fprintln(w, "  clowder friend rm <friendNameOrId>... [--api <url>] [--json]")
	fmt.Fprintln(w, "  clowder friend probe <friendNameOrId> [--json]")
}

func runFriendListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("friend list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(apiURL + "/api/v1/friends")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("GET /api/v1/friends (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if *asJSON {
		_, err = out.Write(raw)
		if err == nil && (len(raw) == 0 || raw[len(raw)-1] != '\n') {
			_, _ = fmt.Fprintln(out)
		}
		return err
	}
	var snap friends.SnapshotView
	if err := json.Unmarshal(raw, &snap); err != nil {
		return err
	}
	fmt.Fprintf(out, "本机：%s (%s)\n", snap.Profile.DisplayName, snap.Fingerprint)
	if len(snap.Friends) == 0 {
		fmt.Fprintln(out, "暂无猫猫好友（运行 `clowder friend invite` 生成邀请码，或 `clowder friend add <邀请码>` 添加）。")
		return nil
	}
	for _, f := range snap.Friends {
		statusLabel := "离线"
		switch f.Status {
		case friends.ViaLAN:
			if f.LatencyMS > 0 {
				statusLabel = fmt.Sprintf("内网直连 %dms", f.LatencyMS)
			} else {
				statusLabel = "内网直连"
			}
		case friends.ViaRelay:
			if f.LatencyMS > 0 {
				statusLabel = fmt.Sprintf("中继在线 %dms", f.LatencyMS)
			} else {
				statusLabel = "中继在线"
			}
		}
		var catNames []string
		for _, c := range f.Cats {
			if c.IsDefault {
				catNames = append(catNames, c.Name+"(默认)")
			} else {
				catNames = append(catNames, c.Name)
			}
		}
		catsStr := "—"
		if len(catNames) > 0 {
			catsStr = strings.Join(catNames, ", ")
		}
		fmt.Fprintf(out, "- %s (%s) [%s] · 公开猫：%s\n", f.Name, f.DeviceID, statusLabel, catsStr)
	}
	return nil
}

type friendSendArgs struct {
	apiFlag   string
	targetCat string
	threadID  string
	topicID   string
	agentID   string
	asJSON    bool
	showHelp  bool
	pos       []string
}

func parseFriendSendArgs(args []string) friendSendArgs {
	out := friendSendArgs{
		topicID: strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID")),
		agentID: strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")),
	}
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--api" && i+1 < len(args):
			i++
			out.apiFlag = args[i]
		case strings.HasPrefix(a, "--api="):
			out.apiFlag = strings.TrimPrefix(a, "--api=")
		case a == "--cat" && i+1 < len(args):
			i++
			out.targetCat = args[i]
		case strings.HasPrefix(a, "--cat="):
			out.targetCat = strings.TrimPrefix(a, "--cat=")
		case a == "--thread" && i+1 < len(args):
			i++
			out.threadID = args[i]
		case strings.HasPrefix(a, "--thread="):
			out.threadID = strings.TrimPrefix(a, "--thread=")
		case a == "--topic" && i+1 < len(args):
			i++
			out.topicID = args[i]
		case strings.HasPrefix(a, "--topic="):
			out.topicID = strings.TrimPrefix(a, "--topic=")
		case a == "--agent" && i+1 < len(args):
			i++
			out.agentID = args[i]
		case strings.HasPrefix(a, "--agent="):
			out.agentID = strings.TrimPrefix(a, "--agent=")
		case a == "--json":
			out.asJSON = true
		case a == "-h" || a == "--help":
			out.showHelp = true
			return out
		default:
			out.pos = append(out.pos, a)
		}
	}
	return out
}

func runFriendSendCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	// Allow flags interleaved with positional arguments (e.g. `friend send 泽丰 --cat 砚砚 "hi"`).
	parsed := parseFriendSendArgs(args)
	if parsed.showHelp {
		printFriendUsage(out)
		return nil
	}
	if len(parsed.pos) < 1 {
		printFriendUsage(out)
		return errors.New("missing friend name or device ID")
	}
	text := strings.TrimSpace(strings.Join(parsed.pos[1:], " "))
	if text == "" && stdin != nil {
		if fi, err := os.Stdin.Stat(); err == nil && (fi.Mode()&os.ModeCharDevice) == 0 {
			if b, rerr := io.ReadAll(stdin); rerr == nil {
				text = strings.TrimSpace(string(b))
			}
		}
	}
	if text == "" {
		return errors.New("消息内容不能为空")
	}

	apiURL := resolvePeerAPIURL(parsed.apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	body, _ := json.Marshal(map[string]any{
		"friend": strings.TrimSpace(parsed.pos[0]), "cat": parsed.targetCat,
		"text": text, "threadId": parsed.threadID, "topicId": parsed.topicID, "agentId": parsed.agentID,
	})
	resp, err := (&http.Client{Timeout: 20 * time.Second}).Post(apiURL+"/api/v1/friends/send", "application/json", bytes.NewReader(body))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)

	// 202 pending_approval is a successful submission (exit code 0), not a delivery.
	if resp.StatusCode == http.StatusAccepted {
		if parsed.asJSON {
			_, _ = out.Write(raw)
			if len(raw) == 0 || raw[len(raw)-1] != '\n' {
				_, _ = fmt.Fprintln(out)
			}
			return nil
		}
		_, _ = fmt.Fprintln(out, "已提交给主人审批，消息尚未发送。等待审批回执即可，请勿重复发送。")
		return nil
	}

	if parsed.asJSON {
		_, _ = out.Write(raw)
		if len(raw) == 0 || raw[len(raw)-1] != '\n' {
			_, _ = fmt.Fprintln(out)
		}
		if resp.StatusCode >= 300 {
			return fmt.Errorf("friend send failed (%d)", resp.StatusCode)
		}
		return nil
	}

	var res friends.SendResult
	if json.Unmarshal(raw, &res) == nil && res.Offline {
		return fmt.Errorf("对方离线，消息未送达：%s（请等对方上线后重试）", res.Error)
	}
	if resp.StatusCode >= 300 {
		return fmt.Errorf("发送失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	viaText := "腾讯云中继"
	if res.Via == friends.ViaLAN {
		viaText = "内网直连"
	}
	catText := res.TargetCat
	if catText == "" {
		catText = "默认接待猫"
	}
	fmt.Fprintf(out, "已送达 %s · %s（%s %dms，thread=%s）\n", res.FriendName, catText, viaText, res.LatencyMS, res.ThreadID)
	return nil
}

func runFriendInviteCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("friend invite", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Post(apiURL+"/api/v1/friends/invite", "application/json", strings.NewReader("{}"))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("生成邀请码失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if *asJSON {
		_, err = out.Write(raw)
		if err == nil && (len(raw) == 0 || raw[len(raw)-1] != '\n') {
			_, _ = fmt.Fprintln(out)
		}
		return err
	}
	var inv friends.ActiveInvite
	if err := json.Unmarshal(raw, &inv); err != nil {
		return err
	}
	if inv.Mode == "short" {
		fmt.Fprintf(out, "一次性猫咖邀请码（24h 内有效）：\n%s\n", inv.Code)
	} else {
		fmt.Fprintf(out, "一次性猫咖离线邀请码（24h 内有效，中继暂不可达已自动切换紧凑离线码）：\n%s\n", inv.Code)
	}
	return nil
}

func runFriendAddCLI(args []string, defaultDB string, out io.Writer) error {
	var apiFlag, alias string
	var asJSON bool
	var pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--api" && i+1 < len(args):
			i++
			apiFlag = args[i]
		case a == "--alias" && i+1 < len(args):
			i++
			alias = args[i]
		case a == "--json":
			asJSON = true
		case a == "-h" || a == "--help":
			printFriendUsage(out)
			return nil
		default:
			pos = append(pos, a)
		}
	}
	if len(pos) < 1 {
		printFriendUsage(out)
		return errors.New("missing invite code")
	}
	apiURL := resolvePeerAPIURL(apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	body, _ := json.Marshal(map[string]any{"code": pos[0], "alias": alias})
	client := &http.Client{Timeout: 20 * time.Second}
	resp, err := client.Post(apiURL+"/api/v1/friends/add", "application/json", bytes.NewReader(body))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("添加好友失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if asJSON {
		_, err = out.Write(raw)
		if err == nil && (len(raw) == 0 || raw[len(raw)-1] != '\n') {
			_, _ = fmt.Fprintln(out)
		}
		return err
	}
	var payload struct {
		Friend friends.FriendView   `json:"friend"`
		Via    friends.TransportVia `json:"via"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return err
	}
	viaText := "腾讯云中继"
	if payload.Via == friends.ViaLAN {
		viaText = "内网直连"
	}
	fmt.Fprintf(out, "已添加猫猫好友：%s (%s)，握手通道：%s\n", payload.Friend.Name, payload.Friend.DeviceID, viaText)
	return nil
}

func runFriendProbeCLI(args []string, defaultDB string, out io.Writer) error {
	var apiFlag string
	var asJSON bool
	var pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--api" && i+1 < len(args):
			i++
			apiFlag = args[i]
		case a == "--json":
			asJSON = true
		case a == "-h" || a == "--help":
			printFriendUsage(out)
			return nil
		default:
			pos = append(pos, a)
		}
	}
	if len(pos) < 1 {
		printFriendUsage(out)
		return errors.New("missing friend name or device ID")
	}
	apiURL := resolvePeerAPIURL(apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Post(apiURL+"/api/v1/friends/"+url.PathEscape(pos[0])+"/probe", "application/json", strings.NewReader("{}"))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("测通失败 (%d): %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if asJSON {
		_, err = out.Write(raw)
		if err == nil && (len(raw) == 0 || raw[len(raw)-1] != '\n') {
			_, _ = fmt.Fprintln(out)
		}
		return err
	}
	var payload struct {
		Friend friends.FriendView `json:"friend"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return err
	}
	fmt.Fprintf(out, "%s：%s（%dms）\n", payload.Friend.Name, payload.Friend.Status, payload.Friend.LatencyMS)
	return nil
}

func runFriendRemoveCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("friend rm", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	asJSON := fs.Bool("json", false, "Output JSON")
	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
	}, map[string]bool{
		"-json": true, "--json": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	targets := fs.Args()
	if len(targets) == 0 {
		return errors.New("usage: clowder friend rm <friendNameOrId>... [--api <url>] [--json]")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return errors.New("clowder server is not running (missing CLOWDER_API_URL)")
	}
	var snap friends.SnapshotView
	if err := companionDoJSON(http.MethodGet, apiURL+"/api/v1/friends", nil, nil, &snap); err != nil {
		return err
	}
	resolved, err := resolveFriendTargets(snap.Friends, targets)
	if err != nil {
		return err
	}
	removed := make([]friends.FriendView, 0, len(resolved))
	for _, f := range resolved {
		if err := companionDoJSON(http.MethodDelete, apiURL+"/api/v1/friends/"+url.PathEscape(f.DeviceID), nil, nil, nil); err != nil {
			return fmt.Errorf("remove friend %q (%s) failed: %w", f.Name, f.DeviceID, err)
		}
		removed = append(removed, f)
	}
	if *asJSON {
		return encodeIndentedJSON(out, map[string]any{"removed": removed})
	}
	for _, f := range removed {
		fmt.Fprintf(out, cliT("已删除猫猫好友：%s (%s)\n", "Removed friend: %s (%s)\n"), f.Name, f.DeviceID)
	}
	return nil
}

func resolveFriendTargets(list []friends.FriendView, queries []string) ([]friends.FriendView, error) {
	seen := make(map[string]bool, len(queries))
	out := make([]friends.FriendView, 0, len(queries))
	for _, q := range queries {
		f, err := resolveFriendTarget(list, q)
		if err != nil {
			return nil, err
		}
		if seen[f.DeviceID] {
			continue
		}
		seen[f.DeviceID] = true
		out = append(out, f)
	}
	return out, nil
}

func resolveFriendTarget(list []friends.FriendView, raw string) (friends.FriendView, error) {
	q := strings.TrimSpace(raw)
	if q == "" {
		return friends.FriendView{}, errors.New("friend selector is required")
	}
	for _, f := range list {
		if f.DeviceID == q || f.Fingerprint == q {
			return f, nil
		}
	}
	var exact, fold []friends.FriendView
	for _, f := range list {
		if f.Name == q || (f.DeviceName != "" && f.DeviceName == q) {
			exact = append(exact, f)
		} else if strings.EqualFold(f.DeviceID, q) || strings.EqualFold(f.Name, q) || (f.DeviceName != "" && strings.EqualFold(f.DeviceName, q)) {
			fold = append(fold, f)
		}
	}
	if len(exact) == 1 {
		return exact[0], nil
	}
	if len(exact) > 1 {
		return friends.FriendView{}, ambiguousFriendError(q, exact)
	}
	if len(fold) == 1 {
		return fold[0], nil
	}
	if len(fold) > 1 {
		return friends.FriendView{}, ambiguousFriendError(q, fold)
	}
	return friends.FriendView{}, fmt.Errorf("friend %q not found", q)
}

func ambiguousFriendError(query string, matches []friends.FriendView) error {
	parts := make([]string, 0, len(matches))
	for _, f := range matches {
		parts = append(parts, fmt.Sprintf("%s (%s)", f.DeviceID, f.Name))
	}
	return fmt.Errorf("friend %q matches multiple friends: %s (specify device ID)", query, strings.Join(parts, ", "))
}
