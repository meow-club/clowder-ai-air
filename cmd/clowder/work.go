package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func runWorkCLI(args []string, defaultDB string, out io.Writer) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printWorkUsage(out)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "publish", "pub":
		return runWorkPublishCLI(rest, defaultDB, out)
	case "list", "ls":
		return runWorkListCLI(rest, defaultDB, out)
	default:
		printWorkUsage(out)
		return fmt.Errorf("unknown work subcommand %q (expected: publish | list)", sub)
	}
}

func printWorkUsage(w io.Writer) {
	fmt.Fprintln(w, "usage:")
	fmt.Fprintln(w, "  clowder work publish <file> [--slug <id>] [--title \"...\"] [--note \"...\"] [--topic <id>] [--agent <id>] [--silent] [--json]")
	fmt.Fprintln(w, "  clowder work list [--topic <id> | --current] [--kind html|image|doc|media] [--q <query>] [--limit 30] [--json]")
}

func runWorkPublishCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("work publish", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	slug := fs.String("slug", "", "Stable work slug (reusing a slug appends v2/v3)")
	title := fs.String("title", "", "Display title for the work")
	note := fs.String("note", "", "Version note describing what changed")
	topicID := fs.String("topic", os.Getenv("CLOWDER_TOPIC_ID"), "Originating topic ID")
	agentID := fs.String("agent", os.Getenv("CLOWDER_AGENT_ID"), "Publishing agent ID")
	silent := fs.Bool("silent", false, "Do not post an inline work card into the topic")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true, "-slug": true, "--slug": true,
		"-title": true, "--title": true, "-note": true, "--note": true,
		"-topic": true, "--topic": true, "-agent": true, "--agent": true,
	}, map[string]bool{
		"-silent": true, "--silent": true, "-json": true, "--json": true, "-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("usage: clowder work publish <file> [--slug <id>] [--title \"...\"] [--note \"...\"]")
	}

	absPath, f, err := openPublishWorkFile(strings.TrimSpace(fs.Arg(0)))
	if err != nil {
		return err
	}
	defer f.Close()

	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}
	fields := map[string]string{
		"slug": *slug, "title": *title, "note": *note,
		"topicId": *topicID, "agentId": *agentID, "sourcePath": absPath,
	}
	body, err := uploadWorkMultipart(apiURL, absPath, f, fields, *silent)
	if err != nil {
		return err
	}
	return writeWorkPublishResult(body, *asJSON, out)
}

func openPublishWorkFile(rawPath string) (string, *os.File, error) {
	absPath, err := filepath.Abs(rawPath)
	if err != nil {
		return "", nil, fmt.Errorf("resolve file path: %w", err)
	}
	f, err := os.Open(absPath)
	if err != nil {
		return "", nil, fmt.Errorf("open %s: %w", rawPath, err)
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return "", nil, fmt.Errorf("stat %s: %w", rawPath, err)
	}
	if info.IsDir() {
		_ = f.Close()
		return "", nil, fmt.Errorf("%s is a directory; pass a single file to publish", rawPath)
	}
	return absPath, f, nil
}

