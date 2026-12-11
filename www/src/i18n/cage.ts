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
    "灵感来自达里奥·阿莫代伊与 Anthropic 对安全与人类创造力的共同坚持：为 Mac 上的 Claude 配一间独立干净的工作间，把效率交给你，把本机文件、密钥与边界稳稳守住。",
  home: "LadyBox",
  start: "快速开始",
  boundary: "使用边界",
  hero: "把 Claude 放进",
  heroAccent: "独立隔离环境",
  tagline: "边界越清楚，越敢放手去创造",
  intro:
    "Anthropic 与达里奥·阿莫代伊常提到一个信念：强大的 AI 与可靠的安全边界从来不是对手——清晰真实的护栏，才是人类敢于放心释放创造力的前提。LadyBox 想把这个理念落回你每天面对的桌面：为 Mac 上的 Claude 辟出一间干净独立的小工作间，让你放心放手把活交给它，不必为本机的私人文件、密钥与生活边界悬着心。",
  requirements: "Apple Silicon · macOS 14+ · MIT 开源",
  artAlt: "LadyBox 独立隔离环境主视觉",
  why: "为什么需要 LadyBox",
  whyText:
    "当 AI 真正开始动手写代码、改文件、跑命令、查网页时，能力越强，坐在电脑前的我们反而越容易有一丝忐忑：它工作的地方，和我的私人生活混在同一个系统里吗？万一它误删了桌面上不该碰的文件怎么办？我的模型密钥、浏览器登录状态和私人目录，会不会一并暴露在外？\n\n于是很多人陷入一种拉扯：要么紧绷神经、每一条命令都停下来点确认，把好不容易攒起来的心流打得支离破碎；要么闭上眼睛全盘放行，拿自己的隐私和资产去赌运气。\n\n达里奥·阿莫代伊在《Machines of Loving Grace》以及 Anthropic 倡导的「负责任地扩展（Responsible Scaling）」里，反复讲清过同一件事：我们建立防护与边界，不是为了让技术畏手畏脚、阻碍进步，恰恰是为了扫清后顾之忧，让 AI 真正成为放大人类自由与创造力的「深情恩典的机器」。\n\n这就是我们做 LadyBox 的全部理由——不依赖 AI 口头保证「我不会乱动」，而是真正用结构性的边界替它在电脑里安一间独立工作室。里面放满它顺手的开发工具与你亲手交过去的项目；真正的钥匙、个人账号与私人生活，始终安稳留在门外。",
  keyFeatures: [
    "效率与从容不必二选一：独立的 Linux 编码空间与顺手工具一起备妥，把整件任务交给 Claude 推进，再也不用为了防误触而反复打断心流。",
    "信任来自看得见的边界：真正值钱的密钥与个人目录从一开始就不放进工作间，哪怕里面折腾得天翻地覆，门外的本机资产依旧安然无恙。",
    "让不同的工作与身份各得其所：日常开发、实验探索、不同订阅账号与浏览环境各自独立呼吸，不再互相串味，每一次切换都从干净之处出发。",
    "留有退路，才真正敢探索：有秒级系统快照在背后兜底，项目目录也能随时挂上或撤回，不怕试错弄乱环境，人才敢大胆把最难的事交给 AI。",
  ] as readonly string[],
  whyNote:
    "我们也同样相信「诚实」本身就是安全感的一半：任何桌面隔离工具都不能代替专业安全审计，也无法承诺第三方平台不限流；LadyBox 做的，是把能隔离、能核验的边界坦诚摆在你眼前。",
  featureTitle: "我们为你的日常创造守护什么",
  features: [
    [
      "沉浸而不割裂的陪伴空间",
      "推开就是干净的双栏对话与代码区，想看全貌时轻按 ⌘⇧E 展开完整编辑器；随时拖拽图片、回溯每行改动、把跨账号的思路顺畅接上——让注意力长久停留在作品本身。",
    ],
    [
      "清晰跟手，却不留尾巴的视窗",
      "看本地网页预览像原生应用般细腻顺滑，告别过去远程桌面的模糊与拖影；与此同时替你挡住多余的本地探测和隐私泄露，看网页也用得坦然。",
    ],
    [
      "锁和钥匙，始终攥在你手里",
      "不管你连接 DeepSeek、Kimi、智谱、百炼还是本机模型路由，真实密钥永远只保存在你的 Mac 上，不会流进工作间里。把算力大方交出去，把门锁牢牢留给自己。",
    ],
    [
      "只把当前想共事的那扇门打开",
      "正在忙哪份代码，就随手把哪个文件夹放进工作间，做完即刻收回、不用重启整台环境。放行前先帮你扫一遍常见隐私隐患，守住不愿被带走的个人痕迹。",
    ],
    [
      "先安静离线，再看清去向地连网",
      "没有经过你的点头，工作间对外始终安静断网，绝不擅自搭便车走你的本机网络；接入代理后还能看清出口类型与延迟，去往何处心里清清楚楚。",
    ],
    [
      "各安其位，也永远留有一张安全网",
      "每个官方订阅都有自己干净的浏览资料与活动空间，彼此互不打扰；加上秒级快照兜底，就算实验时把系统彻底折腾坏，几秒钟也能回到安稳的起点。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  evidenceTitle: "不靠口头承诺，让边界眼见为实",
  evidenceLead:
    "正如 Anthropic 强调安全不该停留在口头倡议、而要落入可验证的机制里，LadyBox 也不要求你凭感觉信任。每一次连网之前，系统都会帮你从里外三方交叉看一遍底线是否稳固，全部亮起绿灯才真正放行。",
  evidenceCards: [
    {
      badge: "默认基线 · 静默守门",
      title: "在你看不见的地方守住底线",
      summary: "不需要你记住一串串枯燥的网络名词或防火墙规则，从启动的那一刻起，底线已经立好。",
      items: [
        "未配置代理时对外完全断网；使用代理时若节点中断立刻熔断，绝不私自切回本机网络顶替",
        "域名查询随主通道加密送出，同时把局域网试探和不必要的底层通路挡在门外",
        "宿主机代理、工作间终端与内置浏览器三处相互对照出口与时区环境，避免身份露馅",
        "本机管理端口、代理密码和你的私有目录全程不可见，不把宿主机秘密带进环境半步",
      ],
    },
    {
      badge: "诚实评估 · 贴合你的当下方式",
      title: "不给虚分，只讲真实当下状态",
      summary:
        "无论你在离线写代码、接本机模型还是连云端服务，评分只反映此刻真正相关的防护是否到位。",
      items: [
        "结合多源地址库看清节点背后的数据中心或住宅属性，帮重要工作挑选匹配的稳定出口",
        "多个订阅账号各自绑定专属出口与记录账本，降低来回切换造成的意外关联风险",
        "打开项目前提醒容易疏忽的敏感路径与钩子文件，还可为工作间设定独立的虚拟署名",
        "随时能在内置浏览器跑一次本地状态核对，所有关键线索都摊在台面上供你亲自复查",
      ],
    },
  ] as readonly EvidenceCard[],
  evidenceNote:
    "所有检查只代表当下这一刻的真实配置与采样情况——看见边界的局限，和看见它的牢固一样重要。",
  quickTitle: "用一种从容的方式开始",
  quickText:
    "如果你习惯让手边的 AI 助手替你跑腿，直接把下面这段话转给它，它会帮你按步骤完成下载核对与初次检查：",
  prompt:
    "请阅读 https://ladybox.chendahuang.com/agent.md ，协助我下载校验、安装并检查 LadyBox。先定位本机 CLI 并通过 version、doctor、info 与 status 确认实际状态，再按需要初始化配置或启动隔离环境；完成后告诉我版本、环境状态，以及需要在桌面工作台中继续完成的模型供应商或代理配置。保留所有现有账户、项目和虚拟机数据。",
  quickNote:
    "先跟你说清楚：LadyBox 提供的是工作间与保护伞，自身不卖代理节点、模型额度或 Claude 账号。本地离线写代码或连接本机模型路由时不需要外网代理；如果要在里面登录官方订阅或访问云端服务，请准备好你自己的代理配置。",
  stepsTitle: "两步安顿好这间工作室",
  steps: [
    [
      "先推开门，在安静的离线净土里试手",
      "装好打开应用、挑一个放心安放数据的位置，点一下就会为你拉起干净的 Debian 13 工作环境。哪怕现在不接外网，也可以立刻挂进代码、开起终端，或者连接你本机部署的模型服务直接干活。",
    ],
    [
      "准备好了，再决定如何连向外部世界",
      "要调用云端模型时，前往设置选好对应供应商、把密钥锁在宿主机端；若要登录 Claude 官方订阅或用隔离浏览器查阅资料，导入你的节点并等三路核验通过后再安心授权——一切节奏都由你掌控。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  boundaryTitle: "开始之前，像老朋友一样约法四章",
  boundaries: [
    [
      "挂进来的项目文件夹，就在同一张书桌上",
      "工作间里对共享目录的修改和删除，会直接落在你 Mac 的原文件上。就像两人共用一张大桌工作，记得配合 Git 勤提交、留好版本。",
    ],
    [
      "同一份配置下共用一套工作环境",
      "你在同个工作台里加进来的几个关联项目，共用这一套系统与工具链；彼此呼应起来更顺手，也不用为每个小项目重复搭一次地基。",
    ],
    [
      "严格按你定好的开关对外连网",
      "没开代理就安静留在本地；开启代理后也只沿着选定出口与网页协议通行，既不私自用本机直连兜底，也隔断对本机局域网的访问。",
    ],
    [
      "工具帮你守门，但不能替你承担全部风险",
      "我们尽量把网络检查和安全指标做得坦白直观，帮助你避开常见失误；但它无法承诺任何账号永不受限，重要成果也永远值得多留一份备份。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  downloadTitle: "请它来到你的 Mac 上",
  downloadText:
    "我们把桌面工作台、独立虚拟环境与核心组件都整理进这一份轻巧的安装包里，不用提前折腾 Go、Node.js、Docker 或第三方代理。打开后跟着引导走，很快就能拥有一间安静安全的工作间。",
  downloadNote:
    "适配 Apple Silicon Mac（macOS 14 及以上）。开源版本目前采用本地自签名、尚未经过 Apple 商业公证；核对 SHA256SUMS 无误后，首次打开若见到系统提示，只需到「系统设置 → 隐私与安全性」轻点一下「仍要打开」。",
  updateNote:
    "往后有新版发布时应用会温柔提醒你。开源版可直接下载最新 .dmg 核对后覆盖安装，未来接入商业公证也可一键内更新；无论升级还是移除应用，你的设置、账号和所有工作数据都会完整留着。",
  docsTitle: "与社区一起，把手册和工具慢慢磨亮",
  communityText:
    "LadyBox 以 MIT 协议完全开源。我们深信好工具是在无数次真实工作流里长出来的——如果它让你写代码时心里踏实了一点，欢迎在 GitHub 留下一颗 Star、聊聊你的想法，或一起来完善它。",
  docs: [
    {
      title: "把下载核验与环境自检放心地交给助手处理",
      label: "Agent 使用指南",
      href: "https://ladybox.chendahuang.com/docs/agent/",
    },
    {
      title: "从零安装好应用，安顿下第一个隔离工作间",
      label: "安装与首次启动",
      href: "https://ladybox.chendahuang.com/docs/installation/",
    },
    {
      title: "看看工作间里的 Debian 系统怎样兼顾干净与持久",
      label: "Debian 13 隔离环境",
      href: "https://ladybox.chendahuang.com/docs/guest-systems/",
    },
    {
      title: "迁移数据位置、调整资源、用快照留好后悔药",
      label: "维护、资源与数据",
      href: "https://ladybox.chendahuang.com/docs/maintenance/",
    },
    {
      title: "让多个订阅各有各的天地，切换时从容不乱",
      label: "多账号与额度",
      href: "https://ladybox.chendahuang.com/docs/accounts/",
    },
    {
      title: "打不开、拉镜像卡住或联网受阻时的温和排查单",
      label: "故障排查",
      href: "https://ladybox.chendahuang.com/docs/troubleshooting/",
    },
  ] as readonly SiteDocLink[],
  licenseTitle: "站在开源社区的肩膀上",
  licenseText:
    "LadyBox 脱胎于 Claude Cage 与 agent-vm，并带着对「可靠护栏成就人类创造」的共同认同继续前行。\n项目主体按 MIT 协议开源，随附组件各自遵守原本的开源契约（含 Electron MIT、Chromium 相关开源许可、Geist 系列字体 SIL OFL 1.1、noVNC MPL-2.0，以及作为独立程序遵循 GPL-3.0 的 Mihomo）；完整列表可在仓库根目录的 NOTICE 与 THIRD_PARTY_LICENSES 查看。",
  independent:
    "LadyBox 是由社区独立发起维护的开源作品，与 Anthropic 公司没有隶属、授权或商业合作关系；网站中提及达里奥·阿莫代伊与 Anthropic 的理念，旨在致敬其倡导安全与人类繁荣并重的价值观。",
};

export const cageCopy: Record<CageLocale, typeof zhCopy> = {
  zh: zhCopy,
};
