<div align="center">

<h1>Lady Box</h1>

**把 Claude 大小姐装进盒子，为了更好地保护我们的相遇**

<img src="assets/claude-cage-character.png" alt="Lady Box" width="320" />

[![Release](https://img.shields.io/github/v/release/realchendahuang/LadyBox?include_prereleases)](https://github.com/realchendahuang/LadyBox/releases) [![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**[项目主页](https://realchendahuang.github.io/) · [下载应用](https://realchendahuang.github.io/#download) · [使用文档](docs/README.md) · [常见问题](docs/troubleshooting.md)**

</div>
## 你可以用它做什么

- **在一个窗口里完成工作。** 用终端（基于 `tmux` 持久保持会话）运行 Claude Code，并结合 KasmVNC 隔离浏览器预览服务、自动分栏调试 `localhost` 与完成 OAuth 登录。
- **开箱即用的 Debian 13 客机环境。** 采用预烘焙 Debian 13（`trixie`）镜像与独立的 `userdata` 持久化磁盘，预装 Node.js 24、Python 3、Docker CE、Chromium、Git、`gh`、`mise` 与 Claude Code，启动即可复用。
- **控制共享范围。** 通过 `virtiofs`（必要时回退受限 SFTP）只共享默认工作区和明确打开的项目文件夹；主机的 Claude 登录、浏览器配置和 SSH 密钥不会自动导入。
- **看清网络状态。** 内置 Mihomo 代理核心，支持导入订阅、链式代理、选择节点和检查出口。关键检查未通过时，环境保持离线；代理不可用时没有直连回退。
- **下次继续使用。** 工具、文件和登录状态保存在虚拟磁盘与 `userdata` 分区里，关闭窗口可保留后台 `tmux` 会话与任务。
- **管理多个 Claude Code 订阅。** 查看额度、为新会话分配账号，并在明确授权后切换账号接续历史。 [Claude Code](docs/guide/accounts.md)
- **从手机继续处理任务。** Android / iPhone 配对电脑，接续 Claude Code 对话与工具审批，或操作远程浏览器。[手机连接](docs/guide/mobile.md)
- **把环境放到自己的服务器。** 通过 SSH 部署或连接 Linux VPS，工具、任务和数据留在服务器，无需 KVM。[云端部署与 SSH](docs/guide/cloud.md)

浏览器收藏、无痕会话、Cookie、扩展，以及外观、资源、存储和工具更新，见[完整使用文档](docs/README.md)。

## 快速开始

把这句话发给你的 agent（codex，dsh，workbuddy，反正不会是 claude code😁）

```markdown
帮我拉取 https://github.com/realchendahuang/LadyBox 的最新源码，打包安装，并把 Lady Box 的代理配置通过我本机 clash 的 xx 节点走我的 xx ip 出口，全过程你盯着，有问题直接修复。
```

你唯一需要的，是一个靠谱的代理节点，本项目不做任何代理推广，可以自行搜索黑色错误网站解决。

## 下载与安装

Lady Box 支持 macOS、Windows 和 Linux：macOS 14+ 的 Apple Silicon Mac、Windows 10 22H2 / 11 x64，以及 Debian 12 / Ubuntu 22.04 / 24.04 x86_64（主机需启用对应虚拟化/KVM 支持），统一运行精简高效的 Debian 13 客机环境。Intel Mac、Windows ARM64 和 Linux ARM64 暂不支持。 [macOS](docs/getting-started.md) · [Windows](docs/windows.md) · [Linux](docs/linux.md)。

1. 从源码构建桌面端或 CLI（`make ladybox` / `bash scripts/build-app.sh`），或在发布页下载对应平台包。
2. macOS：打开安装包，将 **Lady Box** 拖入 **Applications（应用程序）**，再从“应用程序”启动。Windows：[安装说明](docs/windows.md#安装并开始工作) · Linux：[安装说明](docs/linux.md#安装并开始工作)。
3. 按应用内引导配置自己的代理，启动环境后打开项目。

安装包随附原生 WebView 桌面壳、工作台后端和 Mihomo 代理核心，无需先安装 Go、Node.js、Docker 或 Clash。首次创建环境时选择存储位置并拉取经过 SHA-512 校验的预烘焙 Debian 13 官方镜像（[镜像构建说明](deploy/image/README.md)）。Lady Box 不提供代理服务或 Claude 账户。

源码与安装包公开，版本说明和校验文件见 [GitHub Releases](https://github.com/realchendahuang/LadyBox/releases)。

功能以所用构建为准，公开安装包的能力与验证范围以发行说明为准。

macOS 和已签名 Windows 版本支持通过所选代理更新；Windows 未签名预览版与 Linux 使用安装包手动更新。更新前保存并停止任务，个人数据继续保留。 [升级与卸载](docs/guide/maintenance.md)

## 三步开始

### 1. 选择代理

导入 Clash/Mihomo YAML 订阅或本地配置，选择节点并点击“应用代理”；需要中转时可配置链式代理。[网络与代理](docs/guide/network.md)

### 2. 启动环境

首次选择存储位置后点击“安装客户机”或“启动 Lady Box 环境”，按引导等待镜像就绪；进度和错误可在“操作详情”查看。以后启动直接复用原环境与 `userdata` 磁盘。

### 3. 打开项目，运行 Claude

点击“打开项目”选择本机上的文件夹，再新建终端，输入 `claude`，在 Lady Box 浏览器中完成自己的账户授权（触发 OAuth 登录或本地服务 URL 时工作台会自动分栏预览）。也可以先使用默认工作区，无需提前准备项目。完整步骤见[开始使用](docs/getting-started.md)。

## 使用前了解这些边界

- 共享项目中的修改和删除直接影响本机原文件，包括 Git 操作。请使用版本控制或备份，并核对提交结果。
- 同一份 Lady Box 配置中的项目共用 Debian 13 客机环境、工具、账户与文件系统，项目之间没有独立隔离。
- 默认公网出站支持 IPv4 TCP，DNS 通过同一代理；公网 UDP、IPv6、ICMP 及主机和局域网直连受限。
- 网络检查展示当前配置和采样证据，无法保证账户不会受到平台限制，也不能代替完整的虚拟化安全审计。

详细机制见[网络与数据边界](docs/getting-started.md#网络与数据边界)。

## 文档与贡献

面向用户的文档见[使用文档导航](docs/README.md)。

| 你要做什么 | 从这里开始 |
|---|---|
| 让自己的 Agent 下载、安装、配置和排查 Lady Box | [Agent 使用指南](https://realchendahuang.github.io/docs/agent/) |
| 第一次安装、配置代理、打开项目 | [安装与首次启动](https://realchendahuang.github.io/docs/installation/) |
| 了解工作区与持久化存储 | [维护、资源与数据](https://realchendahuang.github.io/docs/maintenance/) |
| 添加多个订阅、查看额度和分配终端 | [多账号与额度](https://realchendahuang.github.io/docs/accounts/) |
| 手机扫码、工具审批、远程浏览器 | [手机连接与远程会话](https://realchendahuang.github.io/docs/mobile/) |
| 在自己的 VPS 部署和连接环境 | [云端部署与 SSH](https://realchendahuang.github.io/docs/cloud/) |
| 了解每一项设置及何时生效 | [设置参考](https://realchendahuang.github.io/docs/settings/) |
| 处理下载、启动、联网和登录问题 | [故障排查](https://realchendahuang.github.io/docs/troubleshooting/) |
| 了解文件、按键和关闭与退出行为 | [项目、终端与文件](https://realchendahuang.github.io/docs/workbench/) |
| 报告可复现问题 | [GitHub Issues](https://github.com/realchendahuang/LadyBox/issues) |
| 提交修复、功能实现或文档改进 | [贡献指南](.github/CONTRIBUTING.md) |

欢迎提交 Issue 或 Pull Request 一起改进 Lady Box。

## 来源与许可

Lady Box 基于 [Claude Cage](https://github.com/Lee-xeo/Claude-Cage) 和 [agent-vm](https://github.com/sylvinus/agent-vm) 二次开发。

项目主许可为 [MIT](LICENSE)。随附组件保留各自许可，Mihomo 作为独立可执行文件按 GPL-3.0 分发；请同时参阅 [NOTICE](NOTICE) · [第三方许可](THIRD_PARTY_LICENSES) · [noVNC](ui/vendor/novnc/LICENSE.txt)。

Lady Box 是独立社区项目，与 Anthropic 无隶属关系。

## 参考与致谢

感谢以下项目为 Lady Box 提供基础能力或设计参考：

- [Claude Cage](https://github.com/Lee-xeo/Claude-Cage) & [agent-vm](https://github.com/sylvinus/agent-vm)：本项目的二次开发底座。
- [Lima](https://github.com/lima-vm/lima)：虚拟机管理与 macOS、Linux 客机的运行基础。
- [gvisor-tap-vsock](https://github.com/containers/gvisor-tap-vsock)：虚拟机网络能力。
- [sshocker](https://github.com/lima-vm/sshocker) 和 [SFTP](https://github.com/pkg/sftp)：虚拟机与主机之间的文件共享能力。
- [noVNC](https://github.com/novnc/noVNC)：浏览器中的远程画面与交互。
- [Mihomo](https://github.com/MetaCubeX/mihomo)：内置代理核心。
- [code-server](https://github.com/coder/code-server)：浏览器中的代码编辑器。
- [AIO Sandbox](https://github.com/agent-infra/sandbox)：工作环境和交互体验参考。
- [claude-switcher](https://github.com/YOURSJEYO/claude-switcher) 和 [Claude-Guardian](https://github.com/DUNHKpcc/Claude-Guardian)：网络检查和安全诊断方法参考。
- [claude-post-ban-cleanup](https://github.com/l2461090/claude-post-ban-cleanup): 精确盘点、保护用户资料与可恢复缓存清理的流程参考；独立实现。

### 内部命名与依赖边界

- **命名分层**：产品对外统一为 **Lady Box / LadyBox**；内部后台 CLI、原生桥接与兼容包名保留 `cage`；Go Module 路径保留上游基础 `github.com/sylvinus/agent-vm`。
- **底层保留依赖**：`third_party/sshocker`、`third_party/sftp`、`github.com/digitalocean/go-qemu` 与 `sirupsen/logrus` 桥接仍用于支撑 `third_party/lima`（含 QEMU 驱动与 `hostagent` JSON 事件流）以及非 `virtiofs` 场景的受限 SFTP 共享回退。
