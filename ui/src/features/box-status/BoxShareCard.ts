import { LADY_BOX_ASSETS } from "./boxAssets";
import type { DerivedBoxState } from "./boxStateMachine";

export interface BoxShareCardInput {
  derived: DerivedBoxState;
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
 * Renders a privacy-redacted, social-ready PNG status card (1200x630 OG aspect ratio).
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

  // 1. Deep dark studio backdrop with subtle ambient glow matching current mood
  const bgGrad = ctx.createLinearGradient(0, 0, W, H);
  bgGrad.addColorStop(0, "#10151f");
  bgGrad.addColorStop(0.55, "#151b28");
  bgGrad.addColorStop(1, "#1c1816");
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  // Subtle ambient mood orb behind glass box
  const orb = ctx.createRadialGradient(340, 315, 24, 340, 315, 290);
  orb.addColorStop(0, `${derived.meta.auraColor}44`);
  orb.addColorStop(0.6, `${derived.meta.accentColor}16`);
  orb.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = orb;
  ctx.fillRect(0, 0, W, H);

  // Subtle dot matrix grid
  ctx.fillStyle = "rgba(255,255,255,0.04)";
  for (let gx = 40; gx < W; gx += 32) {
    for (let gy = 40; gy < H; gy += 32) {
      ctx.beginPath();
      ctx.arc(gx, gy, 1.2, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Outer refined frame
  drawRoundedRect(ctx, 24, 24, W - 48, H - 48, 28);
  ctx.strokeStyle = "rgba(255,255,255,0.10)";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // 2. Left Glass Capsule Showcase (matching LadyBox logo silhouette)
  const capX = 112;
  const capY = 98;
  const capW = 396;
  const capH = 434;

  // Capsule inner glass fill
  drawRoundedRect(ctx, capX, capY, capW, capH, 108);
  const glassFill = ctx.createLinearGradient(capX, capY, capX + capW, capY + capH);
  glassFill.addColorStop(0, "rgba(186, 212, 242, 0.14)");
  glassFill.addColorStop(0.5, "rgba(255, 255, 255, 0.05)");
  glassFill.addColorStop(1, "rgba(245, 158, 11, 0.12)");
  ctx.fillStyle = glassFill;
  ctx.fill();

  // Warm gold/orange base pedestal at bottom of capsule
  ctx.save();
  drawRoundedRect(ctx, capX, capY, capW, capH, 108);
  ctx.clip();
  const baseGrad = ctx.createLinearGradient(capX, capY + capH - 54, capX + capW, capY + capH);
  baseGrad.addColorStop(0, "#d97706");
  baseGrad.addColorStop(0.5, "#f59e0b");
  baseGrad.addColorStop(1, "#ea580c");
  ctx.fillStyle = baseGrad;
  ctx.fillRect(capX, capY + capH - 38, capW, 44);

  // Top gold rim band
  const rimGrad = ctx.createLinearGradient(capX, capY + 42, capX + capW, capY + 42);
  rimGrad.addColorStop(0, "#d97706");
  rimGrad.addColorStop(0.5, "#fbbf24");
  rimGrad.addColorStop(1, "#b45309");
  ctx.fillStyle = rimGrad;
  ctx.fillRect(capX, capY + 44, capW, 14);

  // Diagonal specular glass reflection bars
  ctx.fillStyle = "rgba(255,255,255,0.12)";
  ctx.beginPath();
  ctx.moveTo(capX + 26, capY + 180);
  ctx.lineTo(capX + 150, capY + 60);
  ctx.lineTo(capX + 180, capY + 60);
  ctx.lineTo(capX + 26, capY + 214);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // Character sprite inside the glass capsule
  try {
    const sprite = await loadImage(LADY_BOX_ASSETS[derived.mood].poster);
    const drawSize = 312;
    ctx.drawImage(
      sprite,
      capX + (capW - drawSize) / 2,
      capY + capH - 36 - drawSize + 10,
      drawSize,
      drawSize,
    );
  } catch {
    // Keep capsule clean if image fails to decode in headless tests
  }

  // Crisp outer glass stroke
  drawRoundedRect(ctx, capX, capY, capW, capH, 108);
  ctx.strokeStyle = "rgba(226, 232, 240, 0.35)";
  ctx.lineWidth = 3;
  ctx.stroke();

  // 3. Right Content Panel
  const rx = 568;
  const maxW = 568;

  // Brand pill + status badge
  ctx.fillStyle = "#f8fafc";
  ctx.font = '700 22px -apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", sans-serif';
  ctx.fillText("Lady Box", rx, 128);

  const badgeText = derived.meta.label;
  ctx.font = '600 16px -apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", sans-serif';
  const badgeW = ctx.measureText(badgeText).width + 38;
  drawRoundedRect(ctx, rx + 116, 103, badgeW, 32, 16);
  ctx.fillStyle = `${derived.meta.auraColor}2b`;
  ctx.fill();
  ctx.strokeStyle = `${derived.meta.auraColor}88`;
  ctx.lineWidth = 1.2;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(rx + 132, 119, 4.5, 0, Math.PI * 2);
  ctx.fillStyle = derived.meta.auraColor;
  ctx.fill();

  ctx.fillStyle = "#f8fafc";
  ctx.fillText(badgeText, rx + 144, 124.5);

  // Main headline
  ctx.fillStyle = "#ffffff";
  ctx.font = '700 34px -apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", sans-serif';
  ctx.fillText(derived.meta.headline, rx, 194, maxW);

  // Slogan
  ctx.fillStyle = "rgba(226, 232, 240, 0.72)";
  ctx.font = '400 18px -apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", sans-serif';
  ctx.fillText("把 Claude 大小姐装进盒子，为了更好地保护我们的相遇", rx, 234, maxW);

  // 2x2 Privacy-safe Telemetry Bento Cards
  const cards: Array<{ label: string; value: string; sub: string; dot: string }> = [
    {
      label: "外网安检气闸",
      value: derived.meta.valveOpen ? "已通过放行" : "锁闭防直连",
      sub:
        derived.criticalChecksTotal > 0
          ? `关键隔离检查 ${derived.criticalChecksPassed}/${derived.criticalChecksTotal} 通过`
          : "无直连回退保护",
      dot: derived.meta.valveOpen ? "#22c55e" : "#f59e0b",
    },
    {
      label: "代理出口区域（已脱敏）",
      value: derived.exitRegionLabel,
      sub: latencyLabel ? `当前节点延迟 ${latencyLabel}` : "Mihomo 强制隧道",
      dot: "#38bdf8",
    },
    {
      label: "盒内算力引擎",
      value:
        derived.cpuPercent !== null
          ? `CPU ${derived.cpuPercent}%`
          : runtimeLabel || "Debian 13 客机",
      sub: derived.memorySummary !== "—" ? `内存 ${derived.memorySummary}` : "独立虚拟化沙箱",
      dot: "#f97316",
    },
    {
      label: "递信口与工作现场",
      value: `${projectCount} 个授权项目`,
      sub: `${terminalCount} 活跃终端 · ${browserTabCount} 隔离网页 · 宿主机密钥已隔绝`,
      dot: "#a78bfa",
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

    drawRoundedRect(ctx, cx, cy, cardW, cardH, 16);
    ctx.fillStyle = "rgba(255,255,255,0.055)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.10)";
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx + 20, cy + 28, 4, 0, Math.PI * 2);
    ctx.fillStyle = card.dot;
    ctx.fill();

    ctx.fillStyle = "rgba(203, 213, 225, 0.72)";
    ctx.font = '500 13px -apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", sans-serif';
    ctx.fillText(card.label, cx + 32, cy + 32, cardW - 48);

    ctx.fillStyle = "#ffffff";
    ctx.font = '700 20px -apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", sans-serif';
    ctx.fillText(card.value, cx + 18, cy + 66, cardW - 34);

    ctx.fillStyle = "rgba(148, 163, 184, 0.9)";
    ctx.font = '400 12.5px -apple-system, BlinkMacSystemFont, "PingFang SC", "Inter", sans-serif';
    ctx.fillText(card.sub, cx + 18, cy + 91, cardW - 34);
  });

  // Footer attribution + privacy guarantee
  ctx.fillStyle = "rgba(148, 163, 184, 0.75)";
  ctx.font = '500 13px "JetBrains Mono", ui-monospace, monospace';
  ctx.fillText(
    "github.com/realchendahuang/LadyBox  ·  自动脱敏（隐藏本机路径 / IP / 账号）",
    rx,
    560,
    maxW,
  );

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
