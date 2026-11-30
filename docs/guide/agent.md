---
title: 让 Agent 安装与排查 LadyBox
description: 给外部 Agent 的完整入口：下载校验、三端安装路径、真实可用 CLI 命令、桌面工作台配置指引与故障排查。
group: 开始使用
order: 6
keywords: Agent CLI 安装 校验 诊断 排障 doctor info status serve up stop diagnostics llms providers ide 模型供应商
---

你可以把下面这段话交给自己的外部 Agent，让它协助你下载、校验、安装与检查 LadyBox，并在确认本机环境状态后指引你完成桌面工作台配置。即使暂未配置代理，也可以先启动本地离线隔离环境验证运行，或在「设置 → 模型供应商」接入宿主机本机网关（如 Magpie）免外网代理使用 Claude Code；如需登录官方 Claude 账号或经代理访问云端服务，再提供自己的代理来源并在操作系统要求时完成安全确认。官方 Claude 登录、模型 API Key 与项目授权目录均由你决定。

> 请阅读 https://realchendahuang.github.io/agent.md ，协助我下载校验、安装并检查 LadyBox。先定位本机 CLI 并通过 version、doctor、info 与 status 确认实际状态，再按需要初始化配置或启动隔离环境；完成后告诉我版本、环境状态，以及需要在桌面工作台中继续完成的模型供应商或代理配置。保留所有现有账户、项目和虚拟机数据。

机器阅读入口为 `/agent.md`、`/llms.txt` 与 `/llms-full.txt`。外部 Agent 应以本机实际安装的 CLI 输出（`<CLI> help`、`<CLI> version`）和桌面工作台界面为准，切勿凭空假设未实现的子命令。

## 定位本机 CLI 可执行文件

下文的 `cage` 代表 LadyBox 安装包内置的后台命令行入口（内部兼容名）。请先定位本机实际可执行文件，切勿把桌面图形入口或 Linux 发行版自带的 Wayland 合成器 `cage` 当作 CLI：

| 平台 | 默认 CLI 位置 | 验证命令示例 |
| --- | --- | --- |
| macOS | `/Applications/LadyBox.app/Contents/Resources/cage`（本地源码安装位于 `~/Applications/LadyBox.app/Contents/Resources/cage`） | `"/Applications/LadyBox.app/Contents/Resources/cage" version` |
| Windows | `D:\LadyBox\resources\cage.exe`（存在本地固定 D 盘时）或 `%LOCALAPPDATA%\Programs\LadyBox\resources\cage.exe`（自定义或升级路径以注册表 `InstallLocation` 为准） | `& "D:\LadyBox\resources\cage.exe" version` |
| Linux | `/usr/bin/ladybox`（兼容别名 `/usr/bin/claude-cage`；`.deb` 包名为 `claude-cage`） | `/usr/bin/ladybox version` |

默认配置路径为 `~/.ladybox/config.json`，可通过环境变量 `LADYBOX_CONFIG=/absolute/path/config.json` 切换到独立配置目录。`help`、`version` 与 `licenses` 不会创建或修改配置目录；安装或升级后请先执行 `<CLI> version` 与 `<CLI> help` 核对当前版本与可用命令。

## 下载、校验与安装

下载助手位于官网的 `/agent-bootstrap.mjs`（需要 Node.js 20+，零外部依赖）。它可以发现公开 Release、下载并校验安装包 `SHA256SUMS`，并输出平台安装步骤与参数数组，**不会**自动修改已安装应用或个人配置。macOS / Linux 也可通过 `/cage-install.sh` 或 `/install.sh plan|download` 调用同一校验流程：

```sh
curl --proto '=https' --proto-redir '=https' -fL \
  https://realchendahuang.github.io/agent-bootstrap.mjs -o agent-bootstrap.mjs
node agent-bootstrap.mjs plan --platform darwin-arm64
node agent-bootstrap.mjs download --platform darwin-arm64 \
  --version v0.1.8-rc --destination /absolute/path/downloads
```

Windows 使用 `--platform win32-amd64`，Linux 使用 `--platform linux-amd64`；省略 `--platform` 时自动识别当前 Node 进程平台与架构。Windows 仅有未签名预览包时，助手会返回 `unsigned_package_requires_consent`，需用户明确同意后再传入 `--allow-unsigned`。

