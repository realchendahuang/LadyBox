# Linux 安装、使用与验收

LadyBox 的 Linux 桌面版面向 Debian 12、Ubuntu 22.04 / 24.04 的 x86_64 电脑，使用 GTK 3 与 WebKitGTK 呈现原生工作台。应用内置统一精简的预烘焙 Debian 13 隔离环境，所有本机项目共用该持久环境与 Linux 工具链，操作方式与 macOS、Windows 保持一致。详见 [Debian 13 隔离环境](guide/guest-systems.md)。

Ubuntu 22.04 的桌面包采用兼容该系统的构建基线，已在隔离环境中验证原生窗口、浏览器启动、重装与卸载数据保留；完整 KVM 实机环境、物理桌面输入法与官方 Claude 登录请结合对应发行说明核对验收范围。

## 安装前准备

Ubuntu 22.04 需要启用 `universe`、`jammy-updates` 与 `jammy-security`，并安装更新后的 WebKitGTK 4.1（至少 2.40）。系统初始镜像中的旧版 WebKit 无法运行当前工作台。

电脑需要图形桌面、可用的 KVM 硬件虚拟化与足够磁盘空间（默认初始虚拟磁盘上限为 24 GB）；如需登录 Claude 账号或访问外网，还需自备代理节点（未配置代理也可直接启动本地离线隔离环境）。云主机若无 `/dev/kvm` 或未开放嵌套虚拟化，无法启动本机隔离环境。

检查当前用户可读写 `/dev/kvm`：

```sh
test -r /dev/kvm && test -w /dev/kvm
```

设备不存在时，请检查 BIOS / UEFI 虚拟化开关和内核 KVM 模块。设备存在但权限不足时，由管理员将当前用户加入 `kvm` 组，退出桌面后重新登录：

```sh
sudo usermod -aG kvm "$USER"
```

LadyBox 日常全程以普通用户运行，请勿使用 `sudo cage-desktop` 启动工作台。

## 安装并开始工作

在[项目主页](https://realchendahuang.github.io/#download)点击「下载应用」并选择 Linux，从对应 Release 下载 `LadyBox-<版本>-linux-amd64.deb` 与 `SHA256SUMS`，核对 SHA-256 摘要后执行安装：

```sh
sudo apt install ./LadyBox-<版本>-linux-amd64.deb
```

安装包随附 LadyBox 后台、工作台界面与 Mihomo 代理核心，APT 会自动补齐 WebKitGTK 等图形依赖。运行本机隔离环境还需确保宿主机已安装 QEMU 与虚拟化组件：

```sh
sudo apt install qemu-system-x86 qemu-utils ovmf openssh-client iproute2 git
```

安装和启动 LadyBox 不要求修改主机全局 Git 配置，也不要求启用主机 Git 裸仓库保护。

从应用菜单打开 **LadyBox**（也可运行 `cage-desktop`）。对外命令行入口为 `/usr/bin/ladybox`（同时兼容保留 `/usr/bin/claude-cage`，避免与发行版自带的 Wayland 合成器 `cage` 冲突）。打开后可直接按[开始使用](getting-started.md#2-一键启动隔离环境)一键启动本地离线隔离环境并添加项目（位于用户主目录下的路径会自动脱敏，如 `/home/<工作账户>/Projects/demo-<短哈希>`）；既可前往「设置 → 模型供应商」启用 Magpie 本机路由（免外网代理）或云端模型预设，也可在登录官方 Claude 账号或联网前前往「设置 → 网络与代理」导入并应用节点。项目通过 `virtiofs` 按需挂载，修改与删除会实时同步到宿主机原文件；添加前自动执行 Git 隐私体检，并默认对 `.git/hooks` 与 `.git/config` 挂载只读遮罩。

Linux 使用 Ctrl 快捷键：`Ctrl+Shift+E` 切换完整 IDE / 纯净对话、`Ctrl+N` 新建对话、`Ctrl+B` 切换侧栏、`Ctrl+O` 添加项目、`Ctrl+,` 开关设置、`Ctrl+Shift+Enter` 新建终端（Claude 模式与经典模式均可弹出）、`Ctrl+T` 新建网页、`Ctrl+L` 定位地址栏、`Ctrl+R` 刷新隔离浏览器、`Ctrl+W` 关闭标签；终端使用 `Ctrl+Shift+C / V` 复制粘贴，`Ctrl+C` 中断命令。

关闭窗口会保留后台隔离环境与运行中的 `tmux` 会话，再次打开 LadyBox 可直接重连。需彻底结束后台任务时，请在应用内选择「停止环境并退出」。

浏览器上传使用系统文件选择窗口，下载通过 GTK「另存为」选择保存位置；左侧「下载」入口支持打开文件、打开所在文件夹与再次另存为。操作与限制见[浏览器上传与下载](getting-started.md#浏览器上传与下载)。

## 更新与卸载

Linux 版本通过 `.deb` 安装包手动更新，应用内「设置 → 关于」可查看最新版本与发行页。更新前请先保存文件、停止隔离环境并退出 LadyBox，再安装新版 `.deb`（旧进程仍在运行时安装器会拒绝覆盖）。环境组件与工具可在「设置 → 维护与诊断」中单独更新。

更新和卸载均保留 `~/.ladybox` 中的配置、代理与虚拟磁盘，下载暂存（`~/.ladybox-downloads/Downloads`）及已授权项目目录也会继续保留。由于 `.deb` 兼容包名为 `claude-cage`，卸载命令为：

```sh
sudo apt remove claude-cage
```

如需一并清理个人数据，请先做好备份；删除虚拟磁盘会丢失仅保存在隔离环境内的文件与登录状态。

## 常见问题

- **工作台无法显示**：确认在普通用户的图形桌面会话中启动，且系统 WebKitGTK 4.1 依赖完整；不要通过关闭 WebKit 沙箱绕过桌面环境问题。
- **提示 KVM 不可用**：按上文「安装前准备」检查 `/dev/kvm` 与用户组权限。
- **提示找不到物理网卡**：内置代理需要可识别的主机物理网络接口；Docker 的 veth、VPN 隧道和桥接接口不作为物理出口。
- **能打开工作台但无法联网**：未配置代理时隔离环境处于离线模式、外网默认关闭且绝不回退宿主机直连；请检查「设置 → 网络与代理」中是否已应用节点并查看网络检查结果（首次在运行中启用代理需按提示重启环境）。宿主机浏览器可联网不代表隔离环境已配置代理。

反馈问题时请附发行版、CPU 架构、LadyBox 版本、桌面环境、失败步骤与错误原文，切勿附带代理密码、订阅链接或带会话信息的地址。
