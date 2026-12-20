package websearch

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/net/html"
)

func isPrivateIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	return ip.IsLoopback() ||
		ip.IsPrivate() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() ||
		ip.IsUnspecified()
}

func (s *Service) newFetchClient() *http.Client {
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	transport := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if s.allowPrivateFetch {
				return dialer.DialContext(ctx, network, addr)
			}
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			for _, ipAddr := range ips {
				if isPrivateIP(ipAddr.IP) {
					return nil, fmt.Errorf("blocked private/local address %s", ipAddr.IP.String())
				}
			}
			if len(ips) == 0 {
				return nil, fmt.Errorf("could not resolve host %s", host)
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
		},
	}
	return &http.Client{
		Timeout:   defaultFetchTimeout,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 8 {
				return errors.New("too many redirects")
			}
			if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
				return fmt.Errorf("blocked redirect scheme %q", req.URL.Scheme)
			}
			return nil
		},
	}
}

// Fetch downloads a public http(s) URL, converts HTML into readable Markdown with links,
// and supports paginated continuation via offset / max_chars.
func (s *Service) Fetch(ctx context.Context, req FetchRequest) (FetchResponse, error) {
	rawURL := strings.TrimSpace(req.URL)
	if rawURL == "" {
		return FetchResponse{}, errors.New("url is required")
	}
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return FetchResponse{}, fmt.Errorf("invalid http(s) url %q", rawURL)
	}
	if !s.allowPrivateFetch {
		host := u.Hostname()
		if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".local") {
			return FetchResponse{}, fmt.Errorf("blocked local host %q", host)
		}
		if ip := net.ParseIP(host); ip != nil && isPrivateIP(ip) {
			return FetchResponse{}, fmt.Errorf("blocked private/local IP %q", host)
		}
	}

	maxChars := req.MaxChars
	if maxChars <= 0 {
		maxChars = defaultFetchChars
	}
	if maxChars > maxFetchChars {
		maxChars = maxFetchChars
	}
	offset := req.Offset
	if offset < 0 {
		offset = 0
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return FetchResponse{}, err
	}
	httpReq.Header.Set("User-Agent", "Mozilla/5.0 (compatible; Clowder-AI/2.0)")
	httpReq.Header.Set("Accept", "text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9,*/*;q=0.5")

	client := s.newFetchClient()
	resp, err := client.Do(httpReq)
	if err != nil {
		return FetchResponse{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return FetchResponse{}, fmt.Errorf("fetch HTTP %d %s", resp.StatusCode, resp.Status)
	}

	mediaType, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if mediaType == "" {
		mediaType = "text/plain"
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxFetchBodyBytes))
	if err != nil {
		return FetchResponse{}, err
	}

	var full string
	switch {
	case mediaType == "text/html" || mediaType == "application/xhtml+xml":
		full = htmlToMarkdown(body, resp.Request.URL)
	case strings.HasPrefix(mediaType, "text/") || mediaType == "application/json" || mediaType == "application/xml":
		if !utf8.Valid(body) {
			return FetchResponse{}, errors.New("binary or non-UTF-8 response")
		}
		full = strings.TrimSpace(string(body))
	default:
		return FetchResponse{}, fmt.Errorf("unsupported content-type %q", mediaType)
	}

	runes := []rune(full)
	total := len(runes)
	if offset >= total {
		return FetchResponse{
			URL:         resp.Request.URL.String(),
			ContentType: mediaType,
			Text:        "",
			Offset:      offset,
			TotalChars:  total,
		}, nil
	}
	end := offset + maxChars
	nextOffset := 0
	if end < total {
		nextOffset = end
	} else {
		end = total
	}
	return FetchResponse{
		URL:         resp.Request.URL.String(),
		ContentType: mediaType,
		Text:        string(runes[offset:end]),
		Offset:      offset,
		TotalChars:  total,
		NextOffset:  nextOffset,
	}, nil
}

func htmlToMarkdown(raw []byte, baseURL *url.URL) string {
	doc, err := html.Parse(bytes.NewReader(raw))
	if err != nil {
		return cleanPlain(string(raw))
	}

	var sb strings.Builder
	if title := extractHTMLTitle(doc); title != "" {
		sb.WriteString("# ")
		sb.WriteString(title)
		sb.WriteString("\n\n")
	}
	walkHTMLMarkdown(&sb, doc, baseURL, false)
	return collapseMarkdownBlanks(sb.String())
}

