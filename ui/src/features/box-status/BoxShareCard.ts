import logoUrl from "../../logo.png";
import { getShareCardWhisper } from "./boxAmbiance";
import { LADY_BOX_ALL_ASSETS } from "./boxAssets";
import { LADY_BOX_PROPS } from "./boxPropsAssets";
import type { DerivedBoxState, LadyBoxSpriteId } from "./boxStateMachine";

export interface BoxShareCardInput {
  derived: DerivedBoxState;
  spriteId?: LadyBoxSpriteId;
  runtimeLabel: string;
  projectCount: number;
  terminalCount: number;
  browserTabCount: number;
  accountCount: number;
  latencyLabel?: string;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = src;
  });
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Canonical Tone UI Radix Sand + Claude Orange (`#D97757` OKLCH) fallbacks when DOM
 * stylesheets are unavailable (e.g. jsdom). Live browser sessions always resolve
 * active `--tone-*` custom properties dynamically from the current theme root.
 */
const TONE_FONT_DISPLAY_FALLBACK =
  '"Instrument Sans Variable", "Instrument Sans", "MiSans VF", "MiSans", "HarmonyOS Sans", "OPPO Sans 4.0", "Tone CJK Local", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif';
const TONE_FONT_SANS_FALLBACK =
  '"InterVariable", "Inter", "MiSans VF", "MiSans", "HarmonyOS Sans", "OPPO Sans 4.0", "Tone CJK Local", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif';
const TONE_FONT_MONO_FALLBACK =
  '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "MiSans VF", "MiSans", "HarmonyOS Sans", "PingFang SC", "Microsoft YaHei UI", monospace';

const TONE_SAND_LIGHT_FALLBACKS: Record<string, string> = {
  "--tone-bg": "rgb(253, 253, 252)",
  "--tone-bg-surface": "rgb(255, 255, 255)",
  "--tone-bg-card": "rgb(255, 255, 255)",
  "--tone-bg-subtle": "rgb(249, 249, 248)",
  "--tone-bg-elevated": "rgb(245, 244, 242)",
  "--tone-ink": "rgb(23, 22, 21)",
  "--tone-ink-secondary": "rgb(54, 52, 50)",
  "--tone-ink-muted": "rgb(80, 78, 75)",
  "--tone-ink-faint": "rgb(100, 98, 94)",
  "--tone-border": "rgb(236, 234, 230)",
  "--tone-border-strong": "rgb(216, 213, 208)",
  "--tone-accent": "rgb(186, 91, 60)",
  "--tone-success": "rgb(23, 120, 94)",
  "--tone-warning": "rgb(217, 146, 20)",
  "--tone-danger": "rgb(198, 41, 46)",
  "--tone-info": "rgb(0, 104, 192)",
  "--tone-ai": "rgb(88, 88, 210)",
  "--tone-glass-specular": "rgba(255, 255, 255, 0.48)",
  "--tone-glass-specular-mid": "rgba(255, 255, 255, 0.16)",
  "--tone-font-display": TONE_FONT_DISPLAY_FALLBACK,
  "--tone-font-sans": TONE_FONT_SANS_FALLBACK,
  "--tone-font-mono": TONE_FONT_MONO_FALLBACK,
};

