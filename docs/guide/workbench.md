---
title: 项目、终端与文件
description: 在同一原生窗口中使用无外框 code-server 双栏工作区、零重启 VirtioFS 热插拔、持久终端、隔离浏览器预览与文件传递，并掌握关闭和退出行为。
group: 日常工作
order: 3
keywords: 项目 IDE code-server anthropic.claude-code Claude Code VirtioFS 热插拔 Git 隐私扫描 GitHub gh 提交 推送 文件 复制 粘贴 快捷键 分屏 标签 localhost tmux ws-term
---
## 工作区模式与添加项目

LadyBox 在本地精简 Debian 13 隔离环境中运行 `code-server`、持久 `tmux` 终端与开发工具链，并与内置隔离浏览器整合在同一原生窗口中。在「设置 → 通用」可在两种工作区形态间切换：

- **Claude 纯净（默认）**：基于无外框 `code-server` 与官方 `anthropic.claude-code` 扩展构建的双栏工作区（左侧管理项目、会话及账号 / 模型供应商切换，右侧呈现纯净对话面板）。按 `⌘⇧E`（Windows / Linux 为 `Ctrl+Shift+E`）即可一键切换完整 VS Code IDE（展开文件树、代码编辑器、内置终端与 Git Diff）并返回纯净视图；右侧可随时滑出隔离浏览器抽屉完成授权或本地预览，并在「设置 → 通用 → 项目保活」设置多项目后台热驻留上限（1–3 个）。
- **经典终端（备选模式）**：传统多标签 `tmux` 终端 + 分栏隔离浏览器布局，适合习惯命令行或多路并行任务的工作流。

点击左侧「项目」旁的加号，点击「添加本机项目…」创建或选择本机目录（支持为一个项目同时绑定前端、后端等多个目录）。在 **macOS（Apple Virtualization）** 下，隔离环境启动时预置 **16 个原生 VirtioFS 热插拔槽位**，运行中添加新项目可**零重启**即时挂载；若其父目录已挂载到隔离环境，子目录项目会自动通过客机 `mount --bind` 复用父目录的 VirtioFS 共享，不额外消耗热插拔槽位。

添加项目前，工作台会自动扫描目录内潜在的宿主机邮箱、凭据与 `.env` 泄露风险，支持在隔离环境内覆写虚拟 `GIT_AUTHOR` 身份；位于宿主机用户主目录下的项目路径会在隔离环境内自动脱敏为 `/home/<工作账户>/Projects/<项目名>-<短哈希>`，挂载后默认对 `.git/hooks` 与 `.git/config` 施加只读遮罩，降低宿主机仓库被意外篡改的风险。

第一个文件夹为默认工作目录，新建工作区与 Claude 会话从该目录启动，并可读写项目内其余绑定文件夹。文件修改与删除直接同步到宿主机原文件，请配合版本控制或备份使用。

在项目设置弹窗中可重命名项目、增删绑定目录或「从 LadyBox 移除此项目」。对于通过 macOS 原生 VirtioFS 热插拔或父目录复用挂载的项目，移除时会在隔离环境内**即时卸载并立刻释放宿主机热插拔槽位与授权**，无需重启环境且不断网（仅静态启动挂载或非热插拔回退路径在移除后标记为待释放，于下次重启环境时彻底解除）；宿主机原文件与历史会话均完整保留。同一份 LadyBox 配置下的所有项目共用一个 Debian 13 隔离环境、工具链与文件系统。

<figure class="guide-shot">
  <a href="../../www/public/docs/screenshots/first-start.jpg" target="_blank" rel="noopener"><img src="../../www/public/docs/screenshots/first-start.jpg" alt="工作台侧栏、默认项目与终端入口（环境未启动）" width="2560" height="1764" loading="lazy" decoding="async" /></a>
  <figcaption>工作台侧栏、默认项目与终端入口（环境未启动）。截图版本：0.1.6-alpha-preview（开发构建） · macOS 原生应用 · 2026-11-07。<a href="../../www/public/docs/screenshots/first-start.jpg" target="_blank" rel="noopener">查看原图（2560 × 1764） ↗</a></figcaption>
</figure>

## Git 提交与 GitHub 登录

在隔离环境内可直接查看差异、暂存与提交代码。首次提交前，可在普通终端核对提交者姓名与邮箱（也可在添加项目时配置隔离环境 Git 提交身份，推荐使用 GitHub 隐私邮箱）：

```sh
git config --global --get user.name
git config --global --get user.email
git config --global user.name "你的提交者姓名"
git config --global user.email "你的提交者邮箱"
```

如需推送私有仓库或管理 PR / Issue，可使用隔离环境预装的 GitHub CLI（`gh`）完成授权（不会读取宿主机 SSH 私钥或浏览器登录）：

```sh
gh auth login --hostname github.com --git-protocol https --web
gh auth setup-git --hostname github.com
gh auth status --hostname github.com
```

按终端提示在内置隔离浏览器完成授权即可。若项目远端仍为 `git@github.com:…`，可按需切换为 HTTPS 地址后推送：

```sh
git remote -v
git remote set-url origin https://github.com/仓库所有者/仓库名.git
git push
```

## 新建 Claude 终端与本地预览

