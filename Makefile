.PHONY: test test-windows-compile test-windows build build-web install run dev desktop-macos install-desktop-macos desktop-windows desktop-linux release-local deploy-relay health-check health-hotspots health-ratchet health-report deploy-health

VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
APP_VERSION ?= $(shell echo "$(VERSION)" | grep -Eo '^[vV]?[0-9]+\.[0-9]+\.[0-9]+' | sed 's/^[vV]//' | grep . || echo 2.0.0)
COMMIT  ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo none)
DATE    ?= $(shell date -u +%Y-%m-%dT%H:%M:%SZ)
LDFLAGS := -s -w -X main.version=$(VERSION) -X main.commit=$(COMMIT) -X main.buildDate=$(DATE)
INSTALL_DIR ?= $(HOME)/.local/bin
WAILS3  ?= $(or $(shell command -v wails3 2>/dev/null),$(wildcard $(shell go env GOPATH)/bin/wails3),go run github.com/wailsapp/wails/v3/cmd/wails3@v3.1.0)
SKIP_WEB_BUILD ?= 0
WEB_BUILD_DEP := $(if $(filter 1 true yes,$(SKIP_WEB_BUILD)),,build-web)
HOST_ARCH := $(shell go env GOARCH)
MAC_ARCH ?= $(HOST_ARCH)
MAC_CLANG_ARCH := $(if $(filter amd64,$(MAC_ARCH)),x86_64,$(MAC_ARCH))
WIN_ARCH ?= amd64
LINUX_ARCH ?= amd64

test: health-check test-windows-compile
	go vet ./cmd/clowder ./internal/...
	go test -race ./...

test-windows-compile:
	CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build ./cmd/clowder ./cmd/clowder-desktop ./internal/...

# Run native Windows `go test` (and optional build) on a remote Windows host via SSH.
# Usage: make test-windows [PKGS="./internal/applog"] [FLAGS="-v -count=1"] [WIN_TEST_HOST=...] [WIN_TEST_JUMP=...]
test-windows:
	bash scripts/test-windows.sh $(FLAGS) $(PKGS)

