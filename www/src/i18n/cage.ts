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
    "受够了达里奥针对中国用户动辄封号？基于 Claude Cage 深度魔改，面向中国开发者把 Claude 关进独立 Linux 笼子：死堵直连泄露、一账号一环境分身、原生隔离浏览器、本机密钥零落地。",
  home: "LadyBox",
  start: "快速开始",
  boundary: "使用边界",
  hero: "把 Claude 放进",
  heroAccent: "独立隔离环境",
  tagline: "把 Claude 关进笼子——专防封号，也守住本机",
  intro:
    "受够了达里奥仇视中国开发者、动辄限流封号，也受够了折腾 VPS 和指纹浏览器？基于 Claude Cage 深度魔改，LadyBox 在你 Mac 上用轻量 Linux 笼子把 Claude 关起来：死磕直连防泄露、一号一环境分身与本机密钥零落地，进能保住账号，退也能随时切去国产模型。",
  requirements: "Apple Silicon · macOS 14+ · MIT 开源",
  artAlt: "LadyBox 独立隔离环境主视觉",
  why: "为什么需要 LadyBox",
  whyText:
    "作为一个只想老老实实用 Claude 写代码的中国开发者，受够了达里奥和 Anthropic 层层设卡、动不动封号清零：同一台电脑上，IP 抖一下、DNS 或 WebRTC 露个马脚、多个号共用本地目录，辛苦养的号就可能一锅端；同时直接让 AI 在宿主机跑，误删文件、泄掉密钥也实在让人睡不安稳。\n\n我们基于开源项目 Claude Cage 做了这版面向 Apple Silicon Mac 的深度魔改——核心就一件事：把 Claude 关进笼子里干活。它只配待在一个独立的 Debian 13 隔离空间，所有流量死死卡在你选好的代理隧道上，节点一断立刻掐网，绝不碰你本机宽带。\n\n相比原版，LadyBox 还补齐了原生桌面直驱隔离浏览器（不再用卡顿模糊的远程桌面）、一订阅一分身的独立环境，以及「随时换模型」的宿主机零密钥桥接：真不想忍官方气了，DeepSeek、Kimi、GLM、Magpie 一键切走照常写代码，密钥永远锁在自己 Mac 里。",
  keyFeatures: [
    "把出口锁进笼子：不配代理坚决断网，断线瞬间熔断，公网 UDP、IPv6 与本地 DNS 一律拦截。",
    "一账号一笼子：每个订阅独占浏览器配置与运行目录，可单独绑定固定节点，切号不串线。",
    "原生高清隔离视窗：宿主机原生渲染隔离 Chromium，跟手不糊，同时堵死 WebRTC 与指纹露馅。",
    "退能切国产，密钥不进笼：内置 10 项模型预设与 Magpie 本机路由，真实 Key 只留在宿主机。",
  ] as readonly string[],
  whyNote:
    "说明：环境隔离与三路网络核验能大幅降低关联与泄露封号风险，但无法承诺平台 100% 不封号，也不能替代专业安全审计。",
  featureTitle: "关进笼子之后，能帮你扛住什么",
  features: [
    [
      "官方号与国产模型随时换",
      "既能开独立环境稳跑 Claude 官方订阅，也能一键切 Magpie、DeepSeek、Kimi、GLM 等 10 项预设。",
    ],
    [
      "三路核验，绿灯才放行",
      "默认断网起步；连上代理后同步核对宿主机、终端和浏览器出口，确认不漏真 IP 才联网。",
    ],
    [
      "原生隔离浏览器，告别 VNC 卡糊",
      "Electron 原生渲染隔离 Chromium，流畅清晰；照样挡住本地 DNS、QUIC 与 WebRTC 泄露。",
    ],
    [
      "双栏写代码，跨号续聊不泄密",
      "对话和代码区同屏，⌘⇧E 一键展完整 IDE；换号接着聊时自动把上个号的凭据脱敏。",
    ],
    ["只放你交过去的项目目录", "VirtioFS 随时热插拔本地文件夹，放行前先扫隐私隐患，私人盘不沾边。"],
    [
      "秒级快照托底，系统随便折腾",
      "APFS 写时复制几秒退回上一个完好状态；闲置自动休眠，不后台狂吃电。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  evidenceTitle: "防封不是靠玄学，全靠三路硬校验",
  evidenceLead:
    "抓封号看的就是出口漂移、DNS 泄露、时区打架和环境关联。LadyBox 开机先断网，配好节点后从宿主机、终端与浏览器三端验明正身才放行。",
  evidenceCards: [
    {
      badge: "默认断网 · 断流熔断",
      title: "堵死最致命的直连泄露",
      summary: "节点一断立刻掐网熔断，绝不切回国内宽带露馅。",
      items: [
        "公网流量强制走指定代理，代理挂了直接断网不回退",
        "DNS 走同一隧道加密出去，屏蔽局域网探测与 UDP/IPv6",
        "三端交叉核对出口 IP、时区与系统语言，防止指纹打架",
        "本机管理口与私人目录隐身，代理密码不进入笼子",
      ],
    },
    {
      badge: "出口体检 · 一号一界",
      title: "挑对干净节点，养好每个独立号",
      summary: "哪条线是住宅 IP、哪条是垃圾机房段，一眼看穿。",
      items: [
        "多源识别住宅、机房与常见代理属性，帮避开高危垃圾线",
        "多号各自记账固定出口，减少来回切线引发的关联风控",
        "挂载目录前先扫敏感片段，支持隔离环境虚拟 Git 署名",
        "随时用内置浏览器跑本地环境自检，拒搞黑盒盲用",
      ],
    },
  ] as readonly EvidenceCard[],
  evidenceNote: "以上检查如实反映当下网络与配置状态，不能承诺平台绝对不封号。",
  quickTitle: "快速开始",
  quickText: "把这句话丢给你的本地 Agent（只要不是刚被限流的 Claude 就行），让它帮你装好体检：",
  prompt:
    "请阅读 https://ladybox.chendahuang.com/agent.md ，协助我下载校验、安装并检查 LadyBox。先定位本机 CLI 并通过 version、doctor、info 与 status 确认实际状态，再按需要初始化配置或启动隔离环境；完成后告诉我版本、环境状态，以及需要在桌面工作台中继续完成的模型供应商或代理配置。保留所有现有账户、项目和虚拟机数据。",
  quickNote:
    "项目本身不卖节点、不卖号。接 Magpie 或国产模型不用梯子；用 Claude 官方订阅请自备一条干净稳定的代理节点。",
  stepsTitle: "两步把 Claude 关进笼子",
  steps: [
    [
      "装好起笼，先在纯离线环境试手",
      "选好数据目录直接拉起轻量 Debian 13 隔离环境，不用先配代理就能写代码、开终端或直连本机模型。",
    ],
    [
      "导干净节点或切国产模型",
      "用云端 API 去设置填 Key 即可；上 Claude 官方号先导节点跑通三路绿灯再授权，少走弯路少封号。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  boundaryTitle: "进笼之前，先说清这四条",
  boundaries: [
    [
      "放进去的项目文件实时同步",
      "笼子里修改和删除共享文件夹会直接落在 Mac 原目录上，配合 Git 勤提交留底。",
    ],
    [
      "同一配置共用这套 Linux 系统",
      "同个工作台里挂入的几个项目共用这套 Debian 13 与工具链，不重复套娃开多套虚拟机。",
    ],
    ["没配代理就坚决断网", "未开代理绝不出网；开了代理也不让本机宽带兜底，隔断局域网与直连访问。"],
    [
      "能大幅防关联，但没免死金牌",
      "做好隔离与三路校验能显著降低封号风险，但无法替官方打包票，重要成果记得多备份。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  downloadTitle: "下载与安装",
  downloadText:
    "桌面端、虚拟环境与代理核心全部打在一个安装包里，不用预装 Go、Docker 或第三方代理软件，下完即用。",
  downloadNote:
    "支持 Apple Silicon Mac（macOS 14+）。当前开源包采用 Ad-hoc 本地自签名（未经 Apple 商业公证）；核对 SHA256SUMS 后，首次打开如被拦截请在「隐私与安全性」点「仍要打开」。",
  updateNote:
    "新版本发布会自动提醒；下载最新 .dmg 覆盖安装即可，原有配置、账号数据与虚拟磁盘完整保留。",
  docsTitle: "文档与开源仓库",
  communityText: "MIT 协议开源。如果帮你躲过了几波封号，欢迎点颗 Star 或提 Issue 一起打磨。",
  docs: [
    {
      title: "交给助手自动下载校验、安装与自检",
      label: "Agent 使用指南",
      href: "https://ladybox.chendahuang.com/docs/agent/",
    },
    {
      title: "装好应用、起笼、挂项目与导入节点",
      label: "安装与首次启动",
      href: "https://ladybox.chendahuang.com/docs/installation/",
    },
    {
      title: "了解客机镜像、回退与设备信息",
      label: "Debian 13 隔离环境",
      href: "https://ladybox.chendahuang.com/docs/guest-systems/",
    },
    {
      title: "迁移目录、调算力与秒级快照回滚",
      label: "维护、资源与数据",
      href: "https://ladybox.chendahuang.com/docs/maintenance/",
    },
    {
      title: "一号一环境切号、查额度与风险账本",
      label: "多账号与额度",
      href: "https://ladybox.chendahuang.com/docs/accounts/",
    },
    {
      title: "解决打不开、拉镜像或联网校验失败",
      label: "故障排查",
      href: "https://ladybox.chendahuang.com/docs/troubleshooting/",
    },
  ] as readonly SiteDocLink[],
  licenseTitle: "脱胎与开源致谢",
  licenseText:
    "LadyBox 基于 Lee-xeo/Claude-Cage 与 agent-vm 深度魔改，主体按 MIT 协议开源。随附组件保留各自原许可（Electron MIT、Chromium 相关许可、Geist 字体 SIL OFL 1.1、noVNC MPL-2.0、独立 GPL-3.0 分发的 Mihomo），详见仓库 NOTICE 与 THIRD_PARTY_LICENSES。",
  independent: "LadyBox 是独立社区开源项目，与 Anthropic 公司没有任何隶属、合作或授权关系。",
};

export const cageCopy: Record<CageLocale, typeof zhCopy> = {
  zh: zhCopy,
};
