---
title: 维护、资源与数据
description: 管理隔离环境存储、算力上限与环境快照，区分应用与组件更新，安全清理缓存并保护个人数据。
group: 设置与维护
order: 8
keywords: 更新 升级 卸载 备份 迁移 存储 快照 内存 CPU OOM 资源 组件 恢复 缓存 清理 盘点
---
## 数据保存在哪里

默认配置根目录位于当前用户主目录下的 `~/.ladybox/`：本地设置、代理配置、模型供应商与账号记录保存在配置目录中，隔离环境的浏览器资料、工具链与环境内文件保存在独立持久化的虚拟磁盘里，授权共享的项目代码保留在原宿主机文件夹中。若通过 `LADYBOX_CONFIG` 指定了其他配置路径，后续启动与维护请始终使用同一绝对路径。

<figure class="guide-shot">
  <a href="../../www/public/docs/screenshots/environment-maintenance.jpg" target="_blank" rel="noopener" aria-label="查看原图：环境存储位置与版本组件入口"><img src="../../www/public/docs/screenshots/environment-maintenance.jpg" alt="环境存储位置与版本组件入口" width="2560" height="1764" loading="lazy" decoding="async" /></a>
  <figcaption>环境存储位置与版本组件入口。截图版本：0.1.6-alpha-preview（开发构建） · macOS 原生应用 · 2026-11-07。<a href="../../www/public/docs/screenshots/environment-maintenance.jpg" target="_blank" rel="noopener">查看原图（2560 × 1764） ↗</a></figcaption>
</figure>

## 迁移环境到另一块磁盘

入口：**「设置 → 资源与存储」**。

1. 先保存文件并结束运行中的终端命令与浏览器下载任务。
2. 选择目标本地磁盘上的专用空文件夹（支持权限与稀疏文件：Windows 为 NTFS，Linux 为 ext4 / XFS / Btrfs，macOS 为已启用所有权的 APFS 卷；不要选择磁盘根目录、网络盘、程序安装目录、配置目录或项目目录）。
3. 确认迁移后，LadyBox 会停止环境、复制并校验虚拟磁盘数据，成功后切换存储路径。
4. 手动启动环境，核对文件、浏览器登录与工具一切正常后，再在面板中清理本次迁移保留的旧备份以释放空间。

使用外接盘存放隔离环境时，每次启动前需确保原外接盘已挂载；若磁盘未连接，请接回原盘后在面板点击「重试恢复」，切勿新建环境覆盖原有记录。

## 设置算力配置（CPU 与内存）

入口：**「设置 → 资源与存储」**。

默认启用「自动分配资源上限」（取主机份额与 8 GB 中较小者）；关闭自动分配后，可在允许范围内手动指定内存上限（GB）与 CPU 逻辑核心数。点击「保存配置」后将于下次启动环境生效，也可点击「重启并应用」（请先保存工作，重启会结束运行中的命令）。隔离环境内存在指定上限内按需分配与回收，不会启动即占满宿主机内存。

<figure class="guide-shot">
  <a href="../../www/public/docs/screenshots/resources-manual.jpg" target="_blank" rel="noopener" aria-label="查看原图：手动调整内存与 CPU 上限的表单"><img src="../../www/public/docs/screenshots/resources-manual.jpg" alt="手动调整内存与 CPU 上限的表单" width="2560" height="1764" loading="lazy" decoding="async" /></a>
  <figcaption>手动调整内存与 CPU 上限的表单。截图版本：0.1.6-alpha-preview（开发构建） · macOS 原生应用 · 2026-11-07。<a href="../../www/public/docs/screenshots/resources-manual.jpg" target="_blank" rel="noopener">查看原图（2560 × 1764） ↗</a></figcaption>
</figure>

## 环境快照与一键回滚

入口：**「设置 → 资源与存储」**。

LadyBox 基于个人数据磁盘的写时复制（macOS 使用 APFS `clonefile`，Linux 使用 `FICLONE`）提供环境快照与回滚能力：

- 在安装高风险依赖或执行大规模环境调整前，点击「创建快照」记录当前隔离环境状态；环境出现异常时，可从快照列表一键回滚到选定时间点。
- **同卷落盘保持写时复制**：默认存储路径下快照位于 `~/.ladybox/snapshots`；通过存储迁移将环境移至其他本地磁盘后，新创建的快照会自动落盘到同物理卷的 `<存储目录>/snapshots` 以保持写时复制（迁移前遗留在原配置目录的旧快照仍可继续读取）。
- **文件系统与启停要求**：在支持热写时复制的文件系统（如 APFS、Btrfs 或启用 reflink 的 XFS）上，隔离环境运行中即可瞬时创建快照；在不支持运行中瞬时写时复制的文件系统（如 ext4、NTFS 等非热 CoW 卷）上，需先停止隔离环境后再创建快照（系统采用稀疏复制安全落盘）。
- **边界与删除提示**：快照仅作用于隔离环境内部数据磁盘状态，**不会**回滚宿主机上已共享项目目录的源码修改（项目代码请始终通过 Git 版本控制管理）；**删除快照不可撤销**，删除后将无法再回滚至该时间点。

## 环境缓存清理（扫描、可恢复清理与空间释放）

入口：**「设置 → 维护与诊断」**（需先启动隔离环境）。

