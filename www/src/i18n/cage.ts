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
    "专为防止封号串线与隔离本机隐私打造：多账号独立环境与出口、防泄露原生浏览器、宿主机密钥锁死，稳稳保住账号与本机文件。",
  home: "LadyBox",
  start: "快速开始",
  boundary: "使用边界",
  hero: "把 Claude 放进",
  heroAccent: "独立隔离环境",
  tagline: "稳住账号不串线，也守住本机安全",
  intro:
    "达里奥给中国开发者设了层层门槛，本机环境混用、出口漂移或切号串线随时可能触发封号。LadyBox 在你 Mac 上开一间干净的 Linux 隔离室——每个号走独立环境与代理，本机文件和 API 密钥留在门外，换国产或自定义模型也能随时切上。",
  requirements: "Apple Silicon · macOS 14+ · MIT 开源",
  artAlt: "LadyBox 独立隔离环境主视觉",
  why: "为什么需要 LadyBox",
  whyText:
    "直白说：达里奥治下的 Anthropic 一直在收紧中国开发者用 Claude 的口子。同一台电脑上，浏览器指纹、DNS/WebRTC 泄露、节点乱跳、多号共用本地目录——只要有一点露馅，辛苦养的号就可能一起封掉；同时让 AI 直接在本机跑，误删文件、泄露密钥也很难让人踏实。\n\n我们做 LadyBox 就图两件事：第一，尽可能保住号——每个订阅独享浏览环境与指定出口，屏蔽真实宿主机信息、杜绝未代理直连，把切号与环境关联引发的封号隐患压到最低。\n\n第二，哪怕只用国产或自定义模型，也绝不拿本机冒险——切去 DeepSeek、Kimi、GLM 或 Magpie 时，真实密钥死死锁在宿主机，项目只按文件夹授权。退能换模型，进能保住号。",
  keyFeatures: [
    "防串线多号隔离：每份订阅独享浏览环境与指定节点，降低连带封号风险。",
    "防泄露原生视窗：阻断本地 DNS、QUIC 与 WebRTC 泄露，出口表里如一。",
    "随时切自定义模型：内置 10 项预设与 Magpie 路由，真实密钥只留宿主机。",
    "随加随卸与快照兜底：按目录授权不碰私人盘，折腾坏了秒级回滚重来。",
  ] as readonly string[],
  whyNote:
    "说明：环境隔离与三路网络核验能大幅降低关联风险，但无法承诺平台一定不封号，也不能替代专业安全审计。",
  featureTitle: "它怎么帮你扛住这些麻烦",
  features: [
    [
      "一账号一空间，互不沾边",
      "每个官方订阅独占浏览资料与运行目录，可各自绑定固定节点，切号不串环境。",
    ],
    [
      "三路核验，绿灯才放行",
      "没配代理默认断网，绝不走本机直连；连上后从宿主机、终端与浏览器交叉确认不露馅再联网。",
    ],
    [
      "原生清晰浏览器，堵住暗门",
      "桌面端原生渲染隔离 Chromium，流畅不糊；强制拦截本地 DNS 解析与 WebRTC 探测。",
    ],
    [
      "不靠死一家，随时换模型",
      "一键接上 Magpie、DeepSeek、Kimi、GLM 等 10 项预设；密钥锁在宿主机，环境里读不到明文。",
    ],
    [
      "专注写代码的双栏工作台",
      "对话与代码同屏，⌘⇧E 一键展开完整 IDE；跨号续聊自动脱敏，不把上个号的信息带过去。",
    ],
    [
      "随手挂目录，翻车秒回滚",
      "按文件夹挂载项目并先扫敏感信息；APFS 秒级快照兜底，系统搞崩了几秒钟恢复。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  evidenceTitle: "防封与防泄露，靠核验不靠猜",
  evidenceLead:
    "开机默认断网。应用节点后，从宿主机、终端与内置浏览器三方交叉检查一遍，全部对齐才放行外网。",
  evidenceCards: [
    {
      badge: "默认断网 · 断流即熔断",
      title: "堵死最容易招致封号的直连泄露",
      summary: "节点一断立刻停网熔断，绝不切回本机宽带露馅。",
      items: [
        "公网流量强制走指定代理，节点断开立即熔断不回退",
        "DNS 走同一通道加密解析，屏蔽局域网探测与 UDP/IPv6",
        "三端交叉核对出口 IP、时区与系统语言，防止身份打架",
        "本机管理端口与私人目录隐身，代理密码不进入隔离环境",
      ],
    },
    {
      badge: "出口体检 · 分身防关联",
      title: "看清节点底细，分开养好每个号",
      summary: "哪个号走哪条线、出口干不干净，点开就能看见。",
      items: [
        "识别出口是住宅、机房还是常见代理段，避开高危节点",
        "多号各自记账固定出口，减少来回切线引发的连带风控",
        "挂载目录前先扫隐私片段，支持隔离环境虚拟 Git 署名",
        "随时用内置浏览器跑本地环境自检，所有信号清晰可查",
      ],
    },
  ] as readonly EvidenceCard[],
  evidenceNote: "所有检查反映当下真实网络与配置状态，不能承诺平台绝对不封号。",
  quickTitle: "快速开始",
  quickText: "不想手动折腾，直接把下面这段话发给本机 Agent，让它帮你装好并做一次体检：",
  prompt:
    "请阅读 https://ladybox.chendahuang.com/agent.md ，协助我下载校验、安装并检查 LadyBox。先定位本机 CLI 并通过 version、doctor、info 与 status 确认实际状态，再按需要初始化配置或启动隔离环境；完成后告诉我版本、环境状态，以及需要在桌面工作台中继续完成的模型供应商或代理配置。保留所有现有账户、项目和虚拟机数据。",
  quickNote:
    "注：软件自带代理核心与密钥桥接，不提供代理节点、额度或 Claude 号。用本机模型不用挂梯子；登录官方订阅请自备干净稳定的节点。",
  stepsTitle: "两步用起来",
  steps: [
    [
      "先离线启动，摸清底盘",
      "装好选定存储目录直接启动，不用配代理就能在纯离线 Debian 13 环境里写代码，或直连 Magpie 本机模型。",
    ],
    [
      "接节点或换模型，随时切换",
      "用云端 API 在设置里填密钥即可；要上 Claude 官方订阅，先导节点跑通三路绿灯再登录，稳稳不露馅。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  boundaryTitle: "用之前说清楚这四件事",
  boundaries: [
    [
      "共享项目是实时同步的",
      "放进工作间的文件夹和 Mac 原文件是同一份，增删改实时生效，记得配合 Git 提交。",
    ],
    [
      "同一配置共用系统环境",
      "同个工作台下的几个项目共用这套 Linux 系统与工具链，不重复套娃开多台虚拟机。",
    ],
    [
      "没配代理就坚决断网",
      "未开代理外网全关；开启代理后也不允许本机宽带兜底，全面阻断局域网访问。",
    ],
    [
      "降低风控，不代表免死金牌",
      "做好隔离能显著降低环境与出口泄露风险，但无法替你保证官方绝不封号，重要文件请勤备份。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  downloadTitle: "下载与安装",
  downloadText:
    "桌面端、虚拟环境与代理核心全部打进同一个包里，不用预装 Go、Docker 或第三方代理软件，下完即用。",
  downloadNote:
    "支持 Apple Silicon Mac（macOS 14+）。当前开源包采用 Ad-hoc 本地自签名（未经 Apple 商业公证）；核对 SHA256SUMS 后，首次打开如遇拦截请在「隐私与安全性」点「仍要打开」。",
  updateNote:
    "新版本发布会自动提醒；下载最新 .dmg 覆盖安装即可，原有配置、账号数据与虚拟磁盘完整保留。",
  docsTitle: "文档与开源仓库",
  communityText: "MIT 协议开源。如果帮你少踩了封号与隐私坑，欢迎点颗 Star 或提 Issue 交流。",
  docs: [
    {
      title: "交给助手自动完成下载校验与诊断",
      label: "Agent 使用指南",
      href: "https://ladybox.chendahuang.com/docs/agent/",
    },
    {
      title: "装好应用、起环境、挂项目与节点",
      label: "安装与首次启动",
      href: "https://ladybox.chendahuang.com/docs/installation/",
    },
    {
      title: "了解客机镜像、回退机制与设备身份",
      label: "Debian 13 隔离环境",
      href: "https://ladybox.chendahuang.com/docs/guest-systems/",
    },
    {
      title: "迁移目录、调配 CPU 内存与快照回滚",
      label: "维护、资源与数据",
      href: "https://ladybox.chendahuang.com/docs/maintenance/",
    },
    {
      title: "独立环境切号、查额度与风险账本",
      label: "多账号与额度",
      href: "https://ladybox.chendahuang.com/docs/accounts/",
    },
    {
      title: "解决打不开、拉镜像或联网校验异常",
      label: "故障排查",
      href: "https://ladybox.chendahuang.com/docs/troubleshooting/",
    },
  ] as readonly SiteDocLink[],
  licenseTitle: "来源与开源许可",
  licenseText:
    "基于 Claude Cage 与 agent-vm 演进，主体按 MIT 协议开源。随附组件保留各自原许可（Electron MIT、Chromium 相关许可、Geist 字体 SIL OFL 1.1、noVNC MPL-2.0、独立 GPL-3.0 分发的 Mihomo），详见仓库 NOTICE 与 THIRD_PARTY_LICENSES。",
  independent: "LadyBox 是独立社区开源项目，与 Anthropic 公司没有任何隶属、合作或授权关系。",
};

export const cageCopy: Record<CageLocale, typeof zhCopy> = {
  zh: zhCopy,
};
