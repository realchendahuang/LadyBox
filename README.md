<div align="center">

<img src="www/public/ladybox-hero.png" alt="LadyBox 看板娘主视觉" width="320" />

<h1>LadyBox</h1>

<h3>把 Claude 姑娘请进专属 Debian 13 单间 —— 别让它把你 Mac 当游乐场，也别让达里奥的封号邮件半夜敲门</h3>

<p>
  专为 <strong>Apple Silicon Mac (macOS 14+)</strong> 打造的隔离开发工作台<br/>
  <strong>没配代理绝不联网 · 多号分房不串线 · 宿主机零密钥桥接 · 10 种国产 / 本地模型随时顶班</strong>
</p>

<p>
  <a href="https://github.com/realchendahuang/LadyBox/releases"><img src="https://img.shields.io/github/v/release/realchendahuang/LadyBox?style=flat-square&color=d97757" alt="最新版本" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT 许可" /></a>
  <a href="https://github.com/realchendahuang/LadyBox/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/realchendahuang/LadyBox/ci.yml?branch=main&style=flat-square&label=CI" alt="CI 状态" /></a>
  <img src="https://img.shields.io/badge/macOS-14%2B%20Apple%20Silicon-000000?style=flat-square&logo=apple&logoColor=white" alt="Apple Silicon macOS 14+" />
  <img src="https://img.shields.io/badge/Go-1.27%2B-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.27+" />
  <img src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 45" />
  <a href="https://github.com/realchendahuang/LadyBox/stargazers"><img src="https://img.shields.io/github/stars/realchendahuang/LadyBox?style=flat-square&color=eab308" alt="GitHub Stars" /></a>
</p>

<p>
  <strong>
    <a href="https://ladybox.chendahuang.com/">🌐 项目主页</a> ·
    <a href="https://ladybox.chendahuang.com/#download">📦 下载应用</a> ·
    <a href="docs/README.md">📚 使用文档</a> ·
    <a href="docs/troubleshooting.md">🩺 常见问题</a> ·
    <a href="SECURITY.md">🛡️ 安全报告</a>
  </strong>
</p>

</div>

---

## 💀 裸奔党 vs ✨ LadyBox 党

写代码一时爽，封号 / 漏 Key / 删库火葬场。一屏看懂为什么要给 Claude 安排独立单间：

<table>
  <thead>
    <tr>
      <th width="14%" align="center">翻车现场</th>
      <th width="43%" align="center">
        <img src="ui/src/assets/box-states/overloaded.webp" width="92" alt="裸奔党焦头烂额" /><br/>
        💀 宿主机裸奔党
      </th>
      <th width="43%" align="center">
        <img src="ui/src/assets/box-states/tea_break.webp" width="92" alt="LadyBox 党悠闲喝茶" /><br/>
        ✨ LadyBox 党
      </th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><strong>节点与封号</strong></td>
      <td>换个机场节点、代理一掉线回退直连 → 半夜喜提<strong>「封号大礼包」</strong> 📩</td>
      <td><strong>没配代理直接断网</strong>，节点断开原地 Fail-Closed；联网前多源测 IP 纯净度</td>
    </tr>
    <tr>
      <td align="center"><strong>多号切来切去</strong></td>
      <td>几个 Pro / Max 号挤一个浏览器和目录 → 串线连坐，一锅全端 💥</td>
      <td><strong>一号一间房</strong>：独立 Chromium 分区 + 独立网络命名空间 + 专属出口节点</td>
    </tr>
    <tr>
      <td align="center"><strong>Key 与私密文件</strong></td>
      <td>API Key、<code>~/.ssh</code>、<code>.env</code> 跟 AI 住大通铺 → 随时社死 🫣</td>
      <td><strong>Key 锁死宿主机 <code>0600</code></strong>，经 <code>AF_VSOCK</code> 单口转发；Git 隐私体检前置拦截</td>
    </tr>
    <tr>
      <td align="center"><strong>AI 手滑写炸</strong></td>
      <td>AI 激情敲下 <code>rm -rf</code> 或把本机环境改花 → 心跳骤停，重装到天亮 🚑</td>
      <td>独立 Debian 13 单间 + 按需热插拔目录 + <strong>APFS 秒级快照</strong>一键回滚</td>
    </tr>
    <tr>
      <td align="center"><strong>Google 登录</strong></td>
      <td>嵌入式浏览器点登录 → <em>"This browser or app may not be secure"</em> 无情拒签 🚫</td>
      <td><strong>RFC 8252 隔离外部浏览器通道</strong>：正版 Chrome / Firefox 独立 Profile + 代理桥</td>
    </tr>
    <tr>
      <td align="center"><strong>画面与效率</strong></td>
      <td>传统 VNC 远程桌面糊成马赛克，中文输入卡顿，5 个窗口来回切 😵‍💫</td>
      <td><strong>Electron 45 原生高帧率渲染</strong> + 无外框双栏 Claude Code，清晰跟手</td>
    </tr>
  </tbody>
