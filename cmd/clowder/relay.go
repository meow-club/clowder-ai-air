package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/server"
)

func runRelayCLI(args []string, out io.Writer) error {
	fs := flag.NewFlagSet("relay", flag.ContinueOnError)
	fs.SetOutput(out)
	addr := fs.String("addr", "127.0.0.1:8787", "HTTP listen address (put behind Nginx/Caddy HTTPS)")
	token := fs.String("token", "", "optional relay access token (or env CLOWDER_RELAY_TOKEN)")
	if err := fs.Parse(args); err != nil {
		return err
	}

	tok := strings.TrimSpace(*token)
	if tok == "" {
		tok = strings.TrimSpace(os.Getenv("CLOWDER_RELAY_TOKEN"))
	}

	webFS, err := server.EmbeddedWebFS()
	if err != nil {
		return fmt.Errorf("load embedded web assets: %w", err)
	}
	hub := relay.NewHub(tok, webFS, formatVersionString())
	httpSrv := &http.Server{
		Addr:              strings.TrimSpace(*addr),
		Handler:           hub.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	errCh := make(chan error, 1)
	go func() {
		tokState := "off"
		if tok != "" {
			tokState = "enabled"
		}
		log.Printf("Clowder Relay %s listening on %s (access-token: %s, E2EE blind mode)", formatVersionString(), httpSrv.Addr, tokState)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(shutCtx)
		return nil
	}
}
