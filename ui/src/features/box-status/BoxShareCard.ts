import { LADY_BOX_ALL_ASSETS } from "./boxAssets";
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
 * Renders a privacy-redacted, social-ready PNG status card (1200x630 OG aspect ratio)
 * in Claude's warm charcoal Product Dark register (#141413 canvas, #1f1e1d cards, #d97757 clay).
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

  // 1. Warm charcoal Product Dark backdrop (#141413)
  ctx.fillStyle = "#141413";
  ctx.fillRect(0, 0, W, H);

  // Subtle restrained warm mood wash behind the glass capsule
  const orb = ctx.createRadialGradient(310, 315, 24, 310, 315, 280);
  orb.addColorStop(0, `${derived.meta.auraColor}28`);
  orb.addColorStop(1, "rgba(20,20,19,0)");
  ctx.fillStyle = orb;
  ctx.fillRect(0, 0, W, H);

  // Outer warm hairline frame
  drawRoundedRect(ctx, 24, 24, W - 48, H - 48, 24);
  ctx.strokeStyle = "#30302e";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // 2. Left Glass Display Frame (flat warm charcoal stepping, no heavy dark pedestal or band)
  const capX = 112;
  const capY = 98;
  const capW = 396;
  const capH = 434;

  drawRoundedRect(ctx, capX, capY, capW, capH, 40);
  ctx.fillStyle = "#1f1e1d";
  ctx.fill();

  ctx.save();
  drawRoundedRect(ctx, capX, capY, capW, capH, 40);
  ctx.clip();

  // Whisper-quiet mood radial glow + warm rim backlight lifting the dark dress silhouette
  const frameGlow = ctx.createRadialGradient(
    capX + capW / 2,
    capY + capH * 0.56,
    18,
    capX + capW / 2,
    capY + capH * 0.56,
    215,
  );
  frameGlow.addColorStop(0, `${derived.meta.auraColor}30`);
  frameGlow.addColorStop(0.55, "rgba(250, 240, 224, 0.12)");
  frameGlow.addColorStop(1, "rgba(31, 30, 29, 0)");
  ctx.fillStyle = frameGlow;
  ctx.fillRect(capX, capY, capW, capH);

  // Soft warm rim glow behind character base
  const baseGlow = ctx.createRadialGradient(
    capX + capW / 2,
    capY + capH - 110,
    12,
    capX + capW / 2,
    capY + capH - 110,
    148,
  );
  baseGlow.addColorStop(0, "rgba(250, 244, 232, 0.18)");
  baseGlow.addColorStop(0.55, "rgba(217, 119, 87, 0.08)");
  baseGlow.addColorStop(1, "rgba(31, 30, 29, 0)");
  ctx.fillStyle = baseGlow;
  ctx.fillRect(capX, capY, capW, capH);

  // Soft natural grounding contact shadow beneath the character
  const contact = ctx.createRadialGradient(
    capX + capW / 2,
    capY + capH - 54,
    8,
    capX + capW / 2,
    capY + capH - 54,
    118,
  );
  contact.addColorStop(0, "rgba(0, 0, 0, 0.28)");
  contact.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = contact;
  ctx.fillRect(capX + 60, capY + capH - 86, capW - 120, 64);
  ctx.restore();

  // Character sprite inside the glass frame
  try {
    const activeSprite = input.spriteId ?? derived.mood;
    const sprite = await loadImage(
      (LADY_BOX_ALL_ASSETS[activeSprite] ?? LADY_BOX_ALL_ASSETS[derived.mood]).poster,
    );
    const drawSize = 328;
    ctx.drawImage(
      sprite,
      capX + (capW - drawSize) / 2,
      capY + (capH - drawSize) / 2,
      drawSize,
      drawSize,
    );
  } catch {
    // Keep capsule clean if image fails to decode in headless tests
  }

  // Outer warm stone hairline stroke
  drawRoundedRect(ctx, capX, capY, capW, capH, 40);
  ctx.strokeStyle = "#3d3d3a";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // 3. Right Content Panel
  const rx = 568;
  const maxW = 568;

  ctx.fillStyle = "#faf9f5";
  ctx.font = '500 22px "Newsreader", Georgia, "PingFang SC", "Noto Sans SC", serif';
  ctx.fillText("LadyBox", rx, 128);

  const badgeText = derived.meta.label;
  ctx.font = '500 15px "Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  const badgeW = ctx.measureText(badgeText).width + 36;
  drawRoundedRect(ctx, rx + 108, 104, badgeW, 30, 15);
  ctx.fillStyle = "#1f1e1d";
  ctx.fill();
  ctx.strokeStyle = "#3d3d3a";
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(rx + 123, 119, 4, 0, Math.PI * 2);
  ctx.fillStyle = derived.meta.auraColor;
  ctx.fill();

  ctx.fillStyle = "#faf9f5";
  ctx.fillText(badgeText, rx + 135, 124);

  // Upright 500-weight serif display headline
  ctx.fillStyle = "#faf9f5";
  ctx.font = '500 32px "Newsreader", Georgia, "PingFang SC", "Noto Sans SC", serif';
  ctx.fillText(derived.meta.headline, rx, 204, maxW);

  // 2x2 Telemetry Bento Cards
  const cards: Array<{ label: string; value: string; sub: string; dot: string }> = [
    {
      label: "网络代理",
      value: derived.meta.valveOpen ? "已放行" : "离线",
      sub:
        derived.criticalChecksTotal > 0
          ? `${derived.criticalChecksPassed}/${derived.criticalChecksTotal} 通过`
          : "",
      dot: derived.meta.valveOpen ? "#629987" : "#d97757",
    },
    {
      label: "出口区域",
      value: derived.exitRegionLabel,
      sub: latencyLabel ? `${latencyLabel}` : "",
      dot: "#6a9bcc",
    },
    {
      label: "计算资源",
      value:
        derived.cpuPercent !== null ? `CPU ${derived.cpuPercent}%` : runtimeLabel || "Debian 13",
      sub: derived.memorySummary ? `${derived.memorySummary}` : "",
      dot: "#d97757",
    },
    {
      label: "项目与会话",
      value: `${projectCount} 个项目`,
      sub: `${terminalCount} 终端 · ${browserTabCount} 标签`,
      dot: "#827dbd",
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
    ctx.fillStyle = "#1f1e1d";
    ctx.fill();
    ctx.strokeStyle = "#30302e";
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx + 20, cy + 28, 3.8, 0, Math.PI * 2);
    ctx.fillStyle = card.dot;
    ctx.fill();

    ctx.fillStyle = "#9c9a92";
    ctx.font = '500 13px "Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.fillText(card.label, cx + 32, cy + 32, cardW - 48);

    ctx.fillStyle = "#faf9f5";
    ctx.font = '500 20px "Newsreader", Georgia, "PingFang SC", "Noto Sans SC", serif';
    ctx.fillText(card.value, cx + 18, cy + 66, cardW - 34);

    ctx.fillStyle = "#9c9a92";
    ctx.font = '400 12.5px "Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.fillText(card.sub, cx + 18, cy + 91, cardW - 34);
  });

  // Footer attribution
  ctx.fillStyle = "#9c9a92";
  ctx.font = '400 13px "JetBrains Mono", ui-monospace, monospace';
  ctx.fillText("github.com/realchendahuang/LadyBox", rx, 560, maxW);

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
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
