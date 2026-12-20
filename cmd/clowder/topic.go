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
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func runTopicCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printTopicUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "spawn", "fork", "new":
		return runTopicSpawnCLI(rest, defaultDB, out)
	case "relations", "rel", "children", "ls":
		return runTopicRelationsCLI(rest, defaultDB, out)
	case "tag", "tags":
		return runTopicTagCLI(rest, defaultDB, out)
	case "title", "rename":
		return runTopicTitleCLI(rest, defaultDB, out)
	case "goal", "endless-goal":
		return runTopicGoalCLI(rest, defaultDB, stdin, out)
	default:
		printTopicUsage(out)
		return fmt.Errorf("unknown topic subcommand %q (expected: spawn | relations | tag | title | goal)", sub)
	}
}

func printTopicUsage(w io.Writer) {
	fmt.Fprintln(w, "usage:")
	fmt.Fprintln(w, "  clowder topic spawn <title> [--project <id|name|path>] [--standalone] [--tag <path>] [--to <agentIds>] [--lead <agentId>] [--prompt <text>] [--source-topic <id>] [--json]")
	fmt.Fprintln(w, "  clowder topic relations [--topic <id>] [--json]")
	fmt.Fprintln(w, "  clowder topic tag <list|add|rm|set> [paths...] [--topic <id>] [--json]")
	fmt.Fprintln(w, "  clowder topic title <title> [--topic <id>] [--from <agentId>] [--json]")
	fmt.Fprintln(w, "  clowder topic goal <text|-> [--topic <id>] [--from <agentId>] [--json]")
}

type multiStringFlag []string

func (m *multiStringFlag) String() string { return strings.Join(*m, ",") }
func (m *multiStringFlag) Set(v string) error {
	for _, p := range strings.Split(v, ",") {
		p = strings.TrimSpace(p)
		if p != "" {
			*m = append(*m, p)
		}
	}
	return nil
}

func runTopicSpawnCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("topic spawn", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	sourceTopic := fs.String("source-topic", os.Getenv("CLOWDER_TOPIC_ID"), "Source topic ID")
	sourceMsg := fs.String("source-message", os.Getenv("CLOWDER_MESSAGE_ID"), "Optional source message ID")
	var projects, tags, targets multiStringFlag
	fs.Var(&projects, "project", "Target project ID, name, or directory path (repeatable or comma-separated)")
	standalone := fs.Bool("standalone", false, "Create an independent topic without inheriting source tags, lineage, or lead")
	fs.Var(&tags, "tag", "Multi-level tag path (repeatable or comma-separated)")
	fs.Var(&targets, "to", "Agent ID(s) to wake in the spawned topic")
	leadFlag := fs.String("lead", "", "Optional lead agent ID for the new topic")
	prompt := fs.String("prompt", "", "Initial prompt to send into the spawned topic")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-source-topic": true, "--source-topic": true,
		"-source-message": true, "--source-message": true, "-project": true, "--project": true,
		"-tag": true, "--tag": true, "-to": true, "--to": true, "-lead": true, "--lead": true, "-prompt": true, "--prompt": true,
	}, map[string]bool{"-standalone": true, "--standalone": true, "-json": true, "--json": true, "-h": true, "--help": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	title := strings.TrimSpace(strings.Join(fs.Args(), " "))
	if title == "" {
		return fmt.Errorf("missing topic title (usage: clowder topic spawn \"标题\" [--project <项目>] [--standalone] [--tag \"父/子\"] [--to <id>] [--prompt \"...\"])")
	}
	srcID := strings.TrimSpace(*sourceTopic)
	if srcID == "" {
		return fmt.Errorf("missing source topic ID (set CLOWDER_TOPIC_ID or pass --source-topic <id>)")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}

	agentID := strings.TrimSpace(os.Getenv("CLOWDER_AGENT_ID"))
	payload := engine.SpawnSubtopicRequest{
		SourceTopicID: srcID, SourceMessageID: strings.TrimSpace(*sourceMsg),
		Title: title, ProjectIDs: []string(projects), Standalone: *standalone,
		Tags: []string(tags), Targets: []string(targets), Prompt: strings.TrimSpace(*prompt),
		FromAgent: agentID != "", FromAgentID: agentID,
	}
	if lead := strings.TrimSpace(*leadFlag); lead != "" {
		payload.LeadAgentID = &lead
	}
	return postTopicSpawn(apiURL, srcID, payload, *standalone || len(projects) > 0, *asJSON, out)
}