</table>

---

## 🎭 看板娘打工日常 · 官方动态表情包剧场

> LadyBox 内置整套透明动态角色状态机——每一种打工神态，背后都是一条实打实的硬核防线：

<table>
  <tr>
    <td align="center" width="25%">
      <img src="ui/src/assets/box-states/locked.webp" width="110" alt="锁定断网状态" /><br/>
      <strong>「没配代理？先锁门喝茶！」</strong><br/>
      <sub>默认离线防直连 · Fail-Closed</sub>
    </td>
    <td align="center" width="25%">
      <img src="ui/src/assets/box-states/checking.webp" width="110" alt="雷达探测出口状态" /><br/>
      <strong>「雷达扫一遍，验明正身」</strong><br/>
      <sub>多源 IP 纯净度 · 动态安全评分</sub>
    </td>
    <td align="center" width="25%">
      <img src="ui/src/assets/box-states/working.webp" width="110" alt="戴耳机写代码状态" /><br/>
      <strong>「戴上耳机，双栏猛猛搬砖」</strong><br/>
      <sub>无外框双栏工作区 · <code>⌘⇧E</code> 切 IDE</sub>
    </td>
    <td align="center" width="25%">
      <img src="ui/src/assets/box-states/overloaded.webp" width="110" alt="摇扇冒汗过载状态" /><br/>
      <strong>「限额冒烟？秒切下一号！」</strong><br/>
      <sub>多号一键切换 · 10 种模型顶班</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="25%">
      <img src="ui/src/assets/box-states/recovery.webp" width="110" alt="拿扳手回滚修复状态" /><br/>
      <strong>「写炸了？掏扳手一秒回滚」</strong><br/>
      <sub>APFS <code>clonefile</code> 秒级快照恢复</sub>
    </td>
    <td align="center" width="25%">
      <img src="ui/src/assets/box-states/peeking.webp" width="110" alt="趴窗偷看状态" /><br/>
      <strong>「趴窗偷看？Key 够不着哦」</strong><br/>
      <sub>宿主机零密钥桥接 · <code>0600</code> 隔离</sub>
    </td>
    <td align="center" width="25%">
      <img src="ui/src/assets/box-states/tea_break.webp" width="110" alt="喝茶吃甜点休眠状态" /><br/>
      <strong>「没人派活？先喝茶休眠~」</strong><br/>
      <sub>空闲自动休眠 · 后台零耗电</sub>
    </td>
    <td align="center" width="25%">
      <img src="ui/src/assets/box-states/celebrating.webp" width="110" alt="撒花庆祝下班状态" /><br/>
      <strong>「登录丝滑过关，下班撒花！」</strong><br/>
      <sub>Google 隔离外部浏览器 · 原生渲染</sub>
    </td>
  </tr>
</table>

---

## 📸 实机界面画廊

渐进式披露、去套框的 **Tone UI** 极简桌面工作台——滑一屏看穿全部质感：

