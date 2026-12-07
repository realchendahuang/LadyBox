import type { LadyBoxSpriteId } from "./boxStateMachine";

export type BoxTimePhase = "morning" | "afternoon" | "evening" | "night";

/** Resolves the gentle local-time lighting phase inside the LadyBox glass terrarium. */
export function getBoxTimePhase(date: Date = new Date()): BoxTimePhase {
  const hour = date.getHours();
  if (hour >= 5 && hour < 11) return "morning";
  if (hour >= 11 && hour < 17) return "afternoon";
  if (hour >= 17 && hour < 21) return "evening";
  return "night";
}

const STATIC_SPRITE_WHISPERS: Record<LadyBoxSpriteId, string> = {
  sleeping: "呼呼小憩中 · 轻敲玻璃",
  ready_idle: "信封备好 · 轻敲互动",
  working: "盒子里认真干活中",
  booting: "点亮小灯整理桌案",
  installing: "布置专属玻璃小屋",
  checking: "核对出口与气闸中",
  locked: "气闸已锁 · 安心离线",
  overloaded: "全力冲刺处理中",
  recovery: "等你修好收纳盒",
  peeking: "探头看看你～",
  greeting: "嗨！今天写点什么？",
  thinking: "嗯…让我理理思路",
  tea_break: "喝口暖茶歇一会儿",
  reading: "翻翻信封里的笔记",
  celebrating: "耶！干得漂亮 ✦",
};

/** Returns a concise, warm character whisper adapted to both live sprite state and local time of day. */
export function getBoxWhisper(
  sprite: LadyBoxSpriteId,
  phase: BoxTimePhase = getBoxTimePhase(),
  options?: { dragHover?: boolean },
): string {
  if (options?.dragHover) {
    return "松手就能递进盒子里啦";
  }
  if (sprite === "sleeping") {
    if (phase === "night") return "夜深啦，暖灯陪你 · 轻敲玻璃";
    if (phase === "morning") return "早安 · 轻敲玻璃叫醒我";
    if (phase === "evening") return "傍晚小憩中 · 轻敲玻璃";
    return STATIC_SPRITE_WHISPERS.sleeping;
  }
  if (sprite === "ready_idle") {
    if (phase === "night") return "夜深暖灯已亮 · 随时开工";
    if (phase === "morning") return "早安 · 信封已备好";
    if (phase === "evening") return "晚间待命 · 轻敲打招呼";
    return STATIC_SPRITE_WHISPERS.ready_idle;
  }
  return STATIC_SPRITE_WHISPERS[sprite] ?? "轻敲玻璃打招呼";
}

/** Returns a postcard-friendly whisper without interactive click prompts for exported PNG share cards. */
export function getShareCardWhisper(
  sprite: LadyBoxSpriteId,
  phase: BoxTimePhase = getBoxTimePhase(),
): string {
  if (sprite === "sleeping") {
    return phase === "night" ? "夜深暖灯 · 安心小憩" : "呼呼小憩 · 随时待命";
  }
  if (sprite === "ready_idle") {
    return phase === "night" ? "夜深暖灯 · 盒子守护中" : "信封封蜡 · 随时开工";
  }
  return STATIC_SPRITE_WHISPERS[sprite] ?? "在玻璃盒里安心工作";
}