const TONE_SAND_DARK_FALLBACKS: Record<string, string> = {
  "--tone-bg": "rgb(16, 16, 16)",
  "--tone-bg-surface": "rgb(27, 26, 25)",
  "--tone-bg-card": "rgb(27, 26, 25)",
  "--tone-bg-subtle": "rgb(22, 21, 21)",
  "--tone-bg-elevated": "rgb(35, 34, 33)",
  "--tone-ink": "rgb(245, 244, 242)",
  "--tone-ink-secondary": "rgb(215, 212, 207)",
  "--tone-ink-muted": "rgb(183, 180, 174)",
  "--tone-ink-faint": "rgb(151, 148, 142)",
  "--tone-border": "rgb(41, 39, 37)",
  "--tone-border-strong": "rgb(67, 64, 61)",
  "--tone-accent": "rgb(210, 127, 101)",
  "--tone-success": "rgb(23, 120, 94)",
  "--tone-warning": "rgb(255, 197, 61)",
  "--tone-danger": "rgb(198, 41, 46)",
  "--tone-info": "rgb(0, 104, 192)",
  "--tone-ai": "rgb(88, 88, 210)",
  "--tone-glass-specular": "rgba(255, 255, 255, 0.24)",
  "--tone-glass-specular-mid": "rgba(255, 255, 255, 0.08)",
  "--tone-font-display": TONE_FONT_DISPLAY_FALLBACK,
  "--tone-font-sans": TONE_FONT_SANS_FALLBACK,
  "--tone-font-mono": TONE_FONT_MONO_FALLBACK,
};

function createThemeTokenReader(): {
  read: (tokenOrExpr: string) => string;
  readColor: (tokenOrExpr: string) => string;
  dispose: () => void;
} {
  let probe: HTMLDivElement | null = null;
  let rootComputed: CSSStyleDeclaration | null = null;
  let probeComputed: CSSStyleDeclaration | null = null;
  const isLight =
    typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-theme") === "light";
  const fallbacks = isLight ? TONE_SAND_LIGHT_FALLBACKS : TONE_SAND_DARK_FALLBACKS;

  if (typeof document !== "undefined") {
    rootComputed = window.getComputedStyle(document.documentElement);
  }
  if (typeof document !== "undefined" && document.body) {
    probe = document.createElement("div");
    probe.setAttribute("data-theme", isLight ? "light" : "dark");
    probe.setAttribute("aria-hidden", "true");
    const rootAccent = document.documentElement.getAttribute("data-tone-accent");
    if (rootAccent) {
      probe.setAttribute("data-tone-accent", rootAccent);
    }
    const rootCanvas = document.documentElement.getAttribute("data-tone-canvas");
    if (rootCanvas) {
      probe.setAttribute("data-tone-canvas", rootCanvas);
    }
    probe.style.position = "fixed";
    probe.style.visibility = "hidden";
    probe.style.pointerEvents = "none";
    document.body.appendChild(probe);
    probeComputed = window.getComputedStyle(probe);
  }

  const read = (tokenOrExpr: string): string => {
    const trimmed = tokenOrExpr.trim();
    const match = /^var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^)]+))?\)$/.exec(trimmed);
    const varName = match?.[1] ?? (trimmed.startsWith("--") ? trimmed : null);
    if (!varName) return trimmed;
    const live =
      probeComputed?.getPropertyValue(varName).trim() ||
      rootComputed?.getPropertyValue(varName).trim();
    if (live) return live;
    return fallbacks[varName] ?? match?.[2]?.trim() ?? fallbacks["--tone-accent"] ?? "";
  };

  const readColor = (tokenOrExpr: string): string => {
    const raw = read(tokenOrExpr);
    if (!probe || typeof window === "undefined") return raw;
    try {
      probe.style.color = "";
      probe.style.color = raw;
      const resolved = window.getComputedStyle(probe).color.trim();
      if (resolved && resolved !== "rgba(0, 0, 0, 0)") return resolved;
    } catch {
      // Fall back to raw token string in headless test environments
    }
    return raw;
  };

  return {
    read,
    readColor,
    dispose: () => {
      probe?.remove();
      probe = null;
      rootComputed = null;
      probeComputed = null;
    },
  };
}

function colorWithAlpha(color: string, alpha: number): string {
  const c = color.trim();
  const rgb =
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)/i.exec(c);
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  }
  const oklch = /^oklch\(\s*([^/)]+?)\s*(?:\/\s*[^)]+)?\)$/i.exec(c);
  if (oklch?.[1]) {
    return `oklch(${oklch[1].trim()} / ${alpha})`;
  }
  return `color-mix(in srgb, ${c} ${Math.round(alpha * 100)}%, transparent)`;
}

