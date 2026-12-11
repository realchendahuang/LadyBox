import { languages, type CageLocale } from "./languages";

export { languages, type CageLocale } from "./languages";
export const locales = languages.map((language) => language.code);

export interface SiteDocLink {
  label: string;
  href: string;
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
    "想老老实实用 Claude 写代码，却动不动因为 IP 变了、浏览器漏出真实地址、或者几个号串了目录，辛苦养的号说封就封；直接把工具装在自己电脑上，又怕误删文件、把 Key 漏掉。\n\nLadyBox 基于开源项目 Claude Cage 改写：把 Claude 关进桌面内置的 Linux 环境，管住网络和文件权限；实在不想用官方号，随时切到 DeepSeek、Kimi、GLM 这些国产模型照样干活。",
  keyFeatures: [
    "不开代理不上网，节点一断马上停，绝不走本地宽带",
    "一个账号一套环境，浏览器和代理分开存，切号不串线",
    "只放你选的项目文件夹，电脑上的其它私人文件一律碰不到",
    "支持一键切到国产模型，API Key 只存在你自己 Mac 上",
  ] as readonly string[],
  featureTitle: "应用里有什么",
  features: [
    ["自带独立浏览器", "直接在应用里打开独立浏览器做账号授权，不卡顿，也不泄露本机地址。"],
    ["提前查清节点靠不靠谱", "连网前核对出口 IP、时区和语言，顺手查明节点是不是烂大街的机房段。"],
    [
      "左边对话，右边看代码",
      "看项目不用切窗口，按 ⌘⇧E 展开完整编辑器；换号接着聊会自动清掉上个号的私密信息。",
    ],
    ["改乱了随时退回上一步", "环境折腾坏了随时还原到之前的状态，不用重装；不用的时候自动省电。"],
  ] as ReadonlyArray<readonly [string, string]>,
  quickTitle: "交给 AI 助手安装",
  quickText: "把下面这段话发给你的本地 AI 助手：",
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
  independent: "基于 Lee-xeo/Claude-Cage 与 agent-vm 改写 · MIT 开源 · 与 Anthropic 无关",
};

export const cageCopy: Record<CageLocale, typeof zhCopy> = {
  zh: zhCopy,
};
