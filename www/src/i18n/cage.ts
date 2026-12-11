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
    "想老老实实用 Claude 写个代码，却动不动因为 IP 变了、浏览器漏出真实地址、或者几个号串了目录，辛苦养的号说封就封；直接把工具装在自己电脑上，又怕误删文件、把 Key 漏掉。\n\nLadyBox 基于开源项目 Claude Cage 专为 Mac 重做：把 Claude 和它的浏览器关进桌面内置的独立小环境里，管死网络和文件权限；就算哪天不想看官方脸色，也能直接换用国内大模型继续干活。",
  keyFeatures: [
    "不开代理不上网，节点一断马上停，绝不走本地宽带",
    "一个账号一套环境，浏览器和代理分开存，切号不串线",
    "只放你选的项目文件夹，电脑上的其它私人文件一律碰不到",
    "真不想忍官方气了，也能随时一键换回国产模型",
  ] as readonly string[],
  featureTitle: "比原版 Claude Cage 强在哪",
  features: [
    [
      "原生浏览器窗口，不卡不糊",
      "原版靠远程桌面看网页，字发糊、输入法也别扭。LadyBox 直接把独立浏览器嵌进 Mac 原生窗口里，打字滑动跟平时一样顺，照样不漏真实 IP。",
    ],
    [
      "能切国产模型，Key 不进笼子",
      "原版基本绑死 Claude 官方号。LadyBox 自带 DeepSeek、Kimi、GLM 等 10 个常用预设（也支持本地直连），真实 Key 只存在你 Mac 里，隔离环境拿不到。",
    ],
    [
      "去掉花哨功能，专做 Apple Silicon Mac",
      "砍掉用不上的手机远程控制和跨平台包袱，换来不重启就能随时加减文件夹、添加前先扫密码泄露、几秒退回上个快照，不用时自动休眠省电。",
    ],
    [
      "更顺手的代码界面，顺带查清烂节点",
      "默认左边对话、右边直接看代码改动，换号接着聊会自动清掉上个号的私密信息；连网前还会帮你查明代理是不是烂大街的机房段。",
    ],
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
