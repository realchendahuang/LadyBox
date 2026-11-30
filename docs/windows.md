# Windows 安装、更新与发布

LadyBox 的 Windows 版本面向 Windows 10 22H2（内部版本 19045）和 Windows 11 的 x64 电脑。安装后从开始菜单打开 LadyBox，无需先配置代理即可直接一键启动统一精简的 Debian 13 隔离工作台（默认离线可用，含无外框 `code-server` + 官方 `anthropic.claude-code` 双栏工作区、独立 Chromium、持久终端、安全评分与环境快照）；你既可在「设置 → 模型供应商」免代理直连本机网关或配置云端 API 预设，也可按需配置代理节点登录官方 Claude 订阅。

## 安装前准备

Windows 端统一通过 QEMU + Windows Hypervisor Platform（WHPX）运行 Debian 13 隔离环境，日常运行全程使用普通用户权限。

| 项目 | 要求 |
|---|---|
| 系统 | x64 Windows 10 22H2 或 Windows 11；暂不支持 Windows ARM64 与 32 位系统 |
| 虚拟化 | BIOS / UEFI 已启用处理器虚拟化，Windows 已启用「Windows 虚拟机监控程序平台」 |
| 存储 | 使用本地 NTFS 磁盘，预留安装包、Debian 13 镜像、虚拟磁盘和更新备份空间；初始虚拟磁盘上限为 24 GB |
| 代理（官方登录 / 代理联网前准备） | 启动本地离线隔离环境或通过「设置 → 模型供应商」接入本机网关（如 Magpie）无需先配代理；登录官方 Claude 账号、访问 `claude.ai` 或经代理调用云端模型前需自备 Clash / Mihomo YAML 来源或 HTTP / SOCKS5 / SSH 节点（LadyBox 不提供代理服务） |

在「启用或关闭 Windows 功能」中勾选「Windows 虚拟机监控程序平台」，按系统要求重启。也可在管理员终端执行：

```powershell
DISM /Online /Enable-Feature /FeatureName:HypervisorPlatform /All
```

启用该系统功能需要一次管理员授权；LadyBox 日常运行与应用安装只需普通用户权限。企业电脑若禁止虚拟化，需由设备管理员启用。LadyBox 使用独立的 QEMU 虚拟机运行 Debian 13，不依赖 WSL 或 Docker。

## 安装并开始工作