<table>
  <tr>
    <td width="50%" align="center">
      <img src="www/public/screenshots/workbench-home.png" alt="LadyBox 工作台离线首页" /><br/>
      <sub>🌙 <strong>离线工作台首页</strong> · 没配代理乖乖睡觉，零直连泄露</sub>
    </td>
    <td width="50%" align="center">
      <img src="www/public/screenshots/model-providers.png" alt="LadyBox 10 种国产与本地模型供应商" /><br/>
      <sub>🔌 <strong>10 种国产 / 本地模型预设</strong> · 官方限流随时丝滑顶班</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="www/public/docs/screenshots/claude-accounts.jpg" alt="LadyBox 多账号管理与一键切号" /><br/>
      <sub>🪪 <strong>多账号分房管理</strong> · 均衡调度、额度看板与一键切号</sub>
    </td>
    <td width="50%" align="center">
      <img src="www/public/docs/screenshots/proxy-diagnostics.jpg" alt="LadyBox 代理诊断、出口规则与防直连" /><br/>
      <sub>🛡️ <strong>代理诊断与防封门禁</strong> · 静态 IP 锁定 + 机房节点拦截</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="www/public/docs/screenshots/resources-manual.jpg" alt="LadyBox 算力配置与存储迁移" /><br/>
      <sub>⚗️ <strong>算力配置与存储迁移</strong> · 药水瓶拉内存、晶核调核心</sub>
    </td>
    <td width="50%" align="center">
      <img src="www/public/docs/screenshots/appearance.jpg" alt="LadyBox Tone UI 外观主题与字体实时同步" /><br/>
      <sub>🎨 <strong>Tone UI 主题与液态玻璃</strong> · 配色字体实时同步至 IDE</sub>
    </td>
  </tr>
</table>

---

## 🧰 核心武器库

不写文字墙，6 张装备卡 + 3 件原生引擎，把能打的功能一次说透：

<table>
  <tr>
    <td width="88" align="center">
      <img src="ui/src/assets/box-props/sticker_envelope.webp" width="68" alt="双栏工作区" />
    </td>
    <td>
      <strong>无外框双栏 Claude Code 工作区 + Tone UI 极简界面</strong><br/>
      默认纯净对话，按 <code>⌘⇧E</code> 秒切完整 VS Code IDE，按 <code>⌘K</code> 呼出全局命令面板；低频项收入 <code>⋯</code> 菜单。<br/>
      自带 <strong>Git Diff 审阅与单文件撤销抽屉</strong>、<strong>跨账号 / 跨供应商对话接力（自动脱敏凭据）</strong>、拖放附件（自动写入 <code>.git/info/exclude</code>）、后台任务原生通知与多标签 <code>tmux</code> 持久终端。
    </td>
  </tr>
  <tr>
    <td width="88" align="center">
      <img src="ui/src/assets/box-props/proxy_lantern_open.webp" width="68" alt="原生隔离浏览器与外部通道" />
    </td>
    <td>
      <strong>宿主机原生内嵌隔离 Chromium + RFC 8252 隔离外部浏览器</strong><br/>
      基于 Electron 45 <code>WebContentsView</code> 高帧率原生渲染，告别 VNC 糊图；支持无痕会话、Cookie 管理与 Manifest V3 扩展。<br/>
      强制禁用本地 DNS、阻断 QUIC 与非代理 WebRTC UDP、敏感登录页自动挂起 CDP；遇 Google 拒签嵌入式登录时，自动拉起正版 Chrome / Brave / Edge / Firefox 独立 Profile + 本地代理桥（绝不回退 Safari）。
    </td>
  </tr>
  <tr>
    <td width="88" align="center">
      <img src="ui/src/assets/box-props/wax_seal_crest.webp" width="68" alt="宿主机零密钥模型桥接" />
    </td>
    <td>
      <strong>宿主机零密钥模型供应商桥接（10 项预设开箱即用）</strong><br/>
      内置 <strong>Magpie 本机路由（免代理直连）</strong> 及 DeepSeek、智谱 GLM、MiniMax、Moonshot Kimi、阿里云百炼、火山方舟、OpenRouter、Anthropic API 与自定义接口。<br/>
      真实 API Key 仅存宿主机私有文件（<code>~/.ladybox/claude-providers.json</code>，<code>0600</code>），经 <code>AF_VSOCK</code> 单端口受控转发，<strong>绝不进入客机</strong>，与官方订阅物理隔离。
    </td>
  </tr>
  <tr>
    <td width="88" align="center">
      <img src="ui/src/assets/box-props/project_tray.webp" width="68" alt="VirtioFS 热插拔与项目隐私体检" />
    </td>
    <td>
      <strong>16 槽位 VirtioFS 零重启热插拔 &amp; Git 隐私体检</strong><br/>
      基于 Apple <code>Virtualization.framework</code> 原生热插拔项目目录并支持父目录复用，移除项目即时释放授权、不断网不重启。<br/>
      添加项目前自动跑带超时预算的 <strong>Git 隐私体检</strong>：拦截单文件敏感凭据、提醒邮箱与 <code>.env</code> 泄露风险、脱敏宿主机用户名路径；支持<strong>客机虚拟 Git 身份</strong>，默认只读遮罩 <code>.git/hooks</code> 与 <code>.git/config</code>。
    </td>
  </tr>
  <tr>
    <td width="88" align="center">
      <img src="ui/src/assets/box-props/proxy_seal_closed.webp" width="68" alt="多账号隔离与防封诊断" />
    </td>
    <td>
      <strong>单环境多账号隔离、动态满分安全评分与 IP 纯净度情报</strong><br/>
      内置受管 <strong>Mihomo 代理核心</strong>（订阅字段严格白名单），每个官方订阅独享浏览器 Partition、外部 Profile 与强制 Linux <code>ws-account-ns</code> 网络命名空间，支持绑定专属节点、风险账本、5h/7d 额度查询与一键切号（<a href="docs/guide/accounts.md">多账号与额度</a>）。<br/>
      融合 <code>ipquery.io</code> 与权威 RIR <code>RDAP</code> 并发探测，一眼识别住宅 / 机房 / 代理 / 原生与广播 IP，提供动态满分安全评分与实时连接监控。
    </td>
  </tr>
