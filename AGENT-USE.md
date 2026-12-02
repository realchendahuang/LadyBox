# Use LadyBox with an external Agent

Start with [the complete Agent guide](docs/guide/agent.md). It covers locating the installed LadyBox CLI on Apple Silicon macOS (`darwin/arm64`, macOS 14+), release download and SHA-256 verification, installation, real CLI commands, desktop workbench setup, diagnostics, and recovery.

Locate the macOS CLI binary (`/Applications/LadyBox.app/Contents/Resources/cage`, or `~/Applications/LadyBox.app/Contents/Resources/cage` for local builds) and inspect the installation with `<CLI> version`, `<CLI> help`, `<CLI> doctor`, `<CLI> info`, and `<CLI> status` (alias of `list`). Set `LADYBOX_CONFIG` to target a custom profile; otherwise LadyBox defaults to `~/.ladybox/config.json`.

Real lifecycle and troubleshooting commands include `init`, `setup`, `up`, `stop` (`--keep-proxy`), `status`/`list`, `name`, `info`, `doctor`, `shell`, `run`, `claude`, `login`, `check`, `proxy-start`, `proxy-stop`, `update-tools`, `desktop`, `serve`, and `diagnostics --json /absolute/path/ladybox-diagnostics.zip`. Model providers, proxy subscriptions and node selection, multi-account management, browser settings, hotplug project folders, snapshots, and security checks are configured through the native LadyBox macOS desktop workbench (`<CLI> desktop`), which shares the same `~/.ladybox/config.json` profile.

Website entry points: [agent.md](https://realchendahuang.github.io/agent.md), [llms.txt](https://realchendahuang.github.io/llms.txt), [download helper](https://realchendahuang.github.io/agent-bootstrap.mjs).

`AGENTS.md` contains repository contributor instructions. Product users and their agents should follow the usage guide above.

## Naming & Architecture Boundary

- **Product vs internal naming**: User-facing apps and documentation use **LadyBox**; internal CLI and native bridge symbols retain `cage`; the Go module remains `github.com/sylvinus/agent-vm`.
- **Native Apple Silicon engine**: LadyBox targets Apple Silicon macOS (`darwin/arm64`, macOS 14+) exclusively and runs its built-in Debian 13 ARM64 guest via Apple `Virtualization.framework` (`internal/vzengine`), `AF_VSOCK` (`cmd/ws-sessiond`), native `virtiofs` hotplug, and patched `third_party/gvisor-tap-vsock`. Existing user state directories (`~/.ladybox/state/lima/<name>/`) and automatic `lima.yaml` → `vz.json` migration are preserved for seamless upgrades.
