---
title: 故障排查
description: 从你看到的现象出发，快速定位下载、启动、联网、多账号与浏览器异常，并收集脱敏诊断信息。
group: 设置与维护
order: 9
keywords: 错误 失败 白屏 断网 137 OOM 代理 账号 损坏 超时 下载 日志 诊断
---
先核对当前操作系统、LadyBox 版本和完整报错原文。操作结果不明确时先查看最新状态再决定重试，不要用清空 `~/.ladybox` 或删除虚拟磁盘作为常规排障步骤。

界面报错会先说明失败的操作，再给出已确认的原因。若看到未能识别具体原因的错误，请保留 HTTP 状态码或退出码，打开「操作详情」，并在「设置 → 维护与诊断」中导出脱敏诊断包。

「联网检查未通过」会逐项列出未通过或未确认的检查项；点击「查看检查清单」即可展开证据与修复建议。

## 下载或安装失败

| 现象 | 处理方式 |
| --- | --- |
| GitHub 404 或没有安装包 | 从[官网下载区](https://realchendahuang.github.io/#download)选择平台，核对 Release 附件与 `SHA256SUMS`。源码压缩包不能直接安装。 |
| Mac 提示损坏、无法验证或不支持 | 确认设备为 Apple Silicon 且系统为 macOS 14+，重新下载完整 `.dmg` 并核对校验值；不要盲目关闭系统安全校验。 |
| Windows 提示未知发布者 | 确认是否为明确标注的未签名预览包并阅读对应发行说明；切勿将其视作正式签名版本。 |
| Windows 启动隔离环境失败 | 检查 BIOS / UEFI 虚拟化开关和「Windows 虚拟机监控程序平台」，启用后重启电脑，保留 WHPX 错误原文。 |
| Linux 无法启动 | 确认 x86_64、受支持发行版、WebKitGTK 4.1 依赖与 `/dev/kvm` 读写权限（用户加入 `kvm` 组后需重新登录桌面）。 |
| 缺少代理核心 | 重新安装对应平台的完整安装包，不要仅单独复制命令行二进制文件。 |

## 准备环境卡住或反复下载

点击「操作详情」区分仍在传输、正在安装或已经失败。首次创建基础环境未配置代理时使用宿主机网络；正式运行后的环境工具更新严格仅经已应用的托管代理出站（离线或未配置代理时自动禁用、永不回退宿主机直连）。排查对应网络连通性与目标磁盘剩余空间后点击「继续安装」即可尝试断点续传；未通过摘要校验的文件会自动移除并重下，绝不跳过校验。

| 错误 | 下一步 |
| --- | --- |
| `Download interrupted` / `partial data retained` | 未完成下载进度已保留，网络恢复后点击「继续安装」续传。 |
| `checksum mismatch` | 文件摘要不符，损坏文件已丢弃，重新下载即可。 |
| `Guest DNS could not resolve` | 检查「设置 → 网络与代理」的节点与 DNS 设置，应用后重试。 |
| NodeSource / APT 失败 | 核对操作详情中的失败命令与脱敏末尾日志：域名解析失败先查 DNS，连接超时先查代理，找不到软件包说明镜像暂不可达。 |
| 更新组件时报 `chromium-l10n` 依赖冲突 | 更新至最新 LadyBox 构建后在「设置 → 维护与诊断」重试「更新环境组件」。 |

安装与启动不要求修改宿主机全局 Git 配置；已有 Git 设置的处理方法见[主机 Git 设置与裸仓库](https://github.com/realchendahuang/LadyBox/blob/main/docs/troubleshooting.md#主机-git-设置与裸仓库)。

<figure class="guide-shot">
  <a href="../../www/public/docs/screenshots/proxy-diagnostics.jpg" target="_blank" rel="noopener" aria-label="查看原图：代理核心状态与独立端口诊断"><img src="../../www/public/docs/screenshots/proxy-diagnostics.jpg" alt="代理核心状态与独立端口诊断" width="2560" height="1764" loading="lazy" decoding="async" /></a>
  <figcaption>代理核心状态与独立端口诊断。截图版本：0.1.6-alpha-preview（开发构建） · macOS 原生应用 · 2026-11-07。<a href="../../www/public/docs/screenshots/proxy-diagnostics.jpg" target="_blank" rel="noopener">查看原图（2560 × 1764） ↗</a></figcaption>
</figure>

## 节点已应用但无法联网

未配置代理时隔离环境以离线模式运行（外网默认关闭且绝不回退宿主机直连），前往「设置 → 网络与代理」应用节点并按提示重启环境即可触发联网检查。「已应用」仅表示代理核心已加载目标节点，业务外网仍须通过全部 11 项关键检查。点击顶栏网络状态或安全评分查看清单：

| 状态 | 处理方式 |
| --- | --- |
| 出口不符合静态 IP、城市或国家规则 | 切换最终出口会自动使用该节点已绑定的基准；同一节点出口变化时，确认后在「IP 变化规则」手动更新，重检不会自动放宽。详见[时区、语言与出口规则](network.md#时区语言与出口规则)。 |
| 命中受限网段或定位为高风控 / 受限地区 | 换用允许的海外出口节点；静态 IP 与不限地区模式均不能豁免受限地区阻断。 |
| 命中机房 / VPN ASN 阻断 | 更换住宅 / 原生出口节点，或在「设置 → 网络与代理」确认是否开启了「将机房 / VPN 出口视为阻断项」。 |
| 代理核心未就绪 | 进入「设置 → 网络与代理 → 诊断」核对核心状态，重新应用节点或重启代理核心。 |
| 端口占用 | 在代理「诊断」中选择未占用的独立端口并按提示重启，无需关闭宿主机其他代理软件。 |
| 出口采样不完整 | 展开检查证据查看哪条路径（宿主机 / 隔离终端 / 内置浏览器）超时或返回错误，排查节点稳定性后重检。 |
| 手动暂停或检查报告过期 | 确认配置后点击重新检查，全部关键项通过后恢复外网。 |
| 宿主机切换网络后离线 | 等待 LadyBox 自动重绑物理网卡并完成复检；若曾手动暂停需主动恢复。 |

### 联网许可反复到期

「检查或监测授权已到期」表示 LadyBox 未能在短期许可到期前完成续期，因此自动关闭业务外网。节点看似可用时，也可能因为出口探测响应过慢或间歇丢包导致续期超时。

请记录离线、复检开始与恢复的时间点，在「设置 → 维护与诊断」导出脱敏诊断包（内含 `logs/`、`safety/latest-report.json` 与 `manifest.json`），分享前请检查脱敏内容并附上 LadyBox 版本号。等待恢复期间，离线终端、本地 `localhost` 服务与共享项目均可正常使用。

## 任务退出 137 或重任务后断网

退出码 `137` 表示进程被强制终止，但不能单凭退出码断定是内存不足。打开「设置 → 资源与存储」查看内存上限、实时用量与内存中止计数，并结合「设置 → 维护与诊断」导出的日志判断。

如确认为内存不足，可适当提高内存上限并重启应用配置，或降低编译 / 渲染并行度。高负载还可能导致监测响应超时并触发外网暂时关闭，待负载下降并通过完整复检后会自动恢复。

## 原配置与数据看不见了

若已有环境却重新出现首次初始化界面，通常是因为启动时指向了另一套配置目录。请先核对默认 `~/.ladybox`、`LADYBOX_CONFIG` 环境变量以及自定义环境存储目录是否已连接。切勿覆盖或清空原配置目录，先备份现场再按原路径恢复。

## Claude 登录与账号异常

宿主机已有的 Claude 登录不会自动导入。登录账号前请先在「设置 → 网络与代理」配置并应用代理节点、确认网络检查全部通过，再在隔离环境内完成官方授权并在「设置 → Claude 账号」将其「加入调度」。

- **提示暂无可分配账号**：依次核对账号是否仍处于有效登录态、是否开启「参与自动分配」、当前代理节点是否与该账号绑定的专属出口节点一致、五小时 / 七天额度是否耗尽，点击「检查状态」刷新。
- **提示专属出口节点不匹配**：该账号启用了专属出口绑定，请先在「设置 → 网络与代理」切回对应节点后再新建或恢复会话。
- **账号交接被阻止**：先确保原会话内没有运行中的工具调用、未决审批或后台任务，再核对接续分组、目标账号额度与出口 IP 关联风险提示，详见[在同一会话中换账号](accounts.md#在同一会话中换账号)。
- **模型请求被官方拒绝**：确认 11 项关键网络检查全部通过后，核对个人账号资格与官方返回错误类型；反馈时请遮盖邮箱、授权链接与令牌。

## 浏览器或文件上传异常

- **浏览器白屏或提示待恢复**：点击「恢复浏览器」重建画面连接，已有终端不会中断；若整个工作台失联，重新打开 LadyBox 应用。
- **访问 `localhost` 打不开**：隔离浏览器内的 `localhost` 指向 Debian 13 隔离环境，请在隔离环境终端启动对应开发服务。
- **上传仍显示隔离环境内部目录**：在「设置 → 维护与诊断」更新环境组件并重开隔离浏览器。正常情况下网页上传会弹出「上传本机文件」面板调用宿主机系统窗口。
- **扩展或 Cookie 管理入口异常**：先更新应用与环境组件后重启浏览器。

<figure class="guide-shot">
  <a href="../../www/public/docs/screenshots/resources-diagnostics.jpg" target="_blank" rel="noopener" aria-label="查看原图：自动资源上限与导出诊断入口"><img src="../../www/public/docs/screenshots/resources-diagnostics.jpg" alt="自动资源上限与导出诊断入口" width="2560" height="1764" loading="lazy" decoding="async" /></a>
  <figcaption>自动资源上限与导出诊断入口。截图版本：0.1.6-alpha-preview（开发构建） · macOS 原生应用 · 2026-11-07。<a href="../../www/public/docs/screenshots/resources-diagnostics.jpg" target="_blank" rel="noopener">查看原图（2560 × 1764） ↗</a></figcaption>
</figure>

## 导出诊断与反馈

在「设置 → 维护与诊断」点击「导出诊断包」保存脱敏 ZIP（默认名 `ladybox-diagnostics.zip`）。图形界面无法打开时，可使用安装包内的命令行直接导出：

```sh
# macOS（应用程序目录；源码本机安装为 ~/Applications/LadyBox.app/...）
"/Applications/LadyBox.app/Contents/Resources/cage" diagnostics --json /absolute/path/ladybox-diagnostics.zip

# Linux
/usr/bin/ladybox diagnostics --json /absolute/path/ladybox-diagnostics.zip

# Windows（PowerShell，若安装在 D:\LadyBox 请替换为对应路径）
& "$env:LOCALAPPDATA\Programs\LadyBox\resources\cage.exe" diagnostics --json C:\Temp\ladybox-diagnostics.zip
```

向 [GitHub Issues](https://github.com/realchendahuang/LadyBox/issues) 反馈问题时，请附上 LadyBox 版本、操作系统版本、处理器架构、复现步骤、期望结果与错误原文。分享前请仔细核对诊断包与截图，遮盖账号邮箱、出口 IP、本机路径、代理凭据与授权链接；切勿上传整个 `~/.ladybox/`、完整订阅文件或项目源码。
