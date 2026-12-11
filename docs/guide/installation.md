---
title: 安装与首次启动
description: 在 Apple Silicon Mac 上安装 LadyBox，确认存储目录后直接一键启动 Debian 13 ARM64 隔离环境，并按需接入模型供应商或配置代理。
group: 开始使用
order: 1
keywords: 下载 安装 隔离环境 macOS Debian Apple Silicon Virtualization 镜像 继续安装 模型供应商 Magpie code-server 热插拔
---
## 选择安装包

从[官网下载区](https://ladybox.chendahuang.com/#download)或 [GitHub Releases](https://github.com/realchendahuang/LadyBox/releases) 下载 Apple Silicon macOS 安装包（`LadyBox-<版本>-macos-arm64.dmg`）与 `SHA256SUMS` 校验清单。源码压缩包用于开发构建，不可直接作为安装包运行。

| 平台 | 要求与安装方式 |
| --- | --- |
| macOS（Apple Silicon） | Apple Silicon（`arm64`）、macOS 14+。先用 `SHA256SUMS` 校验下载文件完整性，再打开 `.dmg` 将 **LadyBox** 拖入「应用程序」并从 `/Applications/LadyBox.app` 启动（源码本机安装位于 `~/Applications/LadyBox.app`）。当前开源直发版本采用 Ad-hoc 本地签名、未附带 Apple Developer ID 公证，首次打开如遇 macOS 安全拦截，在确认 `SHA256SUMS` 校验通过后前往「系统设置 → 隐私与安全性」点击「仍要打开」（或运行 `xattr -dr com.apple.quarantine /Applications/LadyBox.app`）即可。不支持 Intel Mac、Windows 或 Linux 桌面宿主。 |

LadyBox 基于 Apple `Virtualization.framework` 运行精简 **Debian 13（`trixie`）ARM64** 隔离环境（优先自动拉取已发布的 SHA-512 预烘焙镜像，未发布时自动回退经 SHA-512 校验的官方 Debian 13 云镜像），详见 [Debian 13 隔离环境](guest-systems.md)。

## 初始化存储位置

首次打开 LadyBox 时，默认存储位置为 `~/.ladybox/state`；如果希望将镜像下载缓存与虚拟磁盘放在其他本地或外接 APFS 卷，可在启动环境前点击「选择存储位置」（或进入「设置 → 资源与存储」）修改为专用空文件夹并保存。

系统镜像、镜像下载缓存与持久化虚拟磁盘统一存放在所选存储目录中；配置与本地凭据保存在用户主目录的 `~/.ladybox/`。更新、重装与卸载应用均保留这些数据，请勿手动删除。

请选择支持私有文件权限、稀疏文件与写时复制的已启用所有权 APFS 卷（外接盘需在 Finder「显示简介」中取消勾选「忽略此宗卷的所有权」）。不要选择磁盘根目录、网络盘、已有项目目录或程序安装目录。已有环境如需换盘，请按[迁移环境到另一块磁盘](maintenance.md#迁移环境到另一块磁盘)操作。

## 一键启动隔离环境与按需配置代理

LadyBox 不强制要求先配置代理才能启动环境。安装后可直接启动本地离线隔离环境体验双栏工作区、热插拔添加项目、运行终端，甚至直接接入宿主机 **Magpie** 等本机模型网关；在登录官方 Claude 账号或需要经代理访问外网前再配置代理节点：

1. 确认存储目录后，直接在主屏或顶栏点击「启动隔离环境」。
2. 查看 Debian 13 镜像拉取（已发布预烘焙镜像时优先拉取，否则自动回退官方 Debian 13 ARM64 云镜像）、SHA-512 校验与环境启动进度。点击「操作详情」可查看详细日志；若中途中断，修复网络或空间后点击「继续安装」即可续传。
3. 隔离环境就绪后即可进入工作台。若尚未配置代理，环境默认以**离线模式**运行（外网保持关闭、绝不回退宿主机直连），可先添加本机项目、使用无外框双栏工作区与终端，在内置隔离浏览器预览本地 `localhost` 服务，或在「设置 → 模型供应商」启用本机 Magpie 网关免代理使用 Claude Code。
4. 需要登录官方 Claude 账号、访问 `claude.ai` 或经代理调用云端服务时，按应用内提示前往「设置 → 网络与代理」导入 Clash / Mihomo YAML 订阅、本地配置或手动 HTTP / SOCKS5 / SSH 节点，选中最终出口并点击「应用代理」（首次在运行中的离线环境启用代理会提示平滑重启以应用网络隔离配置）。详见[网络与代理](network.md)。
5. 代理就绪并通过 11 项关键网络与隔离检查后，顶栏显示「已联网」。以后打开 LadyBox 会直接复用原环境与个人数据磁盘。

如果你已有可用代理，也可以在启动前先进入「设置 → 网络与代理」导入并应用节点，再点击「启动隔离环境」。LadyBox 使用内置独立代理核心，不会自动继承本机其他代理客户端的选择。

安装、启动与项目共享均不修改宿主机全局 Git 配置，也不要求启用主机 Git 裸仓库保护。

## 第一次启动需要等待什么

首次创建环境会自动优先拉取发布清单中经 SHA-512 校验的预烘焙 Debian 13 ARM64 镜像（已预装 Chromium、`code-server` 及官方 `anthropic.claude-code` 扩展、多语种字体、Node.js 24、Python 3、Docker CE、Git、`gh`、`mise`、`tmux` 与 Claude Code，可显著缩短首次等待时间）；若当前版本的 `prebaked-debian-13.json` 尚未随附预烘焙条目，则无缝回退至经 SHA-512 校验的官方 Debian 13 ARM64 云镜像并在首次启动时自动准备上述工具链（初始虚拟磁盘容量上限为 24 GB，详见[下载量与磁盘空间](guest-systems.md#下载量与磁盘空间)）。

首次基础镜像拉取与环境准备遵循宿主机网络与主机代理配置（未配置 LadyBox 代理也可完成）；正式隔离环境启动后，环境内工具更新（Claude Code、Chromium、`code-server` 与扩展等）严格仅经 LadyBox 已应用的托管代理出站（离线或未配置代理时自动禁用、永不回退宿主机直连），详见[区分三种更新](maintenance.md#区分三种更新)与[系统镜像的下载网络](network.md#系统镜像的下载网络)。

固定摘要的镜像与工具包在剩余体积达到 8 MB 时支持最多 4 连接分段下载，收齐后统一校验完整摘要。下载中断时保留已有进度，点击「继续安装」即可续传；若校验失败或服务器不支持断点续传，会自动重新下载。切勿通过清空 `~/.ladybox` 来处理下载中断。

## 完成第一项工作

点击左侧「项目」旁的加号添加本机目录（支持 16 槽位原生 VirtioFS 零重启热插拔与父目录复用），确认前置 Git 隐私体检无误后即可在默认的无外框 `code-server` + 官方 `anthropic.claude-code` 双栏工作区（按 `⌘⇧E` 可一键切换完整 IDE）或经典终端中开展工作。准备使用 Claude Code 时可任选以下方式，无需强制同时备齐官方订阅与外网代理：

- **使用自定义模型供应商**：前往「设置 → 模型供应商」，启用 **Magpie 本机路由**免外网代理直连本机网关，或配置 DeepSeek、智谱 GLM、MiniMax、Kimi、OpenRouter 等 10 项预设接口；真实密钥仅保存于宿主机并通过单端口安全桥接转发，与官方订阅账号物理隔离。详见[模型供应商](settings.md#模型供应商)。
- **使用官方 Claude 订阅**：按提示在「设置 → 网络与代理」应用代理节点并通过联网检查，再在双栏工作区或新建 Claude 终端中完成官方授权。

建议先让 Claude 读取文件或做一个小改动，在宿主机核对同步结果后再开展正式开发。操作细节见[项目、终端与文件](workbench.md)。
