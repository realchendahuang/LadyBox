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
    "给 Apple Silicon Mac 上的 Claude Code 配一间干净独立的 Debian 13 工作间：双栏编码、原生内嵌浏览器、宿主机密钥隔离、多账号分身与可控代理收拢在同一扇窗口里，守住本机文件与账号边界。",
  home: "LadyBox",
  start: "快速开始",
  boundary: "使用边界",
  hero: "把 Claude 放进",
  heroAccent: "独立隔离环境",
  tagline: "干活在隔离环境里，钥匙和底线留在本机",
  intro:
    "专为 Apple Silicon Mac 设计的开源隔离工作台。一键启动独立的轻量 Debian 13 虚拟机，把双栏 Claude Code、原生防泄露浏览器、多账号切换与托管代理放进同一扇窗口，不用再担心误删本机文件或泄露密钥。",
  requirements: "Apple Silicon · macOS 14+ · MIT 开源",
  artAlt: "LadyBox 独立隔离环境主视觉",
  why: "为什么需要 LadyBox",
  whyText:
    "直接在本机跑 Claude Code 时，总有些地方让人不太踏实：它能不能看见我不希望暴露的目录、API Key 要不要留进环境变量里、切换订阅或代理时会不会互相串线？\n\nLadyBox 用 macOS 原生虚拟化替你划清边界——工作间里只放当前要写的项目和顺手的开发工具；真正的模型密钥、代理账号与宿主机私有目录，从一开始就留在外面。",
  keyFeatures: [
    "开箱就是顺手的工作区：无外框双栏对话与代码编辑同屏呈现，按 ⌘⇧E 随时展开完整 IDE，配好持久 tmux 终端和 Git Diff 审阅抽屉。",
    "不糊不卡的原生隔离浏览器：桌面端原生渲染隔离 Chromium，看本地预览流畅跟手；自动拦截本地 DNS、QUIC 与 WebRTC 泄露，告别远程桌面的模糊与延迟。",
    "密钥与账号各走各的门：接入 DeepSeek、Kimi、GLM 或 Magpie 等自定义供应商时，真实 API Key 始终锁在宿主机；多个官方订阅各自独立运行、互不串线。",
    "项目随加随卸，不怕翻车：随时把本地文件夹挂进环境、无需重启；系统折腾坏了有 APFS 秒级快照随时回滚，空闲自动休眠不占多余电量和内存。",
  ] as readonly string[],
  whyNote:
    "注：内置网络检查与安全评分用于帮你看清当前配置状态，无法代替完整的安全审计，也不能承诺第三方平台不限流或封号。",
  featureTitle: "核心能力",
  features: [
    [
      "专注写代码的双栏工作区",
      "默认用轻量无外框界面承担对话与文件操作，按 ⌘⇧E 就能切回完整 IDE；支持拖拽传图、Git Diff 单文件撤销、跨账号续聊自动脱敏和 ⌘K 命令面板。",
    ],
    [
      "高清跟手的原生隔离浏览器",
      "告别模糊卡顿的 VNC 网页窗口，由宿主桌面壳原生内嵌隔离 Chromium。严格屏蔽本地 DNS 与 WebRTC 泄露，同时允许安全预览隔离环境里的 localhost 页面。",
    ],
    [
      "宿主机托管密钥，客机零密钥运行",
      "内置 Magpie 本机路由以及 DeepSeek、GLM、MiniMax、Kimi、百炼、火山方舟、OpenRouter 等 10 项预设。真实密钥只保存在宿主机，经受控桥接转发请求，环境里读不到明文。",
    ],
    [
      "目录热插拔与 Git 隐私把关",
      "依托 macOS 原生 VirtioFS 随时挂载或移出项目目录，不中断当前任务与网络。挂载前先扫描常见隐私风险、替换宿主机路径用户名，并默认只读保护 .git/hooks。",
    ],
    [
      "默认离线，代理状态心里有数",
      "没配代理就保持本地断网、绝不走宿主机直连；连上 Mihomo 托管代理后，接入多源出口 IP 检测与节点测速，实时看清出口类型、延迟和安全基线。",
    ],
    [
      "多账号隔离与秒级快照兜底",
      "每个官方订阅拥有独立的浏览器数据与环境空间，可绑定各自代理节点与风险账本；配合 Debian 13 ARM64 环境与 APFS 秒级快照，系统折腾坏了随时一键恢复。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  evidenceTitle: "安全防护与三路网络核验",
  evidenceLead:
    "没配置代理时，环境默认完全离线、外网保持关闭；应用代理后，LadyBox 会从宿主机、隔离终端与内置浏览器三个视角交叉核验一次，确认不泄露、出口一致才放行联网。",
  evidenceCards: [
    {
      badge: "基础防护 · 自动保障",
      title: "开机即用的隔离底线",
      summary: "不用手写复杂的防火墙规则，默认就能把常见泄露口堵住。",
      items: [
        "公网 IPv4 流量统一走你指定的代理节点，节点断开立即熔断，不会偷偷切回直连",
        "DNS 查询随同一通道加密解析，默认屏蔽公网 UDP、IPv6、ICMP 与局域网直连",
        "宿主机代理、隔离终端与内置浏览器三方比对出口 IP、时区和语言，避免身份打架",
        "自动屏蔽宿主机管理端口与私有目录，代理订阅和密码都不会进入隔离环境",
      ],
    },
    {
      badge: "进阶强化 · 动态满分按需点亮",
      title: "贴合日常开发的进阶防护",
      summary: "评分会根据当前模式（离线 / 本机模型 / 在线代理）动态计算，不给无关的虚分。",
      items: [
        "结合 ipquery.io 与权威 RIR RDAP 识别住宅、机房、代理与广播 IP，按需给节点定规矩",
        "多账号支持分别绑定专属出口节点并记录出口使用账本，降低切号关联误伤",
        "挂载项目前先扫描敏感片段，可选配置客机虚拟 Git 提交身份并与本机配置隔离",
        "随时在内置隔离浏览器跑一次本地环境自检，或自行打开第三方页面抽查验证",
      ],
    },
  ] as readonly EvidenceCard[],
  evidenceNote:
    "以上检查仅反映当下的网络路径与配置证据，不能替代专业的安全审计，也无法保证第三方平台账号绝对不受限制。",
  quickTitle: "快速开始",
  quickText:
    "不想自己手动折腾安装和体检？把下面这段指令交给你的本地 Agent，让它帮你装好并核对状态：",
  prompt:
    "请阅读 https://ladybox.chendahuang.com/agent.md ，协助我下载校验、安装并检查 LadyBox。先定位本机 CLI 并通过 version、doctor、info 与 status 确认实际状态，再按需要初始化配置或启动隔离环境；完成后告诉我版本、环境状态，以及需要在桌面工作台中继续完成的模型供应商或代理配置。保留所有现有账户、项目和虚拟机数据。",
  quickNote:
    "提示：LadyBox 自带代理核心与密钥桥接能力，本身不提供代理节点、模型额度或 Claude 账号。本地离线开发及直连 Magpie 等本机网关不需要外部代理；使用官方订阅或云端服务前，请自备可用的代理订阅、本地配置或节点。",
  stepsTitle: "两步就能开工",
  steps: [
    [
      "装好直接启，默认离线就能用",
      "打开应用、选好数据目录后点击「启动隔离环境」，会自动拉取并校验配套好的 Debian 13 ARM64 环境。不用提前配置外网代理，马上就能挂入项目写代码、开终端，或者在「设置 → 模型供应商」里直连 Magpie 等本机模型。",
    ],
    [
      "按需接上云端模型或官方订阅",
      "用云端 API 可在「设置 → 模型供应商」挑一个现成预设填入密钥；要登录 Claude 官方订阅或用隔离浏览器上网，去「设置 → 网络与代理」导入节点并应用，三路检查绿灯后就能安心授权使用。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  boundaryTitle: "用之前，先知道这四件事",
  boundaries: [
    [
      "挂进去的项目文件是真实同步的",
      "你在隔离环境里修改或删除共享目录的文件，宿主机原文件会实时跟着变。建议始终配合 Git 使用，动手前做好提交。",
    ],
    [
      "同一份配置共用一个环境空间",
      "你在同一工作台下添加的几个项目共用这套 Debian 13 系统与工具链，项目与项目之间不会再各自套娃开虚拟机。",
    ],
    [
      "联网按开关和策略走，绝不兜底回直连",
      "没开代理时对外断网；开启代理后支持常规 IPv4 TCP 与加密 DNS，公网 UDP、IPv6 与局域网访问默认阻断（自定义模型通过宿主机单端口受控桥接转发）。",
    ],
    [
      "检查指标诚实可用，但不打包票",
      "安全评分和网络检测如实反馈当前配置与实时采样情况，无法保证任何账号绝对不被风控，也请勿当作万能盾牌。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  downloadTitle: "下载与安装",
  downloadText:
    "桌面端、隔离工作台内核和 Mihomo 代理已经全部打进同一个安装包里，Mac 上不用提前装 Go、Node.js、Docker 或第三方代理工具。首次启动环境会自动拉取并校验系统镜像，免去手动配置。",
  downloadNote:
    "适用于 Apple Silicon Mac（macOS 14+）。当前开源版本采用 Ad-hoc 本地自签名（未经 Apple 公证），校验 SHA256SUMS 一致后首次打开如遇系统提示，前往「系统设置 → 隐私与安全性」点一下「仍要打开」即可。",
  updateNote:
    "应用内置新版发现提醒：Ad-hoc 开源版可跳转到 GitHub Releases 下载新版 .dmg 核对校验值后直接覆盖安装；接入 Developer ID 公证的构建则支持应用内自动校验替换。无论哪种升级或卸载方式，你的配置、账号与虚拟磁盘都会完整留着。",
  docsTitle: "文档与开源社区",
  communityText:
    "LadyBox 采用 MIT 协议完全开源，欢迎在 GitHub 点个 Star、提 Issue 反馈使用问题，或直接发 PR 一起打磨。",
  docs: [
    {
      title: "交给自己的 Agent 自动完成下载校验、安装与诊断",
      label: "Agent 使用指南",
      href: "https://ladybox.chendahuang.com/docs/agent/",
    },
    {
      title: "从零装好应用、启动隔离环境、挂上项目与节点",
      label: "安装与首次启动",
      href: "https://ladybox.chendahuang.com/docs/installation/",
    },
    {
      title: "了解客机系统准备、镜像校验与本机环境持久化",
      label: "Debian 13 隔离环境",
      href: "https://ladybox.chendahuang.com/docs/guest-systems/",
    },
    {
      title: "磁盘位置迁移、CPU 内存调整、APFS 快照与覆盖升级",
      label: "维护、资源与数据",
      href: "https://ladybox.chendahuang.com/docs/maintenance/",
    },
    {
      title: "管理多个订阅、切号防串线，以及额度与账本查看",
      label: "多账号与额度",
      href: "https://ladybox.chendahuang.com/docs/accounts/",
    },
    {
      title: "打不开、拉镜像失败或网络核验不通过时先看这里",
      label: "故障排查",
      href: "https://ladybox.chendahuang.com/docs/troubleshooting/",
    },
  ] as readonly SiteDocLink[],
  licenseTitle: "开源致谢与许可",
  licenseText:
    "LadyBox 基于 Claude Cage 与 agent-vm 持续演进。\n项目主体采用 MIT 协议开源，随包分发的组件保留各自原许可（含 Electron MIT、Chromium 及第三方组件、Geist / Geist Mono 字体 SIL OFL 1.1、noVNC MPL-2.0 与以 GPL-3.0 独立分发的 Mihomo）；完整清单详见仓库内 NOTICE 与 THIRD_PARTY_LICENSES。",
  independent: "LadyBox 是独立开源社区项目，与 Anthropic 没有隶属或合作关系。",
};

export const cageCopy: Record<CageLocale, typeof zhCopy> = {
  zh: zhCopy,
};
