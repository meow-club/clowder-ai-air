package scheduler

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	clowderruntime "github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	DefaultCheckTimeoutSec = 30
	MaxCheckTimeoutSec     = 300
	maxCheckStdoutBytes    = 16 * 1024
	maxCheckStderrBytes    = 8 * 1024
)

const (
	CheckStatusMatched = "matched"
	CheckStatusSkipped = "skipped"
	CheckStatusError   = "error"
)

// CheckResult captures the outcome of running a schedule's pre-flight check script.
//
// Exit code contract:
//   - 0      -> matched (wake agents and pass stdout as context)
//   - 1      -> skipped (condition not met; silent no-op, zero token cost)
//   - >= 2 / timeout / spawn error -> error (surface error without waking agents)
type CheckResult struct {
	Status     string `json:"status"`
	ExitCode   int    `json:"exitCode"`
	Stdout     string `json:"stdout,omitempty"`
	Stderr     string `json:"stderr,omitempty"`
	Summary    string `json:"summary"`
	DurationMS int64  `json:"durationMs"`
	Truncated  bool   `json:"truncated,omitempty"`
	TimedOut   bool   `json:"timedOut,omitempty"`
	WorkingDir string `json:"workingDir,omitempty"`
}

// limitedBuffer keeps up to limit bytes while silently draining any further writes
// so a chatty subprocess never blocks or receives SIGPIPE on stdout/stderr.
type limitedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if l.buf.Len() < l.limit {
		remain := l.limit - l.buf.Len()
		if len(p) <= remain {
			l.buf.Write(p)
		} else {
			l.buf.Write(p[:remain])
			l.truncated = true
		}
	} else if len(p) > 0 {
		l.truncated = true
	}
	return len(p), nil
}

func (l *limitedBuffer) String() string {
	return strings.TrimSpace(l.buf.String())
}

// NormalizeCheckTimeout clamps timeout seconds to [1, MaxCheckTimeoutSec], defaulting to DefaultCheckTimeoutSec.
func NormalizeCheckTimeout(sec int) int {
	if sec <= 0 {
		return DefaultCheckTimeoutSec
	}
	if sec > MaxCheckTimeoutSec {
		return MaxCheckTimeoutSec
	}
	return sec
}

func expandHomePath(raw string) string {
	p := strings.TrimSpace(raw)
	if p == "" {
		return ""
	}
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if p == "~" {
				return home
			}
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

func resolveCheckWorkingDir(projectPaths []string) string {
	for _, raw := range projectPaths {
		p := expandHomePath(raw)
		if p == "" {
			continue
		}
		if st, err := os.Stat(p); err == nil && st.IsDir() {
			return p
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return home
	}
	return ""
}

// RunCheck executes a schedule's pre-flight condition script locally without waking any agent.
func RunCheck(ctx context.Context, sc store.Schedule) CheckResult {
	script := strings.TrimSpace(sc.CheckCmd)
	if script == "" {
		return CheckResult{Status: CheckStatusMatched, Summary: "未配置前置条件"}
	}

	clowderruntime.HydrateProcessPATH(false)
	timeoutSec := NormalizeCheckTimeout(sc.CheckTimeoutSec)
	runCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
	defer cancel()

	cmd, wd := buildScheduleCheckCmd(runCtx, sc, script)
	stdout := &limitedBuffer{limit: maxCheckStdoutBytes}
	stderr := &limitedBuffer{limit: maxCheckStderrBytes}
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	start := time.Now()
	err := cmd.Run()
	durMS := time.Since(start).Milliseconds()

	outStr := stdout.String()
	errStr := stderr.String()
	if stdout.truncated && outStr != "" {
		outStr += "\n…（输出超过 16KB 已截断）"
	}
	res := CheckResult{
		Stdout: outStr, Stderr: errStr, DurationMS: durMS,
		Truncated: stdout.truncated || stderr.truncated, WorkingDir: wd,
	}
	return classifyCheckResult(res, runCtx.Err(), err, timeoutSec)
}

func buildScheduleCheckCmd(runCtx context.Context, sc store.Schedule, script string) (*exec.Cmd, string) {
	var cmd *exec.Cmd
	if goruntime.GOOS == "windows" {
		psScript := "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; " + script
		cmd = procutil.CommandContextTree(runCtx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", psScript)
	} else {
		cmd = procutil.CommandContextTree(runCtx, "/bin/sh", "-c", script)
	}
	wd := resolveCheckWorkingDir(sc.ProjectPaths)
	if wd != "" {
		cmd.Dir = wd
	}
	env := append([]string(nil), os.Environ()...)
	if sc.ID != "" {
		env = append(env, "CLOWDER_SCHEDULE_ID="+sc.ID)
	}
	if strings.TrimSpace(sc.Name) != "" {
		env = append(env, "CLOWDER_SCHEDULE_NAME="+strings.TrimSpace(sc.Name))
	}
	if strings.TrimSpace(sc.TopicID) != "" {
		env = append(env, "CLOWDER_SCHEDULE_TOPIC_ID="+strings.TrimSpace(sc.TopicID))
	}
	if sc.LastRunAt != nil && !sc.LastRunAt.IsZero() {
		env = append(env, "CLOWDER_SCHEDULE_LAST_RUN="+sc.LastRunAt.UTC().Format(time.RFC3339))
	}
	cmd.Env = env
	return cmd, wd
}

func classifyCheckResult(res CheckResult, ctxErr, runErr error, timeoutSec int) CheckResult {
	if errors.Is(ctxErr, context.DeadlineExceeded) {
		res.Status = CheckStatusError
		res.ExitCode = 124
		res.TimedOut = true
		res.Summary = fmt.Sprintf("检查脚本超时（%ds）", timeoutSec)
		return res
	}
	if runErr == nil {
		res.Status = CheckStatusMatched
		res.ExitCode = 0
		if line := firstCheckLine(res.Stdout, 120); line != "" {
			res.Summary = line
		} else {
			res.Summary = "条件命中（退出码 0）"
		}
		return res
	}
	var exitErr *exec.ExitError
	if errors.As(runErr, &exitErr) {
		code := exitErr.ExitCode()
		res.ExitCode = code
		if code == 1 {
			res.Status = CheckStatusSkipped
			if line := firstCheckLine(res.Stdout, 120); line != "" {
				res.Summary = line
			} else if line := firstCheckLine(res.Stderr, 120); line != "" {
				res.Summary = line
			} else {
				res.Summary = "未命中（退出码 1）"
			}
			return res
		}
		res.Status = CheckStatusError
		detail := firstCheckLine(res.Stderr, 120)
		if detail == "" {
			detail = firstCheckLine(res.Stdout, 120)
		}
		if detail != "" {
			res.Summary = fmt.Sprintf("脚本异常（退出码 %d）：%s", code, detail)
		} else {
			res.Summary = fmt.Sprintf("脚本异常（退出码 %d）", code)
		}
		return res
	}
	res.Status = CheckStatusError
	res.ExitCode = -1
	res.Summary = fmt.Sprintf("启动检查脚本失败：%s", firstCheckLine(runErr.Error(), 120))
	return res
}

func firstCheckLine(text string, maxRunes int) string {
	text = strings.TrimSpace(text)
	if text == "" {
		return ""
	}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		runes := []rune(line)
		if len(runes) > maxRunes {
			return string(runes[:maxRunes]) + "…"
		}
		return line
	}
	return ""
}