build-web:
	cd web && pnpm install && pnpm build
	rm -rf internal/server/webdist/*
	cp -R web/dist/* internal/server/webdist/

build: build-web
	mkdir -p bin
	go build -ldflags "$(LDFLAGS)" -o bin/clowder ./cmd/clowder

install: build
	mkdir -p "$(INSTALL_DIR)"
	cp bin/clowder "$(INSTALL_DIR)/.clowder.tmp"
	chmod 0755 "$(INSTALL_DIR)/.clowder.tmp"
	mv -f "$(INSTALL_DIR)/.clowder.tmp" "$(INSTALL_DIR)/clowder"
	@echo "Installed $(VERSION) to $(INSTALL_DIR)/clowder"

run:
	go run ./cmd/clowder

desktop-macos: $(WEB_BUILD_DEP)
	@test -f internal/server/webdist/index.html || (echo "missing internal/server/webdist/index.html (run build-web first)" >&2; exit 1)
	mkdir -p bin
	MACOSX_DEPLOYMENT_TARGET=13.0 CGO_ENABLED=1 GOOS=darwin GOARCH=$(MAC_ARCH) \
		CGO_CFLAGS="-mmacosx-version-min=13.0 -arch $(MAC_CLANG_ARCH)" \
		CGO_LDFLAGS="-mmacosx-version-min=13.0 -arch $(MAC_CLANG_ARCH)" \
		go build -tags production -trimpath -ldflags "$(LDFLAGS)" -o "bin/clowder-desktop" ./cmd/clowder-desktop
	CGO_ENABLED=0 GOOS=darwin GOARCH=$(MAC_ARCH) go build -trimpath -ldflags "$(LDFLAGS)" -o "bin/clowder" ./cmd/clowder
	rm -rf "bin/Clowder AI.app" "bin/dmg-stage" "bin/Clowder-AI-darwin-$(MAC_ARCH).dmg"
	mkdir -p "bin/Clowder AI.app/Contents/MacOS" "bin/Clowder AI.app/Contents/Resources/bin"
	sed 's/__VERSION__/$(APP_VERSION)/g' build/desktop/darwin/Info.plist > "bin/Clowder AI.app/Contents/Info.plist"
	cp build/desktop/darwin/icons.icns "bin/Clowder AI.app/Contents/Resources/icons.icns"
	cp "bin/clowder-desktop" "bin/Clowder AI.app/Contents/MacOS/clowder-desktop"
	cp "bin/clowder" "bin/Clowder AI.app/Contents/Resources/bin/clowder"
	chmod 0755 "bin/Clowder AI.app/Contents/MacOS/clowder-desktop" "bin/Clowder AI.app/Contents/Resources/bin/clowder"
	xattr -cr "bin/Clowder AI.app"
	codesign --force --deep --sign - "bin/Clowder AI.app"
	mkdir -p "bin/dmg-stage"
	cp -R "bin/Clowder AI.app" "bin/dmg-stage/"
	ln -s /Applications "bin/dmg-stage/Applications"
	hdiutil create -volname "Clowder AI" -srcfolder "bin/dmg-stage" -ov -format UDZO "bin/Clowder-AI-darwin-$(MAC_ARCH).dmg"
	rm -rf "bin/dmg-stage"
	@echo "Built bin/Clowder AI.app and bin/Clowder-AI-darwin-$(MAC_ARCH).dmg"

install-desktop-macos: desktop-macos
	rm -rf "/Applications/.Clowder AI.app.new"
	cp -R "bin/Clowder AI.app" "/Applications/.Clowder AI.app.new"
	xattr -cr "/Applications/.Clowder AI.app.new"
	rm -rf "/Applications/Clowder AI.app"
	mv "/Applications/.Clowder AI.app.new" "/Applications/Clowder AI.app"
	@echo "Installed /Applications/Clowder AI.app"

desktop-windows: $(WEB_BUILD_DEP)
	@test -f internal/server/webdist/index.html || (echo "missing internal/server/webdist/index.html (run build-web first)" >&2; exit 1)
	mkdir -p "bin/windows-$(WIN_ARCH)"
	$(WAILS3) generate syso -arch $(WIN_ARCH) \
		-icon build/desktop/windows/icon.ico \
		-manifest build/desktop/windows/wails.exe.manifest \
		-info build/desktop/windows/info.json \
		-out "cmd/clowder-desktop/rsrc_windows_$(WIN_ARCH).syso"
	CGO_ENABLED=0 GOOS=windows GOARCH=$(WIN_ARCH) \
		go build -tags production -trimpath -ldflags "$(LDFLAGS) -H windowsgui" -o "bin/windows-$(WIN_ARCH)/clowder-desktop.exe" ./cmd/clowder-desktop; \
		status=$$?; rm -f "cmd/clowder-desktop/rsrc_windows_$(WIN_ARCH).syso"; exit $$status
	CGO_ENABLED=0 GOOS=windows GOARCH=$(WIN_ARCH) \
		go build -trimpath -ldflags "$(LDFLAGS)" -o "bin/windows-$(WIN_ARCH)/clowder.exe" ./cmd/clowder
	@(cd "bin/windows-$(WIN_ARCH)" && \
		if command -v zip >/dev/null 2>&1; then \
			zip -q "../Clowder-AI-windows-$(WIN_ARCH).zip" clowder-desktop.exe clowder.exe; \
		elif command -v 7z >/dev/null 2>&1; then \
			7z a -tzip -bso0 "../Clowder-AI-windows-$(WIN_ARCH).zip" clowder-desktop.exe clowder.exe; \
		else \
			powershell.exe -NoProfile -Command "Compress-Archive -Path 'clowder-desktop.exe','clowder.exe' -DestinationPath '../Clowder-AI-windows-$(WIN_ARCH).zip' -Force"; \
		fi)
	@MAKENSIS_BIN="$$(command -v makensis 2>/dev/null || true)"; \
	if [ -z "$$MAKENSIS_BIN" ] && [ -x "/c/Program Files (x86)/NSIS/makensis.exe" ]; then \
		MAKENSIS_BIN="/c/Program Files (x86)/NSIS/makensis.exe"; \
	fi; \
	if [ -n "$$MAKENSIS_BIN" ]; then \
		SKIP_WV2=""; \
		if [ ! -f build/desktop/windows/nsis/MicrosoftEdgeWebview2Setup.exe ]; then SKIP_WV2="-DWAILS_SKIP_WEBVIEW2"; fi; \
		ARCH_UPPER=$$(echo "$(WIN_ARCH)" | tr 'a-z' 'A-Z'); \
		case "$$(uname -s 2>/dev/null || echo Windows)" in \
			MINGW*|MSYS*|CYGWIN*|Windows*) \
				ROOT_DIR=$$(cygpath -w "$$(pwd)" 2>/dev/null || pwd -W 2>/dev/null | tr '/' '\\' || pwd); \
				SEP="\\";; \
			*) \
				ROOT_DIR="$$(pwd)"; \
				SEP="/";; \
		esac; \
		"$$MAKENSIS_BIN" $$SKIP_WV2 \
			-DINFO_PRODUCTVERSION="$(APP_VERSION)" \
			-DARG_WAILS_$${ARCH_UPPER}_BINARY="$${ROOT_DIR}$${SEP}bin$${SEP}windows-$(WIN_ARCH)$${SEP}clowder-desktop.exe" \
			-DARG_CLI_BINARY="$${ROOT_DIR}$${SEP}bin$${SEP}windows-$(WIN_ARCH)$${SEP}clowder.exe" \
			-DARG_OUTFILE="$${ROOT_DIR}$${SEP}bin$${SEP}Clowder-AI-windows-$(WIN_ARCH)-installer.exe" \
			build/desktop/windows/nsis/project.nsi && \
		echo "Built bin/Clowder-AI-windows-$(WIN_ARCH)-installer.exe"; \
	else \
		echo "Built bin/Clowder-AI-windows-$(WIN_ARCH).zip (install makensis to also generate NSIS installer .exe)"; \
	fi

desktop-linux: $(WEB_BUILD_DEP)
	@test -f internal/server/webdist/index.html || (echo "missing internal/server/webdist/index.html (run build-web first)" >&2; exit 1)
	rm -rf bin/linux
	mkdir -p bin/linux
	@if [ "$$(go env GOOS)" = "linux" ] && [ "$$(go env GOARCH)" = "$(LINUX_ARCH)" ]; then \
		go build -tags production -trimpath -ldflags "$(LDFLAGS)" -o "bin/linux/clowder-desktop" ./cmd/clowder-desktop; \
	else \
		CGO_ENABLED=0 GOOS=linux GOARCH=$(LINUX_ARCH) \
			go build -tags "production,purego" -trimpath -ldflags "$(LDFLAGS)" -o "bin/linux/clowder-desktop" ./cmd/clowder-desktop; \
	fi
	CGO_ENABLED=0 GOOS=linux GOARCH=$(LINUX_ARCH) \
		go build -trimpath -ldflags "$(LDFLAGS)" -o "bin/linux/clowder" ./cmd/clowder
	sed -e 's/__ARCH__/$(LINUX_ARCH)/g' -e 's/__VERSION__/$(APP_VERSION)/g' build/desktop/linux/nfpm/nfpm.yaml > bin/linux/nfpm.yaml
	tar -C bin/linux -czf "bin/Clowder-AI-linux-$(LINUX_ARCH).tar.gz" clowder-desktop clowder
	$(WAILS3) tool package -format deb -name "Clowder-AI-linux-$(LINUX_ARCH)" -config bin/linux/nfpm.yaml -out bin
	$(WAILS3) tool package -format rpm -name "Clowder-AI-linux-$(LINUX_ARCH)" -config bin/linux/nfpm.yaml -out bin
	@echo "Built bin/Clowder-AI-linux-$(LINUX_ARCH).tar.gz, .deb and .rpm"

# Fast single-machine local multi-platform release (macOS + Windows + Linux + 6 CLI binaries -> GitHub Release).
# Reads release notes from changelog.json automatically. Tags with '-' suffix (e.g. v2.1.0-beta.1) publish as Pre-release.
# Usage: make release-local TAG=v2.1.0 | TAG=v2.1.0-beta.1 [FLAGS="--win-smoke-host ggb --win-smoke-jump shanghaigo"]
release-local:
	@test -n "$(TAG)" || (echo "usage: make release-local TAG=v2.0.6 [FLAGS='--dry-run']" >&2; exit 1)
	bash scripts/release-local.sh "$(TAG)" $(if $(NOTES_FILE),--notes-file "$(NOTES_FILE)") $(FLAGS)

# Cross-compile linux/amd64 clowder (with embedded webdist) and deploy to the official relay host.
# Usage: make deploy-relay [RELAY_HOST=shanghaigo] [SKIP_WEB_BUILD=1]
RELAY_HOST ?= shanghaigo
deploy-relay: $(WEB_BUILD_DEP)
	@test -f internal/server/webdist/index.html || (echo "missing internal/server/webdist/index.html (run build-web first)" >&2; exit 1)
	mkdir -p bin
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "$(LDFLAGS)" -o bin/clowder-linux-amd64 ./cmd/clowder
	scp bin/clowder-linux-amd64 "$(RELAY_HOST):/tmp/clowder-linux-amd64"
	ssh "$(RELAY_HOST)" 'set -euo pipefail; sudo install -m 0755 /tmp/clowder-linux-amd64 /usr/local/bin/.clowder.tmp; sudo mv -f /usr/local/bin/.clowder.tmp /usr/local/bin/clowder; rm -f /tmp/clowder-linux-amd64; sudo systemctl restart clowder-relay.service; sleep 1; sudo systemctl is-active clowder-relay.service; curl -fsS http://127.0.0.1:8787/relay/health; echo ""'
	rm -f bin/clowder-linux-amd64

# Run fast (~60ms) anti-rot ratchet guard against current workspace (hard-fail on new bloat/regression).
health-check:
	node scripts/health/check.mjs

# Print Top N AI complexity hotspots, monoliths, and package hubs for refactoring discovery.
# Usage: make health-hotspots [TOP=15] [DIR=internal/engine] [FLAGS="--json"]
health-hotspots:
	node scripts/health/check.mjs --hotspots $(if $(TOP),$(TOP),15) $(if $(DIR),--dir "$(DIR)") $(FLAGS)

# Strictly one-way tighten scripts/health/ratchet.json downward after refactoring slim-downs.
health-ratchet:
	node scripts/health/check.mjs --ratchet

# Generate local anti-rot health monitor page (with real Git history + CI test timings) into dist/health/.
health-report:
	node scripts/health/collect.mjs --out dist/health --ci-cache "$(HOME)/.cache/clowder-health/ci-cache.json"

# Generate and atomically deploy the anti-rot health monitor to https://clowder.shrc.babelgo.cn/health/.
# Usage: make deploy-health [RELAY_HOST=shanghaigo] [SKIP_CI=1]
deploy-health:
	bash scripts/health/deploy.sh "$(RELAY_HOST)"
