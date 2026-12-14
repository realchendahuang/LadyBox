# 让外部 Agent 协助使用与排查 LadyBox

请先阅读[完整 Agent 使用指南](docs/guide/agent.md)，其中涵盖 Apple Silicon macOS（`darwin/arm64`，macOS 14+）本机 CLI 定位、公开安装包下载与 SHA-256 校验、安装步骤、真实可用 CLI 命令、桌面工作台配置、诊断与故障恢复。

首先定位本机 macOS CLI 可执行文件（正式安装包位于 `/Applications/LadyBox.app/Contents/Resources/cage`，本地源码构建安装位于 `~/Applications/LadyBox.app/Contents/Resources/cage`），再通过 `<CLI> version`、`<CLI> help`、`<CLI> doctor`、`<CLI> info` 与 `<CLI> status`（`list` 的别名）检查实际安装与运行状态。如需切换至独立配置目录，可设置环境变量 `LADYBOX_CONFIG`；未设置时默认读取 `~/.ladybox/config.json`。

当前真实可用的生命周期与排障子命令包括：`init`、`setup`、`up`、`stop`（支持 `--keep-proxy`）、`status` / `list`、`name`、`info`、`doctor`、`shell`、`run`、`claude`、`login`、`check`、`proxy-start`、`proxy-stop`、`update-tools`、`desktop`、`serve`，以及 `diagnostics --json /absolute/path/ladybox-diagnostics.zip`。模型供应商、代理订阅导入与节点选择、多账号管理、隔离浏览器设置、热插拔项目目录、环境快照与安全检查均在原生 LadyBox macOS 桌面工作台（`<CLI> desktop`）中配置，并与 CLI 共用同一份 `~/.ladybox/config.json`。

官网机器可读入口：[agent.md](https://ladybox.chendahuang.com/agent.md)、[llms.txt](https://ladybox.chendahuang.com/llms.txt)、[下载校验助手](https://ladybox.chendahuang.com/agent-bootstrap.mjs)。

`AGENTS.md` 为仓库贡献者内部开发规范；面向产品用户及其外部 Agent 的使用流程请遵循上述指南。

## 命名与底层架构边界

- **产品名与内部符号分层**：面向用户的应用界面与文档统一使用 **LadyBox**；内部后台 CLI 与原生桥接符号保留 `cage`；Go Module 路径保留上游 `github.com/sylvinus/agent-vm`。
- **原生 Apple Silicon 虚拟化引擎**：LadyBox 专精支持 Apple Silicon macOS（`darwin/arm64`，macOS 14+），基于 Apple `Virtualization.framework`（`internal/vzengine`）、`AF_VSOCK`（`cmd/ws-sessiond`）、原生 `virtiofs` 热插拔与定制版 `third_party/gvisor-tap-vsock` 运行内置 Debian 13 ARM64 隔离环境。既有用户状态目录（`~/.ladybox/state/lima/<name>/`）与 `lima.yaml` → `vz.json` 自动迁移逻辑继续保留，确保旧版本平滑升级。
