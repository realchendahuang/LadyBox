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

export interface SiteShot {
  file: string;
  label: string;
}

const zhCopy = {
  ...languages[0],
  title: "LadyBox — 把 Claude 姑娘请进笼子",
  description:
    "在 Mac 上给 Claude 划出独立的 Linux 小环境：没挂代理不出门，多账号各自隔离，也能随时切换国产模型。",
  home: "LadyBox",
  start: "快速开始",
  hero: "把 Claude 姑娘请进笼子",
  heroAccent: "外面都是达里奥的眼线",
  intro:
    "在 Mac 上给 Claude 划了一间独立的 Linux 小单间：没挂代理不出门，多个账号各自隔离不串线；真要是被达里奥拦在门外，也能随时切到国产模型继续写代码。",
  artAlt: "LadyBox 主视觉",
  why: "为什么要把她关起来",
  whyText:
    "本来只是想用 Claude 安静写代码，但达里奥对中国用户的风控越来越严：IP 变动、浏览器漏出本地信息、或者几个号共用了同一套目录，都可能直接封号；反过来，直接装在主力 Mac 里又不放心，误删文件或泄露本地密钥一样麻烦。\n\nLadyBox 基于 Claude Cage 为 Apple Silicon Mac 重写：让她待在内置的独立 Linux 小环境里，网络、账号和文件权限全由你来定；真遇到官方限流或封号，也能直接切去国产模型。",
  keyFeatures: [
    "没配好代理不上网，节点断开立刻停，不走本地宽带",
    "一个账号一套独立环境，浏览器和节点分开保存，互不串号",
    "只开放你选中的项目文件夹，电脑上的其它文件她碰不到",
    "随时一键切换国产模型，API Key 只留在你自己的 Mac 上",
  ] as readonly string[],
  compareTitle: "和原版 Claude Cage 相比",
  compareUpstream: "原版 Claude Cage",
  compareOurs: "LadyBox",
  compareRows: [
    {
      topic: "浏览器体验",
      upstream: "远程桌面看内置浏览器，字容易糊，中文输入也别扭",
      ours: "Mac 原生窗口直开独立浏览器，显示与输入和日常浏览器一样，同时隔离真实 IP",
    },
    {
      topic: "模型与退路",
      upstream: "只围绕 Claude 官方账号，限流或封号后无法继续使用",
      ours: "自带 DeepSeek、Kimi、GLM 等 10 种预设（支持本地直连），API Key 只留在本机",
    },
    {
      topic: "写代码界面",
      upstream: "在多个终端和独立窗口间来回切换",
      ours: "左栏对话、右栏直接看代码改动，换号继续聊时自动清除上个号的凭据",
    },
    {
      topic: "节点防封排查",
      upstream: "提供基础代理连通检查与出口查看",
      ours: "联网前对照多家地址库，直接标出是否属于常见机房 IP 段",
    },
    {
      topic: "定位与日常",
      upstream: "同时兼顾 Windows / Linux / 手机控制 / VPS，整体较重",
      ours: "专做 Apple Silicon Mac，支持随时增删目录、系统快照秒级恢复与闲置休眠",
    },
  ] as readonly CompareRow[],
  shots: [
    { file: "workbench-home.png", label: "工作台主界面" },
    { file: "model-providers.png", label: "国产与本地模型切换" },
  ] as readonly SiteShot[],
  quickTitle: "交给 AI 助手安装",
  prompt:
    "请阅读 https://ladybox.chendahuang.com/agent.md ，协助我下载校验、安装并检查 LadyBox。先定位本机 CLI 并通过 version、doctor、info 与 status 确认实际状态，再按需要初始化配置或启动隔离环境；完成后告诉我版本、环境状态，以及需要在桌面工作台中继续完成的模型供应商或代理配置。保留所有现有账户、项目和虚拟机数据。",
  stepsTitle: "手动安装就两步",
  steps: [
    ["打开应用，启动环境", "选好数据目录直接启动，不配代理也可以先用本地模型写代码。"],
    [
      "导入代理，或填国产模型 Key",
      "用 Claude 官方账号先导入代理、等检查通过再登录；用国产模型去设置填入 Key 即可。",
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
    "LadyBox 基于开源项目 Claude Cage 改写。把 Claude 关进独立 Linux 环境防封号、不配代理直接断网这套核心思路，最早是由 Claude Cage（及其底层依赖的 agent-vm）跑通的。欢迎到原仓库看一看、点个 Star。",
  creditsLinks: [
    { label: "Lee-xeo / Claude-Cage", href: "https://github.com/Lee-xeo/Claude-Cage" },
    { label: "sylvinus / agent-vm", href: "https://github.com/sylvinus/agent-vm" },
  ] as readonly SiteDocLink[],
};

export const cageCopy: Record<CageLocale, typeof zhCopy> = {
  zh: zhCopy,
};
