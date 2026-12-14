<div align="center">

<img src="www/public/ladybox-hero.png" alt="LadyBox" width="340" />

<h1>LadyBox</h1>

**独立、安全的本机 Claude 隔离工作区**

把 Claude 放进独立的 Apple Silicon Debian 13 隔离环境，搭配宿主机原生内嵌防泄露浏览器、受管隔离外部浏览器通道、零密钥模型供应商桥接与多账号代理隔离，守住本机文件、凭据与账号边界

<p>
  <a href="https://github.com/realchendahuang/LadyBox/releases"><img src="https://img.shields.io/github/v/release/realchendahuang/LadyBox?style=flat-square&color=d97757" alt="最新版本" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT 许可" /></a>
  <a href="https://github.com/realchendahuang/LadyBox/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/realchendahuang/LadyBox/ci.yml?branch=main&style=flat-square&label=CI" alt="CI 状态" /></a>
  <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-000000?style=flat-square&logo=apple&logoColor=white" alt="Apple Silicon macOS 14+" />
  <img src="https://img.shields.io/badge/Go-1.27%2B-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.27+" />
  <img src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 45" />
  <a href="https://github.com/realchendahuang/LadyBox/stargazers"><img src="https://img.shields.io/github/stars/realchendahuang/LadyBox?style=flat-square&color=eab308" alt="GitHub Stars" /></a>
</p>