</table>

<table>
  <tr>
    <td width="33%" align="center">
      <img src="ui/src/assets/equipment/cpu_core.webp" width="84" alt="CPU 算力核心" /><br/>
      <strong>原生 Debian 13 ARM64</strong><br/>
      <sub>Apple <code>Virtualization.framework</code> + <code>AF_VSOCK</code> 零中继，预装 <code>code-server</code>、Node 24、Python 3、Docker CE、<code>gh</code>、<code>mise</code>、<code>tmux</code> 与 Claude Code</sub>
    </td>
    <td width="33%" align="center">
      <img src="ui/src/assets/equipment/memory_vessel.webp" width="84" alt="内存配额容器" /><br/>
      <strong>弹性算力 · 空闲休眠</strong><br/>
      <sub>CPU / 内存滑杆按需分配，平滑时钟同步；闲置自动休眠零耗电，全栈瘦身轻量低占用</sub>
    </td>
    <td width="33%" align="center">
      <img src="ui/src/assets/equipment/storage_vault.webp" width="84" alt="APFS 快照存储箱" /><br/>
      <strong>APFS 秒级快照 &amp; 迁移</strong><br/>
      <sub>基于 APFS <code>clonefile</code> 秒级回滚，支持把数据盘无痛迁移到外接 SSD，怎么折腾都不怕</sub>
    </td>
  </tr>
</table>

<details>
<summary>🤓 硬核党点这里：底层隔离实现、AF_VSOCK 通道与命名细节</summary>

- **原生 Apple `Virtualization.framework` 与零重启热插拔**：专为 Apple Silicon Mac（`darwin/arm64`）构建，运行 Debian 13（`trixie`）ARM64 镜像（发布清单包含 SHA-512 预烘焙镜像时优先拉取，否则无缝回退经 SHA-512 校验的官方 Debian 13 云镜像并自动准备工具链），配合独立 `userdata` 持久化磁盘；预置 16 槽位原生 `virtiofs` 热插拔与父目录 `mount --bind` 复用，移除热插拔或复用项目时在客机即时卸载并释放宿主机授权不断网；挂载前校验拦截单文件敏感凭据，并在客机内严格强制按账号独立 `netns` 执行（杜绝静默降级至默认命名空间）。
- **宿主机零密钥 `AF_VSOCK` 单端口安全桥接**：自定义模型供应商的真实 API Key 仅保存在宿主机私有配置（`~/.ladybox/claude-providers.json`，`0600`），绝不进入客机文件系统、环境变量或诊断包；启用后由宿主机单源回环反向代理配合 `ws-sessiond` 的 `AF_VSOCK` 反向通道（客机 `127.0.0.1:18970`）仅转发至当前配置的单一上游目标。
- **宿主机防泄露原生隔离浏览器与 RFC 8252 隔离外部浏览器通道**：内嵌 Chromium 启动前强制注入 `host-resolver-rules: MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost`、`--disable-quic` 与 `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`，导航至敏感登录页自动挂起 CDP 调试通道；离线或外网门禁关闭时绑定死洞代理 `http://127.0.0.1:1` 并禁用 `<-loopback>` 绕过；全部公网流量经 Go `HostBrowserProxy` 按账号独立代理出站，仅白名单允许的 VM `localhost` 预览端口与 OAuth 回调经 `AF_VSOCK:9002` 透传进虚拟机。触发 Google OAuth 等外部登录场景时，自动探测本机正版 Chromium 系（Chrome / Brave / Edge / Vivaldi / Opera / Chromium）与 Gecko 系（Firefox / LibreWolf / Zen Browser）浏览器（或通过 `LADYBOX_ISOLATED_BROWSER` 指定），为每个账号分配独立 Profile、本地 Fail-Closed 代理桥与匹配时区 `TZ`（删除账号时同步清理，绝不回退无法按进程隔离代理的 Safari）。
- **动态满分安全评分**：自动排除离线模式、Magpie 等本机供应商及 Apple Silicon 虚拟化下不适用的检测项，持续校验强制代理隔离、UDP / IPv6 阻断、加密 DoH DNS 与宿主边界。
- **命名分层**：产品对外统一为 **LadyBox**；内部后台 CLI、原生桥接与历史兼容符号保留 `cage`；Go Module 路径保留上游基础 `github.com/sylvinus/agent-vm`；旧实例目录 `~/.ladybox/state/lima/<name>/` 与 `lima.yaml` → `vz.json` 自动迁移逻辑继续保留。
- 更多关于隔离浏览器无痕会话、Cookie、MV3 扩展、双栏抽屉预览、Tone UI 主题与字体同步、算力配置、存储迁移与工具更新，见[完整使用文档](docs/README.md)。

