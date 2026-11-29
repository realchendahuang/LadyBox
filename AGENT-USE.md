# Use LadyBox with an external Agent

Start with [the complete Agent guide](docs/guide/agent.md). It covers locating the installed CLI, release download and checksum verification, platform installation, proxy setup, environment startup, settings, job tracking, and recovery.

Run `<installed LadyBox CLI> agent capabilities` to discover the protocol and supported input fields. Every `agent` command returns JSON. The source guide may describe functionality absent from a published release; detect support before configuring it.

The Agent uses the same configuration, native operations, and client preferences as the user interface. Use `agent routes` for the live HTTP route list, `agent request METHOD /api/PATH` for JSON or file operations, and `agent socket /api/PATH` for WebSocket NDJSON. Desktop configuration and selected workloads require an explicit scope and connection generation as described in the guide. Native credential operations stay inside the existing OS bridge.

Website entry points: [agent.md](https://realchendahuang.github.io/agent.md), [llms.txt](https://realchendahuang.github.io/llms.txt), [download helper](https://realchendahuang.github.io/agent-bootstrap.mjs).

`AGENTS.md` contains repository contributor instructions. Product users and their agents should follow the usage guide above.

## Naming & Dependency Boundary

- **Product vs internal naming**: User-facing apps and documentation use **LadyBox**; internal CLI, native bridge symbols, and legacy Linux package names retain `cage` / `claude-cage`; the Go module remains `github.com/sylvinus/agent-vm`.
- **Retained Lima / fallback adapters**: `third_party/sshocker`, `third_party/sftp`, `github.com/digitalocean/go-qemu`, and `sirupsen/logrus` bridges are intentionally retained for `third_party/lima` (QEMU driver, `hostagent` JSON log events) and SFTP fallback mounts when `virtiofs` is unavailable.
