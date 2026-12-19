//go:build darwin

package accounts

import (
	"bytes"
	"context"
	"fmt"
	"time"
)

func (m *Manager) readKeyringPlatform(ctx context.Context, service, account string) ([]byte, bool) {
	args := []string{"find-generic-password", "-s", service}
	if account != "" {
		args = append(args, "-a", account)
	}
	args = append(args, "-w")
	tctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	stdout, _, err := m.runCmdFn(tctx, "", nil, "security", args...)
	if err != nil {
		return nil, false
	}
	out := bytes.TrimSpace(stdout)
	if len(out) == 0 {
		return nil, false
	}
	return out, true
}

func (m *Manager) writeKeyringPlatform(ctx context.Context, service, account string, raw []byte) error {
	payload := bytes.TrimSpace(raw)
	tctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	_, _, err := m.runCmdFn(tctx, "", nil, "security", "add-generic-password", "-U", "-s", service, "-a", account, "-w", string(payload))
	if err != nil {
		return fmt.Errorf("security add-generic-password %s/%s: %w", service, account, err)
	}
	return nil
}
