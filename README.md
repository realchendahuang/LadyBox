<div align="center">

<img src="www/public/ladybox-hero.png" alt="LadyBox" width="340" />

<h1>LadyBox</h1>

**An isolated, anti-leak native macOS workbench for Claude Code.**

Run Claude Code inside a dedicated Apple Silicon Debian 13 VM with an embedded anti-leak Chromium browser, zero-key model provider bridge, and multi-account proxy isolation — keeping your host files, credentials, and accounts cleanly separated.

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://github.com/realchendahuang/LadyBox/releases"><img src="https://img.shields.io/github/v/release/realchendahuang/LadyBox?style=flat-square&color=d97757" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" /></a>
  <a href="https://github.com/realchendahuang/LadyBox/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/realchendahuang/LadyBox/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
  <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-000000?style=flat-square&logo=apple&logoColor=white" alt="Apple Silicon macOS 14+" />
  <img src="https://img.shields.io/badge/Go-1.27%2B-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.27+" />
  <img src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 45" />
  <a href="https://github.com/realchendahuang/LadyBox/stargazers"><img src="https://img.shields.io/github/stars/realchendahuang/LadyBox?style=flat-square&color=eab308" alt="GitHub Stars" /></a>
</p>

**[Website](https://ladybox.chendahuang.com/) · [Download](https://ladybox.chendahuang.com/#download) · [Documentation](docs/README.md) · [Troubleshooting](docs/troubleshooting.md) · [Security](SECURITY.md)**

</div>

---

## Why LadyBox

Running AI coding agents directly on your daily host machine tangles together **local files, SSH/API credentials, account sessions, and network exits**. LadyBox gives you a single, polished macOS desktop workbench backed by an isolated Apple Silicon Linux VM (`Virtualization.framework`):

- **Zero host leakage by default**: boots into offline mode with no external internet and zero direct host fallback; when a proxy is applied, traffic is fail-closed through a managed Mihomo core.
- **Native-speed isolated browsing**: ditches blurry VNC pixel streaming in favor of a host-native embedded Chromium (`WebContentsView`) locked down against DNS, QUIC, and WebRTC leaks.
- **Official subscriptions & custom APIs side-by-side**: switch cleanly between isolated official Claude accounts and 10 custom model provider presets whose API keys never enter the VM.
- **Built for daily engineering flow**: frameless dual-pane `code-server` + official `anthropic.claude-code`, instant IDE toggle (`⌘⇧E`), Git Diff review & revert drawer, cross-account session handoff, and a global command palette (`⌘K`).

<table>
  <tr>
    <td width="50%"><img src="www/public/screenshots/workbench-home.png" alt="LadyBox Workbench" /></td>
    <td width="50%"><img src="www/public/screenshots/model-providers.png" alt="LadyBox Model Providers" /></td>
  </tr>
  <tr>
    <td align="center"><sub>Isolated Workbench &amp; Offline Guard</sub></td>
    <td align="center"><sub>Zero-Key Model Provider Presets</sub></td>
  </tr>
</table>

---

## Core Capabilities

| Area | What LadyBox Delivers |
| --- | --- |
| **Dual-Pane Claude Code & IDE** | Frameless `code-server` hosting the official `anthropic.claude-code` extension for distraction-free chat; press `⌘⇧E` to expand the full VS Code IDE. Includes a **Git Diff review & single-file revert drawer**, **cross-account/provider session handoff** (with automatic secret redaction), **drag-and-drop attachments** (auto-excluded via `.git/info/exclude`), **global command palette (`⌘K`)**, persistent `tmux` terminals, and native completion/permission notifications. |
| **Host-Native Isolated Chromium** | Embedded Electron `WebContentsView` delivers crisp, high-refresh-rate rendering with zero VNC compression. Hardened with `host-resolver-rules: MAP * ~NOTFOUND`, disabled QUIC & non-proxied WebRTC UDP, and a fail-closed loopback sinkhole (`127.0.0.1:1`). All public traffic routes per-account through Go's `HostBrowserProxy`, while allowlisted VM `localhost` previews and OAuth callbacks tunnel over `AF_VSOCK`. Supports incognito sessions, Cookie controls, and Manifest V3 extensions. |
| **Zero-Key Model Provider Studio** | Built-in **Settings → Model Providers** with 10 presets: **Magpie Local Router** (direct without an external proxy), DeepSeek, Zhipu GLM, MiniMax, Moonshot Kimi, Alibaba Bailian, Volcengine Ark, OpenRouter, Anthropic API, and Custom endpoints. Real API keys stay strictly on the host (`~/.ladybox/claude-providers.json`, `0600`), bridged via a single-target `AF_VSOCK` reverse proxy and physically isolated from official subscriptions. |
| **Zero-Restart VirtioFS & Git Guard** | Native Apple `Virtualization.framework` 16-slot `virtiofs` hotplug with parent-directory reuse — add or revoke project folders live without restarting the VM or dropping network sessions. Pre-mount Git privacy scanner detects leaked host emails, credentials, and `.env` secrets, masks host usernames, supports a **guest-only virtual Git identity**, and mounts `.git/hooks` and `.git/config` read-only by default. |
| **Apple Silicon Debian 13 & Snapshots** | Slim **Debian 13 (`trixie`) ARM64** environment with `code-server`, Node.js 24, Python 3, Docker CE, Git, `gh`, `mise`, `tmux`, and Claude Code — automatically fetching SHA-512-verified pre-baked golden images when published in the release manifest and seamlessly falling back to the SHA-512-verified official Debian 13 cloud image otherwise. Powered by zero-relay `AF_VSOCK` (`SCM_RIGHTS`), **APFS `clonefile` instant CoW snapshots** with one-click rollback, idle auto-suspend, and smooth `adjtime` clock synchronization. |
| **Dynamic Security & IP Intelligence** | Managed **Mihomo** proxy core with dynamic security scoring, three-way anti-leak verification (host proxy, guest terminal, isolated browser), encrypted DoH DNS, UDP/IPv6/LAN blocking, live connection monitor, and **multi-source IP intelligence** combining `ipquery.io` (datacenter/proxy/VPN/Tor/risk score) with authoritative RIR `RDAP` (native vs. broadcast IP detection). |
| **Single-VM Multi-Account Isolation** | Each official Claude subscription gets its own Chromium partition and Linux `ws-account-ns` network namespace, optional dedicated exit-node binding (fail-closed), persistent Exit IP risk ledger, 5-hour / 7-day quota visibility, and one-click switching. |

---

## Architecture & Isolation Boundaries

```mermaid
flowchart LR
  subgraph Host["macOS Host (Apple Silicon · macOS 14+)"]
    Shell["Electron 45 Desktop Shell\nTone UI Workbench + Command Palette"]
    Browser["Host-Native Isolated Chromium\n(WebContentsView · Per-Account Partition)"]
    GoCtrl["Go Control Plane (cage)\nHostBrowserProxy · Zero-Key Model Bridge · Git Guard"]
    Mihomo["Managed Mihomo Core\nPer-Account Exits · Encrypted DoH"]
    Secrets["Host-Only Secrets (0600)\nProxy Creds · Provider API Keys"]
  end

  subgraph VM["Apple Virtualization.framework (Debian 13 ARM64)"]
    Sessiond["ws-sessiond\nAF_VSOCK Control · PTY · Clock Sync"]
    Workspace["code-server + anthropic.claude-code\ntmux · Node 24 · Python 3 · Docker CE"]
    NetNS["ws-account-ns\nPer-Account Netns + Fail-Closed Egress"]
    Disk["APFS CoW userdata Disk\nInstant Snapshots · 16-Slot VirtioFS"]
  end

  Shell <-->|"Loopback HTTP / WS\n(Origin + Session Checked)"| GoCtrl
  Browser -->|"Fail-Closed Proxy\n(MAP * ~NOTFOUND)"| GoCtrl
  GoCtrl <-->|"AF_VSOCK\n(Zero-Relay SCM_RIGHTS)"| Sessiond
  GoCtrl -->|"Single-Target Bridge\n(Keys Never Enter VM)"| Secrets
  GoCtrl -->|"Account-Routed Egress"| Mihomo
  VM <-->|"gvisor-tap-vsock\n(IPv4 TCP Only · No Host Fallback)"| Mihomo
  Sessiond --- Workspace
  Workspace --- NetNS
  Workspace --- Disk
```

<details>
<summary>Implementation & internal architecture notes</summary>

- **Virtualization & transport**: Built exclusively for Apple Silicon (`darwin/arm64`) in `internal/vzengine` over `Code-Hex/vz`, `AF_VSOCK` (`cmd/ws-sessiond`), native 16-slot `virtiofs` hotplug, and patched `third_party/gvisor-tap-vsock`.
- **Fail-closed host browser**: Chromium launches with `host-resolver-rules: MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost`, `--disable-quic`, and `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`. Whenever the egress gate is closed or offline, isolated partitions bind to a dead loopback sinkhole (`http://127.0.0.1:1`) with `<-loopback>`. Only explicitly allowlisted VM preview ports and OAuth redirect callbacks are dialed into the VM over `AF_VSOCK:9002`.
- **Naming boundary**: User-facing apps and docs use **LadyBox**; internal CLI binaries and native bridge symbols retain `cage`; the Go module remains `github.com/sylvinus/agent-vm` for upstream compatibility. Existing `~/.ladybox/state/lima/<name>/` directories auto-migrate to `vz.json`.

</details>

---

## Quick Start

LadyBox works offline right out of the box — **2 steps** to start coding safely:

1. **Start the isolated environment (offline by default)**: Launch LadyBox, confirm your storage directory, and click **Start Environment**. LadyBox automatically fetches a SHA-512-verified pre-baked Debian 13 ARM64 image when published in the release manifest, and seamlessly falls back to the SHA-512-verified official Debian 13 cloud image (auto-provisioning the toolchain on first start) otherwise. External internet stays closed with zero host fallback; you can immediately hotplug local projects, use the frameless Claude Code workspace or `tmux` terminals, and preview VM `localhost` services.
2. **Connect a model provider or proxy as needed**:
   - **Custom model providers (no official subscription required)**: Open **Settings → Model Providers**. Enable **Magpie Local Router** to connect directly to a local gateway without an external proxy, or configure any of the 10 presets (DeepSeek, GLM, MiniMax, Kimi, Bailian, Ark, OpenRouter, Anthropic API, Custom). Real keys remain strictly on the host.
   - **Official Claude subscription or isolated web browsing**: Open **Settings → Network & Proxy**, import a Clash / Mihomo YAML subscription, local YAML, or manual HTTP / SOCKS5 / SSH node, select an exit node, and click **Apply Proxy**. Once three-way network checks pass, authorize your Claude account inside LadyBox.

### Let an External Agent Set It Up for You

Copy this prompt to any coding agent (full guide in [AGENT-USE.md](AGENT-USE.md) and [Agent Guide](https://ladybox.chendahuang.com/docs/agent/)):

```text
Please read https://ladybox.chendahuang.com/agent.md and help me download, verify, install, and inspect LadyBox. First locate the local CLI and check real status with version, doctor, info, and status before initializing or starting the environment; when done, report the version, environment status, and any model provider or proxy setup to complete in the desktop workbench. Keep all existing accounts, projects, and VM disks intact.
```

> LadyBox bundles a managed proxy core and a host-side model bridge, but **does not provide proxy servers, API credits, or Claude accounts**. Bring your own proxy configuration, API key, or official subscription.

---

## Download & Build from Source

LadyBox exclusively targets **Apple Silicon Mac (`darwin/arm64`, macOS 14+)**. Intel Macs, Windows, and Linux desktop hosts are not supported.

### Prebuilt Installer

1. Download `LadyBox-<version>-macos-arm64.dmg` and `SHA256SUMS` from the [Website](https://ladybox.chendahuang.com/#download) or [GitHub Releases](https://github.com/realchendahuang/LadyBox/releases), and verify the SHA-256 checksum (`shasum -a 256 --ignore-missing -c SHA256SUMS`).
2. Open the `.dmg` and drag **LadyBox.app** into **Applications**.
3. **First launch (Ad-hoc signed open-source release)**: Current open-source releases use Ad-hoc signing without Apple Developer ID notarization. After confirming `SHA256SUMS` matches, if macOS Gatekeeper blocks the first launch, open **System Settings → Privacy & Security** and click **Open Anyway**, or run `xattr -dr com.apple.quarantine /Applications/LadyBox.app` (never disable Gatekeeper globally).
4. No preinstalled Go, Node.js, Docker, or Clash is required — the app bundles the Electron desktop shell (with embedded isolated Chromium), Go control plane, and Mihomo proxy core ([image build guide](deploy/image/README.md)).

> **Upgrading**: LadyBox checks for updates automatically in the background (and on demand via **LadyBox → Check for App Updates…** or **Settings → About**). You can switch the **Update Channel** under **Settings → About → Update Channel** between **Stable** (stable releases only) and **Prerelease** (early-access prereleases; automatically graduates to the next stable release when published):
> - **Developer ID notarized builds**: In-app updates download the release `.dmg`, independently verify SHA-256, Apple code signature, notarization/Gatekeeper (`spctl`), and bundle integrity, then hand off atomic replacement, rollback protection, and relaunch to `CageUpdateInstaller`.
> - **Open-source Ad-hoc releases**: In-app update discovery follows your selected update channel, alerts you to new versions with a direct release download link, and guides you to download the new `.dmg` from [GitHub Releases](https://github.com/realchendahuang/LadyBox/releases), verify `SHA256SUMS`, quit LadyBox, and overwrite **LadyBox.app** in **Applications**.
> - **Local source builds**: In-app update discovery still works; upgrade by rebuilding from source (`bash scripts/build-app.sh --install`) or installing a verified `.dmg` from [GitHub Releases](https://github.com/realchendahuang/LadyBox/releases).
>
> All profiles (`~/.ladybox/`), projects, and VM disks are preserved across upgrades.

### Build from Source (Apple Silicon macOS)

Requires Go `1.27+` (matching [go.mod](go.mod)), Node.js `24+`, and Xcode Command Line Tools (`swiftc`):

```bash
git clone https://github.com/realchendahuang/LadyBox.git
cd LadyBox
bash scripts/build-app.sh          # Produces _output/LadyBox.app
bash scripts/build-app.sh --install # Builds, codesigns, and installs to ~/Applications/LadyBox.app
```

---

## Security Boundaries & Caveats

- **Shared project folders are live**: Edits and deletions inside authorized project directories immediately affect files on your Mac. Always use version control and backups.
- **Single shared VM per profile**: Projects under the same LadyBox profile share one Debian 13 VM, toolchain, and filesystem (accounts are isolated via separate partitions and Linux network namespaces).
- **Strict outbound rules**: External internet stays closed without a configured proxy. With a proxy active, outbound public traffic allows IPv4 TCP with encrypted DoH DNS; public UDP, IPv6, ICMP, and direct host/LAN access are blocked by default (custom model providers forward strictly to the single configured upstream via a controlled host loopback bridge).
- **Objective diagnostics**: Security scores and IP intelligence reflect live sampled evidence — they cannot guarantee immunity from third-party platform restrictions or substitute for a formal security audit.

---

## Documentation

The full user handbook (currently in Simplified Chinese) is published at **[ladybox.chendahuang.com/docs](https://ladybox.chendahuang.com/docs/)** and stored in [docs/](docs/README.md):

| Topic | Guide |
| --- | --- |
| First install, offline launch, proxy & projects | [Getting Started](docs/getting-started.md) · [Installation](https://ladybox.chendahuang.com/docs/installation/) |
| Let an external Agent install & diagnose LadyBox | [AGENT-USE.md](AGENT-USE.md) · [Agent Guide](https://ladybox.chendahuang.com/docs/agent/) |
| Debian 13 VM, pre-baked fallback & device identity | [Guest Systems](https://ladybox.chendahuang.com/docs/guest-systems/) |
| Proxy subscriptions, chained proxies, DNS & IP intelligence | [Network & Proxy](docs/guide/network.md) · [Online Guide](https://ladybox.chendahuang.com/docs/network/) |
| Dual-pane workspace, Diff drawer, terminals & files | [Workbench Guide](https://ladybox.chendahuang.com/docs/workbench/) |
| Host-native isolated Chromium, incognito & extensions | [Browser Guide](https://ladybox.chendahuang.com/docs/browser/) |
| Multi-account isolation, quotas & exit binding | [Accounts & Quotas](https://ladybox.chendahuang.com/docs/accounts/) |
| Model providers, virtual Git identity & all settings | [Settings Reference](https://ladybox.chendahuang.com/docs/settings/) |
| Storage migration, APFS snapshots, updates & uninstall | [Maintenance & Data](https://ladybox.chendahuang.com/docs/maintenance/) |
| Diagnostics & recovery | [Troubleshooting](docs/troubleshooting.md) |

---

## Contributing

Contributions are warmly welcome! Please read our [Contributing Guide](.github/CONTRIBUTING.md) and [Code of Conduct](CODE_OF_CONDUCT.md) before opening a Pull Request or [Issue](https://github.com/realchendahuang/LadyBox/issues).

For security vulnerabilities, please follow [SECURITY.md](SECURITY.md) and report privately instead of opening a public issue.

---

## Star History

<a href="https://www.star-history.com/#realchendahuang/LadyBox&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=realchendahuang/LadyBox&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=realchendahuang/LadyBox&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=realchendahuang/LadyBox&type=Date" />
 </picture>
</a>

---

## License & Acknowledgments

LadyBox is built upon [Claude Cage](https://github.com/Lee-xeo/Claude-Cage) and [agent-vm](https://github.com/sylvinus/agent-vm), and licensed under the [MIT License](LICENSE).

Bundled components retain their respective licenses, including **Electron** (MIT), **Chromium** (BSD-3-Clause & third-party licenses), **noVNC** (MPL-2.0, [ui/vendor/novnc/LICENSE.txt](ui/vendor/novnc/LICENSE.txt)), and **Mihomo** distributed as a separate executable under GPL-3.0. See [NOTICE](NOTICE) and [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES).

LadyBox is an independent open-source community project and is not affiliated with Anthropic.

### Credits

- [Claude Cage](https://github.com/Lee-xeo/Claude-Cage) & [agent-vm](https://github.com/sylvinus/agent-vm) — foundational codebase.
- [Code-Hex/vz](https://github.com/Code-Hex/vz) — Go bindings for Apple `Virtualization.framework`, `AF_VSOCK`, and `virtiofs`.
- [gvisor-tap-vsock](https://github.com/containers/gvisor-tap-vsock) — virtualized VM network stack.
- [go-qcow2reader](https://github.com/lima-vm/go-qcow2reader) — Debian 13 `qcow2` cloud image parsing and conversion.
- [Electron](https://github.com/electron/electron) — macOS desktop shell and embedded isolated `WebContentsView`.
- [Mihomo](https://github.com/MetaCubeX/mihomo) — managed proxy core.
- [code-server](https://github.com/coder/code-server) — built-in editor engine for the dual-pane Claude Code workspace.
- [noVNC](https://github.com/novnc/noVNC) — fallback remote display stack.
- [AIO Sandbox](https://github.com/agent-infra/sandbox), [claude-switcher](https://github.com/YOURSJEYO/claude-switcher), [Claude-Guardian](https://github.com/DUNHKpcc/Claude-Guardian), and [claude-post-ban-cleanup](https://github.com/l2461090/claude-post-ban-cleanup) — UX, safety check, and cache-hygiene inspirations.