下载走宿主机网络，Node 24 可通过 `node --use-env-proxy agent-bootstrap.mjs ...` 使用用户明确配置的 `HTTPS_PROXY` / `HTTP_PROXY`。切勿回显代理凭据。

| 平台 | 安装与验证 |
| --- | --- |
| macOS | 只读挂载 DMG，使用 `codesign` 与 `spctl` 校验应用签名并保留 Gatekeeper 检查，将 `LadyBox.app` 复制到 `/Applications`（或 `~/Applications`）。更新前保存任务并停止旧环境；不要移除隔离属性。安装后运行 `"/Applications/LadyBox.app/Contents/Resources/cage" version` 与 `doctor`。 |
| Windows | 校验安装包 Authenticode 签名状态，在用户授权的上下文中运行安装器（`/S` 支持静默安装，沿用已有 `InstallLocation`）。系统安全提示与启用「Windows 虚拟机监控程序平台」需要用户确认。安装后运行 `<CLI> version` 与 `doctor`。 |
| Linux | 在用户授权的权限上下文执行 `sudo apt-get install -- /absolute/path/LadyBox-<版本>-linux-amd64.deb`（包名 `claude-cage`；运行本机隔离环境另需按需安装 `qemu-system-x86 qemu-utils ovmf openssh-client iproute2 git`），安装后运行 `/usr/bin/ladybox version` 与 `/usr/bin/ladybox doctor`。 |

安装、更新与卸载只管理应用文件，保留 `~/.ladybox`、用户指定的数据目录、共享项目与持久虚拟磁盘。详见[安装与首次启动](installation.md)。

## 当前真实可用的 CLI 命令

以下均为 LadyBox 当前 CLI 真实提供的子命令，可直接用于环境检查、生命周期控制与排障：

| 命令 | 作用 |
| --- | --- |
| `cage help` / `cage version [--min VERSION]` / `cage licenses` | 查看帮助、核对最低版本要求或输出第三方许可（只读，不创建配置目录）。 |
| `cage init` | 在缺失默认配置文件时创建 `~/.ladybox/config.json`（已有配置时拒绝覆盖，保护原配置）。 |
| `cage doctor` | 只读检查宿主机 CPU/内存/磁盘空间、虚拟化前提、基础镜像与受管环境状态。 |
| `cage name` | 输出当前配置目录对应的受管虚拟机名称。 |
| `cage info` | 以 `key=value` 形式输出受管工作区路径、虚拟机名称、基础镜像及运行状态。 |
| `cage list` / `cage status` | 列出当前配置目录下的虚拟机及其运行状态。 |
| `cage setup` | 构建或重建独立的 Debian 13 基础虚拟机（首次准备镜像无需先配外网代理）。 |
| `cage up` | 启动共享的 Debian 13 隔离环境与内置服务（编辑器与隔离浏览器后端）。 |
| `cage stop [--keep-proxy]` | 停止隔离环境与受管代理核心；传入 `--keep-proxy` 可在重启环境时保持代理核心运行。 |
| `cage shell` / `cage run COMMAND` / `cage claude` / `cage login` | 在共享隔离环境内打开交互 Shell、执行单条命令、运行 Claude Code 或发起登录流程。 |
| `cage update-tools` | 更新共享隔离环境内的工具链（Claude Code、Chromium、`code-server`、官方扩展、KasmVNC、`mise`、`gh` 等；需隔离环境运行且已在桌面端配置并应用托管代理，严格仅经托管代理出站，离线或未配置代理时拒绝执行且永不回退宿主机直连）。 |
| `cage check` / `cage proxy-start` / `cage proxy-stop` | 校验已应用节点的代理传输或手动启停内置代理核心（需先在桌面端应用代理节点）。 |
| `cage desktop` / `cage serve` | 拉起 LadyBox 桌面工作台，或在前台运行私有本机回环控制服务。 |
| `cage diagnostics --json /absolute/path/ladybox-diagnostics.zip` | 导出脱敏诊断包（控制服务未运行时也可收集宿主机日志），stdout 输出 JSON 状态。 |

### 首次检查与初始化流程

先执行只读检查确认本机是否已安装并已有配置，再决定是否初始化或启动环境，严禁覆盖已有 `~/.ladybox`：

```sh
cage version
cage doctor
cage list
cage status
cage info
```