func extractHTMLTitle(n *html.Node) string {
	if n.Type == html.ElementNode && n.Data == "title" && n.FirstChild != nil {
		return cleanPlain(n.FirstChild.Data)
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if t := extractHTMLTitle(c); t != "" {
			return t
		}
	}
	return ""
}

func walkHTMLMarkdown(sb *strings.Builder, n *html.Node, baseURL *url.URL, inPre bool) {
	switch n.Type {
	case html.TextNode:
		appendMarkdownText(sb, n.Data, inPre)
		return
	case html.ElementNode:
		if walkHTMLElement(sb, n, baseURL, inPre) {
			return
		}
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		walkHTMLMarkdown(sb, c, baseURL, inPre)
	}
}

func appendMarkdownText(sb *strings.Builder, data string, inPre bool) {
	if inPre {
		sb.WriteString(data)
		return
	}
	txt := strings.Join(strings.Fields(data), " ")
	if txt == "" {
		return
	}
	if sb.Len() > 0 {
		last := sb.String()[sb.Len()-1]
		if last != '\n' && last != ' ' && last != '(' && last != '[' {
			sb.WriteByte(' ')
		}
	}
	sb.WriteString(txt)
}

func walkHTMLElement(sb *strings.Builder, n *html.Node, baseURL *url.URL, inPre bool) bool {
	tag := strings.ToLower(n.Data)
	switch tag {
	case "script", "style", "noscript", "svg", "iframe", "template", "head":
		return true
	case "h1", "h2", "h3", "h4", "h5", "h6":
		sb.WriteString("\n\n")
		sb.WriteString(strings.Repeat("#", int(tag[1]-'0')))
		sb.WriteByte(' ')
		walkHTMLChildren(sb, n, baseURL, false)
		sb.WriteString("\n\n")
		return true
	case "p", "div", "section", "article", "blockquote", "tr":
		sb.WriteString("\n")
		walkHTMLChildren(sb, n, baseURL, inPre)
		sb.WriteString("\n")
		return true
	case "br":
		sb.WriteByte('\n')
		return true
	case "li":
		sb.WriteString("\n- ")
		walkHTMLChildren(sb, n, baseURL, false)
		return true
	case "pre":
		sb.WriteString("\n```\n")
		walkHTMLChildren(sb, n, baseURL, true)
		sb.WriteString("\n```\n")
		return true
	case "code":
		if !inPre {
			sb.WriteByte('`')
		}
		walkHTMLChildren(sb, n, baseURL, inPre)
		if !inPre {
			sb.WriteByte('`')
		}
		return true
	case "a":
		walkHTMLLink(sb, n, baseURL)
		return true
	default:
		return false
	}
}

func walkHTMLChildren(sb *strings.Builder, n *html.Node, baseURL *url.URL, inPre bool) {
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		walkHTMLMarkdown(sb, c, baseURL, inPre)
	}
}

func walkHTMLLink(sb *strings.Builder, n *html.Node, baseURL *url.URL) {
	href := ""
	for _, a := range n.Attr {
		if a.Key == "href" {
			href = strings.TrimSpace(a.Val)
			break
		}
	}
	if baseURL != nil && href != "" && !strings.HasPrefix(href, "#") && !strings.HasPrefix(strings.ToLower(href), "javascript:") {
		if resolved, err := baseURL.Parse(href); err == nil {
			href = resolved.String()
		}
	}
	oldLen := sb.Len()
	walkHTMLChildren(sb, n, baseURL, false)
	label := strings.TrimSpace(sb.String()[oldLen:])
	if href != "" && label != "" && label != href {
		prefix := sb.String()[:oldLen]
		sb.Reset()
		sb.WriteString(prefix)
		if len(prefix) > 0 && prefix[len(prefix)-1] != '\n' && prefix[len(prefix)-1] != ' ' {
			sb.WriteByte(' ')
		}
		sb.WriteString("[")
		sb.WriteString(label)
		sb.WriteString("](")
		sb.WriteString(href)
		sb.WriteString(")")
	}
}

func collapseMarkdownBlanks(s string) string {
	lines := strings.Split(s, "\n")
	var out []string
	blankCount := 0
	for _, line := range lines {
		t := strings.TrimRight(line, " \t")
		if t == "" {
			blankCount++
			if blankCount <= 1 {
				out = append(out, "")
			}
			continue
		}
		blankCount = 0
		out = append(out, t)
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}
