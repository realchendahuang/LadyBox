# LadyBox — Apple Silicon macOS native Virtualization.framework build.
#
#   make cage         _output/bin/cage with UI and embedded arm64 Linux ws-sessiond
#   make test         run Go unit tests
#   make clean        clean build outputs

GO ?= go
GOOS ?= $(shell $(GO) env GOOS)
GOARCH ?= $(shell $(GO) env GOARCH)
VERSION ?= $(shell tr -d '\r\n' < VERSION)

ifeq ($(GOARCH),amd64)
GUEST_ARCH := x86_64
else ifeq ($(GOARCH),arm64)
GUEST_ARCH := aarch64
else
GUEST_ARCH := $(GOARCH)
endif

GUESTD_ASSETS := internal/guestd/assets
LDFLAGS := -s -w \
	-X github.com/sylvinus/agent-vm/internal/version.Version=$(VERSION)
CGO_ENABLED ?= 1
GO_BUILD := CGO_ENABLED=$(CGO_ENABLED) $(GO) build -trimpath -ldflags "$(LDFLAGS)"

.PHONY: all agent-vm ladybox cage cage-ui cage-ui-ci assets test test-go check-openapi clean

all: cage

ladybox: cage-ui assets
	$(GO_BUILD) -o _output/bin/ladybox ./cmd/cage
	codesign -f --entitlements desktop/vz.entitlements -s - _output/bin/ladybox

cage: cage-ui assets
	$(GO_BUILD) -o _output/bin/cage ./cmd/cage
	codesign -f --entitlements desktop/vz.entitlements -s - _output/bin/cage

agent-vm: assets
	$(GO_BUILD) -o _output/bin/agent-vm ./cmd/agent-vm
	codesign -f --entitlements desktop/vz.entitlements -s - _output/bin/agent-vm

ui/node_modules/.package-lock.json: ui/package-lock.json
	npm --prefix ui ci --no-audit --no-fund

cage-ui: ui/node_modules/.package-lock.json
	npm run --prefix ui build

cage-ui-ci:
	npm --prefix ui ci --no-audit --no-fund
	npm run --prefix ui build

check-openapi:
	node scripts/check-openapi.mjs

# Build the static Linux arm64 ws-sessiond control/vsock daemon embedded in LadyBox.
assets:
	mkdir -p $(GUESTD_ASSETS)
	rm -f $(GUESTD_ASSETS)/*.gz
	CGO_ENABLED=0 GOOS=linux GOARCH=$(GOARCH) $(GO) build -trimpath \
		-ldflags "-s -w -X github.com/sylvinus/agent-vm/internal/version.Version=$(VERSION)" \
		-o $(GUESTD_ASSETS)/ws-sessiond.Linux-$(GUEST_ARCH) ./cmd/ws-sessiond
	gzip -9 -n -f $(GUESTD_ASSETS)/ws-sessiond.Linux-$(GUEST_ARCH)

test: test-go

test-go:
	PYTHONDONTWRITEBYTECODE=1 $(GO) test . ./cmd/... ./internal/...

clean:
	rm -rf _output
	find $(GUESTD_ASSETS) -mindepth 1 ! -name README ! -name README.md -exec rm -rf {} +