</details>

---

## 🚀 2 步开箱 & 懒人甩锅给 Agent

<table>
  <tr>
    <td width="100" align="center">
      <img src="ui/src/assets/box-states/greeting.webp" width="84" alt="挥手打招呼" />
    </td>
    <td>
      <strong>不用先配代理也能直接开工！2 步走起：</strong><br/>
      <strong>1. 一键启动隔离环境（默认离线可用）</strong>：确认存储路径 → 点「启动隔离环境」，自动拉取 SHA-512 预烘焙 Debian 13 ARM64 镜像（未发布时无缝回退官方 Debian 13 云镜像并自动装配组件）。此时外网默认关闭、零直连泄露，已可热插拔项目、使用双栏工作区与终端并预览 <code>localhost</code>。<br/>
      <strong>2. 按需接上大脑</strong>：<br/>
      · <em>国产 / 本地模型党（免官方订阅）</em>：去「设置 → 模型供应商」，启用 <strong>Magpie 本机路由</strong>免代理直连，或配置 DeepSeek / 智谱 GLM / MiniMax / Kimi / OpenRouter 等 10 项预设。<br/>
      · <em>官方 Claude 订阅党</em>：去「设置 → 网络与代理」导入 Clash / Mihomo YAML 或填 HTTP / SOCKS5 / SSH 节点（支持链式代理）→ 点「应用代理」→ 通过三路隔离检查即可登录（Google 登录自动拉起隔离外部浏览器通道）。详见<a href="docs/guide/network.md">网络与代理</a>、<a href="docs/guide/browser.md">浏览器与网站数据</a>与<a href="docs/getting-started.md">开始使用</a>。
    </td>
  </tr>
</table>

### 🤖 不想动手？直接把安装甩锅给你的 AI Agent

<table>
  <tr>
    <td width="100" align="center">
      <img src="ui/src/assets/box-states/installing.webp" width="84" alt="戴护目镜自动安装" />
    </td>
    <td>
      复制下面这段话扔给你的外部 Agent（Claude Code / Cursor / Codex 等），让它帮你全自动下载、校验、安装并体检。<br/>
      完整合约见 <a href="AGENT-USE.md">AGENT-USE.md</a> 与 <a href="https://ladybox.chendahuang.com/docs/agent/">Agent 使用指南</a>：
    </td>
  </tr>
</table>

```text
请阅读 https://ladybox.chendahuang.com/agent.md ，协助我下载校验、安装并检查 LadyBox。先定位本机 CLI 并通过 version、doctor、info 与 status 确认实际状态，再按需要初始化配置或启动隔离环境；完成后告诉我版本、环境状态，以及需要在桌面工作台中继续完成的模型供应商或代理配置。保留所有现有账户、项目和虚拟机数据。
```

