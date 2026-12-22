//go:build windows || (darwin && !ios && !purego)

package main

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestWKCapabilities(t *testing.T) {
	for _, tool := range []string{"browser_upload", "browser_network", "browser_cookies", "browser_screenshot", "browser_console"} {
		r := browserRequest{Tool: tool}
		r.Args.FullPage = true
		r.Args.Level = "network"
		err := wkExecute(t.Context(), r, browserMap{}, nil)
		if err == nil || !strings.HasPrefix(err.Error(), "UNSUPPORTED:") || !strings.Contains(err.Error(), "Chrome") {
			t.Errorf("%s: %v", tool, err)
		}
	}
}
func TestWKViewportAndWait(t *testing.T) {
	out := browserMap{}
	r := browserRequest{Tool: "browser_screenshot"}
	err := wkExecute(t.Context(), r, out, func(context.Context, string) (string, error) { return "iVBORw0KGgo=", nil })
	if err != nil || out["image"].(browserMap)["mimeType"] != "image/png" {
		t.Fatalf("%v %v", out, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	r.Tool = "browser_wait"
	r.Args.Seconds = 1
	if err := wkExecute(ctx, r, out, nil); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
