import { languages, type CageLocale } from "./languages";

export { languages, type CageLocale } from "./languages";
export const locales = languages.map((language) => language.code);

export interface SiteDocLink {
  label: string;
  href: string;
}

export interface CompareRow {
  topic: string;
  upstream: string;
  ours: string;
}

const zhCopy = {
  ...languages[0],
  title: "LadyBox — 把 Claude 关进笼子，专门防封号",
  description:
    "把 Claude 关进 Mac 上的独立 Linux 环境，专门防封号：不开代理不上网，一账号一套环境不串线，不想用官号也能直接切国产模型。",
  home: "LadyBox",
  start: "快速开始",
  hero: "把 Claude 关进笼子",
  heroAccent: "专门防封号",
  intro:
    "达里奥天天封中国人的号，别再折腾 VPS 和指纹浏览器了。LadyBox 直接在你 Mac 上给 Claude 划一个单独的 Linux 环境：只走你选的代理，各号彻底分开；不想忍官方气了，也能直接切国产模型。",
  artAlt: "LadyBox 主视觉",
  why: "为什么要把 Claude 关起来",
  whyText:
    "想老老实实用 Claude 写个代码，却动不动因为 IP 变了、浏览器漏出真实地址、或者几个号串了目录，辛苦养的号说封就封；直接把工具装在自己电脑上，又怕误删文件、把 Key 漏掉。\n\nLadyBox 基于开源项目 Claude Cage 专为 Mac 重做：把 Claude 和它的浏览器关进桌面内置的独立小环境里，管死网络和文件权限；就算哪天不想看官方脸色，也能直接换用国内大模型继续干活。",
  keyFeatures: [
    "不开代理不上网，节点一断马上停，绝不走本地宽带",
    "一个账号一套环境，浏览器和代理分开存，切号不串线",
    "只放你选的项目文件夹，电脑上的其它私人文件一律碰不到",
    "真不想忍官方气了，也能随时一键换回国产模型",
  ] as readonly string[],
  compareTitle: "和原版 Claude Cage 相比",
  compareUpstream: "原版 Claude Cage",
  compareOurs: "LadyBox",
  compareRows: [
    {
      topic: "浏览器体验",
      upstream: "远程桌面看内置浏览器，字容易糊，中文输入也别扭",
      ours: "Mac 原生窗口直开独立浏览器，打字滑动一样顺，照样不漏真实 IP",
    },
    {
      topic: "模型与退路",
      upstream: "基本绑死 Claude 官方号，被限流或封号就没法接着用",
      ours: "自带 DeepSeek、Kimi、GLM 等 10 种预设（也支持本地直连），API Key 只留你 Mac 上",
    },
    {
      topic: "写代码界面",
      upstream: "在多个终端和独立窗口里来回切换",
      ours: "左边对话、右边直接看代码改动，换号续聊自动擦掉上个号的私密信息",
    },
    {
      topic: "节点防封排查",
      upstream: "基础代理连通检查与出口查看",
      ours: "连网前对照多家地址库，直接标出是不是烂大街的机房 IP，少踩封号坑",
    },
    {
      topic: "定位与日常",
      upstream: "兼顾 Windows / Linux / 手机控制 / VPS，功能比较散",
      ours: "砍掉跨平台包袱专做 Apple Silicon Mac，随时加减文件夹、几秒退回快照、不用自动休眠",
    },
  ] as readonly CompareRow[],
  quickTitle: "交给 AI 助手安装",
  prompt:
    "请阅读 https://ladybox.chendahuang.com/agent.md ，协助我下载校验、安装并检查 LadyBox。先定位本机 CLI 并通过 version、doctor、info 与 status 确认实际状态，再按需要初始化配置或启动隔离环境；完成后告诉我版本、环境状态，以及需要在桌面工作台中继续完成的模型供应商或代理配置。保留所有现有账户、项目和虚拟机数据。",
  stepsTitle: "自己动手就两步",
  steps: [
    ["打开应用，启动环境", "选好放数据的文件夹点启动，不配代理也能先用本机模型写代码。"],
    [
      "导入代理，或填国产模型 Key",
      "用 Claude 官号先导好代理、过完检查再登录；用国产模型去设置填 Key 就行。",
    ],
  ] as ReadonlyArray<readonly [string, string]>,
  downloadTitle: "下载 LadyBox",
  docsTitle: "使用文档",
  docs: [
    { label: "Agent 自动安装", href: "https://ladybox.chendahuang.com/docs/agent/" },
    { label: "安装与首次启动", href: "https://ladybox.chendahuang.com/docs/installation/" },
    { label: "代理与网络", href: "https://ladybox.chendahuang.com/docs/network/" },
    { label: "多账号切换", href: "https://ladybox.chendahuang.com/docs/accounts/" },
    { label: "备份与维护", href: "https://ladybox.chendahuang.com/docs/maintenance/" },
    { label: "常见问题", href: "https://ladybox.chendahuang.com/docs/troubleshooting/" },
  ] as readonly SiteDocLink[],
  creditsTitle: "致谢 Claude Cage",
  creditsText:
    "LadyBox 是基于开源项目 Claude Cage 改出来的——把 Claude 关进独立 Linux 环境防封号、不配代理直接断网这套核心做法，最早就是 Claude Cage（以及底层依赖的 agent-vm）跑通的。没有原版项目就没有 LadyBox，也欢迎去原仓库逛逛、点个 Star。",
  creditsLinks: [
    { label: "Lee-xeo / Claude-Cage", href: "https://github.com/Lee-xeo/Claude-Cage" },
    { label: "sylvinus / agent-vm", href: "https://github.com/sylvinus/agent-vm" },
  ] as readonly SiteDocLink[],
};

export const cageCopy: Record<CageLocale, typeof zhCopy> = {
  zh: zhCopy,
};