> 💡 **友情提示**：LadyBox 内置代理核心与宿主机模型供应商桥接，**不提供**代理服务、模型额度或 Claude 账户。离线本地开发及接入本机网关（如 Magpie）无需代理或官方订阅；登录官方 Claude 或经代理访问云端服务前，请自备可用的代理订阅/节点与对应账号或 API Key。

---

## 📦 下载与源码构建

> 专精支持 **Apple Silicon Mac（macOS 14+，`arm64`）**，通过 Apple `Virtualization.framework` 运行内置 Debian 13 ARM64 隔离环境；不支持 Intel Mac、Windows 或 Linux 桌面宿主。

1. **下载并校验**：从[项目主页下载区](https://ladybox.chendahuang.com/#download)或 [GitHub Releases](https://github.com/realchendahuang/LadyBox/releases) 下载 `LadyBox-<版本>-macos-arm64.dmg` 与 `SHA256SUMS`，先核对指纹：
   ```bash
   shasum -a 256 --ignore-missing -c SHA256SUMS
   ```
2. **拖进应用程序**：双击 `.dmg`，将 **LadyBox** 拖入 **Applications（应用程序）**。
3. **首次放行（开源 Ad-hoc 自签名版）**：核对 `SHA256SUMS` 一致后，若首次启动被 macOS Gatekeeper 拦截，在「系统设置 → 隐私与安全性」点「仍要打开」，或执行单条放行命令（**切勿**全局关闭 Gatekeeper）：
   ```bash
   xattr -dr com.apple.quarantine /Applications/LadyBox.app
   ```

安装包已随附 Electron 桌面壳（内置宿主机原生隔离 Chromium）、Go 工作台后端与 Mihomo 代理核心，**无需预装 Go、Node.js、Docker 或 Clash**（镜像机制见[镜像构建说明](deploy/image/README.md)）。

<details>
<summary>🔄 版本升级通道与更新说明（正式版 / 测试版 / 源码版）</summary>

LadyBox 支持应用内自动发现更新（定期静默检查，也可通过菜单栏「LadyBox → 检查应用更新…」或「设置 → 关于」手动触发），并支持在「设置 → 关于 → 更新通道」切换 **正式版**（仅接收稳定发行版）或 **测试版**（抢先体验测试版，正式版发布时自动转正）：

- **Apple Developer ID 公证版**：应用内可一键完成断点续传下载、独立 SHA-256 / Apple 签名与公证（`spctl`）校验，并交由 `CageUpdateInstaller` 执行带自动回滚保护的原子替换与重启；
- **开源 Ad-hoc 发行版**：按所选更新通道自动发现新版本，并在顶栏、菜单栏与「关于」页提供对应版本直达下载入口，前往 [GitHub Releases](https://github.com/realchendahuang/LadyBox/releases) 下载新 `.dmg`、核对 `SHA256SUMS` 后退出旧应用并覆盖安装到 **Applications**；
- **本地源码构建版**：同样支持应用内发现新版本，升级时可重新执行源码构建（`bash scripts/build-app.sh --install`，支持原子替换与异常自动回滚）或下载校验后的 `.dmg` 替换。

全部个人配置（`~/.ladybox/`）、项目与虚拟磁盘在升级期间均完整保留，详见[维护、资源与数据](docs/guide/maintenance.md)。

</details>

### 🛠️ 从源码构建（Apple Silicon macOS）

环境要求：Go `1.27+`（见 [go.mod](go.mod)）、Node.js `24+`、Xcode Command Line Tools（`swiftc`）：

```bash
git clone https://github.com/realchendahuang/LadyBox.git
cd LadyBox
bash scripts/build-app.sh           # 构建至 _output/LadyBox.app
bash scripts/build-app.sh --install # 编译、验签并原子安装至 ~/Applications/LadyBox.app
```

---

## 🏗️ 架构与隔离边界

```mermaid
flowchart LR
  subgraph Host["macOS 宿主机 (Apple Silicon · macOS 14+)"]
    Shell["Electron 45 桌面壳\nTone UI 工作台 · 全局命令面板"]
    Browser["宿主原生内嵌隔离 Chromium\n+ 隔离外部浏览器通道 (按账号隔离)"]
    GoCtrl["Go 控制面 (cage)\nFail-Closed 代理网关 · 零密钥模型桥接"]
    Mihomo["受管 Mihomo 代理核心\n多账号独立出口 · 加密 DoH"]
    Secrets["宿主机私有凭据 (0600)\n代理凭据 · 模型 API Key"]
  end

  subgraph VM["Apple Virtualization.framework (Debian 13 ARM64)"]
    Sessiond["ws-sessiond\nAF_VSOCK 控制 · PTY · 平滑时钟"]
    Workspace["code-server + anthropic.claude-code\ntmux · Node 24 · Python 3 · Docker CE"]
    NetNS["ws-account-ns\n账号网络命名空间 · 防泄露门禁"]
    Disk["APFS 写时复制数据盘\n秒级快照 · 16 槽位 VirtioFS 热插拔"]
  end

  Shell <-->|"回环 HTTP / WS\n(Origin + 会话校验)"| GoCtrl
  Browser -->|"Fail-Closed 代理\n(MAP * ~NOTFOUND)"| GoCtrl
  GoCtrl <-->|"AF_VSOCK\n(SCM_RIGHTS 零中继)"| Sessiond
  GoCtrl -->|"单目标受控转发\n(密钥永不进入客机)"| Secrets
  GoCtrl -->|"按账号路由出站"| Mihomo
  VM <-->|"gvisor-tap-vsock\n(仅 IPv4 TCP · 无直连回退)"| Mihomo
  Sessiond --- Workspace
  Workspace --- NetNS
  Workspace --- Disk
```

---

## ⚠️ 说在前面（诚实边界，不画大饼）

- **共享目录实时生效**：授权共享的项目目录中，修改与删除会直接影响本机原文件。请配合 Git 版本控制或备份使用，并及时核对 Diff 与提交结果。
- **同环境项目共享基础空间**：同一份 LadyBox 配置下的项目共用一个 Debian 13 隔离环境、工具链与文件系统，项目之间不单独划分虚拟机。
- **网络出站约束**：未配置代理时隔离环境以离线模式运行（外网默认关闭、绝不回退宿主机直连）；应用代理后默认公网出站支持 IPv4 TCP，DNS 经同一受管代理转发；公网 UDP、IPv6、ICMP 以及到宿主机与局域网的直连默认受限（启用自定义模型供应商时，仅通过宿主机受控单端口桥接转发至当前配置的单一上游目标，不开放任意宿主机或局域网访问）。
- **客观评估安全检查**：安全评分与网络检查反映当前配置与实时采样证据，无法承诺账户不受第三方平台限制，也不能替代完整的安全审计。

详细机制见[网络与数据边界](docs/getting-started.md#网络与数据边界)。

---

## 📚 文档传送门与参与贡献

<table>
  <tr>
    <td width="96" align="center">
      <img src="ui/src/assets/box-states/reading.webp" width="80" alt="翻阅使用文档" />
    </td>
    <td>
      <strong>遇到问题先翻小册子，绝不让你对着黑屏猜谜~</strong><br/>
      面向用户的完整目录见 <a href="docs/README.md">使用文档导航</a> 与 <a href="https://ladybox.chendahuang.com/docs/">在线文档站</a>。
    </td>
  </tr>
</table>

| 你要做什么 | 从这里开始 |
| --- | --- |
| 让自己的 Agent 下载、校验、安装和排查 LadyBox | [AGENT-USE.md](AGENT-USE.md) · [Agent 使用指南](https://ladybox.chendahuang.com/docs/agent/) |
| 第一次安装、一键启动环境、按需配置代理与添加项目 | [开始使用](docs/getting-started.md) · [安装与首次启动](https://ladybox.chendahuang.com/docs/installation/) |
| 了解 Debian 13 隔离环境与自动设备身份 | [Debian 13 隔离环境](https://ladybox.chendahuang.com/docs/guest-systems/) |
| 导入代理订阅、配置链式代理、查看纯净度与出口规则 | [网络与代理](docs/guide/network.md) · [在线文档](https://ladybox.chendahuang.com/docs/network/) |
| 了解项目目录、双栏工作区、Diff 抽屉、终端与文件 | [项目、终端与文件](https://ladybox.chendahuang.com/docs/workbench/) |
| 了解原生内嵌隔离浏览器、Google 隔离登录、无痕会话与扩展 | [浏览器与网站数据](docs/guide/browser.md) · [在线文档](https://ladybox.chendahuang.com/docs/browser/) |
| 添加多个订阅、查看额度与一键切号 | [多账号与额度](docs/guide/accounts.md) · [在线文档](https://ladybox.chendahuang.com/docs/accounts/) |
| 了解模型供应商、虚拟 Git 身份与每一项设置 | [设置参考](https://ladybox.chendahuang.com/docs/settings/) |
| 了解存储迁移、算力配置、APFS 快照与升级卸载 | [维护、资源与数据](docs/guide/maintenance.md) · [在线文档](https://ladybox.chendahuang.com/docs/maintenance/) |
| 处理下载、启动、联网和登录问题 | [常见问题](docs/troubleshooting.md) · [故障排查](https://ladybox.chendahuang.com/docs/troubleshooting/) |
| 报告可复现问题或参与开源贡献 | [GitHub Issues](https://github.com/realchendahuang/LadyBox/issues) · [贡献指南](.github/CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md) · [安全报告](SECURITY.md) |

欢迎通过 Issue 或 Fork + Pull Request 一起打磨 LadyBox；涉及隔离绕过或凭据泄露等安全漏洞，请遵循 [SECURITY.md](SECURITY.md) 私下报告，切勿公开提交 Issue。

---

## ⭐ Star 趋势

<table>
  <tr>
    <td width="96" align="center">
      <img src="ui/src/assets/box-states/celebrating.webp" width="80" alt="撒花求 Star" />
    </td>
    <td>
      <strong>如果 LadyBox 帮你保住了一个 Claude 号、拦住了一次手滑 <code>rm -rf</code>，或者让你少折腾了一小时代理——</strong><br/>
      点右上角一颗 <strong>Star ⭐</strong>，看板娘今晚加鸡腿，达里奥看了都沉默 🍗✨
    </td>
  </tr>
</table>

<a href="https://www.star-history.com/#realchendahuang/LadyBox&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=realchendahuang/LadyBox&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=realchendahuang/LadyBox&type=Date" />
   <img alt="Star 趋势图" src="https://api.star-history.com/svg?repos=realchendahuang/LadyBox&type=Date" />
 </picture>
</a>

---

## 📜 来源、许可与致谢

LadyBox 基于 [Claude Cage](https://github.com/Lee-xeo/Claude-Cage) 和 [agent-vm](https://github.com/sylvinus/agent-vm) 二次开发。

项目主许可为 [MIT](LICENSE)。随附组件保留各自许可（包括 MIT 许可的 Electron、BSD-3-Clause 及开源组件许可的 Chromium、MPL-2.0 许可的 [noVNC](ui/vendor/novnc/LICENSE.txt)，以及作为独立可执行文件按 GPL-3.0 分发的 Mihomo）；请同时参阅 [NOTICE](NOTICE) · [第三方许可](THIRD_PARTY_LICENSES)。

LadyBox 是独立社区项目，与 Anthropic 无隶属关系。

### 参考与致谢

感谢以下项目为 LadyBox 提供基础能力或设计参考：

- [Claude Cage](https://github.com/Lee-xeo/Claude-Cage) & [agent-vm](https://github.com/sylvinus/agent-vm)：本项目的二次开发底座。
- [Code-Hex/vz](https://github.com/Code-Hex/vz)：Apple `Virtualization.framework` Go 绑定，驱动内置 Debian 13 ARM64 虚拟机与 `AF_VSOCK` / `virtiofs`。
- [gvisor-tap-vsock](https://github.com/containers/gvisor-tap-vsock)：虚拟机网络隔离能力。
- [go-qcow2reader](https://github.com/lima-vm/go-qcow2reader)：Debian 13 `qcow2` 云镜像读取与转换。
- [Electron](https://github.com/electron/electron)：macOS 桌面壳与宿主原生内嵌隔离 Chromium（`WebContentsView`）。
- [Mihomo](https://github.com/MetaCubeX/mihomo)：内置受管代理核心。
- [code-server](https://github.com/coder/code-server)：工作台内置编辑器引擎。
- [noVNC](https://github.com/novnc/noVNC)：备选远程显示与交互栈。
- [AIO Sandbox](https://github.com/agent-infra/sandbox)：工作环境和交互体验参考。
- [claude-switcher](https://github.com/YOURSJEYO/claude-switcher) 和 [Claude-Guardian](https://github.com/DUNHKpcc/Claude-Guardian)：网络检查与安全诊断方法参考。
- [claude-post-ban-cleanup](https://github.com/l2461090/claude-post-ban-cleanup)：只读盘点、保护用户资料与可恢复缓存清理的流程参考；独立实现。