若确认是首次使用且 `~/.ladybox/config.json` 尚未创建，再初始化配置并启动桌面工作台或隔离环境：

```sh
cage init
cage name
cage info
cage desktop
```

如需通过命令行直接准备并拉起隔离环境服务，或仅启动私有控制服务：

```sh
cage up
cage status
cage stop
cage serve
```

> 使用 `cage up` 启动隔离环境后，若尚未在桌面端应用代理节点，环境默认处于**离线模式**（外网关闭、绝不回退宿主机直连）。

## 在桌面工作台中完成高级配置

模型供应商配置、代理订阅导入与节点切换、多账号调度、隔离浏览器设置、热插拔项目管理、环境快照与三路网络核验均在 LadyBox 原生桌面工作台（运行 `cage desktop` 或从系统应用入口打开）中操作，并与 CLI 共用同一份 `~/.ladybox/config.json` 配置目录：

1. **一键启动本地离线环境**：首次打开工作台时确认存储目录，直接点击「启动隔离环境」拉取经 SHA-512 校验的预烘焙 Debian 13 镜像。未配置代理时外网保持关闭、不走宿主机直连，可立即使用无外框 `code-server` + 官方 `anthropic.claude-code` 双栏工作区（按 `⌘⇧E` / `Ctrl+Shift+E` 切换完整 IDE）与持久 `tmux` 终端。
2. **接入自定义模型供应商（无需官方订阅）**：进入「设置 → 模型供应商」，可直接启用 **Magpie 本机路由**（免外网代理直连宿主机网关），或配置 DeepSeek、智谱 GLM、MiniMax、Moonshot Kimi、阿里云百炼、火山方舟、OpenRouter、Anthropic API 等 10 项预设。真实 API Key 仅留存宿主机私有配置（`~/.ladybox/claude-providers.json`，`0600`），通过单端口受控桥接转发至隔离环境，并与官方订阅物理隔离。详见[设置参考](settings.md#模型供应商)。
3. **配置代理与官方 Claude 订阅**：需要登录官方 Claude 账号、访问 `claude.ai` 或经代理上网时，前往「设置 → 网络与代理」导入 Clash / Mihomo YAML 订阅、本地 YAML 或手动 HTTP / SOCKS5 / SSH 节点，选择最终出口（或配置链式代理）并点击「应用代理」，等待三路网络与隔离检查全部通过。详见[网络与代理](network.md)与[多账号与额度](accounts.md)。
4. **添加本机项目目录**：在左侧栏点击「添加项目」授权用户指定的宿主机文件夹。macOS 原生支持 16 槽位 VirtioFS 零重启热插拔与父目录复用，添加前自动执行 Git 隐私扫描并对 `.git/hooks` 与 `.git/config` 施加只读遮罩。详见[项目、终端与文件](workbench.md)。

## 故障排查、恢复与交付清单

定位问题时优先执行只读命令，收集真实状态与脱敏诊断包，切勿为了绕过报错而删除 `~/.ladybox`、关闭网络隔离或放宽系统安全检查：

```sh
cage doctor
cage info
cage status
cage diagnostics --json /absolute/path/ladybox-diagnostics.zip
```

常见排查方向：

- **`doctor` 报告缺少基础模板或虚拟化前提**：按提示检查 Apple Silicon macOS 14+、Windows 虚拟机监控程序平台（WHPX）或 Linux `/dev/kvm` 与 QEMU 依赖，再启动桌面工作台或运行 `cage setup`。详见[故障排查](troubleshooting.md)。
- **`check` 报告尚未选择代理节点或代理传输失败**：确认已在桌面端「设置 → 网络与代理」导入并应用可用节点，保持失败阻断，绝不改为宿主机直连。
- **升级或迁移存储位置**：升级前先保存工作并执行 `cage stop` 停止环境；环境存储迁移、算力调整与快照回滚请在桌面端「设置 → 资源与存储」操作，详见[维护、资源与数据](maintenance.md)。

完成后请用简洁语言向用户汇报：实际安装的版本与 CLI 路径、使用的配置路径（`~/.ladybox/config.json` 或 `LADYBOX_CONFIG`）、`doctor` / `info` / `status` 检查结果、隔离环境是否已启动，以及仍需用户在桌面工作台中亲自完成的模型供应商配置、代理节点选择、官方 Claude 登录或项目目录授权。
