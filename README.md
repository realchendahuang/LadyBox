<div align="center">

<h1>LadyBox</h1>

**独立、安全的本机 Claude 隔离工作区**

把 Claude 放进独立隔离环境，守住本机文件、凭据与账号边界

<img src="assets/ladybox-hero.png" alt="LadyBox" width="360" />

[![Release](https://img.shields.io/github/v/release/realchendahuang/LadyBox?include_prereleases)](https://github.com/realchendahuang/LadyBox/releases) [![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**[项目主页](https://realchendahuang.github.io/) · [下载应用](https://realchendahuang.github.io/#download) · [使用文档](docs/README.md) · [常见问题](docs/troubleshooting.md)**

</div>

## 为什么选择 LadyBox

LadyBox 为日常使用 Claude Code 与隔离浏览提供一套开箱即用的桌面工作台：在电脑本地运行独立的 Debian 13 隔离环境，将无外框双栏工作区、自定义模型供应商桥接、持久终端、隔离浏览器与受管代理核心收拢在同一个原生窗口里，让模型密钥、账号会话、网络出口与宿主机保持清晰边界。

## 核心能力

- **无外框 `code-server` + 官方 `anthropic.claude-code` 双栏工作区。** 默认以无外框 `code-server` 承载官方 `anthropic.claude-code` 扩展进行纯净对话，按 `⌘⇧E`（Windows / Linux 为 `Ctrl+Shift+E`）一键切换完整 VS Code IDE；同时保留经典多标签 `tmux` 终端作为备选模式，搭配抽屉式隔离浏览器识别本地服务一键分栏预览。
- **自定义模型供应商与宿主机零密钥安全桥接。** 内置「设置 → 模型供应商」工作室，提供 **Magpie 本机路由**（免外网代理直连）以及 DeepSeek、智谱 GLM、MiniMax、Moonshot Kimi、阿里云百炼、火山方舟、OpenRouter、Anthropic API 与自定义接口共 10 项预设；真实 API Key 仅留存宿主机，经单端口受控桥接转发至隔离环境，并与官方订阅账号物理隔离。
- **零重启原生 VirtioFS 热插拔与项目隐私防护。** macOS 原生支持 16 槽位 VirtioFS 零重启热插拔与父目录挂载复用，移除热插拔项目即时释放授权不断网；添加项目前自动扫描宿主机邮箱、凭据与 `.env` 泄露风险，脱敏宿主机用户名路径，支持在隔离环境内覆写提交身份，并默认对 `.git/hooks` 与 `.git/config` 挂载只读遮罩。
- **开箱即用的 Debian 13 隔离环境。** macOS、Windows、Linux 统一运行预烘焙的精简 Debian 13 环境，内置官方 Debian Chromium、`code-server`、完整多语种字体与音频输出，预装 Node.js 24、Python 3、Docker CE、Git、`gh`、`mise`、`tmux` 与 Claude Code。
- **动态满分安全评分与网络防泄露。** 内置 Mihomo 代理核心与动态满分安全评分（自动排除离线模式、Magpie 等本机供应商及 Apple Silicon 虚拟化下不适用的检测项），自动保障强制代理隔离、UDP / IPv6 阻断、加密 DNS 与宿主路径脱敏，并提供节点纯净度体检与实时连接拦截监控。
- **单环境多账号隔离、秒级快照与平滑时钟。** 每个官方 Claude 订阅拥有独立浏览器资料与运行空间，支持绑定专属出口节点、出口 IP 风险账本提醒、五小时 / 七天额度查询与一键切号，详见[多账号与额度](docs/guide/accounts.md)；同时支持秒级写时复制环境快照回滚与平滑时钟同步。

隔离浏览器的无痕会话、Cookie、扩展与双栏抽屉预览，以及外观主题、算力配置、存储迁移与工具更新，见[完整使用文档](docs/README.md)。

<details>
<summary>底层实现与架构细节</summary>

- **双架构预烘焙镜像与零重启热插拔**：`arm64`（Apple Silicon Mac）与 `amd64`（Windows x64 / Linux x86_64）统一基于 Debian 13（`trixie`）构建，配合按实例区分的独立 `userdata` 持久化磁盘；macOS（Apple Virtualization）预置 16 槽位原生 `virtiofs` 热插拔并支持父目录 `mount --bind` 复用，移除热插拔或复用项目时在客机即时卸载并立即释放宿主机授权不断网（静态启动挂载或非热插拔回退路径则在移除后进入待释放队列，于下次重启彻底收回）。
- **宿主机零密钥单端口安全桥接**：自定义模型供应商的真实 API Key 仅保存在宿主机私有配置（`~/.ladybox/claude-providers.json`，`0600`），绝不进入客机文件系统、环境变量或诊断包；启用后由宿主机单源回环反向代理配合受管 SSH 反向隧道（客机 `127.0.0.1:18970`）仅转发至当前配置的单一上游目标，并为每个供应商分配独立客机配置目录，与官方订阅账号物理隔离。
- **多账号命名空间隔离**：每个官方 Claude 订阅使用独立 Chromium Profile（`/home/webuser/profiles/<id>`）与 `ws-account-ns` 命名空间，结合持久化 Exit IP 风险账本与专属出口节点绑定（Fail-Closed 执行）。
- **秒级快照与时钟校准**：基于 `userdata` 磁盘写时复制（APFS `clonefile` / Linux `FICLONE`）提供秒级快照与一键回滚，并通过 `guestd` 平滑 `adjtime` 校准替代硬跳秒。
- **网络检查与隔离边界**：未配置代理时外网默认关闭；应用代理后对外 TCP 统一经受管代理核心出站，DNS 通过同一代理转为 DoH，代理失效时不回退主机直连或主机 DNS；公网 UDP、IPv6、ICMP 及到主机与局域网的直连默认阻断。

</details>

## 快速开始

安装并打开 LadyBox，无需先配置代理即可直接启动隔离环境，**2 步**即可开展本地开发或开始使用 Claude Code：

1. **一键启动隔离环境（默认离线可用）**：确认存储位置后直接点击「启动隔离环境」，等待预烘焙 Debian 13 镜像就绪（进度与日志可在「操作详情」查看，后续启动直接复用原环境与个人数据磁盘）。未配置代理时外网默认保持关闭、零本机直连泄露，你已可热插拔添加本机项目、使用双栏工作区与持久终端，并在隔离浏览器中预览 `localhost` 服务。
2. **按需接入模型供应商或配置代理节点**：
   - **使用自定义模型供应商（无需官方订阅）**：前往「设置 → 模型供应商」，启用 **Magpie 本机路由**即可免外网代理直连本机网关使用 Claude Code；也可配置 DeepSeek、智谱 GLM、MiniMax、Kimi、OpenRouter 等 10 项预设接口，真实密钥仅保存在宿主机并通过单端口安全桥接转发。
   - **使用官方 Claude 订阅或隔离上网**：需要登录官方 Claude 账号、访问 `claude.ai` 或经代理调用云端服务时，前往「设置 → 网络与代理」导入 Clash / Mihomo YAML 订阅、本地配置或手动填写 HTTP / SOCKS5 / SSH 节点，选中最终出口并点击「应用代理」（首次在运行中启用代理将按提示重启环境并执行三路网络与隔离检查；需要中转时可配置链式代理）。详见[网络与代理](docs/guide/network.md)。

无论采用自定义模型供应商还是官方订阅，完成对应配置后即可直接在无外框双栏工作区（按 `⌘⇧E` / `Ctrl+Shift+E` 可一键展开完整 IDE）或经典 Claude 终端中开始对话，随时点击「添加项目」授权本机文件夹。完整步骤见[开始使用](docs/getting-started.md)。

如果你习惯让外部 Agent 协助完成下载校验、安装与环境检查，也可以直接复制以下指令（完整说明见 [AGENT-USE.md](AGENT-USE.md) 与 [Agent 使用指南](https://realchendahuang.github.io/docs/agent/)）：

```text
请阅读 https://realchendahuang.github.io/agent.md ，协助我下载校验、安装并检查 LadyBox。先定位本机 CLI 并通过 version、doctor、info 与 status 确认实际状态，再按需要初始化配置或启动隔离环境；完成后告诉我版本、环境状态，以及需要在桌面工作台中继续完成的模型供应商或代理配置。保留所有现有账户、项目和虚拟机数据。
```

> LadyBox 内置代理核心与宿主机模型供应商桥接，不提供代理服务、模型额度或 Claude 账户。本地离线开发及接入本机网关（如 Magpie）无需配置外网代理或官方订阅；需要登录官方 Claude 账号或经代理访问云端服务前，请自备可用的 Clash / Mihomo YAML 订阅、本地配置或 HTTP / SOCKS5 / SSH 节点，以及对应的账号或 API Key。

## 下载与安装

LadyBox 支持 macOS（Apple Silicon，macOS 14+）、Windows（Windows 10 22H2 / 11 x64，启用 Windows 虚拟机监控程序平台）与 Linux（Debian 12 / Ubuntu 22.04 / 24.04 x86_64，启用 KVM），统一运行精简高效的 Debian 13 隔离环境。Intel Mac、Windows ARM64 与 Linux ARM64 暂不支持。[macOS 指南](docs/getting-started.md) · [Windows 指南](docs/windows.md) · [Linux 指南](docs/linux.md)。

1. 从[项目主页下载区](https://realchendahuang.github.io/#download)或 [GitHub Releases](https://github.com/realchendahuang/LadyBox/releases) 下载对应平台安装包（或从源码构建：`bash scripts/build-app.sh`）。
2. **macOS**：打开 `.dmg`，将 **LadyBox** 拖入 **Applications（应用程序）** 后从「应用程序」启动。**Windows**：运行 `.exe` 安装器（详见 [Windows 安装说明](docs/windows.md#安装并开始工作)）。**Linux**：执行 `sudo apt install ./LadyBox-<版本>-linux-amd64.deb`（详见 [Linux 安装说明](docs/linux.md#安装并开始工作)）。
3. 打开应用直接点击「启动隔离环境」即可开始本地体验与热插拔添加项目；可前往「设置 → 模型供应商」接入本机 Magpie 网关或自定义云端模型，或前往「设置 → 网络与代理」配置节点以登录官方 Claude 订阅并联网。

安装包随附原生 WebView 桌面壳、工作台后端与 Mihomo 代理核心，无需预先安装 Go、Node.js、Docker 或 Clash。首次创建环境时可选择存储目录，自动拉取经 SHA-512 校验的预烘焙 Debian 13 官方镜像（[镜像构建说明](deploy/image/README.md)）。

源码、安装包、版本说明与 `SHA256SUMS` 校验文件均公开于 [GitHub Releases](https://github.com/realchendahuang/LadyBox/releases)。功能与验证范围以对应发行说明为准。

macOS 与已签名 Windows 版本支持应用内更新；Windows 未签名预览版与 Linux 使用安装包手动更新。更新前请保存并停止运行中的任务，个人数据与虚拟磁盘会继续保留，详见[维护、资源与数据](docs/guide/maintenance.md)。

## 使用前了解这些边界

- **共享目录实时生效**：授权共享的项目目录中，修改与删除会直接影响本机原文件。请配合版本控制或备份使用，并及时核对提交结果。
- **同环境项目共享基础空间**：同一份 LadyBox 配置下的项目共用一个 Debian 13 隔离环境、工具链与文件系统，项目之间不单独划分虚拟机。
- **网络出站约束**：未配置代理时隔离环境以离线模式运行（外网默认关闭、绝不回退宿主机直连）；应用代理后默认公网出站支持 IPv4 TCP，DNS 经同一受管代理转发；公网 UDP、IPv6、ICMP 以及到宿主机与局域网的直连默认受限（启用自定义模型供应商时，仅通过宿主机受控单端口桥接转发至当前配置的单一上游目标，不开放任意宿主机或局域网访问）。
- **客观评估安全检查**：安全评分与网络检查反映当前配置与实时采样证据，无法承诺账户不受第三方平台限制，也不能替代完整的安全审计。

详细机制见[网络与数据边界](docs/getting-started.md#网络与数据边界)。

## 文档与贡献

面向用户的文档总入口见[使用文档导航](docs/README.md)。

| 你要做什么 | 从这里开始 |
|---|---|
| 让自己的 Agent 下载、校验、安装和排查 LadyBox | [Agent 使用指南](https://realchendahuang.github.io/docs/agent/) |
| 第一次安装、一键启动环境、按需配置代理与添加项目 | [安装与首次启动](https://realchendahuang.github.io/docs/installation/) |
| 了解 Debian 13 隔离环境与自动设备身份 | [Debian 13 隔离环境](https://realchendahuang.github.io/docs/guest-systems/) |
| 了解存储迁移、算力配置、快照与升级卸载 | [维护、资源与数据](https://realchendahuang.github.io/docs/maintenance/) |
| 添加多个订阅、查看额度与一键切号 | [多账号与额度](https://realchendahuang.github.io/docs/accounts/) |
| 了解每一项设置及何时生效 | [设置参考](https://realchendahuang.github.io/docs/settings/) |
| 处理下载、启动、联网和登录问题 | [故障排查](https://realchendahuang.github.io/docs/troubleshooting/) |
| 了解项目目录、终端、文件与关闭退出行为 | [项目、终端与文件](https://realchendahuang.github.io/docs/workbench/) |
| 报告可复现问题 | [GitHub Issues](https://github.com/realchendahuang/LadyBox/issues) |
| 提交修复、功能实现或文档改进 | [贡献指南](.github/CONTRIBUTING.md) |

欢迎提交 Issue 或 Pull Request 一起改进 LadyBox。

## 来源与许可

LadyBox 基于 [Claude Cage](https://github.com/Lee-xeo/Claude-Cage) 和 [agent-vm](https://github.com/sylvinus/agent-vm) 二次开发。

项目主许可为 [MIT](LICENSE)。随附组件保留各自许可，Mihomo 作为独立可执行文件按 GPL-3.0 分发；请同时参阅 [NOTICE](NOTICE) · [第三方许可](THIRD_PARTY_LICENSES) · [noVNC](ui/vendor/novnc/LICENSE.txt)。

LadyBox 是独立社区项目，与 Anthropic 无隶属关系。

## 参考与致谢

感谢以下项目为 LadyBox 提供基础能力或设计参考：

- [Claude Cage](https://github.com/Lee-xeo/Claude-Cage) & [agent-vm](https://github.com/sylvinus/agent-vm)：本项目的二次开发底座。
- [Lima](https://github.com/lima-vm/lima)：虚拟机管理与隔离环境运行基础。
- [gvisor-tap-vsock](https://github.com/containers/gvisor-tap-vsock)：虚拟机网络隔离能力。
- [sshocker](https://github.com/lima-vm/sshocker) 和 [SFTP](https://github.com/pkg/sftp)：虚拟机与主机之间的文件共享回退能力。
- [noVNC](https://github.com/novnc/noVNC)：浏览器中的远程画面与交互。
- [Mihomo](https://github.com/MetaCubeX/mihomo)：内置代理核心。
- [code-server](https://github.com/coder/code-server)：工作台内置编辑器引擎。
- [AIO Sandbox](https://github.com/agent-infra/sandbox)：工作环境和交互体验参考。
- [claude-switcher](https://github.com/YOURSJEYO/claude-switcher) 和 [Claude-Guardian](https://github.com/DUNHKpcc/Claude-Guardian)：网络检查与安全诊断方法参考。
- [claude-post-ban-cleanup](https://github.com/l2461090/claude-post-ban-cleanup)：只读盘点、保护用户资料与可恢复缓存清理的流程参考；独立实现。

<details>
<summary>内部命名与底层兼容依赖边界</summary>

- **命名分层**：产品对外统一为 **LadyBox**；内部后台 CLI、原生桥接与兼容包名保留 `cage` / `claude-cage`；Go Module 路径保留上游基础 `github.com/sylvinus/agent-vm`。
- **底层保留依赖**：`third_party/sshocker`、`third_party/sftp`、`github.com/digitalocean/go-qemu` 与 `sirupsen/logrus` 桥接仍用于支撑 `third_party/lima`（含 QEMU 驱动与 `hostagent` JSON 事件流）以及非 `virtiofs` 场景的受限 SFTP 共享回退。

</details>