1. 在[项目主页](https://realchendahuang.github.io/#download)点击「下载应用」并选择 Windows，核对对应发行条目的 `SHA256SUMS`。签名安装包名为 `LadyBox-<版本>-windows-amd64-setup.exe`；标明未签名的开发预览包名为 `LadyBox-<版本>-windows-amd64-setup-unsigned.exe`。未签名包可能触发未知发布者提示，需手动安装和更新。
2. 运行安装程序，选择安装位置。首次安装时，若存在本地固定 D 盘则默认选择 `D:\LadyBox`，否则使用当前用户的 `%LOCALAPPDATA%\Programs\LadyBox`。已有安装升级会沿用注册表记录的原目录，也可手动选择其他位置。安装器随附 .NET 桌面运行组件、WebView2 安装程序、QEMU、OpenSSH 客户端和 Mihomo 代理核心，无需另装 Go、Node.js 或 Clash。
3. 在「快捷方式」页勾选「添加桌面快捷方式」和「添加到开始菜单」。首次安装默认勾选两项，覆盖安装沿用上次选择；卸载会清理 LadyBox 创建的快捷方式。
4. 从桌面或开始菜单启动 **LadyBox**。如果 C 盘空间有限，可先点击「选择存储位置」指定其他磁盘的专用空文件夹，然后直接点击「启动隔离环境」进入本地离线工作区；此后可前往「设置 → 模型供应商」启用 Magpie 本机路由（免外网代理）或云端模型预设，或在登录官方 Claude 账号、需要联网前前往「设置 → 网络与代理」导入并应用代理节点。已有环境也可在「设置 → 资源与存储」迁移。详见[选盘与迁移步骤](getting-started.md#选择环境存储位置)和 [Debian 13 隔离环境](guide/guest-systems.md)。

安装器不设置系统代理，不安装 SSH 服务，不把随附工具加入系统 PATH。WebView2 是 Microsoft 提供的系统浏览器运行时，由 Microsoft 安装程序维护。

安装器逐文件解压到目标安装盘的暂存目录，成功后替换应用，避免在系统临时目录生成整包副本。

「添加项目」接受 Windows 文件夹：位于宿主机用户主目录下的路径（例如 `C:\Users\<用户名>\Projects\demo`）会自动脱敏宿主机用户名，在隔离环境内映射为 `/home/<工作账户>/Projects/demo-<短哈希>`；用户主目录外的路径（例如 `D:\Work\demo`）则直接映射为 `/d/Work/demo`。项目文件仍保存在原主机目录中，编辑和删除会直接同步到原文件；添加前会自动执行 Git 隐私体检，并默认对 `.git/hooks` 与 `.git/config` 挂载只读遮罩。

Windows 快捷键以 `Ctrl` 为主：`Ctrl+Shift+E` 切换完整 IDE / 纯净对话、`Ctrl+N` 新建对话、`Ctrl+B` 切换侧栏、`Ctrl+O` 添加项目、`Ctrl+,` 开关设置、`Ctrl+Shift+Enter` 新建终端（Claude 模式与经典模式均可弹出）、`Ctrl+T` 新建网页、`Ctrl+L` 定位地址栏、`Ctrl+R` 刷新隔离浏览器、`Ctrl+W` 关闭标签。终端使用 `Ctrl+Shift+C / V` 复制粘贴，`Ctrl+C` 中断命令。

关闭工作台窗口会保留隔离环境与后台任务，可从系统托盘图标重新打开；如需彻底退出，请在托盘菜单选择「退出 LadyBox」，按提示选择保留任务或停止环境后退出。

浏览器上传通过系统文件选择窗口选取文件；下载完成后弹出 Windows「另存为」窗口，取消时保留默认下载暂存目录中的文件。操作与限制见[浏览器上传与下载](getting-started.md#浏览器上传与下载)。

## 更新与卸载

已签名版本支持应用内更新：从公开 GitHub Releases 选择 Windows x64 安装器，校验 SHA-256、版本、产品名称与可信 Authenticode 签名。下载与校验通过并经你确认后，更新器先备份应用、停止环境与后台服务并执行静默安装；启动验证失败时尝试恢复旧程序并保留失败原因与备份。未签名开发包不支持自动安装更新。

手动更新前请先保存文件、停止环境并退出 LadyBox，再运行新版安装器（旧后台仍在运行时安装器会拒绝覆盖）。环境组件与工具在「设置 → 维护与诊断」中更新，替换应用会保留原环境与数据。

卸载前停止环境并退出，在 Windows「设置 → 应用」中卸载 **LadyBox**。卸载保留用户数据：默认配置根目录为 `%USERPROFILE%\.ladybox`，另选的环境存储目录与下载暂存（`%USERPROFILE%\.ladybox-downloads\Downloads`）以及已授权项目目录均保持原位。WebView2 可能供其他软件共用，不随 LadyBox 自动卸载。

## 常见启动问题

Windows Hypervisor Platform 已启用时，QEMU 仍可能因嵌套虚拟化初始化返回错误码 `80370302`。默认 WHPX 参数已启用 `kernel-irqchip=off` 并保留 WHPX CPU 加速；启动失败时「操作详情」会展示脱敏后的启动摘要，完整脱敏诊断包可从「设置 → 维护与诊断」导出。

LadyBox 支持含中文的安装目录，并自动校验 CPU 指令集支持（Claude Code 要求隔离环境支持 SSE4.2）。

- **提示虚拟化不可用**：检查 BIOS / UEFI 虚拟化开关及「Windows 虚拟机监控程序平台」，重启后再试；嵌套虚拟机还需外层宿主开启嵌套虚拟化。
- **提示缺少 WebView2**：重新运行完整安装程序，勿从第三方站点下载零散 DLL。
- **工作台能打开，环境不能联网**：未配置代理时隔离环境以离线模式运行，外网默认关闭且绝不回退宿主机直连；请进入「设置 → 网络与代理」确认已应用节点并查看网络检查结果（首次在运行中启用代理需按提示重启环境）。宿主机浏览器能联网不代表隔离环境已配置代理。
- **提示权限或路径不可用**：使用当前用户有读写权限的本地 NTFS 目录，不要将安装目录、私有配置目录或磁盘根目录作为共享项目。更新器拒绝含符号链接或目录联接的安装路径。

反馈问题时请附 LadyBox 版本、Windows 版本与内部版本号、CPU 架构、失败步骤与错误原文，切勿附带代理密码、订阅链接、会话地址或未脱敏配置文件。

## Windows 源码构建

在 Windows x64 上从仓库根目录运行以下步骤（需要 PowerShell 7，可通过 `pwsh` 启动）。

| 工具 | 版本与用途 |
| --- | --- |
| [PowerShell 7](https://learn.microsoft.com/powershell/scripting/install/install-powershell-on-windows) | 用 `pwsh --version` 检查（系统自带 `powershell.exe` 为 5.1）。 |
| [Git](https://git-scm.com/install/windows)、[Node.js](https://nodejs.org/en/download) | Git 用于拉取源码，CI 使用 Node.js 24 与随附 npm 构建前端工作台。 |
| [Go](https://go.dev/dl/) | 核对根目录 [go.mod](../go.mod) 的 Go 版本要求；设置 `GOTOOLCHAIN=auto` 可按需联网获取工具链。 |
| [.NET SDK](https://dotnet.microsoft.com/download/dotnet/10.0) | 在仓库根目录运行 `dotnet --version`，核对 [global.json](../global.json) 锁定版本，以及 [dependencies.json](../packaging/windows/dependencies.json) 中的 .NET 运行时版本。 |
| [uv](https://docs.astral.sh/uv/getting-started/installation/)、[7-Zip](https://www.7-zip.org/) | `uv` 用于工作台构建辅助脚本，`7z` / `7zz` 用于解包 Windows 依赖。 |
| [WebView2 Evergreen 运行时](https://developer.microsoft.com/microsoft-edge/webview2/) | 构建完成后的本地工作台自检需要此运行时。 |
| [MSYS2](https://www.msys2.org/)、NSIS | MSYS2 UCRT64 用于编译 QEMU；生成 `.exe` 安装包还需要 NSIS。 |

将 MSYS2 安装到简短、纯 ASCII 且无空格路径（例如 `C:\msys64`），在 **MSYS2 UCRT64** 执行 `pacman -Syu` 更新后安装构建依赖（与 [Windows CI 工具配置](../.github/actions/windows-toolchain/action.yml) 一致）：

```bash
pacman -S --needed make patch diffutils git findutils curl \
  mingw-w64-ucrt-x86_64-{gcc,glib2,pixman,libslirp,dtc,ninja,python,pkgconf}
```

回到普通用户的 PowerShell 7，在仓库根目录执行构建：

```powershell
$env:CAGE_MSYS2_ROOT = 'C:\msys64'
.\scripts\build-windows.ps1
```

首次构建会下载并校验 QEMU 源码后编译 `qemu-system-x86_64.exe` 与 `qemu-img.exe`，应用输出到 `_output/windows-amd64/app`。若需打包未签名安装器：

```powershell
$tools = Join-Path (Get-Location).Path '_output/windows-tools'
.\scripts\install-nsis.ps1 -Destination $tools
$env:Path = "$(Join-Path $tools 'nsis-3.13');$env:Path"
.\scripts\package-windows.ps1 -SkipBuild
```

安装包及 `SHA256SUMS` 输出到 `_output/releases/<版本>/windows`。

## 静默安装选项

静默安装支持传入 `/DESKTOPSHORTCUT=0|1` 和 `/STARTMENUSHORTCUT=0|1`，参数需放在末尾 `/D=` 安装目录之前。未传参的静默更新会沿用已保存的快捷方式选择。