/**
 * Renders a privacy-redacted, social-ready PNG status card (1200x630 OG aspect ratio)
 * in Tone UI v1.3 by resolving live `--tone-*` CSS custom properties from the active theme root.
 * Intentionally omits absolute host paths, raw exit IP addresses, and account emails.
 */
export async function renderBoxShareCardBlob(input: BoxShareCardInput): Promise<Blob> {
  const { derived, runtimeLabel, projectCount, terminalCount, browserTabCount, latencyLabel } =
    input;
  const W = 1200;
  const H = 630;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable");

  const tokens = createThemeTokenReader();
  try {
    const bgCanvas = tokens.readColor("--tone-bg");
    const bgCard = tokens.readColor("--tone-bg-surface");
    const bgElevated = tokens.readColor("--tone-bg-subtle");
    const ink = tokens.readColor("--tone-ink");
    const inkMuted = tokens.readColor("--tone-ink-muted");
    const inkFaint = tokens.readColor("--tone-ink-faint");
    const border = tokens.readColor("--tone-border");
    const borderStrong = tokens.readColor("--tone-border-strong");
    const aura = tokens.readColor(derived.meta.auraColor);
    const accent = tokens.readColor("--tone-accent");
    const success = tokens.readColor("--tone-success");
    const warning = tokens.readColor("--tone-warning");
    const aiColor = tokens.readColor("--tone-ai");
    const specularMid = tokens.read("--tone-glass-specular-mid");
    const displayStack = tokens.read("--tone-font-display");
    const sansStack = tokens.read("--tone-font-sans");
    const monoStack = tokens.read("--tone-font-mono");

    // 1. Deep Obsidian Dark backdrop
    ctx.fillStyle = bgCanvas;
    ctx.fillRect(0, 0, W, H);

    // Restrained status wash behind the glass capsule
    const orb = ctx.createRadialGradient(310, 315, 24, 310, 315, 280);
    orb.addColorStop(0, colorWithAlpha(aura, 0.14));
    orb.addColorStop(1, colorWithAlpha(bgCanvas, 0));
    ctx.fillStyle = orb;
    ctx.fillRect(0, 0, W, H);

    // Outer neutral hairline frame
    drawRoundedRect(ctx, 24, 24, W - 48, H - 48, 24);
    ctx.strokeStyle = border;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // 2. Left Glass Display Frame (dark card plane)
    const capX = 112;
    const capY = 98;
    const capW = 396;
    const capH = 434;

    drawRoundedRect(ctx, capX, capY, capW, capH, 32);
    ctx.fillStyle = bgCard;
    ctx.fill();

    ctx.save();
    drawRoundedRect(ctx, capX, capY, capW, capH, 32);
    ctx.clip();

    // Whisper-quiet mood radial glow + neutral rim backlight
    const frameGlow = ctx.createRadialGradient(
      capX + capW / 2,
      capY + capH * 0.56,
      18,
      capX + capW / 2,
      capY + capH * 0.56,
      215,
    );
    frameGlow.addColorStop(0, colorWithAlpha(aura, 0.16));
    frameGlow.addColorStop(0.55, specularMid);
    frameGlow.addColorStop(1, colorWithAlpha(bgCard, 0));
    ctx.fillStyle = frameGlow;
    ctx.fillRect(capX, capY, capW, capH);

    // Soft neutral contact shadow beneath the character
    const contact = ctx.createRadialGradient(
      capX + capW / 2,
      capY + capH - 54,
      8,
      capX + capW / 2,
      capY + capH - 54,
      118,
    );
    contact.addColorStop(0, colorWithAlpha(bgCanvas, 0.45));
    contact.addColorStop(1, colorWithAlpha(bgCanvas, 0));
    ctx.fillStyle = contact;
    ctx.fillRect(capX + 60, capY + capH - 86, capW - 120, 64);
    ctx.restore();

    // Character sprite inside the glass frame
    const activeSprite = input.spriteId ?? derived.mood;
    try {
      const sprite = await loadImage(
        (LADY_BOX_ALL_ASSETS[activeSprite] ?? LADY_BOX_ALL_ASSETS[derived.mood]).poster,
      );
      const drawSize = 310;
      ctx.drawImage(
        sprite,
        capX + (capW - drawSize) / 2,
        capY + (capH - drawSize) / 2 - 14,
        drawSize,
        drawSize,
      );
    } catch {
      // Keep capsule clean if image fails to decode in headless tests
    }

    // Bottom character whisper pill inside the glass display frame
    const whisperText = getShareCardWhisper(activeSprite);
    ctx.font = `500 13px ${sansStack}`;
    const whisperW = Math.min(capW - 44, ctx.measureText(whisperText).width + 34);
    const whisperX = capX + (capW - whisperW) / 2;
    const whisperY = capY + capH - 44;
    drawRoundedRect(ctx, whisperX, whisperY, whisperW, 28, 14);
    ctx.fillStyle = colorWithAlpha(bgElevated, 0.88);
    ctx.fill();
    ctx.strokeStyle = border;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(whisperX + 14, whisperY + 14, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = aura;
    ctx.fill();

    ctx.fillStyle = inkMuted;
    ctx.fillText(whisperText, whisperX + 24, whisperY + 18.5, whisperW - 34);

    // Outer Claude Orange accent hairline stroke + four collectible corner clasps
    drawRoundedRect(ctx, capX, capY, capW, capH, 32);
    ctx.strokeStyle = colorWithAlpha(accent, 0.36);
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.save();
    ctx.strokeStyle = colorWithAlpha(accent, 0.78);
    ctx.lineWidth = 2.6;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const inset = 16;
    const arm = 24;
    const rCorner = 12;
    const x1 = capX + inset;
    const y1 = capY + inset;
    const x2 = capX + capW - inset;
    const y2 = capY + capH - inset;
    ctx.beginPath();
    ctx.moveTo(x1, y1 + arm);
    ctx.lineTo(x1, y1 + rCorner);
    ctx.quadraticCurveTo(x1, y1, x1 + rCorner, y1);
    ctx.lineTo(x1 + arm, y1);
    ctx.moveTo(x2 - arm, y1);
    ctx.lineTo(x2 - rCorner, y1);
    ctx.quadraticCurveTo(x2, y1, x2, y1 + rCorner);
    ctx.lineTo(x2, y1 + arm);
    ctx.moveTo(x1, y2 - arm);
    ctx.lineTo(x1, y2 - rCorner);
    ctx.quadraticCurveTo(x1, y2, x1 + rCorner, y2);
    ctx.lineTo(x1 + arm, y2);
    ctx.moveTo(x2 - arm, y2);
    ctx.lineTo(x2 - rCorner, y2);
    ctx.quadraticCurveTo(x2, y2, x2, y2 - rCorner);
    ctx.lineTo(x2, y2 - arm);
    ctx.stroke();
    ctx.restore();

    // Collectible postcard wax-seal crest stamp in upper-right corner
    try {
      const crest = await loadImage(LADY_BOX_PROPS.waxSealCrest);
      ctx.save();
      ctx.beginPath();
      ctx.arc(W - 102, 108, 42, 0, Math.PI * 2);
      ctx.strokeStyle = colorWithAlpha(warning, 0.25);
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.drawImage(crest, W - 134, 76, 64, 64);
      ctx.restore();
    } catch {
      // Skip stamp if image fails to decode in headless tests
    }

    // 3. Right Content Panel (100% Sans-Serif Dahuang Typography)
    const rx = 568;
    const maxW = 568;

    let titleOffsetX = rx;
    try {
      const brandIcon = await loadImage(logoUrl);
      ctx.save();
      drawRoundedRect(ctx, rx, 105, 28, 28, 7);
      ctx.clip();
      ctx.drawImage(brandIcon, rx, 105, 28, 28);
      ctx.restore();
      titleOffsetX = rx + 36;
    } catch {
      // Fallback to text-only title in headless canvas tests
    }

    ctx.fillStyle = ink;
    ctx.font = `600 22px ${displayStack}`;
    const titleWidth = ctx.measureText("LadyBox").width;
    ctx.fillText("LadyBox", titleOffsetX, 127);

    const badgeText = derived.meta.label;
    ctx.font = `500 14px ${sansStack}`;
    const badgeW = ctx.measureText(badgeText).width + 36;
    const badgeX = titleOffsetX + titleWidth + 18;
    drawRoundedRect(ctx, badgeX, 104, badgeW, 30, 15);
    ctx.fillStyle = bgElevated;
    ctx.fill();
    ctx.strokeStyle = borderStrong;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(badgeX + 15, 119, 4, 0, Math.PI * 2);
    ctx.fillStyle = aura;
    ctx.fill();

    ctx.fillStyle = ink;
    ctx.fillText(badgeText, badgeX + 27, 124);

    // Crisp 600-weight sans display headline
    ctx.fillStyle = ink;
    ctx.font = `600 30px ${displayStack}`;
    ctx.fillText(derived.meta.headline, rx, 204, maxW);

    // 2x2 Telemetry Cards (dark card plane + crisp hairline)
    const cards: Array<{ label: string; value: string; sub: string; dot: string }> = [
      {
        label: "网络代理",
        value: derived.meta.valveOpen ? "已放行" : "离线",
        sub:
          derived.criticalChecksTotal > 0
            ? `${derived.criticalChecksPassed}/${derived.criticalChecksTotal} 通过`
            : "",
        dot: derived.meta.valveOpen ? success : warning,
      },
      {
        label: "出口区域",
        value: derived.exitRegionLabel,
        sub: latencyLabel ? `${latencyLabel}` : "",
        dot: accent,
      },
      {
        label: "计算资源",
        value:
          derived.cpuPercent !== null ? `CPU ${derived.cpuPercent}%` : runtimeLabel || "Debian 13",
        sub: derived.memorySummary ? `${derived.memorySummary}` : "",
        dot: ink,
      },
      {
        label: "项目与会话",
        value: `${projectCount} 个项目`,
        sub: `${terminalCount} 终端 · ${browserTabCount} 标签`,
        dot: aiColor,
      },
    ];

    const cardW = 272;
    const cardH = 108;
    const gap = 18;
    cards.forEach((card, index) => {
      const col = index % 2;
      const row = Math.floor(index / 2);
      const cx = rx + col * (cardW + gap);
      const cy = 274 + row * (cardH + gap);

      drawRoundedRect(ctx, cx, cy, cardW, cardH, 12);
      ctx.fillStyle = bgCard;
      ctx.fill();
      ctx.strokeStyle = border;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(cx + 20, cy + 28, 3.8, 0, Math.PI * 2);
      ctx.fillStyle = card.dot;
      ctx.fill();

      ctx.fillStyle = inkMuted;
      ctx.font = `500 13px ${sansStack}`;
      ctx.fillText(card.label, cx + 32, cy + 32, cardW - 48);

      ctx.fillStyle = ink;
      ctx.font = `600 20px ${sansStack}`;
      ctx.fillText(card.value, cx + 18, cy + 66, cardW - 34);

      ctx.fillStyle = inkFaint;
      ctx.font = `400 12.5px ${sansStack}`;
      ctx.fillText(card.sub, cx + 18, cy + 91, cardW - 34);
    });

    // Footer attribution
    ctx.fillStyle = inkFaint;
    ctx.font = `400 13px ${monoStack}`;
    ctx.fillText("github.com/realchendahuang/LadyBox", rx, 560, maxW);
  } finally {
    tokens.dispose();
  }

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("无法导出状态名片图片"));
    }, "image/png");
  });
}

/** Triggers a clean local PNG download of the rendered share card. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
