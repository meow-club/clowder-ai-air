package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

type groupFileSliceFlag []string

func (s *groupFileSliceFlag) String() string { return strings.Join(*s, ",") }
func (s *groupFileSliceFlag) Set(v string) error {
	if t := strings.TrimSpace(v); t != "" {
		*s = append(*s, t)
	}
	return nil
}

func runGroupCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprintln(out, `用法: clowder group <子命令> [参数]

子命令:
  list                                   查看已加入的猫猫群与成员
  create <群名> [--invite 好友1,好友2]   拉一个无群主猫猫群
  invite <群ID或名> <好友1> [好友2...]   平等拉好友进群
  send <群ID或名> [--file 路径]... "消息" 向群里发对话或加密文件
  leave <群ID或名>                       退出群聊（全员退出自动解散）`)
		return nil
	}

	apiBase := strings.TrimRight(resolvePeerAPIURL("", defaultDB), "/")
	if apiBase == "" {
		return fmt.Errorf("clowder 服务未运行（未检测到 CLOWDER_API_URL）")
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	rest := args[1:]

	switch sub {
	case "list", "ls":
		var snap struct {
			Groups []struct {
				ID      string `json:"id"`
				Name    string `json:"name"`
				Members []struct {
					DisplayName string `json:"displayName"`
					Online      bool   `json:"online"`
					Cats        []struct {
						Name string `json:"name"`
					} `json:"cats"`
				} `json:"members"`
			} `json:"groups"`
		}
		if err := groupCLIRequest(http.MethodGet, apiBase+"/api/v1/groups", nil, &snap); err != nil {
			return err
		}
		if len(snap.Groups) == 0 {
			fmt.Fprintln(out, "暂未加入任何猫猫群（用 clowder group create <群名> 创建一个）。")
			return nil
		}
		for _, g := range snap.Groups {
			fmt.Fprintf(out, "%s  %s (%d 人)\n", g.ID, g.Name, len(g.Members))
			for _, m := range g.Members {
				st := "离线"
				if m.Online {
					st = "在线"
				}
				cats := make([]string, 0, len(m.Cats))
				for _, c := range m.Cats {
					cats = append(cats, c.Name)
				}
				fmt.Fprintf(out, "  - %s [%s] 猫: %s\n", m.DisplayName, st, strings.Join(cats, "、"))
			}
		}
		return nil

	case "create":
		fs := flag.NewFlagSet("group create", flag.ContinueOnError)
		fs.SetOutput(out)
		inviteCSV := fs.String("invite", "", "comma-separated friend names or device IDs")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		name := strings.TrimSpace(strings.Join(fs.Args(), " "))
		if name == "" {
			return fmt.Errorf("请提供群名称")
		}
		var friends []string
		for _, part := range strings.Split(*inviteCSV, ",") {
			if p := strings.TrimSpace(part); p != "" {
				friends = append(friends, p)
			}
		}
		var created struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		}
		if err := groupCLIRequest(http.MethodPost, apiBase+"/api/v1/groups", map[string]any{
			"name":            name,
			"friendDeviceIds": friends,
		}, &created); err != nil {
			return err
		}
		fmt.Fprintf(out, "已创建猫猫群「%s」（%s）\n", created.Name, created.ID)
		return nil

	case "invite":
		if len(rest) < 2 {
			return fmt.Errorf("用法: clowder group invite <群ID或名> <好友1> [好友2...]")
		}
		groupQuery := rest[0]
		if err := groupCLIRequest(http.MethodPost, apiBase+"/api/v1/groups/"+url.PathEscape(groupQuery)+"/invite", map[string]any{
			"friendDeviceIds": rest[1:],
		}, nil); err != nil {
			return err
		}
		fmt.Fprintf(out, "已发送群邀请：%s\n", strings.Join(rest[1:], "、"))
		return nil

	case "send":
		fs := flag.NewFlagSet("group send", flag.ContinueOnError)
		fs.SetOutput(out)
		var files groupFileSliceFlag
		fs.Var(&files, "file", "local file path to encrypt and share into the group (repeatable)")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		pos := fs.Args()
		if len(pos) < 1 {
			return fmt.Errorf("用法: clowder group send <群ID或名> [--file 路径]... \"消息\"")
		}
		groupQuery := pos[0]
		text := strings.TrimSpace(strings.Join(pos[1:], " "))
		absFiles := make([]string, 0, len(files))
		for _, fp := range files {
			abs, err := filepath.Abs(fp)
			if err != nil {
				return err
			}
			absFiles = append(absFiles, abs)
		}
		var res struct {
			Seq   int64 `json:"seq"`
			Files int   `json:"files"`
		}
		if err := groupCLIRequest(http.MethodPost, apiBase+"/api/v1/groups/"+url.PathEscape(groupQuery)+"/messages", map[string]any{
			"text":      text,
			"filePaths": absFiles,
			"agentId":   strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID")),
			"topicId":   strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID")),
		}, &res); err != nil {
			return err
		}
		fmt.Fprintf(out, "已发送至猫猫群（seq=%d，附件=%d）\n", res.Seq, res.Files)
		return nil

	case "leave":
		if len(rest) < 1 {
			return fmt.Errorf("用法: clowder group leave <群ID或名>")
		}
		var res struct {
			Dissolved bool `json:"dissolved"`
		}
		if err := groupCLIRequest(http.MethodPost, apiBase+"/api/v1/groups/"+url.PathEscape(rest[0])+"/leave", map[string]any{}, &res); err != nil {
			return err
		}
		if res.Dissolved {
			fmt.Fprintln(out, "已退出猫猫群（你是最后一位成员，房间已自动解散并销毁）")
		} else {
			fmt.Fprintln(out, "已退出猫猫群")
		}
		return nil

	default:
		return fmt.Errorf("未知子命令 %q，运行 clowder group --help 查看用法", sub)
	}
}

func groupCLIRequest(method, rawURL string, payload any, out any) error {
	var body io.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, rawURL, body)
	if err != nil {
		return err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("%s", strings.TrimSpace(string(raw)))
	}
	if out != nil && len(bytes.TrimSpace(raw)) > 0 {
		return json.Unmarshal(raw, out)
	}
	return nil
}
