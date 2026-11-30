export const languages = [
  {
    code: "zh",
    name: "简体中文",
    lang: "zh-CN",
    dir: "ltr",
    languageLabel: "语言",
    downloadLabel: "下载应用",
    platformLabel: "选择下载平台",
    closeLabel: "关闭",
    installGuideLabel: "安装说明",
    unavailableLabel: "尚无公开安装包",
    unsignedLabel: "预览版 · 未签名",
    releaseNotesLabel: "版本说明与校验文件",
    issuesLabel: "问题反馈",
  },
] as const;

export type CageLocale = (typeof languages)[number]["code"];
