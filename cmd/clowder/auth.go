package main

import (
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/store"
)

func clientDataPath(fallback string, args []string) string {
	if p := os.Getenv("CLOWDER_DATA_PATH"); p != "" {
		fallback = p
	}
	for i, arg := range args {
		if (arg == "--data" || arg == "-data") && i+1 < len(args) {
			return args[i+1]
		}
		if strings.HasPrefix(arg, "--data=") || strings.HasPrefix(arg, "-data=") {
			_, v, _ := strings.Cut(arg, "=")
			return v
		}
	}
	return fallback
}

// Plain local CLI runs as the OS owner. A delegated CLI must obtain its
// actual identity from the live issuer, never the editable viewer variables.
func cliActor() store.ActorContext {
	if os.Getenv("CLOWDER_AGENT_ID") == "" && os.Getenv("CLOWDER_AGENT_TOKEN") == "" {
		return store.ActorContext{Kind: "owner", ID: "owner"}
	}
	var actor store.ActorContext
	if os.Getenv("CLOWDER_AGENT_TOKEN") != "" {
		client := http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		resp, err := client.Get(strings.TrimRight(os.Getenv("CLOWDER_API_URL"), "/") + "/api/v1/auth/actor")
		if err == nil {
			defer resp.Body.Close()
			if resp.StatusCode == 200 && json.NewDecoder(resp.Body).Decode(&actor) == nil && actor.Kind == "agent" {
				return actor
			}
		}
	}
	return store.ActorContext{Kind: "agent"}
}
