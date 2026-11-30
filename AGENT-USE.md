# Use LadyBox with an external Agent

Start with [the complete Agent guide](docs/guide/agent.md). It covers locating the installed LadyBox CLI, release download and SHA-256 verification, platform installation, real CLI commands, desktop workbench setup, diagnostics, and recovery.

Locate the platform CLI binary (`cage` on macOS, `cage.exe` on Windows, `/usr/bin/ladybox` on Linux) and inspect the installation with `<CLI> version`, `<CLI> help`, `<CLI> doctor`, `<CLI> info`, and `<CLI> status` (alias of `list`). Set `LADYBOX_CONFIG` to target a custom profile; otherwise LadyBox defaults to `~/.ladybox/config.json`.

Real lifecycle and troubleshooting commands include `init`, `setup`, `up`, `stop` (`--keep-proxy`), `status`/`list`, `name`, `info`, `doctor`, `shell`, `run`, `claude`, `login`, `check`, `proxy-start`, `proxy-stop`, `update-tools`, `desktop`, `serve`, and `diagnostics --json /absolute/path/ladybox-diagnostics.zip`. Model providers, proxy subscriptions and node selection, multi-account management, browser settings, hotplug project folders, snapshots, and security checks are configured through the native LadyBox desktop workbench (`<CLI> desktop`), which shares the same `~/.ladybox/config.json` profile.

Website entry points: [agent.md](https://realchendahuang.github.io/agent.md), [llms.txt](https://realchendahuang.github.io/llms.txt), [download helper](https://realchendahuang.github.io/agent-bootstrap.mjs).

`AGENTS.md` contains repository contributor instructions. Product users and their agents should follow the usage guide above.

## Naming & Dependency Boundary

- **Product vs internal naming**: User-facing apps and documentation use **LadyBox**; internal CLI, native bridge symbols, and legacy Linux package names retain `cage` / `claude-cage`; the Go module remains `github.com/sylvinus/agent-vm`.
- **Retained Lima / fallback adapters**: `third_party/sshocker`, `third_party/sftp`, `github.com/digitalocean/go-qemu`, and `sirupsen/logrus` bridges are intentionally retained for `third_party/lima` (QEMU driver, `hostagent` JSON log events) and SFTP fallback mounts when `virtiofs` is unavailable.