func uploadWorkMultipart(apiURL, absPath string, f *os.File, fields map[string]string, silent bool) ([]byte, error) {
	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	go func() {
		var wErr error
		defer func() {
			_ = mw.Close()
			if wErr != nil {
				_ = pw.CloseWithError(wErr)
			} else {
				_ = pw.Close()
			}
		}()
		for k, v := range fields {
			if strings.TrimSpace(v) == "" {
				continue
			}
			if err := mw.WriteField(k, strings.TrimSpace(v)); err != nil {
				wErr = err
				return
			}
		}
		if silent {
			if err := mw.WriteField("silent", "1"); err != nil {
				wErr = err
				return
			}
		}
		part, err := mw.CreateFormFile("file", filepath.Base(absPath))
		if err != nil {
			wErr = err
			return
		}
		if _, err := io.Copy(part, f); err != nil {
			wErr = err
		}
	}()

	req, err := http.NewRequest(http.MethodPost, apiURL+"/api/v1/works", pr)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := (&http.Client{Timeout: 60 * time.Second}).Do(req)
	if err != nil {
		return nil, fmt.Errorf("publish work: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, parsePeerHTTPError("work publish", resp.StatusCode, body)
	}
	return body, nil
}

func writeWorkPublishResult(body []byte, asJSON bool, out io.Writer) error {
	var payload struct {
		Work      store.Work        `json:"work"`
		Version   store.WorkVersion `json:"version"`
		MessageID string            `json:"messageId,omitempty"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return fmt.Errorf("decode publish response: %w", err)
	}
	if asJSON {
		var pretty bytes.Buffer
		_ = json.Indent(&pretty, body, "", "  ")
		_, _ = out.Write(pretty.Bytes())
		fmt.Fprintln(out)
		return nil
	}
	fmt.Fprintf(out, "已发布作品：%s（slug=%s, v%d, kind=%s, id=%s）\n",
		payload.Work.Title, payload.Work.Slug, payload.Version.Version, payload.Work.Kind, payload.Work.ID)
	return nil
}

func runWorkListCLI(args []string, defaultDB string, out io.Writer) error {
	fs := flag.NewFlagSet("work list", flag.ContinueOnError)
	fs.SetOutput(out)
	apiFlag := fs.String("api", "", "Clowder API base URL")
	topicFlag := fs.String("topic", "", "Filter by topic ID")
	currentTopic := fs.Bool("current", false, "Only list works from the current topic ($CLOWDER_TOPIC_ID)")
	kind := fs.String("kind", "", "Filter by kind (html|image|doc|media)")
	query := fs.String("q", "", "Search query")
	limit := fs.Int("limit", 30, "Maximum number of works to list")
	asJSON := fs.Bool("json", false, "Output JSON")

	reordered := reorderFlagsFirst(args, map[string]bool{
		"-api": true, "--api": true,
		"-topic": true, "--topic": true,
		"-kind": true, "--kind": true,
		"-q": true, "--q": true,
		"-limit": true, "--limit": true,
	}, map[string]bool{
		"-current": true, "--current": true,
		"-json": true, "--json": true,
		"-h": true, "--help": true,
	})
	if err := fs.Parse(reordered); err != nil {
		return err
	}

	apiURL := resolvePeerAPIURL(*apiFlag, defaultDB)
	if apiURL == "" {
		return fmt.Errorf("missing CLOWDER_API_URL (and no running local clowder daemon found)")
	}

	q := url.Values{}
	tid := strings.TrimSpace(*topicFlag)
	if tid == "" && *currentTopic {
		tid = strings.TrimSpace(os.Getenv("CLOWDER_TOPIC_ID"))
	}
	if tid != "" {
		q.Set("topicId", tid)
	}
	if strings.TrimSpace(*kind) != "" {
		q.Set("kind", strings.TrimSpace(*kind))
	}
	if strings.TrimSpace(*query) != "" {
		q.Set("q", strings.TrimSpace(*query))
	}
	if *limit > 0 {
		q.Set("limit", strconv.Itoa(*limit))
	}

	endpoint := apiURL + "/api/v1/works"
	if enc := q.Encode(); enc != "" {
		endpoint += "?" + enc
	}

	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(endpoint)
	if err != nil {
		return fmt.Errorf("list works: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parsePeerHTTPError("work list", resp.StatusCode, body)
	}

	var payload struct {
		Works []store.Work `json:"works"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return fmt.Errorf("decode works list: %w", err)
	}

	if *asJSON {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		return enc.Encode(payload)
	}

	if len(payload.Works) == 0 {
		fmt.Fprintln(out, "作品库暂无匹配作品。")
		return nil
	}

	fmt.Fprintf(out, "作品列表（共 %d 件）：\n", len(payload.Works))
	for _, w := range payload.Works {
		origin := w.TopicTitle
		if origin == "" {
			origin = "全局"
		}
		fmt.Fprintf(out, "- [%s] %s  (slug=%s, v%d, 来源=%s)\n", w.Kind, w.Title, w.Slug, w.LatestVersion, origin)
	}
	return nil
}
