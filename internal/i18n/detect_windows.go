//go:build windows

package i18n

import (
	"context"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func detectOSLocale() string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := procutil.CommandContext(
		ctx,
		"powershell",
		"-NoProfile",
		"-NonInteractive",
		"-Command",
		"[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; (Get-UICulture).Name",
	).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}
