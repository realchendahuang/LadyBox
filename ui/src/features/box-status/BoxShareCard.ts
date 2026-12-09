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

/** Canonical Tone UI v12.0 Obsidian Dark fallbacks when DOM stylesheets are unavailable (e.g. jsdom). */
const TONE_DARK_FALLBACKS: Record<string, string> = {
  "--tone-bg": "#09090b",
  "--tone-bg-card": "#111113",
  "--tone-bg-elevated": "#18181b",
  "--tone-ink": "#fafafa",
  "--tone-ink-muted": "#a1a1aa",
  "--tone-ink-faint": "#8e8e96",
  "--tone-border": "rgba(255, 255, 255, 0.1)",
  "--tone-border-strong": "rgba(255, 255, 255, 0.18)",
  "--tone-accent": "#4099ff",
  "--tone-success": "#34d399",
  "--tone-warning": "#fbbf24",
  "--tone-danger": "#f87171",
  "--tone-info": "#60a5fa",
  "--tone-ai": "#a78bfa",
  "--tone-glass-specular": "rgba(255, 255, 255, 0.3)",
  "--tone-glass-specular-mid": "rgba(255, 255, 255, 0.08)",
  "--tone-font-sans":
    '"Geist Variable", "Geist", "Tone CJK Sans", -apple-system, BlinkMacSystemFont, "PingFang SC", "HarmonyOS Sans SC", "MiSans", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei UI", sans-serif',
  "--tone-font-mono":
    '"Geist Mono Variable", "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", "Noto Sans SC", monospace',
  "--dh-bg": "#09090b",
  "--dh-bg-card": "#111113",
  "--dh-bg-elevated": "#18181b",
  "--dh-ink": "#fafafa",
  "--dh-ink-muted": "#a1a1aa",
  "--dh-ink-faint": "#8e8e96",
  "--dh-border": "rgba(255, 255, 255, 0.1)",
  "--dh-border-strong": "rgba(255, 255, 255, 0.18)",
  "--dh-accent": "#4099ff",
  "--dh-success": "#34d399",
  "--dh-warning": "#fbbf24",
  "--dh-danger": "#f87171",
  "--dh-info": "#60a5fa",
  "--dh-ai": "#a78bfa",
  "--dh-glass-specular": "rgba(255, 255, 255, 0.3)",
  "--dh-glass-specular-mid": "rgba(255, 255, 255, 0.08)",
  "--dh-font-sans":
    '"Geist Variable", "Geist", "Tone CJK Sans", -apple-system, BlinkMacSystemFont, "PingFang SC", "HarmonyOS Sans SC", "MiSans", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei UI", sans-serif',
  "--dh-font-mono":
    '"Geist Mono Variable", "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", "Noto Sans SC", monospace',
};

function createDarkTokenReader(): { read: (tokenOrExpr: string) => string; dispose: () => void } {
  let probe: HTMLDivElement | null = null;
  let computed: CSSStyleDeclaration | null = null;
  if (typeof document !== "undefined" && document.body) {
    probe = document.createElement("div");
    probe.setAttribute("data-theme", "dark");
    probe.setAttribute("aria-hidden", "true");
    const rootAccent =
      document.documentElement.getAttribute("data-tone-accent") ||
      document.documentElement.getAttribute("data-dh-accent");
    if (rootAccent) {
      probe.setAttribute("data-tone-accent", rootAccent);
      probe.setAttribute("data-dh-accent", rootAccent);
    }
    probe.style.position = "fixed";
    probe.style.visibility = "hidden";
    probe.style.pointerEvents = "none";
    document.body.appendChild(probe);
    computed = window.getComputedStyle(probe);
  }

  const read = (tokenOrExpr: string): string => {
    const trimmed = tokenOrExpr.trim();
    const match = /^var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^)]+))?\)$/.exec(trimmed);
    const varName = match?.[1] ?? (trimmed.startsWith("--") ? trimmed : null);
    if (!varName) return trimmed;
    const live = computed?.getPropertyValue(varName).trim();
    if (live) return live;
    if (varName.startsWith("--tone-")) {
      const legacy = computed?.getPropertyValue(varName.replace(/^--tone-/, "--dh-")).trim();
      if (legacy) return legacy;
    }
    return TONE_DARK_FALLBACKS[varName] ?? match?.[2]?.trim() ?? "#fafafa";
  };

  return {
    read,
    dispose: () => {
      probe?.remove();
      probe = null;
      computed = null;
    },
  };
}

function colorWithAlpha(color: string, alpha: number): string {
  const c = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c);
  if (hex?.[1]) {
    const raw = hex[1];
    const full =
      raw.length === 3
        ? raw
            .split("")
            .map((ch) => ch + ch)
            .join("")
        : raw;
    const r = Number.parseInt(full.slice(0, 2), 16);
    const g = Number.parseInt(full.slice(2, 4), 16);
    const b = Number.parseInt(full.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c);
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
  }
  return c;
}

/**
 * Renders a privacy-redacted, social-ready PNG status card (1200x630 OG aspect ratio)
 * in Dahuang UI v10.0's Obsidian Dark register by resolving live `--dh-*` CSS custom properties.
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

  const tokens = createDarkTokenReader();
  try {
    const bgCanvas = tokens.read("--tone-bg");
    const bgCard = tokens.read("--tone-bg-card");
    const bgElevated = tokens.read("--tone-bg-elevated");
    const ink = tokens.read("--tone-ink");
    const inkMuted = tokens.read("--tone-ink-muted");
    const inkFaint = tokens.read("--tone-ink-faint");
    const border = tokens.read("--tone-border");
    const borderStrong = tokens.read("--tone-border-strong");
    const aura = tokens.read(derived.meta.auraColor);
    const accent = tokens.read("--tone-accent");
    const success = tokens.read("--tone-success");
    const warning = tokens.read("--tone-warning");
    const aiColor = tokens.read("--tone-ai");
    const specularMid = tokens.read("--tone-glass-specular-mid");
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

    // Outer brass-tinted hairline stroke + four collectible brass corner clasps
    drawRoundedRect(ctx, capX, capY, capW, capH, 32);
    ctx.strokeStyle = colorWithAlpha(warning, 0.42);
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.save();
    ctx.strokeStyle = colorWithAlpha(warning, 0.72);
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
    ctx.font = `600 22px ${sansStack}`;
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
    ctx.font = `600 30px ${sansStack}`;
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