1. 隔离环境在离线模式下即可添加项目、使用普通终端、预览本地开发服务，或通过「设置 → 模型供应商」启用 Magpie 等本机网关在双栏工作区直接对话。如需在经典终端中使用 Claude Code，点击项目右侧的终端图标（`>_`）选择「新建 Claude 终端」，LadyBox 会在默认文件夹启动 `claude`，并使其可访问项目内所有绑定目录。
2. 若使用「设置 → 模型供应商」中启用的自定义供应商，新建的双栏工作区与 Claude 终端会自动接入宿主机零密钥单端口安全桥接，无需官方登录；若使用官方 Claude 订阅，首次登录前请先在「设置 → 网络与代理」配置并应用代理节点，联网就绪后按提示完成官方登录，终端中输出的 OAuth 授权链接会自动识别并在内置隔离浏览器中打开。
3. 终端会话由隔离环境内的独立 `tmux`（`ws-term` socket）托管，重开窗口或重启控制面后仍存活的会话会自动重连。
4. 检测到终端输出 `localhost:<port>` 等开发服务地址时，工作台支持一键分栏在隔离浏览器中预览。

在「设置 → 通用 → 启动命令」可自定义新建 Claude 终端的默认参数（例如 `claude --continue`），仅影响后续新建的 Claude 终端。需要同时使用多个官方订阅时见[多账号与额度](accounts.md)，配置自定义模型接口见[模型供应商](settings.md#模型供应商)。

已归档的会话可在「设置 → 归档会话」中搜索、恢复或永久清理。

## 管理标签与分屏

鼠标移入终端行或键盘聚焦后，可置顶、重命名或删除终端。浏览器标签支持右键或 `Shift+F10` 打开菜单、拖动排序与搜索已打开页面；普通标签支持与终端分屏或双网页分屏，无痕标签支持与终端分屏。

macOS 使用 `⌘⇧E` 切换完整 IDE / 纯净对话、`⌘N` 新建对话、`⌘⇧↵` 新建终端（Claude 模式与经典模式均可弹出）、`⌘O` 添加项目、`⌘B` 切换侧栏、`⌘,` 开关设置、`⌘1–9` 切换标签、`⌘T` / `⌘W` 新建或关闭浏览器标签（经典模式与双栏浏览器抽屉均适用）、`⌘R` 刷新隔离浏览器当前网页（重载整个应用界面使用 `⌥⌘R`）；Windows / Linux 对应使用 `Ctrl`（例如 `Ctrl+Shift+E` 切换完整 IDE、`Ctrl+Shift+Enter` 新建终端、`Ctrl+R` 刷新隔离浏览器）。终端中的 `Ctrl+C` 始终用于中断命令。

## 上传、下载与附件

在内置隔离浏览器点击网页上传控件时，工作台会弹出「上传本机文件」，点击「选择本机文件」即可通过宿主机系统窗口选取文件（单次最多 100 个，单文件不超过 2 GB）。只传递所选文件，不额外开放整个文件夹共享。

也可以直接将本机图片、视频或文档拖入工作区，或复制后在终端 / 浏览器粘贴。终端会自动把附件存入隔离环境附件目录并插入带引号路径供 Claude Code 读取（不自动执行命令）。截图粘贴上限为 20 MB、4000 万像素，全程经本地受控通道传递，不经过外部存储服务。

网页下载在隔离环境内完成，完整文件先进入本机下载暂存目录（默认 `~/.ladybox-downloads/Downloads/`，同名自动重命名），随后弹出系统「另存为」窗口；取消保存时文件仍保留在暂存目录中。通过左侧「下载」入口，以及浏览器工具栏或 Claude 双栏浏览器抽屉顶栏的下载列表按钮，可随时查看进度、打开文件、定位文件夹或再次另存为。

## 输入法与剪贴板

先点击目标输入框再复制粘贴。macOS 终端使用 `⌘C / V`，Windows / Linux 终端使用 `Ctrl+Shift+C / V`；在桌面应用的 Claude 终端内同样支持 `Ctrl+V` 粘贴本机截图或文字。

LadyBox 桌面端支持宿主机与内置隔离浏览器双向共享文字、图片、文件与文件夹剪贴板；Claude Code 的 `/copy` 与选区复制也会同步至宿主机剪贴板。若全屏终端程序接管了鼠标，macOS 可按住 `Option` 拖选、Windows / Linux 按住 `Shift` 拖选后再复制。中文输入法候选词位置已通过原生输入法桥接精确对齐。

## 关闭与退出

| 操作 | 对任务的影响 |
| --- | --- |
| 关闭或隐藏窗口 | 隔离环境、`tmux` 终端、网页与下载继续运行；窗口不可见时自动暂停画面流与动效以零耗电待机，切回时自动恢复。 |
| 退出应用时选择保留环境 | 后台任务与 `tmux` 终端继续运行，下次打开应用自动重连并恢复会话。 |
| 停止环境 / 停止环境并退出 | 结束隔离环境内所有进程；项目源码、持久化虚拟磁盘与登录资料完整保留。 |
| 刷新工作台 / 重启控制服务 | 自动重连隔离环境内由 `tmux` 托管的存活终端。 |

磁盘中保存的文件、浏览器资料与 Claude 会话历史在重启隔离环境后均完整保留。
