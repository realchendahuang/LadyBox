---
title: Debian 13 隔离环境
description: 了解 LadyBox 在 Apple Silicon macOS 上基于 Apple Virtualization.framework 运行的 Debian 13 ARM64 隔离环境、预烘焙镜像与官方云镜像回退机制、磁盘布局与设备身份配置。
group: 开始使用
order: 1.5
keywords: 隔离环境 Debian 13 trixie arm64 预烘焙 镜像 磁盘 userdata 设备配置 快照 WebGL Canvas Virtualization
---
## 原生预烘焙 Debian 13 ARM64 架构

LadyBox 专精于 **Apple Silicon Mac（macOS 14+，`arm64`）**，通过 Apple 原生 `Virtualization.framework` 运行精简高效的 **Debian 13（`trixie`）ARM64** 独立虚拟机：

| 宿主机平台 | 隔离环境架构 | 底层虚拟化方式 | 预装核心能力 |
| --- | --- | --- | --- |
| Apple Silicon Mac（macOS 14+） | Debian 13 `arm64` | Apple `Virtualization.framework` + `AF_VSOCK` + 原生 `virtiofs` | `code-server`（含官方 `anthropic.claude-code` 扩展）、Node.js 24、Python 3、Docker CE、Git、`gh`、`mise`、`tmux`、Claude Code（以及备选 Chromium / KasmVNC 组件） |

不支持 Intel Mac、Windows 或 Linux 桌面宿主。所有隔离安全特性（强制代理隔离、多账号命名空间隔离、APFS 写时复制环境快照、Git 只读遮罩与防泄露自检）均围绕 Apple Silicon + 单一 Debian 13 ARM64 架构深度打磨。

## 镜像与持久化数据分离

隔离环境将系统镜像与个人数据分离管理：

- **预烘焙黄金镜像与官方云镜像自动回退**：公开 CI 流水线可基于官方 Debian 13 ARM64 镜像构建预烘焙黄金镜像并附带固定 SHA-512 摘要，不携带任何预设账号、SSH 密钥或固定机器标识；当版本内置清单（`internal/vm/prebaked-debian-13.json`）包含已发布的预烘焙条目时，首次启动自动优先拉取校验；若清单暂为空（尚未随版发布预烘焙镜像），则无缝回退至经 SHA-512 校验的官方 Debian 13 ARM64 云镜像（含镜像源回退）并在首次启动自动完成工具链准备，后续启动均直接复用本地持久化磁盘。
- **独立持久化个人数据磁盘**：按实例独立分配，保存浏览器资料、多账号目录、环境变量配置与开发依赖缓存；更新应用或刷新系统组件时保留个人数据不被清空。
- **按需共享的项目目录（原生零重启热插拔）**：基于 Apple `Virtualization.framework` 预置 16 个原生 `virtiofs` 热插拔槽位，运行中添加项目无需重启环境，并支持对已挂载父目录下的子项目通过客机 `mount --bind` 自动复用共享而不额外占槽；移除热插拔或父目录复用项目时在客机内即时卸载并立刻释放宿主机授权。位于宿主机用户主目录下的项目路径在隔离环境内自动脱敏为 `/home/<工作账户>/Projects/<项目名>-<短哈希>`，文件读写双向即时同步，并默认对 `.git/hooks` 与 `.git/config` 挂载只读遮罩。
- **自定义模型供应商独立配置目录**：在「设置 → 模型供应商」启用自定义接口时，真实 API Key 仅保存于宿主机并通过 `AF_VSOCK` 受控单端口桥接（客机 `127.0.0.1:18970`）转发；隔离环境内为每个供应商分配独立配置目录（`~/.local/share/workbench/claude-providers/<id>/config`），与官方订阅账号物理隔离。

## 下载量与磁盘空间

Debian 13 官方基础云镜像约 320–325 MB；`v0.1.9` 随附的完整预烘焙分片镜像（`guest-image-v0.1.9`，2 个分片）总下载体积约 **3.0 GiB**（支持断点续传、实时字节/速率进度显示与整包 SHA-512 校验）。初始虚拟磁盘容量上限为 24 GB，空间按实际写入按需增长。创建环境前，请为镜像缓存、解压转换临时文件、虚拟磁盘、开发依赖以及环境快照预留充足本地磁盘空间。

应用安装目录、配置根目录（`~/.ladybox/`）与环境存储目录彼此独立；如需将环境存储移至其他本地磁盘，可在「设置 → 资源与存储」完成迁移与校验，详见[迁移环境到另一块磁盘](maintenance.md#迁移环境到另一块磁盘)。

## 自动生成的隔离设备身份

首次初始化隔离环境时，LadyBox 会自动生成一组随机的隔离设备身份并持久化保存到 `guest-profile.json`，无需手动展开配置，重启、重连与组件更新后均保持稳定：

- **主机名与网络标识**：从内置真实 PC / 主板型号简称库与常见样式中随机生成主机名，配合独立的 UUID、`/etc/machine-id` 与本地单播 MAC 地址，不携带 `ladybox-` / `cage-` / `lima-` 固定前缀。
- **隔离账户边界**：工作账户与浏览器账户自动分配两个独立随机 Linux 账户与独立主目录，降低浏览器进程接触开发目录的风险。
- **虚拟显示与音频描述**：自动从常见桌面分辨率与窗口尺寸中随机选取屏幕分辨率特征（回退至客机 VNC 模式时可在「设置 → 通用」或安全检查面板按需开启「锁定标准 1920×1080 分辨率」，默认 Electron 原生内嵌浏览器不显示该项），虚拟音频输出名称从内置真实 USB 音频型号库抽取（仅作虚拟输出描述，不伪造物理硬件）。
- **图形后端与浏览器渲染**：内置 Chromium 保留实际安装版本的原生 UA 与 Client Hints，默认开启原生 WebGL 与 Canvas 能力以减少触发第三方风控误判。

完整字段规范与细节见仓库文档 [隔离环境的设备身份与配置](https://github.com/realchendahuang/LadyBox/blob/main/docs/guest-profile.md) 与 [机器身份](https://github.com/realchendahuang/LadyBox/blob/main/docs/guest-identity.md)。

## 环境快照与平滑时钟

- **秒级环境快照**：在「设置 → 资源与存储」中可基于 APFS `clonefile` 写时复制创建环境快照并在异常时一键回滚（迁移存储后新快照自动落盘至同卷的 `<存储目录>/snapshots` 以保持写时复制；非 APFS 卷需先停止环境再创建；删除快照不可撤销），且不影响宿主机上的共享项目源码。
- **平滑时钟同步**：隔离环境内置时钟守护服务，系统休眠恢复或出现偏差时通过平滑校准替代硬跳秒，减少 TLS 证书与会话校验异常。

## 安全评分与浏览器自检

环境启动后，点击顶栏的「安全评分」可打开安全检查面板，查看「基础自动保障」与「进阶按需强化」两层实测项，并可随时运行「检测浏览器」实时核验 UA、Client Hints、显示分辨率、Canvas / WebGL 渲染、主机名与虚拟音频状态。

安全评分采用**动态满分制**，仅依据当前运行模式与宿主机平台汇总适用的实测项：在离线隔离模式或接入 Magpie 等本机模型供应商且未登录官方订阅账号时，会自动排除不适用的外网代理出口纯净度、官方多账号出口协同等分项，不因离线而误扣分；在 Apple Silicon Mac（Apple Virtualization）下亦会如实排除底层虚拟化不开放自定义硬件标识的分项并动态调整当前满分。未观测到的指标不会标为通过，也不承诺账户免受第三方平台限制。
