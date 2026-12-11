import { languages, type CageLocale } from "./languages";

export { languages, type CageLocale } from "./languages";
export const locales = languages.map((language) => language.code);

export interface SiteDocLink {
  title: string;
  label: string;
  href: string;
}

export interface EvidenceCard {
  badge: string;
  title: string;
  summary: string;
  items: readonly string[];
}

const zhCopy = {
  ...languages[0],
  title: "LadyBox — 独立、安全的本机 Claude 隔离工作区",
  description:
    "把 Claude 放进独立的 Debian 13 ARM64 隔离环境，在同一原生桌面窗口中融合无外框 Claude Code 双栏工作区、宿主机原生内嵌隔离 Chromium、零密钥模型供应商桥接、持久终端与受管代理核心，守住本机文件、密钥与账号边界。",
  home: "LadyBox",
  start: "快速开始",
  boundary: "使用边界",
  hero: "把 Claude 放进",
  heroAccent: "独立隔离环境",
  tagline: "守住本机文件、凭据与账号边界",
  intro:
    "专为 Apple Silicon Mac 打造的开源隔离工作台：以原生虚拟化运行精简 Debian 13 环境，将无外框双栏工作区、原生内嵌隔离浏览器、零密钥模型供应商桥接、持久终端与受管代理核心收拢在同一窗口里。",
  requirements: "Apple Silicon · macOS 14+ · MIT Open Source",
  artAlt: "LadyBox 独立隔离环境主视觉",
  why: "为什么需要 LadyBox",
  whyText:
    "在日常使用 Claude Code 与隔离浏览时，账号会话、模型密钥、网络出口与宿主机文件往往互相牵连。LadyBox 将编码环境放入基于 Apple Virtualization.framework 的独立 Debian 13 虚拟机：同时支持官方订阅与自定义模型供应商物理隔离切换，搭配宿主机原生内嵌防泄露 Chromium 浏览器、默认离线或受管代理出站、零重启目录热插拔与前置 Git 隐私防护，完整守住宿主机边界。",
  keyFeatures: [
    "无外框 code-server 承载官方 anthropic.claude-code 双栏工作区，按 ⌘⇧E 一键切换完整 IDE；内置 Git Diff 审阅抽屉、跨账号对话上下文接力（自动脱敏）、拖拽附件与全局命令面板（⌘K）",
    "Electron 桌面壳直驱宿主机原生内嵌隔离 Chromium（WebContentsView），告别 VNC 画面压缩模糊；强制拦截本地 DNS、阻断 QUIC/WebRTC 泄露，Fail-Closed 经受管代理按账号出站并支持 VM localhost 白名单预览",
    "「设置 → 模型供应商」内置 Magpie 本机路由免代理直连及 DeepSeek、智谱 GLM、MiniMax、Kimi、阿里云百炼、火山方舟、OpenRouter 等 10 项预设，真实密钥仅留存宿主机并通过 AF_VSOCK 单端口桥接",
    "16 槽位原生 VirtioFS 零重启热插拔与父目录复用、前置 Git 隐私扫描与虚拟 Git 提交身份、多源出口 IP 纯净度情报（ipquery + RDAP）、单环境多账号隔离与 APFS 秒级快照回滚",
  ] as readonly string[],
  whyNote:
    "安全评分与网络检查展示当前配置与采样证据，无法承诺账户不受第三方平台限制，也不能替代完整安全审计。",
  featureTitle: "核心能力",
  features: [
    [
      "无外框 Claude Code 双栏工作区与效率工具",
      "默认以无外框 code-server 承载官方 anthropic.claude-code 扩展进行纯净对话，按 ⌘⇧E 一键展开完整 IDE；内置 Git Diff 审阅与单文件撤销抽屉、跨账号/供应商对话上下文接力（敏感凭据自动脱敏）、拖拽附件、全局命令面板（⌘K）与经典多标签 tmux 终端。",
    ],
    [
      "原生内嵌隔离 Chromium 浏览器",
      "基于 Electron 桌面壳内嵌隔离 Chromium（WebContentsView）原生高帧率渲染；强制阻断本地 DNS 解析、QUIC 与 WebRTC 泄露，全部公网流量经宿主机 Go Fail-Closed 代理按账号独立出站，仅白名单允许隔离环境 localhost 预览与 OAuth 回调经 AF_VSOCK 透传。",
    ],
    [
      "自定义模型供应商与零密钥安全桥接",
      "内置「设置 → 模型供应商」工作室，提供 Magpie 本机路由免代理直连以及 DeepSeek、智谱 GLM、MiniMax、Moonshot Kimi、阿里云百炼、火山方舟、OpenRouter、Anthropic API 等 10 项预设；真实密钥仅留存宿主机，经 AF_VSOCK 单端口安全桥接转发，并与官方订阅物理隔离。",
    ],
    [
      "零重启热插拔与项目隐私防护",
      "基于 Apple Virtualization.framework 原生支持 16 槽位 VirtioFS 零重启热插拔与父目录挂载复用，移除热插拔项目即时释放授权不断网；添加项目前自动完成 Git 隐私扫描、脱敏宿主机用户名路径、支持设置客机专属虚拟 Git 身份，并默认对 .git/hooks 与 .git/config 施加只读遮罩。",
    ],
    [
      "多源出口情报与动态满分安全评分",
      "内置 Mihomo 受管代理核心与动态满分安全评分，自动保障强制代理隔离、UDP / IPv6 阻断、加密 DNS 与宿主边界；结合 ipquery.io 与权威 RIR RDAP 识别机房/住宅/代理/原生 IP 与广播 IP，提供延迟测速与实时连接监控。",
    ],
    [
      "多账号隔离、APFS 秒级快照与空闲休眠",
      "每个官方 Claude 订阅独享独立浏览器 Partition 与运行命名空间，支持绑定专属出口节点、五小时 / 七天额度查询、出口 IP 风险账本与一键切号；搭配 Debian 13 ARM64 隔离环境（优先自动拉取已发布的 SHA-512 预烘焙镜像，未发布时自动回退官方 Debian 13 云镜像）、APFS 写时复制秒级快照回滚、空闲自动休眠与平滑时钟同步。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  evidenceTitle: "安全防护与三路网络核验",
  evidenceLead:
    "未配置代理时环境以本地离线模式运行、外网默认关闭；配置并应用代理节点后，依次从宿主机受管代理、隔离终端与内置浏览器三路核验关键安全信号，全部通过后才放行外网。",
  evidenceCards: [
    {
      badge: "基础防护 · 自动保障",
      title: "强制代理隔离与防泄露基线",
      summary: "无需手动折腾底层规则，启动即自动建立网络与宿主边界。",
      items: [
        "对外 IPv4 TCP 统一经所选代理节点出站，代理故障时自动熔断不直连回退",
        "业务 DNS 经同一代理转为加密 DoH，阻断公网 UDP / IPv6 / ICMP 与局域网直连",
        "宿主机、隔离终端与内置浏览器三路交叉核验出口 IP、时区与语言一致性",
        "屏蔽宿主机管理接口与私有目录，代理凭据仅留存宿主机私有配置不传入环境",
      ],
    },
    {
      badge: "进阶强化 · 动态满分按需点亮",
      title: "出口纯净度、多账号与项目安全防护",
      summary:
        "采用动态满分制（自动排除离线模式、Magpie 本机供应商与 Apple Silicon 虚拟化下不适用的项），结合日常编码场景按需强化。",
      items: [
        "融合 ipquery.io 与权威 RIR RDAP 识别住宅 / 机房 / 代理 / 原生与广播 IP，支持按节点绑定固定或地区出口规则",
        "多账号可选绑定专属出口节点并启用出口 IP 风险账本，避免同出口误切关联",
        "添加项目前自动完成 Git 隐私扫描，支持配置客机虚拟 Git 身份并对 .git/hooks 与 .git/config 施加只读遮罩",
        "支持在内置隔离浏览器中随时执行本地设备渲染自检或自行打开第三方检测页复核",
      ],
    },
  ] as readonly EvidenceCard[],
  evidenceNote:
    "网络检查展示当前配置与实时采样证据，无法保证账户不受平台限制，也不能替代完整的虚拟化安全审计。",
  quickTitle: "快速开始",
  quickText: "如果你习惯让外部 Agent 协助完成下载校验、安装与环境检查，可以直接复制以下指令：",
  prompt:
    "请阅读 https://ladybox.chendahuang.com/agent.md ，协助我下载校验、安装并检查 LadyBox。先定位本机 CLI 并通过 version、doctor、info 与 status 确认实际状态，再按需要初始化配置或启动隔离环境；完成后告诉我版本、环境状态，以及需要在桌面工作台中继续完成的模型供应商或代理配置。保留所有现有账户、项目和虚拟机数据。",
  quickNote:
    "LadyBox 内置代理核心与宿主机模型供应商桥接，不提供代理服务、模型额度或 Claude 账户。本地离线开发及接入 Magpie 等本机网关无需配置外网代理或官方订阅；登录官方 Claude 账号或经代理访问云端服务前，请自备可用的 Clash / Mihomo YAML 订阅、本地配置或 HTTP / SOCKS5 / SSH 节点。",
  stepsTitle: "两步上手",
  steps: [
    [
      "一键启动隔离环境（默认离线可用）",
      "安装打开后无需先配代理，直接点击「启动隔离环境」即可自动拉取经 SHA-512 校验的预烘焙镜像（若尚未发布预烘焙条目，则无缝回退至官方 Debian 13 ARM64 云镜像并自动准备组件）；外网默认关闭且零本机直连泄露，可立即热插拔添加项目、使用无外框双栏工作区与持久终端，并在「设置 → 模型供应商」免代理直连 Magpie 等本机网关。",
    ],
    [
      "按需配置自定义供应商或官方订阅代理",
      "使用云端 API 时可在「设置 → 模型供应商」直接启用 DeepSeek、智谱 GLM、MiniMax、Kimi、OpenRouter 等 10 项预设；如需登录官方 Claude 订阅或访问 claude.ai，请前往「设置 → 网络与代理」导入并应用节点，通过三路网络检查后即可在双栏工作区或终端完成授权。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  boundaryTitle: "使用前了解这些边界",
  boundaries: [
    [
      "共享目录实时生效",
      "授权共享的项目目录中，修改与删除会直接影响本机原文件。请配合版本控制或备份使用，并及时核对提交结果。",
    ],
    [
      "同环境项目共享基础空间",
      "同一份 LadyBox 配置下的项目共用 Debian 13 隔离环境、工具链与文件系统，项目之间不单独划分虚拟机。",
    ],
    [
      "网络出站约束",
      "未配置代理时外网保持关闭、绝不回退本机直连；应用代理后默认公网出站支持 IPv4 TCP，DNS 经同一代理转发，公网 UDP、IPv6、ICMP 及宿主机与局域网直连默认受限（自定义模型供应商仅经宿主机受控单端口桥接转发至单一目标）。",
    ],
    [
      "客观评估安全检查",
      "安全评分与网络检查反映当前配置与采样证据，无法保证账户不会受到平台限制，也不能替代完整的安全审计。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  downloadTitle: "下载与安装",
  downloadText:
    "安装包随附 Electron 桌面壳（内置宿主机原生隔离 Chromium）、Go 工作台后端与 Mihomo 代理核心，无需预先安装 Go、Node.js、Docker 或 Clash。首次创建环境时优先自动拉取已发布的 SHA-512 预烘焙镜像，否则无缝回退至经 SHA-512 校验的官方 Debian 13 ARM64 云镜像并自动准备组件。",
  downloadNote:
    "支持 Apple Silicon Mac（macOS 14+）。当前开源发版采用 Ad-hoc 签名（无 Apple 公证），核对 SHA256SUMS 后如遇系统拦截请在「隐私与安全性」点击「仍要打开」。",
  updateNote:
    "支持应用内自动发现新版本（Ad-hoc 开源版引导从 GitHub Releases 下载 .dmg 核验 SHA256SUMS 后覆盖升级；Developer ID 公证版可应用内原子替换与自动回滚）；更新与卸载均保留全部个人数据与虚拟磁盘。",
  docsTitle: "文档与社区",
  communityText:
    "LadyBox 以 MIT 协议开源，欢迎 Star、反馈问题，或通过 Fork & Pull Request 一起改进。",
  docs: [
    {
      title: "让自己的 Agent 下载、校验、安装和排查 LadyBox",
      label: "Agent 使用指南",
      href: "https://ladybox.chendahuang.com/docs/agent/",
    },
    {
      title: "第一次安装、一键启动环境、按需配置代理与添加项目",
      label: "安装与首次启动",
      href: "https://ladybox.chendahuang.com/docs/installation/",
    },
    {
      title: "了解 Debian 13 隔离环境、镜像回退机制与自动设备身份",
      label: "Debian 13 隔离环境",
      href: "https://ladybox.chendahuang.com/docs/guest-systems/",
    },
    {
      title: "了解存储迁移、算力配置、快照与升级卸载",
      label: "维护、资源与数据",
      href: "https://ladybox.chendahuang.com/docs/maintenance/",
    },
    {
      title: "添加多个订阅、查看额度与一键切号",
      label: "多账号与额度",
      href: "https://ladybox.chendahuang.com/docs/accounts/",
    },
    {
      title: "处理下载、启动、联网和登录问题",
      label: "故障排查",
      href: "https://ladybox.chendahuang.com/docs/troubleshooting/",
    },
  ] as readonly SiteDocLink[],
  licenseTitle: "来源与许可",
  licenseText:
    "LadyBox 基于 Claude Cage 和 agent-vm 二次开发。\n项目主许可为 MIT。随附组件保留各自许可（含 Electron MIT、Chromium BSD/第三方组件、Geist / Geist Mono 字体 SIL OFL 1.1、noVNC MPL-2.0，以及作为独立可执行文件按 GPL-3.0 分发的 Mihomo）；详情参阅仓库内 NOTICE 与 THIRD_PARTY_LICENSES。",
  independent: "LadyBox 是独立社区项目，与 Anthropic 无隶属关系。",
};

export const cageCopy: Record<CageLocale, typeof zhCopy> = {
  zh: zhCopy,
};