func postTopicSpawn(apiURL, srcID string, payload engine.SpawnSubtopicRequest, isIndependent, asJSON bool, out io.Writer) error {
	raw, _ := json.Marshal(payload)
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Post(apiURL+"/api/v1/topics/"+url.PathEscape(srcID)+"/spawn", "application/json", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("spawn topic failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	if asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var res engine.SpawnSubtopicResult
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	if isIndependent {
		fmt.Fprintf(out, "已创建新话题：「%s」 (id: %s)\n", res.Topic.Title, res.Topic.ID)
	} else {
		fmt.Fprintf(out, "已创建子话题：「%s」 (id: %s)\n", res.Topic.Title, res.Topic.ID)
	}
	if len(res.Topic.Projects) > 0 {
		names := make([]string, 0, len(res.Topic.Projects))
		for _, p := range res.Topic.Projects {
			names = append(names, p.Name)
		}
		fmt.Fprintf(out, "项目：%s\n", strings.Join(names, ", "))
	}
	if len(res.Topic.Tags) > 0 {
		fmt.Fprintf(out, "标签：%s\n", strings.Join(res.Topic.Tags, ", "))
	}
	if len(res.WokeTargets) > 0 {
		fmt.Fprintf(out, "已唤醒：%s\n", strings.Join(res.WokeTargets, ", "))
	}
	return nil
}

func runTopicRelationsCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("topic relations", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicFlag := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	topicID := strings.TrimSpace(*topicFlag)
	if topicID == "" && fs.NArg() > 0 {
		topicID = strings.TrimSpace(fs.Arg(0))
	}
	if topicID == "" {
		return fmt.Errorf("missing topic ID (set CLOWDER_TOPIC_ID or pass --topic <id>)")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	endpoint := apiURL + "/api/v1/topics/" + url.PathEscape(topicID) + "/relations"
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(endpoint)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("list relations failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var res struct {
		Relations []store.TopicRelation `json:"relations"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	if len(res.Relations) == 0 {
		fmt.Fprintln(out, "暂无关联话题。")
		return nil
	}
	for _, rel := range res.Relations {
		tagPart := ""
		if rel.Tag != "" {
			tagPart = " #" + rel.Tag
		}
		fmt.Fprintf(out, "[%s] %s (%s, %s)%s\n", rel.Role, rel.Topic.Title, rel.Topic.ID, rel.Topic.Status, tagPart)
	}
	return nil
}

func runTopicTagCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprintln(out, "usage: clowder topic tag <list|add|rm|set> [paths...] [--topic <id>] [--json]")
		return nil
	}
	action, rest := args[0], args[1:]
	fs := flag.NewFlagSet("topic tag", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicFlag := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(rest, map[string]bool{
		"-api": true, "--api": true, "-topic": true, "--topic": true,
	}, map[string]bool{"-json": true, "--json": true, "-h": true, "--help": true})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	topicID := strings.TrimSpace(*topicFlag)
	if topicID == "" {
		return fmt.Errorf("missing topic ID (set CLOWDER_TOPIC_ID or pass --topic <id>)")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	client := &http.Client{Timeout: 10 * time.Second}
	curTags, err := fetchTopicTags(client, apiURL, topicID)
	if err != nil {
		return err
	}
	if action == "list" || action == "ls" {
		return writeTopicTagList(curTags, *asJSON, out)
	}
	nextTags, err := computeNextTopicTags(action, curTags, fs.Args())
	if err != nil {
		return err
	}
	return putTopicTags(client, apiURL, topicID, nextTags, *asJSON, out)
}

func fetchTopicTags(client *http.Client, apiURL, topicID string) ([]string, error) {
	resp, err := client.Get(apiURL + "/api/v1/topics/" + url.PathEscape(topicID))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("get topic failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var detail struct {
		Topic store.Topic `json:"topic"`
	}
	if err := json.Unmarshal(body, &detail); err != nil {
		return nil, err
	}
	return append([]string(nil), detail.Topic.Tags...), nil
}

func writeTopicTagList(tags []string, asJSON bool, out io.Writer) error {
	if asJSON {
		b, _ := json.Marshal(tags)
		fmt.Fprintln(out, string(b))
		return nil
	}
	if len(tags) == 0 {
		fmt.Fprintln(out, "（无标签）")
		return nil
	}
	for _, tg := range tags {
		fmt.Fprintf(out, "#%s\n", tg)
	}
	return nil
}

func computeNextTopicTags(action string, curTags, args []string) ([]string, error) {
	switch action {
	case "add":
		if len(args) == 0 {
			return nil, fmt.Errorf("usage: clowder topic tag add <path> [more...]")
		}
		return append(curTags, args...), nil
	case "rm", "remove", "del":
		if len(args) == 0 {
			return nil, fmt.Errorf("usage: clowder topic tag rm <path> [more...]")
		}
		rmSet := map[string]bool{}
		for _, a := range args {
			if norm := store.NormalizeTagPath(a); norm != "" {
				rmSet[norm] = true
			}
		}
		filtered := make([]string, 0, len(curTags))
		for _, tg := range curTags {
			if !rmSet[tg] {
				filtered = append(filtered, tg)
			}
		}
		return filtered, nil
	case "set":
		return append([]string(nil), args...), nil
	default:
		return nil, fmt.Errorf("unknown tag action %q (expected: list | add | rm | set)", action)
	}
}

func putTopicTags(client *http.Client, apiURL, topicID string, nextTags []string, asJSON bool, out io.Writer) error {
	raw, _ := json.Marshal(map[string]any{"tags": store.NormalizeTagPaths(nextTags)})
	req, err := http.NewRequest(http.MethodPut, apiURL+"/api/v1/topics/"+url.PathEscape(topicID)+"/tags", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return fmt.Errorf("update tags failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	if asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var updated store.Topic
	if err := json.Unmarshal(body, &updated); err != nil {
		return err
	}
	if len(updated.Tags) == 0 {
		fmt.Fprintln(out, "已清空标签。")
	} else {
		fmt.Fprintf(out, "当前标签：%s\n", strings.Join(updated.Tags, ", "))
	}
	return nil
}

func runTopicTitleCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("topic title", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicFlag := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	fromFlag := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Sender agent ID (empty for manual rename)")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
		"-from": true, "--from": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	title := strings.TrimSpace(strings.Join(fs.Args(), " "))
	if title == "" {
		return fmt.Errorf("missing title (usage: clowder topic title \"简短准确标题\" [--topic <id>])")
	}
	topicID := strings.TrimSpace(*topicFlag)
	if topicID == "" {
		return fmt.Errorf("missing topic ID (set CLOWDER_TOPIC_ID or pass --topic <id>)")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}

	raw, err := json.Marshal(map[string]any{
		"title":       title,
		"fromAgentId": strings.TrimSpace(*fromFlag),
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPut, apiURL+"/api/v1/topics/"+url.PathEscape(topicID)+"/title", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return parsePeerHTTPError("topic title", resp.StatusCode, body)
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var res struct {
		Topic   store.Topic `json:"topic"`
		Applied bool        `json:"applied"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	if res.Applied {
		fmt.Fprintf(out, "已更新话题标题：「%s」\n", res.Topic.Title)
	} else if res.Topic.TitleSource == store.TitleSourceManual {
		fmt.Fprintf(out, "话题标题已由人类手动设定，未覆盖（当前：「%s」）\n", res.Topic.Title)
	} else {
		fmt.Fprintf(out, "话题标题未变化：「%s」\n", res.Topic.Title)
	}
	return nil
}

func runTopicGoalCLI(args []string, defaultDB string, stdin io.Reader, out io.Writer) error {
	fs := flag.NewFlagSet("topic goal", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicFlag := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Topic ID")
	fromFlag := fs.String("from", os.Getenv("CLOWDER_AGENT_ID"), "Sender agent ID (empty for manual update)")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
		"-from": true, "--from": true,
	}, map[string]bool{
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	rest := fs.Args()
	var goal string
	if len(rest) == 1 && rest[0] == "-" {
		if stdin == nil {
			stdin = os.Stdin
		}
		b, err := io.ReadAll(io.LimitReader(stdin, 64*1024))
		if err != nil {
			return fmt.Errorf("read goal from stdin: %w", err)
		}
		goal = string(b)
	} else {
		goal = strings.Join(rest, " ")
	}
	goal = strings.TrimSpace(goal)
	if goal == "" {
		return fmt.Errorf("missing goal text (usage: clowder topic goal \"目标文本\" [--topic <id>])")
	}
	topicID := strings.TrimSpace(*topicFlag)
	if topicID == "" {
		return fmt.Errorf("missing topic ID (set CLOWDER_TOPIC_ID or pass --topic <id>)")
	}
	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}

	raw, err := json.Marshal(map[string]any{
		"goal":        goal,
		"fromAgentId": strings.TrimSpace(*fromFlag),
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPut, apiURL+"/api/v1/topics/"+url.PathEscape(topicID)+"/endless-goal", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return parsePeerHTTPError("topic goal", resp.StatusCode, body)
	}
	if *asJSON {
		_, err = fmt.Fprintln(out, strings.TrimSpace(string(body)))
		return err
	}
	var res struct {
		Topic   store.Topic `json:"topic"`
		Applied bool        `json:"applied"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return err
	}
	if res.Applied {
		fmt.Fprintln(out, "已设定本话题无穷模式目标（已对 Agent 锁定为只读）。")
	} else {
		fmt.Fprintln(out, "本话题无穷模式目标已锁定且对 Agent 只读，未覆盖。")
	}
	return nil
}