**[项目主页](https://ladybox.chendahuang.com/) · [下载应用](https://ladybox.chendahuang.com/#download) · [使用文档](docs/README.md) · [常见问题](docs/troubleshooting.md) · [安全报告](SECURITY.md)**

</div>

---

## 为什么选择 LadyBox

在日常重度使用 Claude Code 与网页端时，本机项目文件、SSH/API 密钥、账号会话与网络出口往往互相牵连。LadyBox 专为 Apple Silicon Mac 打造了一套开箱即用的桌面工作台：底层基于 Apple `Virtualization.framework` 运行独立的精简 Debian 13 ARM64 隔离环境，采用**渐进式披露、去套框的 Tone UI 极简界面**，将**无外框双栏 Claude Code 工作区、宿主机原生内嵌防泄露 Chromium 浏览器、受管隔离外部浏览器通道、零密钥模型供应商桥接、持久终端与受管 Mihomo 代理核心**收拢在同一扇原生窗口里，让模型密钥、账号会话、网络出口与宿主机保持清晰边界。

<table>
  <tr>
    <td width="50%"><img src="www/public/screenshots/workbench-home.png" alt="LadyBox 工作台主界面" /></td>
    <td width="50%"><img src="www/public/screenshots/model-providers.png" alt="LadyBox 模型供应商预设" /></td>
  </tr>
  <tr>
    <td align="center"><sub>隔离工作台与离线防直连入口</sub></td>
    <td align="center"><sub>10 种国产 / 本地模型预设（Key 仅留本机）</sub></td>
  </tr>
</table>

---

## 核心能力

- **无外框 `code-server` + 官方 `anthropic.claude-code` 双栏工作区与极简界面。** 默认以无外框模式纯净对话，按 `⌘⇧E` 一键切换完整 VS Code IDE；全应用贯彻渐进式披露与去套框设计，低频操作收敛至 `⋯` 菜单与悬停/聚焦无框幽灵按钮。内置 **Git Diff 审阅与单文件撤销抽屉**、**跨账号 / 跨供应商对话上下文接力（自动脱敏敏感凭据）**、**拖放附件（自动写入 `.git/info/exclude`）**、**全局命令面板（`⌘K`）**、后台任务完成/待授权原生系统通知，以及经典多标签 `tmux` 持久终端。
- **宿主机原生内嵌隔离 Chromium（`WebContentsView`）与受管隔离外部浏览器通道。** 基于 Electron 45 桌面壳提供高帧率原生渲染，告别传统 VNC 像素压缩模糊；强制 `host-resolver-rules: MAP * ~NOTFOUND` 禁用本地 DNS、阻断 QUIC 与非代理 WebRTC UDP、启用 Fail-Closed 死洞回环（`127.0.0.1:1`），并在导航至敏感登录页时自动挂起 CDP 调试通道。全部公网流量经 Go `HostBrowserProxy` 按账号独立代理出站，仅白名单允许 VM `localhost` 预览与 OAuth 回调经 `AF_VSOCK` 透传，并支持无痕会话、Cookie 管理与 Manifest V3 扩展。针对 Google 在嵌入式 WebView/Electron 中的登录限制，内置符合 RFC 8252 的**受管隔离外部浏览器通道**：自动探测本机正版 Chromium 系（Chrome / Brave / Edge / Vivaldi / Opera / Chromium）与 Gecko 系（Firefox / LibreWolf / Zen Browser）浏览器（或通过 `LADYBOX_ISOLATED_BROWSER` 指定），为每个账号分配独立 Profile、本地 Fail-Closed 代理桥与匹配时区 `TZ`（删除账号时同步清理，不回退至无法按进程隔离代理的 Safari，杜绝宿主机 IP 泄露）。
- **自定义模型供应商与宿主机零密钥安全桥接。** 内置「设置 → 模型供应商」工作室，提供 **Magpie 本机路由**（免外网代理直连）以及 DeepSeek、智谱 GLM、MiniMax、Moonshot Kimi、阿里云百炼、火山方舟、OpenRouter、Anthropic API 与自定义接口共 10 项预设；真实 API Key 仅留存宿主机私有配置（`~/.ladybox/claude-providers.json`，`0600`），经 `AF_VSOCK` 单端口受控反向代理转发至隔离环境，并与官方订阅物理隔离。
- **零重启原生 VirtioFS 热插拔与项目隐私防护。** 基于 Apple `Virtualization.framework` 原生支持 16 槽位 `virtiofs` 零重启热插拔与父目录挂载复用，移除热插拔项目即时释放授权不断网；添加项目前自动执行带超时预算的 Git 隐私体检，拦截单文件敏感凭据、提示宿主机邮箱与 `.env` 泄露风险、脱敏宿主机用户名路径，支持配置**客机专属虚拟 Git 身份**，并默认对 `.git/hooks` 与 `.git/config` 挂载只读遮罩。
- **Debian 13 ARM64、APFS 秒级快照、空闲休眠与全栈性能瘦身。** 专为 Apple Silicon Mac（macOS 14+）优化，运行精简 Debian 13（`trixie`）ARM64 隔离环境（发布清单包含 SHA-512 预烘焙镜像时自动优先拉取，未发布时无缝回退经 SHA-512 校验的官方 Debian 13 ARM64 云镜像并自动准备 `code-server`、Node.js 24、Python 3、Docker CE、Git、`gh`、`mise`、`tmux` 与 Claude Code）。结合 `AF_VSOCK` 零中继传输与并发连接回收、基于 APFS `clonefile` 的秒级快照回滚、空闲自动休眠、平滑时钟同步，以及精简打包后的轻量前端与桌面壳资源占用。
- **动态满分安全评分、加固隔离边界与多源出口 IP 纯净度情报。** 内置 Mihomo 受管代理核心，对代理订阅与节点字段实施严格白名单过滤，并支持动态满分安全评分（自动排除离线模式、Magpie 等本机供应商及 Apple Silicon 虚拟化下不适用的检测项），自动保障强制代理隔离、UDP / IPv6 阻断、加密 DoH DNS 与宿主边界；融合 `ipquery.io` 与权威 RIR `RDAP` 并发竞速探测，识别住宅 / 机房 / 代理 / 原生 IP 与广播 IP，并提供实时连接监控。
- **单环境多账号隔离与一键切号。** 每个官方 Claude 订阅拥有独立 Chromium Partition、受管隔离外部浏览器 Profile 与严格强制的 Linux `ws-account-ns` 网络命名空间（杜绝静默降级至默认命名空间），支持绑定专属出口节点（Fail-Closed）、出口 IP 风险账本提醒、五小时 / 七天额度查询与一键切号，详见[多账号与额度](docs/guide/accounts.md)。

隔离浏览器的无痕会话、Cookie、扩展与双栏抽屉预览，以及 Tone UI 外观主题与字体实时同步、算力配置、存储迁移与工具更新，见[完整使用文档](docs/README.md)。

---

## 架构与隔离边界

```mermaid
flowchart LR
  subgraph Host["macOS 宿主机 (Apple Silicon · macOS 14+)"]
    Shell["Electron 45 桌面壳\nTone UI 工作台 · 全局命令面板"]
    Browser["宿主原生内嵌隔离 Chromium\n+ 隔离外部浏览器通道 (按账号隔离)"]
    GoCtrl["Go 控制面 (cage)\nFail-Closed 代理网关 · 零密钥模型桥接"]
    Mihomo["受管 Mihomo 代理核心\n多账号独立出口 · 加密 DoH"]
    Secrets["宿主机私有凭据 (0600)\n代理凭据 · 模型 API Key"]
  end

  subgraph VM["Apple Virtualization.framework (Debian 13 ARM64)"]
    Sessiond["ws-sessiond\nAF_VSOCK 控制 · PTY · 平滑时钟"]
    Workspace["code-server + anthropic.claude-code\ntmux · Node 24 · Python 3 · Docker CE"]
    NetNS["ws-account-ns\n账号网络命名空间 · 防泄露门禁"]
    Disk["APFS 写时复制数据盘\n秒级快照 · 16 槽位 VirtioFS 热插拔"]
  end

  Shell <-->|"回环 HTTP / WS\n(Origin + 会话校验)"| GoCtrl
  Browser -->|"Fail-Closed 代理\n(MAP * ~NOTFOUND)"| GoCtrl
  GoCtrl <-->|"AF_VSOCK\n(SCM_RIGHTS 零中继)"| Sessiond
  GoCtrl -->|"单目标受控转发\n(密钥永不进入客机)"| Secrets
  GoCtrl -->|"按账号路由出站"| Mihomo
  VM <-->|"gvisor-tap-vsock\n(仅 IPv4 TCP · 无直连回退)"| Mihomo
  Sessiond --- Workspace
  Workspace --- NetNS
  Workspace --- Disk
```

<details>
<summary>底层实现与命名边界说明</summary>

- **原生 Apple `Virtualization.framework` 与零重启热插拔**：专为 Apple Silicon Mac（`darwin/arm64`）构建，运行 Debian 13（`trixie`）ARM64 镜像（优先拉取已发布的 SHA-512 预烘焙镜像，否则自动回退官方 Debian 13 云镜像），配合独立 `userdata` 持久化磁盘；预置 16 槽位原生 `virtiofs` 热插拔与父目录 `mount --bind` 复用，移除热插拔或复用项目时在客机即时卸载并立即释放宿主机授权不断网；挂载前校验拦截单文件敏感凭据，并在客机内严格强制按账号独立 `netns` 执行。
- **宿主机零密钥 `AF_VSOCK` 单端口安全桥接**：自定义模型供应商的真实 API Key 仅保存在宿主机私有配置（`~/.ladybox/claude-providers.json`，`0600`），绝不进入客机文件系统、环境变量或诊断包；启用后由宿主机单源回环反向代理配合 `ws-sessiond` 的 `AF_VSOCK` 反向通道（客机 `127.0.0.1:18970`）仅转发至当前配置的单一上游目标。
- **宿主机防泄露原生隔离浏览器与 RFC 8252 隔离外部浏览器通道**：内嵌 Chromium 启动前强制注入 `host-resolver-rules: MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost`、`--disable-quic` 与 `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`，导航至敏感登录页自动挂起 CDP 调试通道；离线或外网门禁关闭时绑定死洞代理 `http://127.0.0.1:1` 并禁用 `<-loopback>` 绕过；仅白名单允许的 VM `localhost` 预览端口与 OAuth 回调经 `AF_VSOCK:9002` 透传进虚拟机。触发 Google OAuth 等外部登录场景时，通过按账号独立 Profile 与本地 Fail-Closed 代理桥拉起隔离外部浏览器，绝不回退 Safari 或宿主机日常浏览器配置。
- **命名分层**：产品对外统一为 **LadyBox**；内部后台 CLI、原生桥接与历史兼容符号保留 `cage`；Go Module 路径保留上游基础 `github.com/sylvinus/agent-vm`；旧实例目录 `~/.ladybox/state/lima/<name>/` 与 `lima.yaml` → `vz.json` 自动迁移逻辑继续保留。

</details>

---

## 快速开始

安装并打开 LadyBox，无需先配置代理即可直接启动隔离环境，**2 步**即可开展本地开发或开始使用 Claude Code：

1. **一键启动隔离环境（默认离线可用）**：确认存储位置后直接点击「启动隔离环境」，等待 Debian 13 ARM64 镜像拉取与环境就绪（已发布预烘焙镜像时自动拉取 SHA-512 预烘焙镜像，未发布时自动回退经 SHA-512 校验的官方 Debian 13 云镜像并自动准备组件；进度与日志可在「操作详情」查看，后续启动直接复用原环境与个人数据磁盘）。未配置代理时外网默认保持关闭、零本机直连泄露，你已可热插拔添加本机项目、使用双栏工作区与持久终端，并在隔离浏览器中预览 `localhost` 服务。
2. **按需接入模型供应商或配置代理节点**：
   - **使用自定义模型供应商（无需官方订阅）**：前往「设置 → 模型供应商」，启用 **Magpie 本机路由**即可免外网代理直连本机网关使用 Claude Code；也可配置 DeepSeek、智谱 GLM、MiniMax、Kimi、OpenRouter 等 10 项预设接口，真实密钥仅保存在宿主机并通过 `AF_VSOCK` 单端口安全桥接转发。
   - **使用官方 Claude 订阅或隔离上网**：需要登录官方 Claude 账号、访问 `claude.ai` 或经代理调用云端服务时，前往「设置 → 网络与代理」导入 Clash / Mihomo YAML 订阅、本地配置或手动填写 HTTP / SOCKS5 / SSH 节点，选中最终出口并点击「应用代理」（首次在运行中启用代理将按提示重启环境并执行三路网络与隔离检查；需要中转时可配置链式代理）。如使用 Google 账号登录，内置浏览器会自动拉起当前账号的受管隔离外部浏览器通道完成授权。详见[网络与代理](docs/guide/network.md)与[浏览器与网站数据](docs/guide/browser.md)。

无论采用自定义模型供应商还是官方订阅，完成对应配置后即可直接在无外框双栏工作区（按 `⌘⇧E` 展开完整 IDE、按 `⌘K` 唤起全局命令面板）或经典 Claude 终端中开始对话。完整步骤见[开始使用](docs/getting-started.md)。

### 让外部 Agent 帮你完成安装与检查

直接复制以下指令给你的 Agent（完整说明见 [AGENT-USE.md](AGENT-USE.md) 与 [Agent 使用指南](https://ladybox.chendahuang.com/docs/agent/)）：

```text
请阅读 https://ladybox.chendahuang.com/agent.md ，协助我下载校验、安装并检查 LadyBox。先定位本机 CLI 并通过 version、doctor、info 与 status 确认实际状态，再按需要初始化配置或启动隔离环境；完成后告诉我版本、环境状态，以及需要在桌面工作台中继续完成的模型供应商或代理配置。保留所有现有账户、项目和虚拟机数据。
```

> LadyBox 内置代理核心与宿主机模型供应商桥接，不提供代理服务、模型额度或 Claude 账户。本地离线开发及接入本机网关（如 Magpie）无需配置外网代理或官方订阅；需要登录官方 Claude 账号或经代理访问云端服务前，请自备可用的 Clash / Mihomo YAML 订阅、本地配置或 HTTP / SOCKS5 / SSH 节点，以及对应的账号或 API Key。

---

## 下载与源码构建

LadyBox 专精支持 **Apple Silicon Mac（macOS 14+，`arm64`）**，通过 Apple `Virtualization.framework` 运行内置 Debian 13 ARM64 隔离环境。不支持 Intel Mac、Windows 或 Linux 桌面宿主。

1. 从[项目主页下载区](https://ladybox.chendahuang.com/#download)或 [GitHub Releases](https://github.com/realchendahuang/LadyBox/releases) 下载 `LadyBox-<版本>-macos-arm64.dmg` 与 `SHA256SUMS`，并先核对 SHA-256 校验值（`shasum -a 256 --ignore-missing -c SHA256SUMS`）。
2. 打开 `.dmg`，将 **LadyBox** 拖入 **Applications（应用程序）** 后从「应用程序」启动。
3. **首次打开（开源 Ad-hoc 签名包）**：当前开源直发版本采用 Ad-hoc 本地自签名、未经 Apple 公证。在核验 `SHA256SUMS` 一致的前提下，首次打开若被 macOS Gatekeeper 拦截，可前往「系统设置 → 隐私与安全性」点击「仍要打开」，或在终端运行 `xattr -dr com.apple.quarantine /Applications/LadyBox.app` 完成首次放行（切勿全局关闭 Gatekeeper）。
4. 安装包随附 Electron 桌面壳（内置宿主机原生隔离 Chromium）、Go 工作台后端与 Mihomo 代理核心，无需预先安装 Go、Node.js、Docker 或 Clash。首次创建环境时优先自动拉取已发布的 SHA-512 预烘焙镜像，否则无缝回退经 SHA-512 校验的官方 Debian 13 ARM64 云镜像并自动准备组件（[镜像构建说明](deploy/image/README.md)）。

> **升级说明**：LadyBox 支持应用内自动发现更新（定期静默检查，也可通过菜单栏「LadyBox → 检查应用更新…」或「设置 → 关于」手动触发），并支持在「设置 → 关于 → 更新通道」切换 **正式版**（仅接收稳定发行版）或 **测试版**（抢先体验测试版，正式版发布时自动转正）：
> - **Apple Developer ID 公证版**：应用内可一键完成断点续传下载、独立 SHA-256 / Apple 签名与公证（`spctl`）校验，并交由 `CageUpdateInstaller` 执行带自动回滚保护的原子替换与重启；
> - **开源 Ad-hoc 发行版**：按所选更新通道自动发现新版本，并在顶栏、菜单栏与「关于」页提供对应版本直达下载入口，前往 [GitHub Releases](https://github.com/realchendahuang/LadyBox/releases) 下载新 `.dmg`、核对 `SHA256SUMS` 后退出旧应用并覆盖安装到 **Applications**；
> - **本地源码构建版**：同样支持应用内发现新版本，升级时可重新执行源码构建（`bash scripts/build-app.sh --install`，支持原子替换与异常自动回滚）或下载校验后的 `.dmg` 替换。
>
> 全部个人配置（`~/.ladybox/`）、项目与虚拟磁盘在升级期间均完整保留，详见[维护、资源与数据](docs/guide/maintenance.md)。

### 从源码构建（Apple Silicon macOS）

需要 Go `1.27+`（见 [go.mod](go.mod)）、Node.js `24+` 与 Xcode Command Line Tools（`swiftc`）：

```bash
git clone https://github.com/realchendahuang/LadyBox.git
cd LadyBox
bash scripts/build-app.sh           # 构建至 _output/LadyBox.app
bash scripts/build-app.sh --install # 编译、验签并原子安装至 ~/Applications/LadyBox.app
```

---

## 使用前了解这些边界

- **共享目录实时生效**：授权共享的项目目录中，修改与删除会直接影响本机原文件。请配合版本控制或备份使用，并及时核对提交结果。
- **同环境项目共享基础空间**：同一份 LadyBox 配置下的项目共用一个 Debian 13 隔离环境、工具链与文件系统，项目之间不单独划分虚拟机。
- **网络出站约束**：未配置代理时隔离环境以离线模式运行（外网默认关闭、绝不回退宿主机直连）；应用代理后默认公网出站支持 IPv4 TCP，DNS 经同一受管代理转发；公网 UDP、IPv6、ICMP 以及到宿主机与局域网的直连默认受限（启用自定义模型供应商时，仅通过宿主机受控单端口桥接转发至当前配置的单一上游目标，不开放任意宿主机或局域网访问）。
- **客观评估安全检查**：安全评分与网络检查反映当前配置与实时采样证据，无法承诺账户不受第三方平台限制，也不能替代完整的安全审计。

详细机制见[网络与数据边界](docs/getting-started.md#网络与数据边界)。

---

## 文档与贡献

面向用户的文档总入口见[使用文档导航](docs/README.md)与[在线文档](https://ladybox.chendahuang.com/docs/)：

| 你要做什么 | 从这里开始 |
| --- | --- |
| 让自己的 Agent 下载、校验、安装和排查 LadyBox | [AGENT-USE.md](AGENT-USE.md) · [Agent 使用指南](https://ladybox.chendahuang.com/docs/agent/) |
| 第一次安装、一键启动环境、按需配置代理与添加项目 | [开始使用](docs/getting-started.md) · [安装与首次启动](https://ladybox.chendahuang.com/docs/installation/) |
| 了解 Debian 13 隔离环境与自动设备身份 | [Debian 13 隔离环境](https://ladybox.chendahuang.com/docs/guest-systems/) |
| 导入代理订阅、配置链式代理、查看纯净度与出口规则 | [网络与代理](docs/guide/network.md) · [在线文档](https://ladybox.chendahuang.com/docs/network/) |
| 了解项目目录、双栏工作区、Diff 抽屉、终端与文件 | [项目、终端与文件](https://ladybox.chendahuang.com/docs/workbench/) |
| 了解原生内嵌隔离浏览器、Google 隔离登录、无痕会话与扩展 | [浏览器与网站数据](docs/guide/browser.md) · [在线文档](https://ladybox.chendahuang.com/docs/browser/) |
| 添加多个订阅、查看额度与一键切号 | [多账号与额度](docs/guide/accounts.md) · [在线文档](https://ladybox.chendahuang.com/docs/accounts/) |
| 了解模型供应商、虚拟 Git 身份与每一项设置 | [设置参考](https://ladybox.chendahuang.com/docs/settings/) |
| 了解存储迁移、算力配置、APFS 快照与升级卸载 | [维护、资源与数据](docs/guide/maintenance.md) · [在线文档](https://ladybox.chendahuang.com/docs/maintenance/) |
| 处理下载、启动、联网和登录问题 | [常见问题](docs/troubleshooting.md) · [故障排查](https://ladybox.chendahuang.com/docs/troubleshooting/) |
| 报告可复现问题或参与开源贡献 | [GitHub Issues](https://github.com/realchendahuang/LadyBox/issues) · [贡献指南](.github/CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md) · [安全报告](SECURITY.md) |

欢迎通过 Issue 或 Fork + Pull Request 一起改进 LadyBox；涉及隔离绕过或凭据泄露等安全漏洞，请遵循 [SECURITY.md](SECURITY.md) 私下报告，切勿公开提交 Issue。

---

## Star 趋势

<a href="https://www.star-history.com/#realchendahuang/LadyBox&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=realchendahuang/LadyBox&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=realchendahuang/LadyBox&type=Date" />
   <img alt="Star 趋势图" src="https://api.star-history.com/svg?repos=realchendahuang/LadyBox&type=Date" />
 </picture>
</a>

---

## 来源与许可

LadyBox 基于 [Claude Cage](https://github.com/Lee-xeo/Claude-Cage) 和 [agent-vm](https://github.com/sylvinus/agent-vm) 二次开发。

项目主许可为 [MIT](LICENSE)。随附组件保留各自许可（包括 MIT 许可的 Electron、BSD-3-Clause 及开源组件许可的 Chromium、MPL-2.0 许可的 [noVNC](ui/vendor/novnc/LICENSE.txt)，以及作为独立可执行文件按 GPL-3.0 分发的 Mihomo）；请同时参阅 [NOTICE](NOTICE) · [第三方许可](THIRD_PARTY_LICENSES)。

LadyBox 是独立社区项目，与 Anthropic 无隶属关系。

## 参考与致谢

感谢以下项目为 LadyBox 提供基础能力或设计参考：

- [Claude Cage](https://github.com/Lee-xeo/Claude-Cage) & [agent-vm](https://github.com/sylvinus/agent-vm)：本项目的二次开发底座。
- [Code-Hex/vz](https://github.com/Code-Hex/vz)：Apple `Virtualization.framework` Go 绑定，驱动内置 Debian 13 ARM64 虚拟机与 `AF_VSOCK` / `virtiofs`。
- [gvisor-tap-vsock](https://github.com/containers/gvisor-tap-vsock)：虚拟机网络隔离能力。
- [go-qcow2reader](https://github.com/lima-vm/go-qcow2reader)：Debian 13 `qcow2` 云镜像读取与转换。
- [Electron](https://github.com/electron/electron)：macOS 桌面壳与宿主原生内嵌隔离 Chromium（`WebContentsView`）。
- [Mihomo](https://github.com/MetaCubeX/mihomo)：内置受管代理核心。
- [code-server](https://github.com/coder/code-server)：工作台内置编辑器引擎。
- [noVNC](https://github.com/novnc/noVNC)：备选远程显示与交互栈。
- [AIO Sandbox](https://github.com/agent-infra/sandbox)：工作环境和交互体验参考。
- [claude-switcher](https://github.com/YOURSJEYO/claude-switcher) 和 [Claude-Guardian](https://github.com/DUNHKpcc/Claude-Guardian)：网络检查与安全诊断方法参考。
- [claude-post-ban-cleanup](https://github.com/l2461090/claude-post-ban-cleanup)：只读盘点、保护用户资料与可恢复缓存清理的流程参考；独立实现。