1. 点击「扫描」（再次盘点时显示为「重新扫描」），LadyBox 会统计已知缓存目录的大小与文件数量，并核对「自动保留」受保护账号资料的存在状态（仅只读统计，不读取凭据、Cookie 或会话正文）。
2. 勾选可清理项并点击「清理所选」，确认摘要（预览有效期 10 分钟，执行前再次核对运行进程与文件状态）。
3. 选中的缓存会被安全移入同挂载根下的隔离环境私有恢复批次，原权限与内容保留，不会强行关闭正在运行的进程。
4. 如需撤销，在「恢复批次」中点击「恢复」即可按原挂载根安全隔离还原（校验同设备与同 Linux 挂载 ID，拒绝跨挂载点或符号链接路径；若原位置已生成新数据则保留不覆盖）。确认不再需要时，点击「永久清理释放空间」（对应 `purge` 操作）即可彻底删除恢复批次并真正释放磁盘空间。

清理范围严格限定在 Claude Code 与隔离浏览器的缓存目录（如 `Cache`、`Code Cache`、`GPUCache`），绝不触碰账号配置、登录凭据、Cookie、会话历史、共享项目、技能与扩展。恢复批次仍占用磁盘空间，默认自动保留 **7 天**（到期或已完全恢复的批次会在维护时自动清理），也可随时手动点击「永久清理释放空间」提前释放。

## 区分三种更新

| 更新对象 | 操作入口 | 影响说明 |
| --- | --- | --- |
| 桌面 LadyBox 应用 | 菜单 / 应用内更新入口，或下载完整安装包手动替换 | 替换应用会停止隔离环境与终端；保留个人配置、项目与持久虚拟磁盘。 |
| 环境组件 | 设置 → 维护与诊断 → 更新环境组件 | 将当前应用内置的运行时与浏览器控制组件同步到隔离环境，可能短暂重启浏览器，`tmux` 会话保持运行；离线或在线均可同步本地内置组件。 |
| 环境工具 | 设置 → 维护与诊断 → 更新环境工具 | 按当前应用指定基线升级 Claude Code、Chromium、`code-server`、官方 Claude 扩展、KasmVNC、Node.js、`gh`、`mise` 等环境内工具；需隔离环境运行、环境组件已同步，且**已配置并应用托管代理**（离线或未配置代理时自动禁用）。 |

网络路径严格区分两类更新：**应用与首次基础镜像 / 基础组件更新**优先遵循宿主机网络与代理配置（应用内检测更新失败后回退至 LadyBox 所选代理）；**环境内工具更新**（Claude Code、Chromium、`code-server` 与扩展等）严格仅经当前已应用的托管代理出站并通过出口策略校验，在离线或未配置代理时自动禁用、**永不回退宿主机直连**。手动暂停业务外网同样不会被组件或工具维护解除。

macOS 自动安装要求相同发布者的 Developer ID 签名与 Apple 验证，且在安装重启前经你确认；Windows 签名版校验 SHA-256 与可信 Authenticode 签名，安装失败时保留备份并尝试自动恢复旧程序；Windows 未签名预览版与 Linux（`.deb`）使用完整安装包手动更新。

<figure class="guide-shot">
  <a href="../../www/public/docs/screenshots/windows-native-storage.png" target="_blank" rel="noopener" aria-label="查看原图：Windows 原生应用的版本与环境维护"><img src="../../www/public/docs/screenshots/windows-native-storage.png" alt="Windows 原生应用的版本与环境维护" width="1259" height="759" loading="lazy" decoding="async" /></a>
  <figcaption>Windows 原生应用的版本与环境维护。截图版本：0.1.5-alpha.2（测试构建） · Windows 11 x64 原生应用 · 2026-11-06。<a href="../../www/public/docs/screenshots/windows-native-storage.png" target="_blank" rel="noopener">查看原图（1259 × 759） ↗</a></figcaption>
</figure>

## 恢复配置与导出诊断

在「设置 → 维护与诊断」中点击「恢复上一份配置」，会先停止环境并回退到上一次保存的配置（无法还原已结束的终端命令或项目源码改动）。

同页提供「导出诊断包」（默认输出脱敏 ZIP `ladybox-diagnostics.zip`）；图形界面不可用时，可按[导出诊断与反馈](troubleshooting.md#导出诊断与反馈)通过命令行导出。日志默认保留 14 天、总预算 50 MB，不能替代个人数据备份。

## 备份、重装与卸载

备份前请先保存文件，停止隔离环境并彻底退出 LadyBox，再将完整 `~/.ladybox/` 配置根、自定义环境存储目录与共享项目保持同一时间点一并备份。

安装、重装、更新与卸载只管理应用本身，个人数据与虚拟磁盘均会保留：

- **macOS**：停止环境并退出后，将 `/Applications/LadyBox.app`（或 `~/Applications/LadyBox.app`）移至废纸篓。
- **Windows**：停止环境并退出后，在 Windows「设置 → 应用」中卸载 **LadyBox**；程序目录内用户自留文件会得到保留。
- **Linux**：停止环境并退出后，执行 `sudo apt remove claude-cage`。

切勿通过删除配置目录或虚拟磁盘来排查常规更新或网络问题；若发现原配置不见，先查[原配置与数据看不见了](troubleshooting.md#原配置与数据看不见了)。
