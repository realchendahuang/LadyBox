"use client";

import { Slider as BaseSlider } from "@base-ui/react/slider";
import { Switch as BaseSwitch } from "@base-ui/react/switch";
import * as React from "react";

/* ==========================================================================
 * 0. Core Infrastructure Primitives (Class Merge, SSR Layout, Portal, Stack, Floating)
 * ========================================================================== */

const DISPLAY_TOKENS = new Set([
  "hidden",
  "block",
  "inline-block",
  "inline",
  "flex",
  "inline-flex",
  "grid",
  "inline-grid",
  "table",
  "table-row",
  "table-cell",
  "inline-table",
  "contents",
  "flow-root",
]);

const POSITION_TOKENS = new Set(["static", "fixed", "absolute", "relative", "sticky"]);

const TEXT_SIZE_TOKENS = new Set([
  "text-2xs",
  "text-xs",
  "text-sm",
  "text-base",
  "text-lg",
  "text-xl",
  "text-2xl",
  "text-3xl",
  "text-4xl",
  "text-5xl",
  "text-6xl",
  "text-7xl",
  "text-8xl",
  "text-9xl",
]);

const TEXT_ALIGN_TOKENS = new Set([
  "text-left",
  "text-center",
  "text-right",
  "text-justify",
  "text-start",
  "text-end",
]);

const TEXT_WRAP_TOKENS = new Set(["text-wrap", "text-nowrap", "text-balance", "text-pretty"]);

const TEXT_OVERFLOW_TOKENS = new Set(["text-ellipsis", "text-clip"]);

const BG_SIZE_TOKENS = new Set(["bg-auto", "bg-cover", "bg-contain"]);

const BG_POSITION_TOKENS = new Set([
  "bg-center",
  "bg-top",
  "bg-bottom",
  "bg-left",
  "bg-right",
  "bg-left-bottom",
  "bg-left-top",
  "bg-right-bottom",
  "bg-right-top",
]);

const BG_ATTACHMENT_TOKENS = new Set(["bg-fixed", "bg-local", "bg-scroll"]);

const FLEX_DIRECTION_TOKENS = new Set([
  "flex-row",
  "flex-row-reverse",
  "flex-col",
  "flex-col-reverse",
]);

const FLEX_WRAP_TOKENS = new Set(["flex-wrap", "flex-wrap-reverse", "flex-nowrap"]);

const FONT_WEIGHT_TOKENS = new Set([
  "font-thin",
  "font-extralight",
  "font-light",
  "font-normal",
  "font-medium",
  "font-semibold",
  "font-bold",
  "font-extrabold",
  "font-black",
]);

const FONT_FAMILY_TOKENS = new Set(["font-sans", "font-serif", "font-mono"]);

const BORDER_STYLE_TOKENS = new Set([
  "border-solid",
  "border-dashed",
  "border-dotted",
  "border-double",
  "border-hidden",
  "border-none",
]);

function splitClassModifiers(token: string): { prefix: string; base: string } {
  let depth = 0;
  let lastColon = -1;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i];
    if (ch === "[") depth += 1;
    else if (ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === ":" && depth === 0) lastColon = i;
  }
  if (lastColon === -1) return { prefix: "", base: token };
  return {
    prefix: token.slice(0, lastColon + 1),
    base: token.slice(lastColon + 1),
  };
}

function getConflictGroups(base: string): { group: string; clears?: string[] } | null {
  const clean = base.startsWith("!") ? base.slice(1) : base;
  if (DISPLAY_TOKENS.has(clean)) return { group: "display" };
  if (POSITION_TOKENS.has(clean)) return { group: "position" };
  if (TEXT_ALIGN_TOKENS.has(clean)) return { group: "text-align" };
  if (TEXT_WRAP_TOKENS.has(clean)) return { group: "text-wrap" };
  if (TEXT_OVERFLOW_TOKENS.has(clean)) return { group: "text-overflow" };
  if (FLEX_DIRECTION_TOKENS.has(clean)) return { group: "flex-direction" };
  if (FLEX_WRAP_TOKENS.has(clean)) return { group: "flex-wrap" };
  if (FONT_WEIGHT_TOKENS.has(clean)) return { group: "font-weight" };
  if (FONT_FAMILY_TOKENS.has(clean)) return { group: "font-family" };
  if (BORDER_STYLE_TOKENS.has(clean)) return { group: "border-style" };

  if (clean === "shrink" || /^shrink-/.test(clean)) return { group: "shrink" };
  if (clean === "grow" || /^grow-/.test(clean)) return { group: "grow" };
  if (/^opacity-/.test(clean)) return { group: "opacity" };
  if (/^leading-/.test(clean)) return { group: "leading" };
  if (/^tracking-/.test(clean)) return { group: "tracking" };

  if (clean === "border-collapse" || clean === "border-separate") {
    return { group: "border-collapse" };
  }
  if (/^border-spacing-/.test(clean)) return { group: "border-spacing" };
  if (
    clean === "border" ||
    /^border-(0|2|4|8)$/.test(clean) ||
    /^border-\[(length:|\d)/.test(clean)
  ) {
    return {
      group: "border-width",
      clears: [
        "border-x-width",
        "border-y-width",
        "border-t-width",
        "border-r-width",
        "border-b-width",
        "border-l-width",
      ],
    };
  }
  if (/^border-x(-(0|2|4|8|\[(length:|\d).*\]))?$/.test(clean)) {
    return { group: "border-x-width", clears: ["border-l-width", "border-r-width"] };
  }
  if (/^border-y(-(0|2|4|8|\[(length:|\d).*\]))?$/.test(clean)) {
    return { group: "border-y-width", clears: ["border-t-width", "border-b-width"] };
  }
  if (/^border-t(-(0|2|4|8|\[(length:|\d).*\]))?$/.test(clean)) return { group: "border-t-width" };
  if (/^border-r(-(0|2|4|8|\[(length:|\d).*\]))?$/.test(clean)) return { group: "border-r-width" };
  if (/^border-b(-(0|2|4|8|\[(length:|\d).*\]))?$/.test(clean)) return { group: "border-b-width" };
  if (/^border-l(-(0|2|4|8|\[(length:|\d).*\]))?$/.test(clean)) return { group: "border-l-width" };
  if (/^border-/.test(clean) && !/^border-(t|r|b|l|x|y|s|e)-/.test(clean)) {
    return { group: "border-color" };
  }

  if (TEXT_SIZE_TOKENS.has(clean) || /^text-\[(length:|\d)/.test(clean)) {
    return { group: "text-size" };
  }
  if (/^text-shadow(-|$)/.test(clean)) return { group: "text-shadow" };
  if (/^text-/.test(clean)) return { group: "text-color" };

  if (/^p-/.test(clean)) return { group: "p", clears: ["px", "py", "pt", "pr", "pb", "pl"] };
  if (/^px-/.test(clean)) return { group: "px", clears: ["pl", "pr"] };
  if (/^py-/.test(clean)) return { group: "py", clears: ["pt", "pb"] };
  if (/^pt-/.test(clean)) return { group: "pt" };
  if (/^pr-/.test(clean)) return { group: "pr" };
  if (/^pb-/.test(clean)) return { group: "pb" };
  if (/^pl-/.test(clean)) return { group: "pl" };

  if (/^-?m-/.test(clean)) return { group: "m", clears: ["mx", "my", "mt", "mr", "mb", "ml"] };
  if (/^-?mx-/.test(clean)) return { group: "mx", clears: ["ml", "mr"] };
  if (/^-?my-/.test(clean)) return { group: "my", clears: ["mt", "mb"] };
  if (/^-?mt-/.test(clean)) return { group: "mt" };
  if (/^-?mr-/.test(clean)) return { group: "mr" };
  if (/^-?mb-/.test(clean)) return { group: "mb" };
  if (/^-?ml-/.test(clean)) return { group: "ml" };

  if (/^w-/.test(clean)) return { group: "w" };
  if (/^min-w-/.test(clean)) return { group: "min-w" };
  if (/^max-w-/.test(clean)) return { group: "max-w" };
  if (/^h-/.test(clean)) return { group: "h" };
  if (/^min-h-/.test(clean)) return { group: "min-h" };
  if (/^max-h-/.test(clean)) return { group: "max-h" };

  if (/^gap-x-/.test(clean)) return { group: "gap-x" };
  if (/^gap-y-/.test(clean)) return { group: "gap-y" };
  if (/^gap-/.test(clean)) return { group: "gap", clears: ["gap-x", "gap-y"] };

  if (/^overflow-x-/.test(clean)) return { group: "overflow-x" };
  if (/^overflow-y-/.test(clean)) return { group: "overflow-y" };
  if (/^overflow-/.test(clean)) return { group: "overflow", clears: ["overflow-x", "overflow-y"] };

  if (/^rounded(-|$)/.test(clean) && !/^rounded-(t|r|b|l|tl|tr|br|bl|s|e)-/.test(clean)) {
    return { group: "rounded" };
  }
  if (BG_SIZE_TOKENS.has(clean) || /^bg-\[length:/.test(clean)) return { group: "bg-size" };
  if (BG_POSITION_TOKENS.has(clean) || /^bg-\[position:/.test(clean)) {
    return { group: "bg-position" };
  }
  if (/^bg-(no-repeat|repeat(-x|-y|-round|-space)?)$/.test(clean)) return { group: "bg-repeat" };
  if (BG_ATTACHMENT_TOKENS.has(clean)) return { group: "bg-attachment" };
  if (/^bg-clip-/.test(clean)) return { group: "bg-clip" };
  if (/^bg-origin-/.test(clean)) return { group: "bg-origin" };
  if (/^bg-blend-/.test(clean)) return { group: "bg-blend" };
  if (
    clean === "bg-none" ||
    /^bg-(gradient|linear|radial|conic)-/.test(clean) ||
    /^bg-\[(url|image):/.test(clean) ||
    /^bg-\[url\(/.test(clean)
  ) {
    return { group: "bg-image" };
  }
  if (/^bg-/.test(clean)) return { group: "bg-color" };
  if (/^z-/.test(clean)) return { group: "z" };
  if (/^justify-/.test(clean)) return { group: "justify" };
  if (/^items-/.test(clean)) return { group: "items" };
  if (/^cursor-/.test(clean)) return { group: "cursor" };
  if (/^shadow(-|$)/.test(clean)) return { group: "shadow" };

  return null;
}

/**
 * Lightweight conflict-aware Tailwind class merger (zero external dependencies).
 * Correctly resolves `hidden` vs `flex/inline-flex/block/grid`, spacing, sizing, typography,
 * overflow, positioning and surface overrides per responsive/state modifier prefix.
 */
function toneCn(...inputs: ReadonlyArray<string | false | null | undefined>): string {
  const tokens: string[] = [];
  for (const input of inputs) {
    if (!input) continue;
    const parts = input.trim().split(/\s+/);
    for (const part of parts) {
      if (part) tokens.push(part);
    }
  }
  if (tokens.length <= 1) return tokens[0] ?? "";

  const result: Array<string | null> = [];
  const groupIndex = new Map<string, number>();

  for (const token of tokens) {
    const { prefix, base } = splitClassModifiers(token);
    const conflict = getConflictGroups(base);
    if (conflict) {
      const key = `${prefix}${conflict.group}`;
      const prevIdx = groupIndex.get(key);
      if (prevIdx !== undefined) {
        result[prevIdx] = null;
      }
      if (conflict.clears) {
        for (const sub of conflict.clears) {
          const subKey = `${prefix}${sub}`;
          const subIdx = groupIndex.get(subKey);
          if (subIdx !== undefined) {
            result[subIdx] = null;
            groupIndex.delete(subKey);
          }
        }
      }
      groupIndex.set(key, result.length);
    }
    result.push(token);
  }

  return result.filter(Boolean).join(" ");
}

// Tone UI Liquid Glass — Lightweight Canvas 2D DOM Snapshotter
// Paints a bounded DOM subtree into a Canvas 2D context for WebGL2 optical refraction and
// surrounding-color edge mirroring (MIRROR), with CORS taint safety, rigid-scroll detection,
// node-budget circuit breaking, and staggered settle-recapture scheduling.

type ToneSnapshotRect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
};

type ToneSnapshotFound = {
  pinned: Element[];
  touched: boolean;
  loose: boolean;
  truncated: boolean;
};

type ToneDomSnapshotOptions = {
  /** Viewport coordinates mapped to canvas (0, 0) in CSS px. */
  origin: { left: number; top: number };
  /** Only elements intersecting this viewport rect are visited. */
  region?: ToneSnapshotRect;
  /** Viewport rect where fixed/sticky elements are allowed to paint. */
  pinnedIn?: ToneSnapshotRect;
  /** Skip predicate for glass hosts and excluded siblings. */
  skip?: (element: Element) => boolean;
  /** Invoked when an async image or inline SVG finishes loading. */
  onStale?: () => void;
  /** Theme/cache invalidation key for inline SVG colorization. */
  cacheKey?: string;
  /** Maximum visited elements before circuit-breaking to protect main-thread frame budget. */
  maxNodes?: number;
  /** Diagnostics filled during walk for rigid-scroll cache reuse. */
  found?: ToneSnapshotFound;
};

type SnapBox = { x: number; y: number; w: number; h: number };
type SnapDrawable = HTMLImageElement | HTMLCanvasElement | HTMLVideoElement;

const isSnapVisibleColor = (color: string) =>
  Boolean(color) &&
  color !== "transparent" &&
  !/rgba\(.*,\s*0\)$/.test(color) &&
  !/\/\s*0\)$/.test(color);

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

const snapLengthOf = (token: string, span: number) =>
  token.endsWith("%") ? (span * parseFloat(token)) / 100 : parseFloat(token) || 0;

function snapAlong(token: string | undefined, free: number): number {
  if (!token) return free / 2;
  const calc = /^calc\(([-\d.]+)% ([+-]) ([\d.]+)px\)$/.exec(token);
  if (calc) {
    return (free * Number(calc[1])) / 100 + (calc[2] === "-" ? -1 : 1) * Number(calc[3]);
  }
  if (/^-?[\d.]/.test(token)) return snapLengthOf(token, free);
  return token === "left" || token === "top"
    ? 0
    : token === "right" || token === "bottom"
      ? free
      : free / 2;
}

function snapPlaceOf(position: string, freeX: number, freeY: number): [number, number] {
  let [a, b, c, d] = splitTopLevel(position, " ");
  if (d) {
    return [
      a === "right" ? freeX - snapAlong(b, freeX) : snapAlong(b, freeX),
      c === "bottom" ? freeY - snapAlong(d, freeY) : snapAlong(d, freeY),
    ];
  }
  if (a === "top" || a === "bottom" || b === "left" || b === "right") [a, b] = [b, a];
  return [snapAlong(a, freeX), snapAlong(b, freeY)];
}

/* ── CORS-clean source probing & caching ──────────────────────────────────── */

const snapVerdicts = new WeakMap<SnapDrawable, { key: string; ok: boolean }>();

function isSnapClean(source: SnapDrawable, key = ""): boolean {
  const known = snapVerdicts.get(source);
  if (known && known.key === key) return known.ok;
  let ok = false;
  try {
    const probe = document.createElement("canvas");
    probe.width = probe.height = 1;
    const ctx = probe.getContext("2d", { willReadFrequently: true });
    if (ctx) {
      ctx.drawImage(source, 0, 0, 1, 1);
      ctx.getImageData(0, 0, 1, 1);
      ok = true;
    }
  } catch {
    // Tainted cross-origin media or broken source.
  }
  snapVerdicts.set(source, { key, ok });
  return ok;
}

const snapWaiting = new WeakMap<HTMLImageElement, Set<() => void>>();

function isSnapLoaded(image: HTMLImageElement, onStale?: () => void): boolean {
  if (image.complete) return image.naturalWidth > 0;
  if (!onStale) return false;
  let cbs = snapWaiting.get(image);
  if (!cbs) {
    const pending = (cbs = new Set<() => void>());
    snapWaiting.set(image, pending);
    image.addEventListener(
      "load",
      () => {
        snapWaiting.delete(image);
        pending.forEach((notify) => notify());
      },
      { once: true },
    );
  }
  cbs.add(onStale);
  return false;
}

const isSnapSameOrigin = (src: string): boolean => {
  try {
    const url = new URL(src, window.location.href);
    return (
      url.protocol === "data:" || url.protocol === "blob:" || url.origin === window.location.origin
    );
  } catch {
    return false;
  }
};

const snapImageCopies = new Map<string, HTMLImageElement>();

function snapImageCopy(src: string): HTMLImageElement {
  let image = snapImageCopies.get(src);
  if (!image) {
    if (snapImageCopies.size > 160) snapImageCopies.clear();
    image = new Image();
    if (!isSnapSameOrigin(src)) image.crossOrigin = "anonymous";
    image.decoding = "async";
    image.src = src;
    snapImageCopies.set(src, image);
  }
  return image;
}

function drawSnapFitted(
  ctx: CanvasRenderingContext2D,
  source: SnapDrawable,
  sw: number,
  sh: number,
  box: SnapBox,
  radius: number,
  style: CSSStyleDeclaration,
) {
  const fit = style.objectFit;
  let w = box.w;
  let h = box.h;
  if (fit !== "fill") {
    const contain = Math.min(box.w / sw, box.h / sh);
    const k =
      fit === "cover"
        ? Math.max(box.w / sw, box.h / sh)
        : fit === "none"
          ? 1
          : fit === "scale-down"
            ? Math.min(1, contain)
            : contain;
    w = sw * k;
    h = sh * k;
  }
  const [ox, oy] = snapPlaceOf(style.objectPosition, box.w - w, box.h - h);
  const clips = radius > 0 || w > box.w + 0.5 || h > box.h + 0.5;
  if (clips) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(box.x, box.y, box.w, box.h, radius);
    ctx.clip();
  }
  ctx.drawImage(source, box.x + ox, box.y + oy, w, h);
  if (clips) ctx.restore();
}

const snapSvgCache = new WeakMap<Element, { key: string; image: HTMLImageElement }>();
let snapSvgTaints = false;

function drawSnapSvg(
  ctx: CanvasRenderingContext2D,
  svg: SVGSVGElement,
  color: string,
  box: SnapBox,
  onStale: (() => void) | undefined,
  cacheKey: string,
) {
  if (snapSvgTaints) return;
  const key = `${color}|${cacheKey}|${Math.round(box.w)}x${Math.round(box.h)}`;
  let entry = snapSvgCache.get(svg);
  if (!entry || entry.key !== key) {
    const clone = svg.cloneNode(true) as SVGSVGElement;
    const originals = [svg, ...svg.querySelectorAll("*")];
    const clones = [clone, ...clone.querySelectorAll("*")];
    originals.forEach((original, i) => {
      const style = window.getComputedStyle(original);
      const target = clones[i] as SVGElement;
      target.removeAttribute("class");
      target.style.fill = style.fill;
      target.style.stroke = style.stroke;
      target.style.animation = "none";
    });
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.setAttribute("width", String(box.w));
    clone.setAttribute("height", String(box.h));
    clone.style.color = color;
    const image = new Image();
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
      new XMLSerializer().serializeToString(clone),
    )}`;
    entry = { key, image };
    snapSvgCache.set(svg, entry);
  }
  if (!isSnapLoaded(entry.image, onStale)) return;
  if (isSnapClean(entry.image)) ctx.drawImage(entry.image, box.x, box.y, box.w, box.h);
  else snapSvgTaints = true;
}

/* ── CSS background gradients & image layers ──────────────────────────────── */

type SnapStop = { color: string; at: number | null; px: boolean };
type SnapGradient =
  | { kind: "linear"; repeating: boolean; stops: SnapStop[]; angle: number; corner: string }
  | {
      kind: "radial";
      repeating: boolean;
      stops: SnapStop[];
      circle: boolean;
      extent: string;
      size: string[];
      at: string;
    };
type SnapBackgroundLayer = { kind: "url"; src: string } | SnapGradient;

function parseSnapStops(args: string[], currentColor: string): SnapStop[] | null {
  const stops: SnapStop[] = [];
  for (const arg of args) {
    const tokens = splitTopLevel(arg, " ");
    const positions: string[] = [];
    while (tokens.length && /^-?[\d.]+(%|px)$/.test(tokens[tokens.length - 1] ?? "")) {
      positions.unshift(tokens.pop() as string);
    }
    if (!tokens.length) continue;
    const color = tokens.join(" ").replace(/currentcolor/gi, currentColor);
    if (!positions.length) stops.push({ color, at: null, px: false });
    for (const pos of positions) {
      stops.push({ color, at: parseFloat(pos), px: pos.endsWith("px") });
    }
  }
  return stops.length > 1 ? stops : null;
}

function parseSnapBgLayer(text: string, currentColor: string): SnapBackgroundLayer | null {
  const url = /^url\((['"]?)(.*)\1\)$/.exec(text);
  if (url) return { kind: "url", src: url[2] ?? "" };
  const gradient = /^(repeating-)?(linear|radial)-gradient\(([\s\S]*)\)$/.exec(text);
  if (!gradient) return null;
  const repeating = Boolean(gradient[1]);
  const args = splitTopLevel(gradient[3] ?? "", ",");
  const first = args[0] ?? "";
  const head = first.replace(/\bin\s+[\w-]+(\s+\w+\s+hue)?/i, "").trim();
  const spaceOnly = head === "" && first !== "";
  if (gradient[2] === "linear") {
    let angle = Math.PI;
    let corner = "";
    let isDirection = spaceOnly;
    if (/^to\s/.test(head)) {
      const v = /top/.test(head) ? "t" : /bottom/.test(head) ? "b" : "";
      const hz = /left/.test(head) ? "l" : /right/.test(head) ? "r" : "";
      if (v && hz) corner = v + hz;
      else {
        angle =
          ({ t: 0, r: Math.PI / 2, b: Math.PI, l: Math.PI * 1.5 } as Record<string, number>)[
            v || hz
          ] ?? Math.PI;
      }
      isDirection = true;
    } else if (/^-?[\d.]+(deg|grad|rad|turn)$/.test(head)) {
      const n = parseFloat(head);
      angle = head.endsWith("turn")
        ? n * Math.PI * 2
        : head.endsWith("grad")
          ? (n * Math.PI) / 200
          : head.endsWith("rad")
            ? n
            : (n * Math.PI) / 180;
      isDirection = true;
    }
    const stops = parseSnapStops(isDirection ? args.slice(1) : args, currentColor);
    return stops && { kind: "linear", repeating, stops, angle, corner };
  }
  const isShape =
    spaceOnly || /^(circle|ellipse|closest-|farthest-|at\s|-?[\d.]+(px|%))/.test(head);
  const [shape = "", at = "center"] = isShape ? head.split(/\s*\bat\s+/) : [];
  const size = shape.match(/-?[\d.]+(px|%)/g) ?? [];
  const stops = parseSnapStops(isShape ? args.slice(1) : args, currentColor);
  return (
    stops && {
      kind: "radial",
      repeating,
      stops,
      circle: /circle/.test(shape) || size.length === 1,
      extent: /(closest|farthest)-(side|corner)/.exec(shape)?.[0] ?? "farthest-corner",
      size,
      at,
    }
  );
}

const snapParsedBgs = new Map<string, (SnapBackgroundLayer | null)[]>();

function snapBgLayersOf(style: CSSStyleDeclaration): (SnapBackgroundLayer | null)[] {
  const value = style.backgroundImage;
  const key = /currentcolor/i.test(value) ? `${value}|${style.color}` : value;
  let layers = snapParsedBgs.get(key);
  if (!layers) {
    if (snapParsedBgs.size > 240) snapParsedBgs.clear();
    layers = splitTopLevel(value, ",").map((item) => parseSnapBgLayer(item, style.color));
    snapParsedBgs.set(key, layers);
  }
  return layers;
}

function snapClearOf(color: string): string {
  const legacy = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(color);
  if (legacy) return `rgba(${legacy[1]}, ${legacy[2]}, ${legacy[3]}, 0)`;
  const modern = /^([a-z-]+\([^/)]+?)\s*(\/[^)]*)?\)$/.exec(color);
  return modern ? `${modern[1]} / 0)` : color;
}

function snapRampOf(stops: SnapStop[], length: number, repeating: boolean, reach = 1) {
  const at = stops.map((stop) =>
    stop.at === null ? null : stop.px ? stop.at / Math.max(length, 1e-6) : stop.at / 100,
  );
  if (at[0] === null) at[0] = 0;
  if (at[at.length - 1] === null) at[at.length - 1] = 1;
  for (let i = 1; i < at.length; i++) {
    if (at[i] === null) {
      let j = i;
      while (at[j] === null) j++;
      const a = at[i - 1] as number;
      const b = Math.max(at[j] as number, a);
      for (let k = i; k < j; k++) at[k] = a + ((b - a) * (k - i + 1)) / (j - i + 1);
    }
    at[i] = Math.max(at[i] as number, at[i - 1] as number);
  }
  let list: [number, string][] = [];
  stops.forEach((stop, i) => {
    const p = at[i] as number;
    const before = stops[i - 1];
    const after = stops[i + 1];
    const fades = !isSnapVisibleColor(stop.color);
    const fromBefore = Boolean(fades && before && isSnapVisibleColor(before.color));
    const toAfter = Boolean(fades && after && isSnapVisibleColor(after.color));
    if (fromBefore && before) list.push([p, snapClearOf(before.color)]);
    if (toAfter && after) list.push([p, snapClearOf(after.color)]);
    if (!fromBefore && !toAfter) list.push([p, stop.color]);
  });
  let from = list[0]?.[0] ?? 0;
  let to = list[list.length - 1]?.[0] ?? 1;
  const period = to - from;
  if (repeating && period > 1e-4) {
    const first = Math.floor(-from / period);
    const count = Math.ceil((reach - from) / period) - first;
    if (count > 200) return null;
    const one = list;
    list = [];
    for (let k = first; k < first + count; k++) {
      for (const [p, color] of one) list.push([p + k * period, color]);
    }
    from += first * period;
    to = from + count * period;
  }
  const span = Math.max(to - from, 0.02 / Math.max(length, 1e-6));
  return {
    from,
    to: from + span,
    stops: list.map(([p, color]): [number, string] => [
      Math.min(1, Math.max(0, (p - from) / span)),
      color,
    ]),
  };
}

function fillSnapGradient(
  ctx: CanvasRenderingContext2D,
  gradient: SnapGradient,
  w: number,
  h: number,
) {
  if (gradient.kind === "linear") {
    let angle = gradient.angle;
    if (gradient.corner) {
      const base = Math.atan2(h, w);
      angle =
        ({ tr: base, br: Math.PI - base, bl: Math.PI + base, tl: -base } as Record<string, number>)[
          gradient.corner
        ] ?? base;
    }
    const sin = Math.sin(angle);
    const cos = Math.cos(angle);
    const length = Math.abs(w * sin) + Math.abs(h * cos);
    const ramp = snapRampOf(gradient.stops, length, gradient.repeating);
    if (!ramp) return;
    const x = (t: number) => w / 2 + sin * length * (t - 0.5);
    const y = (t: number) => h / 2 - cos * length * (t - 0.5);
    const fill = ctx.createLinearGradient(x(ramp.from), y(ramp.from), x(ramp.to), y(ramp.to));
    for (const [p, color] of ramp.stops) fill.addColorStop(p, color);
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, w, h);
    return;
  }
  const [cx, cy] = snapPlaceOf(gradient.at, w, h);
  const dx = [Math.abs(cx), Math.abs(w - cx)];
  const dy = [Math.abs(cy), Math.abs(h - cy)];
  const pick = gradient.extent.startsWith("closest") ? Math.min : Math.max;
  let rx = pick(...dx);
  let ry = pick(...dy);
  if (gradient.size.length) {
    rx = snapLengthOf(gradient.size[0] ?? "0", w);
    ry = gradient.size[1] ? snapLengthOf(gradient.size[1], h) : rx;
  } else if (gradient.circle) {
    rx = ry = gradient.extent.endsWith("corner") ? Math.hypot(rx, ry) : pick(rx, ry);
  } else if (gradient.extent.endsWith("corner")) {
    rx *= Math.SQRT2;
    ry *= Math.SQRT2;
  }
  if (rx < 0.01 || ry < 0.01) return;
  const ramp = snapRampOf(
    gradient.stops,
    rx,
    gradient.repeating,
    Math.hypot(Math.max(...dx) / rx, Math.max(...dy) / ry),
  );
  if (!ramp) return;
  const inner = Math.max(0, rx * ramp.from);
  const fill = ctx.createRadialGradient(0, 0, inner, 0, 0, Math.max(rx * ramp.to, inner + 1e-3));
  for (const [p, color] of ramp.stops) fill.addColorStop(p, color);
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(1, ry / rx);
  ctx.fillStyle = fill;
  ctx.fillRect(-cx, (-cy * rx) / ry, w, (h * rx) / ry);
  ctx.restore();
}

function paintSnapBackgrounds(
  ctx: CanvasRenderingContext2D,
  style: CSSStyleDeclaration,
  area: SnapBox,
  bounds: SnapBox,
  onStale?: () => void,
) {
  const images = snapBgLayersOf(style);
  const sizes = splitTopLevel(style.backgroundSize, ",");
  const positions = splitTopLevel(style.backgroundPosition, ",");
  const repeats = splitTopLevel(style.backgroundRepeat, ",");
  for (let n = images.length - 1; n >= 0; n--) {
    const image = images[n];
    if (!image) continue;
    let source: HTMLImageElement | null = null;
    let tw = area.w;
    let th = area.h;
    if (image.kind === "url") {
      source = snapImageCopy(image.src);
      if (!isSnapLoaded(source, onStale) || !isSnapClean(source)) continue;
      tw = source.naturalWidth;
      th = source.naturalHeight;
    }
    const size = sizes[n % sizes.length] ?? "auto";
    if (size === "cover" || size === "contain") {
      const k = (size === "cover" ? Math.max : Math.min)(area.w / tw, area.h / th);
      tw *= k;
      th *= k;
    } else {
      const [sw = "auto", sh = "auto"] = splitTopLevel(size, " ");
      const ratio = tw / th;
      if (sw !== "auto") tw = snapLengthOf(sw, area.w);
      if (sh !== "auto") th = snapLengthOf(sh, area.h);
      if (source && sw !== "auto" && sh === "auto") th = tw / ratio;
      if (source && sw === "auto" && sh !== "auto") tw = th * ratio;
    }
    if (!(tw >= 0.5 && th >= 0.5)) continue;
    const [ox, oy] = snapPlaceOf(
      positions[n % positions.length] ?? "0% 0%",
      area.w - tw,
      area.h - th,
    );
    const repeat = repeats[n % repeats.length] ?? "repeat";
    const [repeatX, repeatY = repeatX] = repeat.split(" ");
    const tilesX = repeat !== "repeat-y" && repeatX !== "no-repeat";
    const tilesY = repeat !== "repeat-x" && repeatY !== "no-repeat";
    const x0 = area.x + ox;
    const y0 = area.y + oy;
    const i0 = tilesX ? Math.floor((bounds.x - x0) / tw) : 0;
    const i1 = tilesX ? Math.floor((bounds.x + bounds.w - x0 - 0.01) / tw) : 0;
    const j0 = tilesY ? Math.floor((bounds.y - y0) / th) : 0;
    const j1 = tilesY ? Math.floor((bounds.y + bounds.h - y0 - 0.01) / th) : 0;
    if ((i1 - i0 + 1) * (j1 - j0 + 1) > 512) continue;
    try {
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          ctx.save();
          ctx.translate(x0 + i * tw, y0 + j * th);
          if (source) ctx.drawImage(source, 0, 0, tw, th);
          else fillSnapGradient(ctx, image as SnapGradient, tw, th);
          ctx.restore();
        }
      }
    } catch {
      ctx.restore();
    }
  }
}

/* ── Text painting & nested backdrop blur ─────────────────────────────────── */

function drawSnapText(
  ctx: CanvasRenderingContext2D,
  node: Text,
  style: CSSStyleDeclaration,
  originX: number,
  originY: number,
  lang: string | undefined,
  isVisible: (rect: DOMRect) => boolean,
  range: Range,
) {
  const raw = node.textContent ?? "";
  let text = raw.replace(/\s+/g, " ").trim();
  if (!text) return;
  range.selectNodeContents(node);
  const lines = [...range.getClientRects()].filter((rect) => rect.width > 0.5);
  if (!lines.some(isVisible)) return;
  const transform = style.textTransform;
  if (transform === "uppercase") text = text.toLocaleUpperCase(lang);
  else if (transform === "lowercase") text = text.toLocaleLowerCase(lang);
  else if (transform === "capitalize") {
    text = text.replace(
      /(^|\s)(\S)/g,
      (_, gap: string, letter: string) => gap + letter.toUpperCase(),
    );
  }
  const rtl = style.direction === "rtl";
  ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  if ("letterSpacing" in ctx) {
    (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing =
      style.letterSpacing === "normal" ? "0px" : style.letterSpacing;
  }
  ctx.direction = rtl ? "rtl" : "ltr";
  ctx.textAlign = "left";
  ctx.fillStyle = style.color;
  ctx.textBaseline = "alphabetic";
  const metrics = ctx.measureText("Hg中");
  const ascent = metrics.fontBoundingBoxAscent;
  const descent = metrics.fontBoundingBoxDescent;
  const space = ctx.measureText(" ").width;
  const words = text.split(" ");
  let next = 0;
  lines.forEach((rect, i) => {
    let line = "";
    if (i === lines.length - 1) line = words.slice(next).join(" ");
    else {
      while (next < words.length) {
        const word = words[next] ?? "";
        const candidate = line ? `${line} ${word}` : word;
        if (line && ctx.measureText(candidate).width > rect.width + 1) break;
        line = candidate;
        next++;
      }
    }
    if (!line || !isVisible(rect)) return;
    const lead =
      i === 0 && !rtl && /^\s/.test(raw) && rect.width - ctx.measureText(line).width > space * 0.5
        ? space
        : 0;
    const baseline = rect.top - originY + (rect.height - (ascent + descent)) / 2 + ascent;
    ctx.fillText(line, rect.left - originX + lead, baseline);
  });
}

let snapBlurScratch: HTMLCanvasElement | undefined;

function blurSnapBackdrop(
  ctx: CanvasRenderingContext2D,
  box: SnapBox,
  radius: number,
  blurPx: number,
) {
  const matrix = ctx.getTransform();
  const scale = matrix.a;
  const scaleY = matrix.d;
  const left = Math.max(0, Math.floor(box.x * scale + matrix.e));
  const top = Math.max(0, Math.floor(box.y * scaleY + matrix.f));
  const w = Math.min(ctx.canvas.width, Math.ceil((box.x + box.w) * scale + matrix.e)) - left;
  const h = Math.min(ctx.canvas.height, Math.ceil((box.y + box.h) * scaleY + matrix.f)) - top;
  if (w < 1 || h < 1) return;
  const pad = Math.ceil(blurPx * scale * 2.5);
  snapBlurScratch ??= document.createElement("canvas");
  snapBlurScratch.width = w + 2 * pad;
  snapBlurScratch.height = h + 2 * pad;
  const copy = snapBlurScratch.getContext("2d");
  if (!copy) return;
  copy.imageSmoothingEnabled = false;
  copy.drawImage(ctx.canvas, left, top, w, h, pad, pad, w, h);
  copy.drawImage(snapBlurScratch, pad, pad, 1, h, 0, pad, pad, h);
  copy.drawImage(snapBlurScratch, pad + w - 1, pad, 1, h, pad + w, pad, pad, h);
  copy.drawImage(snapBlurScratch, 0, pad, w + 2 * pad, 1, 0, 0, w + 2 * pad, pad);
  copy.drawImage(snapBlurScratch, 0, pad + h - 1, w + 2 * pad, 1, 0, pad + h, w + 2 * pad, pad);
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(box.x, box.y, box.w, box.h, radius);
  ctx.clip();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.clearRect(left, top, w, h);
  ctx.filter = `blur(${blurPx * scale}px)`;
  ctx.drawImage(snapBlurScratch, left - pad, top - pad);
  ctx.restore();
}

/* ── CSS stacking walk with circuit breaker ───────────────────────────────── */

function snapLayerOf(
  style: CSSStyleDeclaration,
  inFlexOrGrid: boolean,
): [layer: number, z: number] {
  const positioned = style.position !== "static";
  const z =
    (positioned || inFlexOrGrid) && style.zIndex !== "auto" ? parseInt(style.zIndex, 10) || 0 : 0;
  if (z) return [z < 0 ? 0 : 3, z];
  const stacks =
    positioned ||
    style.opacity !== "1" ||
    style.transform !== "none" ||
    style.filter !== "none" ||
    style.isolation === "isolate" ||
    (style.backdropFilter || "none") !== "none";
  return [stacks ? 2 : 1, 0];
}

function snapClipShape(value: string, box: SnapBox): Path2D | null {
  if (!value || value === "none") return null;
  const path = /^path\((?:[a-z-]+\s*,\s*)?["'](.*)["']\)$/s.exec(value);
  if (path) {
    const shape = new Path2D();
    shape.addPath(new Path2D(path[1]), new DOMMatrix().translate(box.x, box.y));
    return shape;
  }
  const inset = /^inset\((.*)\)$/s.exec(value);
  if (!inset) return null;
  const [sides = "", round = ""] = (inset[1] ?? "").split(/\s+round\s+/);
  const len = (token: string, of: number) =>
    token.endsWith("%") ? (parseFloat(token) / 100) * of : parseFloat(token) || 0;
  const t = sides.trim().split(/\s+/);
  const t0 = t[0] ?? "0";
  const top = len(t0, box.h);
  const right = len(t[1] ?? t0, box.w);
  const bottom = len(t[2] ?? t0, box.h);
  const left = len(t[3] ?? t[1] ?? t0, box.w);
  const w = Math.max(0, box.w - left - right);
  const h = Math.max(0, box.h - top - bottom);
  const shape = new Path2D();
  shape.roundRect(
    box.x + left,
    box.y + top,
    w,
    h,
    Math.min(round ? len(round.trim().split(/\s+/)[0] ?? "0", Math.min(w, h)) : 0, w / 2, h / 2),
  );
  return shape;
}

const isSnapEmptyRect = (rect: DOMRect) =>
  rect.width <= 0 || rect.height <= 0 || (rect.width <= 1 && rect.height <= 1);

let snapLocaleCache: { of: string; is: string | undefined } | undefined;
function snapLocaleOf(lang: string): string | undefined {
  if (snapLocaleCache?.of === lang) return snapLocaleCache.is;
  let is: string | undefined;
  try {
    is = Intl.getCanonicalLocales(lang)[0];
  } catch {
    // ignore malformed lang tags
  }
  snapLocaleCache = { of: lang, is };
  return is;
}

/**
 * Renders a bounded DOM subtree into `ctx` (pre-scaled so 1 unit = 1 CSS px).
 * Enforces a node visit budget (`maxNodes`, default 420) so large app DOM trees never stall a frame.
 */
function drawToneDomSnapshot(
  ctx: CanvasRenderingContext2D,
  root: Element,
  options: ToneDomSnapshotOptions,
) {
  const {
    origin,
    region,
    pinnedIn,
    skip,
    onStale,
    cacheKey = `${document.documentElement.className}|${document.documentElement.getAttribute("data-theme") ?? ""}|${document.documentElement.getAttribute("data-tone-mode") ?? ""}|${document.documentElement.getAttribute("data-tn-mode") ?? ""}`,
    maxNodes = 640,
    found,
  } = options;
  const originX = origin.left;
  const originY = origin.top;
  const deferred: { element: Element; opacity: number }[] = [];
  const intersects = (rect: DOMRect) =>
    !region ||
    (rect.right > region.left &&
      rect.left < region.right &&
      rect.bottom > region.top &&
      rect.top < region.bottom);
  const lang = snapLocaleOf(document.documentElement.lang);
  const range = document.createRange();
  let visited = 0;

  const walk = (
    element: Element,
    parentOpacity: number,
    isDeferred = false,
    style = window.getComputedStyle(element),
    measured?: DOMRect,
  ) => {
    if (visited >= maxNodes) {
      if (found) found.truncated = true;
      return;
    }
    if (skip?.(element)) return;
    if (style.display === "none" || style.visibility === "hidden") return;
    const opacity = parentOpacity * Number(style.opacity);
    if (opacity < 0.01) return;
    if (
      !isDeferred &&
      element !== root &&
      (style.position === "fixed" || style.position === "sticky")
    ) {
      deferred.push({ element, opacity: parentOpacity });
      found?.pinned.push(element);
      return;
    }
    visited++;

    const drawChildren = () => {
      const inFlexOrGrid = /flex|grid/.test(style.display);
      const children: {
        node: Node;
        childStyle: CSSStyleDeclaration | null;
        layer: number;
        z: number;
        rect?: DOMRect;
      }[] = [];
      for (const node of element.childNodes) {
        if (!(node instanceof Element)) {
          children.push({ node, childStyle: null, layer: 1, z: 0 });
          continue;
        }
        const childStyle = window.getComputedStyle(node);
        let rect: DOMRect | undefined;
        if (
          childStyle.position !== "fixed" &&
          childStyle.position !== "sticky" &&
          childStyle.display !== "contents"
        ) {
          rect = node.getBoundingClientRect();
          if (isSnapEmptyRect(rect) || !intersects(rect)) continue;
        }
        const [layer, z] = snapLayerOf(childStyle, inFlexOrGrid);
        children.push({ node, childStyle, layer, z, rect });
      }
      children.sort((a, b) => a.layer - b.layer || a.z - b.z);
      for (const { node, childStyle, rect } of children) {
        if (visited >= maxNodes) {
          if (found) found.truncated = true;
          break;
        }
        if (childStyle) walk(node as Element, opacity, false, childStyle, rect);
        else if (node.nodeType === Node.TEXT_NODE) {
          ctx.globalAlpha = opacity;
          drawSnapText(ctx, node as Text, style, originX, originY, lang, intersects, range);
        }
      }
    };

    if (style.display === "contents") {
      drawChildren();
      return;
    }
    const rect = measured ?? element.getBoundingClientRect();
    if (isSnapEmptyRect(rect) || !intersects(rect)) return;
    if (found) {
      if (isDeferred) found.touched = true;
      else if (!found.loose) {
        const inline = (element as HTMLElement).style as CSSStyleDeclaration | undefined;
        found.loose =
          style.animationName !== "none" ||
          (style.backgroundImage !== "none" && style.backgroundAttachment.includes("fixed")) ||
          (Boolean(inline) &&
            Boolean(inline?.transform || inline?.translate || inline?.rotate || inline?.scale));
      }
    }
    const box: SnapBox = {
      x: rect.left - originX,
      y: rect.top - originY,
      w: rect.width,
      h: rect.height,
    };
    const shape = snapClipShape(style.clipPath, box);
    if (shape) {
      ctx.save();
      ctx.clip(shape);
    }
    try {
      paintBox(element, style, rect, box, opacity, drawChildren);
    } finally {
      if (shape) ctx.restore();
    }
  };

  const paintBox = (
    element: Element,
    style: CSSStyleDeclaration,
    rect: DOMRect,
    box: SnapBox,
    opacity: number,
    drawChildren: () => void,
  ) => {
    const rawRadius = style.borderTopLeftRadius;
    const parsedRadius = rawRadius.endsWith("%")
      ? (Math.min(rect.width, rect.height) * (parseFloat(rawRadius) || 0)) / 100
      : parseFloat(rawRadius) || 0;
    const radius = Math.min(parsedRadius, rect.width / 2, rect.height / 2);
    const backdropBlur = /blur\(([\d.]+)px\)/.exec(style.backdropFilter);
    if (backdropBlur) {
      blurSnapBackdrop(ctx, box, radius, Number(backdropBlur[1]));
    } else if (
      style.backdropFilter.includes("url(") &&
      element.hasAttribute("data-tone-glass-tier")
    ) {
      // Parent glass uses SVG Snell refraction url(#...) — apply soft backdrop frost so nested WebGL2 lenses refract frosted depth
      blurSnapBackdrop(ctx, box, radius, 8);
    }
    ctx.globalAlpha = opacity;
    const hasBox = style.backgroundClip !== "text";
    if (hasBox && isSnapVisibleColor(style.backgroundColor)) {
      ctx.beginPath();
      ctx.roundRect(box.x, box.y, box.w, box.h, radius);
      ctx.fillStyle = style.backgroundColor;
      ctx.fill();
    }
    if (hasBox && style.backgroundImage !== "none") {
      const bounds = { ...box };
      if (region) {
        bounds.x = Math.max(box.x, region.left - originX);
        bounds.y = Math.max(box.y, region.top - originY);
        bounds.w = Math.min(box.x + box.w, region.right - originX) - bounds.x;
        bounds.h = Math.min(box.y + box.h, region.bottom - originY) - bounds.y;
      }
      const area: SnapBox = style.backgroundAttachment.includes("fixed")
        ? { x: -originX, y: -originY, w: window.innerWidth, h: window.innerHeight }
        : box;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(box.x, box.y, box.w, box.h, radius);
      ctx.clip();
      paintSnapBackgrounds(ctx, style, area, bounds, onStale);
      ctx.restore();
    }
    const borderWidth = parseFloat(style.borderTopWidth) || 0;
    if (
      borderWidth > 0 &&
      style.borderTopStyle !== "none" &&
      isSnapVisibleColor(style.borderTopColor)
    ) {
      ctx.beginPath();
      ctx.roundRect(
        box.x + borderWidth / 2,
        box.y + borderWidth / 2,
        box.w - borderWidth,
        box.h - borderWidth,
        Math.max(0, radius - borderWidth / 2),
      );
      ctx.lineWidth = borderWidth;
      ctx.strokeStyle = style.borderTopColor;
      ctx.setLineDash(style.borderTopStyle === "dashed" ? [4, 3] : []);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (element instanceof SVGSVGElement) {
      drawSnapSvg(ctx, element, style.color, box, onStale, cacheKey);
      return;
    }
    if (element instanceof HTMLCanvasElement) {
      if (
        !element.hasAttribute("data-tone-glass-skip") &&
        element.width &&
        element.height &&
        isSnapClean(element)
      ) {
        ctx.drawImage(element, box.x, box.y, box.w, box.h);
      }
      return;
    }
    if (element instanceof HTMLImageElement) {
      const src = element.currentSrc || element.src;
      if (!src) return;
      const image =
        element.complete && element.naturalWidth && isSnapClean(element, src)
          ? element
          : snapImageCopy(src);
      if (isSnapLoaded(image, onStale) && isSnapClean(image, src)) {
        drawSnapFitted(ctx, image, image.naturalWidth, image.naturalHeight, box, radius, style);
      }
      return;
    }
    if (element instanceof HTMLVideoElement) {
      if (element.readyState >= 2 && element.videoWidth && isSnapClean(element)) {
        drawSnapFitted(ctx, element, element.videoWidth, element.videoHeight, box, radius, style);
      }
      return;
    }
    const clips =
      element !== root &&
      (style.overflowX === "hidden" ||
        style.overflowY === "hidden" ||
        style.overflowX === "clip" ||
        style.overflowY === "clip" ||
        style.overflowX === "scroll" ||
        style.overflowY === "scroll" ||
        style.overflowX === "auto" ||
        style.overflowY === "auto");
    if (clips) {
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(box.x, box.y, box.w, box.h, radius);
      ctx.clip();
    }
    drawChildren();
    if (clips) ctx.restore();
  };

  walk(root, 1);

  for (const item of deferred) {
    if (pinnedIn) {
      const b = item.element.getBoundingClientRect();
      if (
        !(
          b.right > pinnedIn.left &&
          b.left < pinnedIn.right &&
          b.bottom > pinnedIn.top &&
          b.top < pinnedIn.bottom
        )
      ) {
        continue;
      }
    }
    walk(item.element, item.opacity, true);
  }
  ctx.globalAlpha = 1;
}

/**
 * Paints the surrounding area around a glass surface into a compact context for edge mirroring (MIRROR).
 */
function drawToneAroundSnapshot(
  ctx: CanvasRenderingContext2D,
  root: Element,
  box: { left: number; top: number; width: number; height: number },
  reach: number,
  options: Omit<ToneDomSnapshotOptions, "origin" | "region"> = {},
) {
  drawToneDomSnapshot(ctx, root, {
    ...options,
    origin: { left: box.left, top: box.top },
    region: {
      left: box.left - reach,
      top: box.top - reach,
      right: box.left + box.width + reach,
      bottom: box.top + box.height + reach,
    },
    maxNodes: options.maxNodes ?? 220,
  });
}

/* ── Global staggered settle recapture queue (prevents multi-glass spikes) ── */

const TONE_LIQUID_SETTLE = { after: 120, apart: 50 };
let toneLiquidSettleFrom = 0;
let toneLiquidMovedAt = 0;

function markToneLiquidMoved(now = performance.now()) {
  toneLiquidMovedAt = now;
}

function scheduleToneLiquidSettle(hold: (timer: number) => void, take: () => void) {
  const attempt = () => {
    const wait =
      Math.max(toneLiquidSettleFrom, toneLiquidMovedAt + TONE_LIQUID_SETTLE.after) -
      performance.now();
    if (wait > 0) {
      hold(window.setTimeout(attempt, wait));
      return;
    }
    toneLiquidSettleFrom = performance.now() + TONE_LIQUID_SETTLE.apart;
    hold(0);
    take();
  };
  hold(window.setTimeout(attempt, TONE_LIQUID_SETTLE.after));
}

// Tone UI Liquid Glass — Unified Singleton WebGL2 Optical & Physics Engine
// Single shared WebGL2 context that powers Tone UI's full-system radical Liquid Glass controls
// and blits each frame to its host's own 2D <canvas> — zero WebGL context exhaustion, unified
// across buttons, pills, tabs, segmented controls, sliders, switches, and slide-to-confirm controls.
//
// Performance guarantees:
// - Idle 0-rAF: loop stops completely when all springs, glows, and pulls settle.
// - Full uniform & texture diffing: identical frames submit zero GPU calls.
// - FROST_PASS + BACK_SKIP: large frosted lenses downsample background & pre-blur into a small FBO.
// - partOf + shownOf: texSubImage2D partial uploads + gl.scissor tight bounds.
// - Expressive damped liquid physics + press-point GLOW/LIGHT + active MIRROR color reflection +
//   refined prismatic edge dispersion, with automatic degradation on prefers-reduced-motion /
//   prefers-reduced-transparency / contrast / forced-colors / contextlost.

type ToneLiquidRgb = [number, number, number];
type ToneLiquidRgba = [number, number, number, number];

type ToneLiquidSpring = { x: number; v: number };

type ToneLiquidBendMode = "edge" | "radial" | "bezel";

type ToneLiquidOptics = {
  /** Override tint color (CSS color string). Defaults to white on light surfaces, obsidian on dark. */
  tintColor?: string;
  /** Subtle inner rim stroke (opacity 0..1, width in CSS px). */
  borderColor?: string;
  borderAlpha?: number;
  borderWidth?: number;
  /** Crisp outer hairline outline on dark glass (opacity 0..1, width in CSS px). */
  outlineColor?: string;
  outlineAlpha?: number;
  outlineWidth?: number;
  /** Blend between sharp bent image and Gaussian frost (0..1, default 1). */
  frostMix?: number;
  /** Multiplier on frost blur near the bevel rim (default 1). */
  frostEdge?: number;
  /** Backdrop saturation multiplier (default 1.45 for natural crystal vibrancy). */
  saturation?: number;
  /** Clear glass mip-level softness in center and rim (default 0.35 and 2.2). */
  clearBlur?: number;
  clearBlurEdge?: number;
  /** Edge bend strength multiplier (default 1). */
  refraction?: number;
  /** Optical bend geometry: `edge` (pills/buttons), `radial` (frosted cards), `bezel` (lens dome). */
  bendMode?: ToneLiquidBendMode;
  /** Multiplier on how far inward the optical bend reaches (default 1). */
  bendDepth?: number;
  /** Exponential falloff curve from rim inward (default 1.6). */
  bendCurve?: number;
  /** Chromatic edge dispersion (default 0.12 on clear lenses for subtle physical optical split; 0 = none). */
  dispersion?: number;
  /** Subtle center magnification (default 0; Tabs/Slider/Switch lenses use ~0.12..0.22). */
  magnify?: number;
  /** Zoom factor in `bezel` mode (default 1). */
  zoom?: number;
  /** Optional 1.22px dual-arc 45° rim shine (0..1; default 0 except bezel mode). */
  rimShine?: number;
  /** Rim light leans subtly (40%) toward pointer while pointer moves (default true on interactive lenses). */
  cursorLight?: boolean;
  /** Overall studio lighting intensity (default 1). */
  light?: number;
  /** Rim light and line width multipliers (default 1). */
  rim?: number;
  rimWidth?: number;
  /** Bevel width multiplier (default 1). */
  bevel?: number;
  /** Specular fresnel, inner shading, top reflection, warm caustic multipliers. */
  fresnel?: number;
  inner?: number;
  reflection?: number;
  caustic?: number;
  /** Surrounding-color edge reflection strength (MIRROR, default 1; 0 disables). */
  mirror?: number;
  /** Drop shadow strength, softness, and offset multipliers. */
  shadow?: number;
  shadowSoftness?: number;
  shadowOffset?: number;
  shadowFlush?: boolean;
  /** Dark-mode overrides. */
  dark?: {
    tint?: number;
    tintColor?: string;
    borderColor?: string;
    borderAlpha?: number;
    outlineColor?: string;
    outlineAlpha?: number;
  };
};

type ToneLiquidLensFrame = {
  left: number;
  top: number;
  width: number;
  height: number;
  unit: number;
  cx: number;
  cy: number;
  hx: number;
  hy: number;
  radius: number;
  corners?: [number, number, number, number];
  bodyX: number;
  droplet?: { x: number; r: number; k: number };
  bevel: number;
  band?: number;
  shadow: number;
  shadowSoftness: number;
  shadowOffset: number;
  shadowFlush?: boolean;
  strength: number;
  color: ToneLiquidRgb;
  surface: ToneLiquidRgb;
  edgeClear: number;
  /** Optional 1.22px dual-arc 45° rim shine (0..1, default 0 unless bezel mode sets shine). */
  rimShine?: number;
  /** Gentle 40% rim light lean toward fine pointer (default true; strictly Idle 0-rAF when pointer stops). */
  cursorLight?: boolean;
  border?: ToneLiquidRgb;
  borderAlpha?: number;
  borderWidth?: number;
  outline?: { color: ToneLiquidRgb; alpha: number; width: number };
  refraction?: {
    paint: (back: CanvasRenderingContext2D, front: CanvasRenderingContext2D) => void | boolean;
    refract: number;
    magnify: number;
    dispersion: number;
    blurCenter: number;
    blurEdge: number;
    frost: number;
    blur?: number;
    blurMix?: number;
    radial?: number;
    bezel?: { depth: number; bend: number; zoom?: number; split?: number; shine?: number };
    part?: boolean;
  };
  reflection?: {
    paint: (around: CanvasRenderingContext2D, reach: number) => void;
    height: number;
    live?: boolean;
  };
  tune?: {
    rim?: number;
    rimWidth?: number;
    fresnel?: number;
    inner?: number;
    reflection?: number;
    caustic?: number;
    mirror?: number;
    bendCurve?: number;
    bendDepth?: number;
    saturation?: number;
    frostEdge?: number;
  };
  glow?: {
    x: number;
    y: number;
    r: number;
    amount: number;
    halo?: { amount: number };
  };
  pointerLight?: boolean;
  screenX: number;
  screenY: number;
  scale?: number;
};

type ToneLiquidView = {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  dirty: boolean;
  repaint?: boolean;
  visible: boolean;
  step: (dt: number, reducedMotion: boolean) => boolean;
  lens: (refresh: boolean) => ToneLiquidLensFrame | null;
  drawn?: () => void;
  lost: () => void;
  /** Enable restrained rubber-band pull deformation on held pointer drag. */
  pull?: boolean;
  held?: boolean;
  /** Host scale controlled by the view (engine multiplies with pull stretch). */
  grow?: number;
  /** True for interactive buttons (press GLOW burst); false/undefined for surfaces (soft LIGHT). */
  button?: boolean;
  /** Explicit opt-in for adjacent button SDF bridge fusion (COHESION; default false). */
  cohesion?: boolean;
  pressArea?: Element;
  pulled?: { x: number; y: number; sx: number; sy: number };
  near?: Element[];
};

type ToneLiquidEngineStats = {
  draws: number;
  skipped: number;
  uploads: number;
  activeViews: number;
  running: boolean;
};

type ToneLiquidEngine = {
  add: (view: ToneLiquidView) => void;
  remove: (view: ToneLiquidView) => void;
  wake: () => void;
  drive: (step: (dt: number) => boolean) => () => void;
  light: (
    view: ToneLiquidView,
    how?: { on?: HTMLElement; press?: boolean; brief?: boolean },
  ) => void;
  lit: (view: ToneLiquidView) => boolean;
  resolveColor: (css: string) => ToneLiquidRgba;
  getStats: () => ToneLiquidEngineStats;
};

/* ── Expressive Physical Liquid Glass Constants ───────────────────────────── */

const TONE_LIQUID_DESIGN_HEIGHT = 120;

/**
 * Expressive underdamped liquid drop springs — out-of-phase hover X/Y wobble, bouncy press,
 * velvety lens slide, and crisp settling straight back to Idle 0-rAF.
 */
const TONE_LIQUID_SPRINGS = {
  press: { omega: 16, zeta: 0.6 },
  hoverX: { omega: 17, zeta: 0.42 },
  hoverY: { omega: 12, zeta: 0.34 },
  dropletOut: { omega: 6, zeta: 0.72 },
  dropletIn: { omega: 14, zeta: 0.72 },
  slide: { omega: 16, zeta: 0.75 },
  drag: { omega: 42, zeta: 0.999 },
} as const;

const TONE_LIQUID_GLOW = {
  amount: 3.45,
  stack: 3,
  select: 0.46,
  selectReach: 1.6,
  selectSpread: 1.2,
  reach: 1.65,
  spread: 3,
  hold: 0.18,
  riseSpeed: 60,
  fadeSpeed: 5.8,
  spreadSpeed: 5.2,
  halo: 0.35,
} as const;

const TONE_LIQUID_GLOW_SMALL = {
  ...TONE_LIQUID_GLOW,
  reach: 0.74,
  spread: 0.74,
  riseSpeed: 26,
} as const;

const TONE_LIQUID_GLOW_BRIEF = {
  hold: 0.05,
  riseSpeed: 90,
  fadeSpeed: 11,
  spreadSpeed: 10,
} as const;

const TONE_LIQUID_LIGHT = {
  on: true,
  strength: 0.3,
  strengthDark: 0.18,
  press: 1,
  size: 0.9,
  sizeMin: 36,
  sizeMax: 180,
  rise: 0.22,
  riseBounce: 0.16,
  fade: 0.38,
} as const;

const TONE_LIQUID_MIRROR = {
  line: 1,
  band: 0.72,
  depth: 0.58,
  fall: 1.0,
  soft: 1.0,
  gain: 1.85,
  dim: 0.62,
  under: 0.08,
  underFull: 0.24,
  reach: 0.55,
  reachMin: 24,
  reachMax: 96,
  near: 0.25,
  mid: 0.35,
  far: 0.4,
  bounce: 0.62,
  tint: 1.0,
} as const;

const TONE_LIQUID_PULL = {
  on: true,
  smallUntil: 72,
  smallReach: 4,
  smallReachPerPx: 0.14,
  reach: 3,
  reachPerPx: 0.04,
  reachMax: 10,
  resistance: 0.55,
  follow: 0.17,
  followPerPx: 5e-4,
  release: 0.48,
  /** Elastic gel snapback on release. */
  releaseBounce: 0.4,
  stretch: 0.48,
  stretchPerSpeed: 6.5e-5,
  stretchPerDrift: 5e-5,
  smallStretchMax: 0.19,
  stretchMax: 0.12,
  driftIn: 12,
  driftOut: 10,
} as const;

const TONE_LIQUID_COHESION = {
  reach: 1.1,
  reachMin: 2,
  reachMax: 6,
  light: 0.07,
  lightFade: 1,
} as const;

function toneCohesionSoftness(height: number): number {
  return Math.min(
    Math.max(TONE_LIQUID_COHESION.reach * height, TONE_LIQUID_COHESION.reachMin),
    TONE_LIQUID_COHESION.reachMax,
  );
}

function stepToneSpring(
  s: ToneLiquidSpring,
  target: number,
  { omega, zeta }: { omega: number; zeta: number },
  dt: number,
): boolean {
  const d = s.x - target;
  if (zeta > 0.9995) {
    const b = s.v + omega * d;
    const e = Math.exp(-omega * dt);
    s.x = target + (d + b * dt) * e;
    s.v = (s.v - omega * b * dt) * e;
  } else {
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    const b = (s.v + zeta * omega * d) / wd;
    const e = Math.exp(-zeta * omega * dt);
    const cos = Math.cos(wd * dt);
    const sin = Math.sin(wd * dt);
    const x = (d * cos + b * sin) * e;
    s.x = target + x;
    s.v = e * wd * (b * cos - d * sin) - zeta * omega * x;
  }
  const scale = Math.max(1, Math.abs(target));
  const settled = Math.abs(s.x - target) < 5e-4 * scale && Math.abs(s.v) < 0.005 * scale;
  if (settled) {
    s.x = target;
    s.v = 0;
  }
  return !settled;
}

const toneLiquidLerp = (a: number, b: number, t: number) => a + (b - a) * t;
const toneLiquidClamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const toneLiquidSmooth = (a: number, b: number, v: number) => {
  const t = toneLiquidClamp((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const toneLiquidMixRgb = (a: ToneLiquidRgb, b: ToneLiquidRgb, t: number): ToneLiquidRgb => [
  toneLiquidLerp(a[0], b[0], t),
  toneLiquidLerp(a[1], b[1], t),
  toneLiquidLerp(a[2], b[2], t),
];
const toneLiquidRgbCss = (c: ToneLiquidRgb) =>
  `rgb(${Math.round(c[0] * 255)} ${Math.round(c[1] * 255)} ${Math.round(c[2] * 255)})`;

function toneLiquidRubberBand(offset: number, limit: number, resistance = 0.55): number {
  if (!(limit > 0)) return 0;
  return Math.sign(offset) * limit * (1 - 1 / ((Math.abs(offset) * resistance) / limit + 1));
}

function parseLiquidColorAlpha(c: string): number {
  const trimmed = c.trim();
  if (!trimmed || trimmed === "transparent") return 0;
  const legacy = /^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+%?)\s*\)$/i.exec(trimmed);
  if (legacy) {
    const raw = legacy[1] ?? "0";
    return raw.endsWith("%") ? parseFloat(raw) / 100 : parseFloat(raw);
  }
  const modern = /\/\s*([\d.]+%?)\s*\)$/.exec(trimmed);
  if (modern) {
    const raw = modern[1] ?? "0";
    return raw.endsWith("%") ? parseFloat(raw) / 100 : parseFloat(raw);
  }
  return 1;
}

const isLiquidOpaqueSurface = (c: string) =>
  Boolean(c) && c !== "transparent" && parseLiquidColorAlpha(c) >= 0.85;

/**
 * Resolves the underlying opaque canvas/backdrop surface color beneath `el`, deliberately
 * skipping semi-transparent glass vessel/substrate tints (alpha < 0.85) so dark-mode controls
 * mounted inside frosted/nested glass cards never misread a translucent white sheen as a bright
 * white light-mode backdrop.
 */
function toneLiquidSurfaceColorOf(el: Element | null): string {
  for (let a = el; a; a = a.parentElement) {
    const c = window.getComputedStyle(a).backgroundColor;
    if (isLiquidOpaqueSurface(c)) return c;
  }
  const modeScope = el?.closest("[data-tn-mode], [data-tone-mode], [data-theme], .dark, .light");
  if (modeScope) {
    const attr =
      modeScope.getAttribute("data-tn-mode") ??
      modeScope.getAttribute("data-tone-mode") ??
      modeScope.getAttribute("data-theme");
    if (attr === "light") return "#fbfbfc";
    if (attr === "dark") return "#08090a";
    if (modeScope.classList.contains("light") && !modeScope.classList.contains("dark")) {
      return "#fbfbfc";
    }
    if (modeScope.classList.contains("dark")) return "#08090a";
  }
  const isDark =
    document.documentElement.classList.contains("dark") ||
    document.documentElement.getAttribute("data-theme") === "dark" ||
    document.documentElement.getAttribute("data-tone-mode") === "dark" ||
    document.documentElement.getAttribute("data-tn-mode") === "dark" ||
    window.getComputedStyle(document.documentElement).colorScheme.includes("dark");
  return isDark ? "#08090a" : "#fbfbfc";
}

function isToneLiquidWindowHidden(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.hidden === true ||
    document.visibilityState === "hidden" ||
    document.documentElement?.dataset.windowVisible === "false"
  );
}

function isToneLiquidReducedMotion(mq?: MediaQueryList | null): boolean {
  if (typeof document !== "undefined") {
    const attr = document.documentElement?.dataset.reducedMotion;
    if (attr === "true") return true;
    if (attr === "false") return false;
  }
  if (mq) return mq.matches;
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function isToneLiquidOpticsRestricted(): boolean {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (
      isToneLiquidWindowHidden() ||
      root?.dataset.highContrast === "true" ||
      root?.dataset.toneSurface === "solid" ||
      root?.dataset.toneSurface === "crisp"
    ) {
      return true;
    }
  }
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return Boolean(
    window.matchMedia("(prefers-reduced-transparency: reduce)").matches ||
      window.matchMedia("(prefers-contrast: more)").matches ||
      window.matchMedia("(forced-colors: active)").matches,
  );
}

/* ── GLSL 300 es Shaders ──────────────────────────────────────────────────── */

const TONE_LIQUID_VERTEX = `#version 300 es
in vec2 a;
void main() { gl_Position = vec4(a, 0.0, 1.0); }
`;

const TONE_LIQUID_FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 uSize, uCenter, uHalf, uLightDir;
uniform float uUnit, uDevicePx, uRadius, uBevel, uBodyX, uBand, uFieldRadius;
uniform vec4 uCorners, uFieldCorners;
uniform vec3 uDrop;
uniform float uRim, uCaustic, uInner, uTopRefl, uTopBase, uRimWidth, uFresnel;
uniform float uShadow, uShadowSoft, uShadowOffset, uShadowFlush;
uniform float uLightMix, uEdgeClear;
uniform vec3 uSurface, uColor, uBorder;
uniform float uBorderWidth, uBorderAlpha;
uniform vec4 uOutline;
uniform float uOutlineWidth;
uniform sampler2D uBack, uFront;
uniform float uTextured, uRefract, uMag, uDisp, uBlurCenter, uBlurEdge, uBlurShift;
uniform float uFrost, uFrostBlur, uFrostMix, uFrostEdge, uSaturation, uBendCurve, uEdgeBand;
uniform vec2 uRadial;
uniform vec4 uBezel;
uniform float uBezelShine;
uniform vec4 uGlow;
uniform vec2 uGlowHalo;
uniform vec4 uLight;
uniform sampler2D uFrostPic;
uniform vec4 uFrostPass;
uniform float uBackSkip;
uniform float uCssPx;
uniform sampler2D uAround;
uniform vec4 uAroundBox;
uniform float uAroundScale, uReach;
uniform vec4 uMirror, uSeen;
uniform vec2 uBounce;
uniform float uFall, uSoft;
uniform vec2 uUnder;
uniform float uNearCount;
uniform vec4 uNear[4], uNearShape[4], uNearTint[4], uNearLine[4], uNearLook[4], uNearShade[4], uNearMirror[4], uNearGlow[4], uNearLight[4];
uniform vec2 uNearPair[4];
uniform float uNearFade;
out vec4 outColor;

vec2 toUv(vec2 d) {
  vec2 q = d * uUnit;
  return clamp(vec2(q.x / uSize.x, 1.0 - q.y / uSize.y), vec2(0.0005), vec2(0.9995));
}

vec3 backdrop(vec2 st, float lod) {
  vec4 c = textureLod(uBack, st, max(lod - uBackSkip, 0.0));
  return c.rgb + (1.0 - c.a) * uSurface;
}

vec3 around(vec2 d, float spread) {
  vec2 st = clamp((d - uAroundBox.xy) / uAroundBox.zw, vec2(0.002), vec2(0.998));
  vec4 c = textureLod(uAround, vec2(st.x, 1.0 - st.y), log2(max(spread * uAroundScale, 1.0)));
  return c.rgb + (1.0 - c.a) * uSurface;
}

vec3 frosted(vec2 p, float sigma) {
  float lod = max(log2(sigma * 0.8 * uUnit) - 0.5, 0.0);
  vec3 sum = vec3(0.0);
  float total = 0.0;
  for (int i = 0; i < 32; i++) {
    float f = float(i) + 0.5;
    float r = sqrt(f / 32.0) * 2.5 * sigma;
    float a = f * 2.39996323;
    float w = exp(-0.5 * r * r / (sigma * sigma));
    sum += backdrop(toUv(p + r * vec2(cos(a), sin(a))), lod) * w;
    total += w;
  }
  return sum / total;
}

vec3 bent(vec2 p, vec2 bend, float split, float lod) {
  if (split <= 1e-4) {
    return backdrop(toUv(p + bend), lod);
  }
  return vec3(
    backdrop(toUv(p + bend * (1.0 + split)), lod).r,
    backdrop(toUv(p + bend), lod).g,
    backdrop(toUv(p + bend * (1.0 - split)), lod).b
  );
}

float roundRect(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float bodyRect(vec2 p, vec4 r) {
  return roundRect(p, uHalf, p.x < 0.0 ? (p.y < 0.0 ? r.x : r.w) : (p.y < 0.0 ? r.y : r.z));
}

float melt(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (a - b) / k, 0.0, 1.0);
  return mix(a, b, h) - k * h * (1.0 - h);
}

float selfShape(vec2 p) {
  float body = bodyRect(p - vec2(uBodyX, 0.0), uCorners);
  if (uDrop.y > 0.0) {
    float d = length(p - vec2(uDrop.x, 0.0)) - uDrop.y;
    body = melt(d, body, max(uDrop.z, 1e-3));
  }
  return body;
}

float nearBox(int i, vec2 p) {
  return roundRect(p - uNear[i].xy, uNear[i].zw, uNearShape[i].x);
}

float shape(vec2 p) {
  float s = selfShape(p);
  for (int i = 0; i < 4; i++) {
    if (float(i) >= uNearCount) break;
    s = melt(nearBox(i, p), s, max(uNearShape[i].z, 1e-3));
  }
  return s;
}

float field(vec2 p) {
  float f = bodyRect(p - vec2(uBodyX, 0.0), uFieldCorners);
  for (int i = 0; i < 4; i++) {
    if (float(i) >= uNearCount) break;
    f = melt(roundRect(p - uNear[i].xy, uNear[i].zw, uNearShape[i].y), f, max(uNearShape[i].z, 1e-3));
  }
  return f;
}

float dim(float k) { return pow(clamp(k, 0.0, 1.0), 1.0 / 2.2); }
vec3 dim(vec3 k) { return pow(clamp(k, 0.0, 1.0), vec3(1.0 / 2.2)); }

float height(vec2 p, float bevel) {
  float t = pow(clamp(-shape(p) / bevel, 0.0, 1.0), 1.0 / 1.4);
  return sqrt(1.0 - (1.0 - t) * (1.0 - t));
}

float radialRatio(float d) {
  return clamp(1.0 - abs(d) / (min(uHalf.x, uHalf.y) * uEdgeBand / 0.35), 0.0, 1.0);
}

vec2 radialBend(vec2 q, float d) {
  vec2 c = q - vec2(uBodyX, 0.0);
  float k = pow(radialRatio(d), uBendCurve) * smoothstep(1.5 * uCssPx, -0.5 * uCssPx, d);
  return -c / max(length(c), 1e-4) * k * uRadial;
}

vec3 frostedRadial(vec2 q, float dq, float sigma) {
  float lod = max(log2(sigma * 0.8 * uUnit) - 0.5, 0.0);
  vec3 sum = vec3(0.0);
  float total = 0.0;
  for (int i = 0; i < 32; i++) {
    float f = float(i) + 0.5;
    float r = sqrt(f / 32.0) * 2.5 * sigma;
    float a = f * 2.39996323;
    vec2 t = q + r * vec2(cos(a), sin(a));
    float dt = shape(t);
    float w = exp(-0.5 * r * r / (sigma * sigma)) * step(dt, 0.0);
    sum += backdrop(toUv(uCenter + t + radialBend(t, dt)), lod) * w;
    total += w;
  }
  return total > 1e-4 ? sum / total : backdrop(toUv(uCenter + q + radialBend(q, dq)), lod);
}

float frostDeep(float d) {
  if (uFrostPass.x < 1.5) return 0.0;
  float band = 4.0 * uFrostPass.y * uDevicePx;
  return 1.0 - smoothstep(-band, -0.5 * band, d);
}

vec3 frostPicture() {
  return texture(uFrostPic, gl_FragCoord.xy * uFrostPass.zw).rgb;
}

void main() {
  bool pre = uFrostPass.x > 0.5 && uFrostPass.x < 1.5;
  vec2 fc = pre ? gl_FragCoord.xy * uFrostPass.y : gl_FragCoord.xy;
  float frostReach = pre ? 1.0 + 2.0 * uFrostPass.y * uDevicePx : 1.0;
  vec2 px = vec2(fc.x, uSize.y - fc.y);
  vec2 local = px / uUnit - uCenter;
  float dist = shape(local);

  float side = -1.0;
  float share = 1.0;
  float mine = dist;
  float nearTotal = 1.0;
  float nearT[4] = float[4](0.0, 0.0, 0.0, 0.0);
  float nearD[4] = float[4](0.0, 0.0, 0.0, 0.0);
  float scale = 1.0;
  float bevel = uBevel;
  float refract = uRefract;
  float blurShift = uBlurShift;
  float shadowAmount = uShadow;
  float shadowSoft = uShadowSoft;
  float shadowOffset = uShadowOffset;
  float ny = local.y / uHalf.y;
  float nx = (local.x - uBodyX) / uHalf.x;
  float ly = local.y;
  vec3 lineColor = uBorder;
  float lineAlpha = step(1e-4, uBorderWidth) * uBorderAlpha;
  float lineWidth = uBorderWidth;
  vec3 mirrorShape = vec3(uMirror.z, uReach, uSoft);
  float glowNear = 0.0;
  float lightNear = 0.0;
  float ownLight = 1.0;

  if (uNearCount > 0.0) {
    mine = selfShape(local);
    float nearest = 1e9;
    float sumScale = 1.0;
    float sumBevel = uBevel;
    float sumRefract = uRefract;
    vec3 sumShadow = vec3(uShadow, uShadowSoft, uShadowOffset);
    vec3 sumPlace = vec3(ny, nx, ly);
    vec3 sumLine = uBorder * lineAlpha;
    float sumAlpha = lineAlpha;
    float sumWidth = uBorderWidth * lineAlpha;
    vec3 sumMirror = mirrorShape;
    float apartAll = 0.0;
    float glowJoined = 0.0;
    float lightJoined = 0.0;
    for (int i = 0; i < 4; i++) {
      if (float(i) >= uNearCount) break;
      float d = nearBox(i, local);
      nearD[i] = d;
      nearest = min(nearest, d);
      float t = clamp(0.5 + (mine - d) / max(uNearShape[i].z, 1e-3), 0.0, 1.0);
      nearT[i] = t;
      float r = t / max(1.0 - t, 1e-4);
      nearTotal += r;
      vec4 n = uNear[i];
      sumScale += r * uNearShade[i].w;
      sumBevel += r * uNearShape[i].w;
      sumRefract += r * uNearLook[i].x;
      sumShadow += r * uNearShade[i].xyz;
      sumPlace += r * vec3((local.y - n.y) / n.w, (local.x - n.x) / n.z, local.y - n.y);
      float a = uNearLine[i].w;
      sumLine += r * a * uNearLine[i].rgb;
      sumAlpha += r * a;
      sumWidth += r * a * uNearLook[i].z;
      sumMirror += r * uNearMirror[i].xyz;
      float join = uNearPair[i].y * exp(-max(d - mine, 0.0) / max(uHalf.y * uNearFade, 0.5));
      float apart = r * (1.0 - join);
      apartAll += apart;
      vec2 gd = (local - uNearGlow[i].xy) / max(uNearGlow[i].z, 1.0);
      float glow = uNearGlow[i].w * exp(-dot(gd, gd));
      float light = uNearLight[i].w * max(1.0 - length(local - uNearLight[i].xy) / max(uNearLight[i].z, 1e-3), 0.0);
      glowNear += apart * glow;
      lightNear += apart * light;
      glowJoined += join * glow;
      lightJoined += join * light;
    }
    side = mine - nearest;
    share = clamp(0.5 - side / (4.0 * uDevicePx), 0.0, 1.0);
    scale = sumScale / nearTotal;
    bevel = sumBevel / nearTotal;
    refract = sumRefract / nearTotal;
    blurShift = uBlurShift + log2(max(scale, 1e-3));
    shadowAmount = sumShadow.x / nearTotal;
    shadowSoft = sumShadow.y / nearTotal;
    shadowOffset = sumShadow.z / nearTotal;
    ny = sumPlace.x / nearTotal;
    nx = sumPlace.y / nearTotal;
    ly = sumPlace.z / nearTotal;
    lineAlpha = sumAlpha / nearTotal;
    if (sumAlpha > 1e-4) {
      lineColor = sumLine / sumAlpha;
      lineWidth = sumWidth / sumAlpha;
    }
    mirrorShape = sumMirror / nearTotal;
    glowNear = glowNear / nearTotal + glowJoined;
    lightNear = lightNear / nearTotal + lightJoined;
    ownLight = 1.0 - apartAll / nearTotal;
  }

  // Soft elevation shadow
  float vFade = smoothstep(-0.1, 0.9, ny) * 0.92 + 0.08;
  float outside = mix(smoothstep(-4.0 * scale, 14.0 * scale, dist), 1.0, uShadowFlush);
  float nearS = 1.0 - smoothstep(-6.0 * scale, shadowSoft, shape(local - vec2(0.0, shadowOffset)));
  float farS = 1.0 - smoothstep(-10.0 * scale, shadowSoft * 1.5, shape(local - vec2(0.0, shadowOffset * 1.6)));
  float border = min(min(px.x, px.y), min(uSize.x - px.x, uSize.y - px.y));
  float sh = clamp((nearS + farS) * shadowAmount * vFade * outside, 0.0, 0.82) * smoothstep(0.0, 14.0, border);
  vec4 outsideCol = vec4(0.0, 0.0, 0.0, 1.0 - dim(1.0 - sh));

  float glowAt = 0.0;
  if (uGlow.w > 0.0) {
    vec2 gd = (local - uGlow.xy) / max(uGlow.z, 1.0);
    glowAt = uGlow.w * exp(-dot(gd, gd));
    if (uGlowHalo.x > 0.5) {
      float edgeDist = bodyRect(local - vec2(uBodyX, 0.0), uCorners);
      float halo = glowAt * uGlowHalo.y * exp(-max(edgeDist, 0.0) / 28.0) * smoothstep(0.0, 14.0, border);
      float pageL = max(dot(uSurface, vec3(0.2126, 0.7152, 0.0722)), 1e-4);
      float pageMax = max(max(uSurface.r, uSurface.g), uSurface.b);
      float coverH = clamp((pow(pageL, 1.0 / (1.0 + halo)) / pageL - 1.0) * pageMax / max(1.0 - pageMax, 1e-3), 0.0, 1.0);
      outsideCol = vec4(uSurface / max(pageMax, 1e-3) * coverH, coverH + outsideCol.a * (1.0 - coverH));
    }
  }

  float aa = max(fwidth(dist), 1e-4);
  float mask = 1.0 - smoothstep(-aa, aa, dist);
  float cover = 1.0;
  if (uNearCount > 0.0) {
    outsideCol *= share;
    float fade = 4.0 * uCssPx;
    for (int i = 0; i < 4; i++) {
      if (float(i) >= uNearCount) break;
      float s = mine - nearD[i];
      if (uNearPair[i].x > 0.5) cover *= step(s, fade + 2.0 * uDevicePx);
      else cover *= smoothstep(fade, -fade, s);
    }
    if (cover <= 0.0 && !pre) {
      outColor = outsideCol * (1.0 - mask);
      return;
    }
  }
  if (mask <= 0.0 && !pre) {
    outColor = outsideCol;
    return;
  }

  // Bevel height field & surface normal
  float e = 1.25 * scale;
  float h = height(local, bevel);
  vec2 grad = vec2(height(local + vec2(e, 0.0), bevel) - h, height(local + vec2(0.0, e), bevel) - h) / e;
  vec3 normal = normalize(vec3(-grad * 42.0 * scale, 1.0));
  float depth = clamp(1.0 - h, 0.0, 1.0);
  float edge = 1.0 - smoothstep(0.0, bevel * uEdgeBand, -dist);
  vec2 dir = normalize(vec2(shape(local + vec2(e, 0.0)) - dist, shape(local + vec2(0.0, e)) - dist) + 1e-6);

  vec3 glass;
  if (uTextured > 0.5 && uBezel.x > 0.0) {
    float fd = field(local);
    vec2 way = normalize(vec2(field(local + vec2(e, 0.0)) - fd, field(local + vec2(0.0, e)) - fd) + 1e-6);
    float x = clamp(-dist / uBezel.x, 0.0, 1.0);
    float pull = uBezel.y * (1.0 - sqrt((2.0 - x) * x));
    vec2 middle = uCenter + vec2(uBodyX, 0.0);
    vec2 base = middle + (local - vec2(uBodyX, 0.0)) / uBezel.z - way * pull;
    vec2 spread = way * pull * uBezel.w;
    bool split = dot(spread, spread) * uUnit * uUnit >= 0.04;
    if (uFrostBlur > 0.0 && dist < frostReach) {
      float deep = frostDeep(dist);
      vec3 frost = deep > 0.0 ? frostPicture() : vec3(0.0);
      if (deep < 1.0) {
        vec3 here = split
          ? vec3(frosted(base + spread * 0.7778, uFrostBlur).r, frosted(base, uFrostBlur).g, frosted(base - spread * 0.7778, uFrostBlur).b)
          : frosted(base, uFrostBlur);
        frost = mix(here, frost, deep);
      }
      if (pre) { outColor = vec4(frost, 1.0); return; }
      glass = frost;
    } else if (split) {
      float wide = max(log2(max(length(spread) * uUnit / 3.0, 1.0)), 0.0);
      vec3 a = backdrop(toUv(base + spread), wide);
      vec3 b = backdrop(toUv(base + spread * 0.6667), wide);
      vec3 c = backdrop(toUv(base + spread * 0.3333), wide);
      vec3 d = backdrop(toUv(base), wide);
      vec3 f = backdrop(toUv(base - spread * 0.3333), wide);
      vec3 g = backdrop(toUv(base - spread * 0.6667), wide);
      vec3 k = backdrop(toUv(base - spread), wide);
      glass = vec3(
        (a.r + b.r * 0.6667 + c.r * 0.3333) * 0.5,
        (b.g * 0.3333 + c.g * 0.6667 + d.g + f.g * 0.6667 + g.g * 0.3333) / 3.0,
        (f.b * 0.3333 + g.b * 0.6667 + k.b) * 0.5
      );
    } else {
      glass = backdrop(toUv(base), 0.0);
    }
    if (uSaturation != 1.0) glass = max(mix(vec3(dot(glass, vec3(0.2126, 0.7152, 0.0722))), glass, uSaturation), 0.0);
  } else if (uTextured > 0.5 && (uRadial.x > 0.0 || uRadial.y > 0.0)) {
    float ratio = radialRatio(dist);
    float sharpLod = max(uBlurShift, 0.0);
    if (uFrostBlur > 0.0 && dist < frostReach) {
      float deep = frostDeep(dist);
      vec3 frost = deep > 0.0 ? frostPicture() : vec3(0.0);
      if (deep < 1.0) frost = mix(frostedRadial(local, dist, uFrostBlur * mix(1.0, uFrostEdge, pow(ratio, 1.3))), frost, deep);
      if (pre) { outColor = vec4(frost, 1.0); return; }
      glass = uFrostMix < 1.0 ? mix(bent(uCenter + local, radialBend(local, dist), uDisp * 0.35, sharpLod), frost, uFrostMix) : frost;
    } else {
      glass = bent(uCenter + local, radialBend(local, dist), uDisp * 0.35, sharpLod);
    }
    if (uSaturation != 1.0) glass = max(mix(vec3(dot(glass, vec3(0.2126, 0.7152, 0.0722))), glass, uSaturation), 0.0);
  } else if (uTextured > 0.5) {
    float bendEdge = edge;
    vec2 bendDir = dir;
    if (uBand > 0.0) {
      float fd = field(local);
      bendDir = normalize(vec2(field(local + vec2(e, 0.0)) - fd, field(local + vec2(0.0, e)) - fd) + 1e-6);
      bendEdge = 1.0 - smoothstep(0.0, uBand, -fd);
    }
    vec2 magnified = local / (uMag * h + 1.0);
    vec2 bend = -bendDir * refract * pow(bendEdge, uBendCurve);
    float split = uDisp * 0.35;
    float lod = max(mix(uBlurCenter, uBlurEdge, pow(bendEdge, 1.3)) + blurShift, 0.0);
    vec2 at = uCenter + magnified;
    if (uFrostBlur > 0.0 && dist < frostReach) {
      float deep = frostDeep(dist);
      vec3 frost = deep > 0.0 ? frostPicture() : vec3(0.0);
      if (deep < 1.0) frost = mix(frosted(at + bend, uFrostBlur * mix(1.0, uFrostEdge, pow(bendEdge, 1.3))), frost, deep);
      if (pre) { outColor = vec4(frost, 1.0); return; }
      glass = uFrostMix < 1.0 ? mix(bent(at, bend, split, lod), frost, uFrostMix) : frost;
    } else {
      glass = bent(at, bend, split, lod);
    }
    if (uSaturation != 1.0) glass = max(mix(vec3(dot(glass, vec3(0.2126, 0.7152, 0.0722))), glass, uSaturation), 0.0);
  } else {
    glass = mix(uSurface, uColor, 1.0 - edge * uEdgeClear);
  }

  if (pre) {
    outColor = vec4(0.0);
    return;
  }

  // Top studio reflection
  float top = (1.0 - smoothstep(-0.05, 0.75, ny)) * (1.0 - nx * 0.12) * uTopRefl * 0.6 + uTopBase;
  vec3 topDim = dim(1.0 - vec3(1.0, 1.0, 0.78) * top);
  glass *= topDim;
  vec3 seenThrough = glass;

  glass = mix(glass, uColor, uFrost * step(0.5, uTextured));

  float mirrorShare = 1.0;
  if (uNearCount > 0.0) {
    vec3 sumLook = glass;
    float sumW = 1.0;
    float sumMirrors = 1.0;
    for (int i = 0; i < 4; i++) {
      if (float(i) >= uNearCount) break;
      bool clearNear = uNearLook[i].y > 0.5;
      float t = clearNear == (uTextured > 0.5) ? nearT[i] : (clearNear ? 0.0 : min(1.0, 2.0 * nearT[i]));
      float w = t / max(1.0 - t, 1e-4);
      vec3 look = clearNear ? mix(seenThrough, uNearTint[i].rgb, uNearTint[i].a) : mix(uSurface, uNearTint[i].rgb, 1.0 - edge * uEdgeClear) * topDim;
      sumLook += w * look;
      sumW += w;
      sumMirrors += w * uNearMirror[i].w;
    }
    glass = sumLook / sumW;
    mirrorShare = sumMirrors / sumW;
    for (int i = 0; i < 4; i++) {
      if (float(i) >= uNearCount) break;
      mirrorShare *= 1.0 - 4.0 * nearT[i] * (1.0 - nearT[i]);
    }
  }

  // Inner optical depth shading
  float up = clamp(-dir.y, 0.0, 1.0);
  float right = clamp(dir.x, 0.0, 1.0);
  float left = clamp(-dir.x, 0.0, 1.0);
  float down = clamp(dir.y, 0.0, 1.0);
  float innerBand = smoothstep(bevel * -0.19, bevel * -0.024, dist);
  glass *= dim(1.0 - innerBand * (up + left * 0.6 + right * 0.3 + down * 0.15) * uInner * 2.2);
  float deepBand = smoothstep(bevel * -0.73, bevel * -0.13, dist);
  glass *= dim(1.0 - deepBand * left * uInner * 2.0);
  float hx = (dist + bevel * 0.45) / (bevel * 0.26);
  float ring = exp(-hx * hx);
  glass *= dim(1.0 - ring * (right * 0.9 + up * 0.5 + left * 0.4 + down * 0.3) * uInner * 1.5);

  // Studio rim light + Fresnel (leans subtly 40% toward fine pointer when cursorLight is enabled)
  float fresnel = pow(clamp(1.0 - normal.z, 0.0, 1.0), 6.0);
  float rimW = max(uDevicePx * 1.1, scale) * uRimWidth;
  float rimLine = 1.0 - smoothstep(0.0, rimW * 1.6, abs(dist + rimW * 1.8));
  float fall = exp(-(ly / (30.0 * scale)) * (ly / (30.0 * scale)));
  float studio = right * right * fall * 0.9 + down * down * 0.2 + left * left * 0.55;
  float lightCos = dot(dir, uLightDir);
  float facing = clamp(lightCos, 0.0, 1.0);
  float away = clamp(-lightCos, 0.0, 1.0);
  float aimed = facing * facing * 0.9 + away * away * 0.55;
  float lean = uLightMix * 0.4;
  float rimDir = mix(studio, aimed, lean);
  float front = mix(right, facing, lean);
  float back = mix(left, away, lean);

  // Surrounding-color edge mirroring (MIRROR)
  float into = clamp(-dist / mirrorShape.x, 0.0, 1.0);
  float look = mirrorShape.y * (1.0 - into);
  vec2 rimAt = uCenter + local - dir * dist;
  vec2 across = vec2(-dir.y, dir.x) * mirrorShape.z * 0.7;
  bool mirrors = uMirror.x + uMirror.y > 0.0 && into < 1.0;
  float inside = min(uHalf.x, uHalf.y);
  vec3 seen = vec3(0.0);
  vec3 under = mirrors ? vec3(0.0) : uSurface;
  for (int i = 0; i < 3; i++) {
    float ahead = look * (0.4 + 0.3 * float(i));
    vec2 at = rimAt + dir * ahead;
    seen += (around(at, mirrorShape.z) * 0.4 + around(at + across, mirrorShape.z) * 0.3 + around(at - across, mirrorShape.z) * 0.3) * uSeen[i];
    if (mirrors) {
      vec2 below = rimAt - dir * min(ahead, inside);
      under += (around(below, mirrorShape.z) * 0.4 + around(below + across, mirrorShape.z) * 0.3 + around(below - across, mirrorShape.z) * 0.3) * uSeen[i];
    }
  }
  vec3 lies = abs(under - uSurface);
  under = mix(uSurface, under, smoothstep(uUnder.x, uUnder.y, max(max(lies.r, lies.g), lies.b)));

  float seenMax = max(max(seen.r, seen.g), seen.b);
  vec3 bounce = mix(vec3(1.0), seen / max(seenMax, 1e-3), smoothstep(0.08, 0.5, seenMax) * uBounce.y);
  vec3 rimCol = mix(vec3(1.0), bounce, down * 0.6);
  rimCol = mix(rimCol, bounce * uBounce.x, back * 0.85);
  glass += rimCol * (rimLine * rimDir * uRim + fresnel * front * uFresnel * step(0.001, uRim));

  vec3 differs = (seen - under) * uSeen.w;
  float much = max(max(abs(differs.r), abs(differs.g)), abs(differs.b));
  vec3 hue = differs / max(much, 1e-4);
  much = min(much, 1.0);
  float bandM = pow(1.0 - into, uFall) * uMirror.y * smoothstep(0.0, rimW * 1.8, -dist);
  float mirrorAmt = min(max(rimLine * uMirror.x, bandM), 1.0) * much * mirrorShare;
  glass *= 1.0 - max(-hue, 0.0) * mirrorAmt * uMirror.w;
  glass += max(clamp(under + hue, 0.0, 1.0) - glass, 0.0) * mirrorAmt;

  // Hue-preserving luminance press burst (GLOW)
  float glassL = max(dot(glass, vec3(0.2126, 0.7152, 0.0722)), 1e-4);
  float glowHere = glowAt;
  if (uNearCount > 0.0) glowHere = glowHere * ownLight + glowNear;
  if (glowHere > 1e-4) {
    glass *= pow(glassL, 1.0 / (1.0 + glowHere)) / glassL;
  }

  // Soft surface press light (LIGHT)
  float white = uLight.w > 0.0 ? uLight.w * max(1.0 - length(local - uLight.xy) / max(uLight.z, 1e-3), 0.0) : 0.0;
  if (uNearCount > 0.0) white = white * ownLight + lightNear;
  if (white > 0.0) glass = mix(glass, vec3(1.0), min(white, 1.0));

  // Subtle warm bottom caustic
  glass += vec3(1.0, 0.94, 0.88) * smoothstep(0.72, 0.98, depth) * down * uCaustic;

  // Inner rim line & dark outer hairline
  glass = mix(glass, lineColor, smoothstep(-lineWidth - aa, -lineWidth + aa, dist) * lineAlpha);
  if (uOutlineWidth > 0.0) {
    glass = mix(glass, uOutline.rgb, smoothstep(-uOutlineWidth - aa, -uOutlineWidth + aa, dist) * uOutline.a);
  }
  if (uBezelShine > 0.0) {
    float toLight = abs(dir.x + dir.y);
    float along = max(-dist, 0.0) / (1.22 * uCssPx * sqrt(max(1.0, toLight)));
    if (along < 1.0) {
      glass = mix(glass, vec3(1.0), uBezelShine * pow(min(1.0, toLight), 1.5) * (1.0 - pow(along, 1.5)));
    }
  }

  vec4 col = mix(outsideCol, vec4(clamp(glass, 0.0, 1.0), 1.0), mask * cover);
  vec4 fg = texture(uFront, gl_FragCoord.xy / uSize) * mask * cover * uFrost * step(0.5, uTextured);
  outColor = fg + col * (1.0 - fg.a);
}
`;

/* ── Singleton WebGL2 Engine Factory ──────────────────────────────────────── */

function createToneLiquidEngine(): ToneLiquidEngine | null {
  const glCanvas = document.createElement("canvas");
  const gl = glCanvas.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
  });
  if (!gl) return null;

  const compile = (type: number, src: string) => {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    return shader;
  };
  const vs = compile(gl.VERTEX_SHADER, TONE_LIQUID_VERTEX);
  const fs = compile(gl.FRAGMENT_SHADER, TONE_LIQUID_FRAGMENT);
  const program = gl.createProgram();
  if (!vs || !fs || !program) return null;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    return null;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const attr = gl.getAttribLocation(program, "a");
  gl.enableVertexAttribArray(attr);
  gl.vertexAttribPointer(attr, 2, gl.FLOAT, false, 0, 0);

  const stats = { draws: 0, skipped: 0, uploads: 0 };

  const makeLayer = () => {
    const canvas = document.createElement("canvas");
    return { canvas, ctx: canvas.getContext("2d") };
  };
  const setFilters = (mipmapped: boolean) => {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(
      gl.TEXTURE_2D,
      gl.TEXTURE_MIN_FILTER,
      mipmapped ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR,
    );
  };
  const makeTexture = (mipmapped: boolean) => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    setFilters(mipmapped);
    if (mipmapped) gl.generateMipmap(gl.TEXTURE_2D);
    return tex;
  };

  type Picture = { tex: WebGLTexture | null; w: number; h: number };
  type Part = { x: number; y: number; w: number; h: number };
  const strip = makeLayer();

  const upload = (
    to: Picture,
    from: HTMLCanvasElement,
    mipmapped: boolean,
    part?: Part | null,
  ): Part | null => {
    const w = from.width;
    const h = from.height;
    if (!to.tex || to.w !== w || to.h !== h) {
      if (to.tex) gl.deleteTexture(to.tex);
      to.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, to.tex);
      setFilters(mipmapped);
      gl.texStorage2D(
        gl.TEXTURE_2D,
        mipmapped ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1,
        gl.RGBA8,
        w,
        h,
      );
      to.w = w;
      to.h = h;
      part = null;
    } else {
      gl.bindTexture(gl.TEXTURE_2D, to.tex);
    }
    stats.uploads++;
    if (part && strip.ctx) {
      const sw = Math.min(w, Math.max(strip.canvas.width, part.w));
      const sh = Math.min(h, Math.max(strip.canvas.height, part.h));
      if (strip.canvas.width !== sw || strip.canvas.height !== sh) {
        strip.canvas.width = sw;
        strip.canvas.height = sh;
      }
      part = { x: Math.min(part.x, w - sw), y: Math.min(part.y, h - sh), w: sw, h: sh };
      const c = strip.ctx;
      c.globalCompositeOperation = "copy";
      c.imageSmoothingEnabled = false;
      c.drawImage(from, part.x, part.y, part.w, part.h, 0, 0, part.w, part.h);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        part.x,
        h - part.y - part.h,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        strip.canvas,
      );
    } else {
      part = null;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, from);
    }
    if (mipmapped) gl.generateMipmap(gl.TEXTURE_2D);
    return part ?? null;
  };

  const fallbackFront = makeLayer();
  const aroundLayer = makeLayer();
  if (!fallbackFront.ctx || !aroundLayer.ctx) return null;

  type Layer = ReturnType<typeof makeLayer>;
  type Layers = { back: Layer; front: Layer | null; used: number };
  const LAYER_SIZES = 10;
  const layersOf = new Map<string, Layers>();
  let layerUse = 0;

  const sizedLayer = (w: number, h: number) => {
    const l = makeLayer();
    l.canvas.width = w;
    l.canvas.height = h;
    return l;
  };

  const layersFor = (w: number, h: number, fw: number, fh: number) => {
    const key = `${w}x${h}|${fw}x${fh}`;
    let l = layersOf.get(key);
    if (!l) {
      if (layersOf.size >= LAYER_SIZES) {
        let oldest = "";
        let least = Infinity;
        for (const [k, o] of layersOf) {
          if (o.used < least) {
            oldest = k;
            least = o.used;
          }
        }
        const gone = layersOf.get(oldest);
        for (const o of gone ? [gone.back, gone.front] : []) {
          if (o) o.canvas.width = o.canvas.height = 0;
        }
        layersOf.delete(oldest);
      }
      l = { back: sizedLayer(w, h), front: null, used: 0 };
      layersOf.set(key, l);
    }
    if (fw && !l.front) l.front = sizedLayer(fw, fh);
    l.used = ++layerUse;
    return l;
  };

  const BACK_SKIP_MOST = 2;
  const backSkipOf = (m: ToneLiquidLensFrame, dpr: number) => {
    const r = m.refraction;
    if (!r || toneLiquidClamp(r.blurMix ?? 1) < 1) return 0;
    const soft =
      Math.max(0, r.blur ?? 0) * Math.min(1, Math.max(0.05, m.tune?.frostEdge ?? 1)) * dpr;
    return soft > 0
      ? toneLiquidClamp(Math.floor(Math.log2(soft * 0.8) - 0.5), 0, BACK_SKIP_MOST)
      : 0;
  };

  type Painted = {
    back: Picture;
    front: Picture;
    w: number;
    h: number;
    skip: number;
    at: number;
    held: Part | null;
  };
  const painted = new Map<ToneLiquidView, Painted>();

  type Mirrored = {
    pic: Picture;
    w: number;
    h: number;
    at: number;
    left: number;
    top: number;
    reach: number;
    due: boolean;
    timer: number;
    busy: boolean;
  };
  const mirrored = new Map<ToneLiquidView, Mirrored>();
  const pictured: Mirrored[] = [];
  const AROUND_SCALE = 0.5;
  const AROUND_EVERY = 400;
  const AROUND_WAIT = 2000;
  const REPAINT_EVERY = 120;
  let busy = false;
  let ranLast = false;

  const blank = { back: makeTexture(true), front: makeTexture(false) };
  gl.activeTexture(gl.TEXTURE3);
  gl.bindTexture(gl.TEXTURE_2D, blank.front);
  gl.activeTexture(gl.TEXTURE0);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.uniform1i(gl.getUniformLocation(program, "uBack"), 0);
  gl.uniform1i(gl.getUniformLocation(program, "uFront"), 1);
  gl.uniform1i(gl.getUniformLocation(program, "uAround"), 2);
  gl.uniform1i(gl.getUniformLocation(program, "uFrostPic"), 3);

  const FROST_PASS = { area: 150_000, sigma: 5, texel: 2.5, most: 3 };
  const frostPassAt = gl.getUniformLocation(program, "uFrostPass");
  let frostPassHeld = 0;
  const frostPic = {
    tex: null as WebGLTexture | null,
    fbo: null as WebGLFramebuffer | null,
    w: 0,
    h: 0,
    broken: false,
  };

  const frostRoom = (w: number, h: number) => {
    if (frostPic.broken) return false;
    if (frostPic.tex && frostPic.w >= w && frostPic.h >= h) return true;
    const tw = Math.max(frostPic.w, w);
    const th = Math.max(frostPic.h, h);
    if (frostPic.tex) gl.deleteTexture(frostPic.tex);
    frostPic.tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, frostPic.tex);
    setFilters(false);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, tw, th);
    frostPic.fbo ??= gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, frostPic.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, frostPic.tex, 0);
    frostPic.broken = gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    frostPic.w = tw;
    frostPic.h = th;
    return !frostPic.broken;
  };

  const locations = new Map<string, WebGLUniformLocation | null>();
  const loc = (name: string) => {
    if (!locations.has(name)) locations.set(name, gl.getUniformLocation(program, name));
    return locations.get(name) ?? null;
  };

  const sent: number[] = [];
  const names: string[] = [];
  const sizes: number[] = [];
  const set = (name: string, a: number, b?: number, c?: number, d?: number) => {
    names.push(name);
    sizes.push(b === undefined ? 1 : c === undefined ? 2 : d === undefined ? 3 : 4);
    sent.push(a, b ?? 0, c ?? 0, d ?? 0);
  };
  const held = new Map<string, [number, number, number, number]>();
  const send = () => {
    for (let i = 0; i < names.length; i++) {
      const at = i * 4;
      const a = sent[at] ?? 0;
      const b = sent[at + 1] ?? 0;
      const c = sent[at + 2] ?? 0;
      const d = sent[at + 3] ?? 0;
      const name = names[i];
      if (!name) continue;
      let h = held.get(name);
      if (h && h[0] === a && h[1] === b && h[2] === c && h[3] === d) continue;
      if (!h) held.set(name, (h = [a, b, c, d]));
      else [h[0], h[1], h[2], h[3]] = [a, b, c, d];
      const to = loc(name);
      if (sizes[i] === 1) gl.uniform1f(to, a);
      else if (sizes[i] === 2) gl.uniform2f(to, a, b);
      else if (sizes[i] === 3) gl.uniform3f(to, a, b, c);
      else gl.uniform4f(to, a, b, c, d);
    }
  };

  const shown = new WeakMap<ToneLiquidView, { sent: number[]; box: string }>();
  const views = new Set<ToneLiquidView>();
  const cursorViews = new WeakSet<ToneLiquidView>();
  const cursor = { x: 0, y: 0, active: false, moved: false };
  let cursorMix = 0;
  const reducedMotionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
  const isReducedMotion = () => isToneLiquidReducedMotion(reducedMotionMq);
  let dead = false;
  let pausedHidden = isToneLiquidWindowHidden();
  let pausedDirty = false;

  // Color resolver with fast-path parser + 1x1 canvas cache (avoids DOM mutations for common CSS colors)
  const probeCanvas = document.createElement("canvas");
  probeCanvas.width = probeCanvas.height = 1;
  const probeCtx = probeCanvas.getContext("2d", { willReadFrequently: true });
  const colorCache = new Map<string, ToneLiquidRgba>();

  const resolveColor = (css: string): ToneLiquidRgba => {
    const trimmed = css.trim();
    if (!trimmed) return [1, 1, 1, 1];
    const hit = colorCache.get(trimmed);
    if (hit) return [hit[0], hit[1], hit[2], hit[3]];
    if (!probeCtx) return [1, 1, 1, 1];

    let target = trimmed;
    if (trimmed.includes("var(") || /currentcolor/i.test(trimmed)) {
      const span = document.createElement("span");
      span.style.color = trimmed;
      document.body.appendChild(span);
      target = window.getComputedStyle(span).color;
      span.remove();
    }
    probeCtx.clearRect(0, 0, 1, 1);
    probeCtx.fillStyle = "rgba(0,0,0,0)";
    probeCtx.fillStyle = target;
    probeCtx.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 0] = probeCtx.getImageData(0, 0, 1, 1).data;
    const rgba: ToneLiquidRgba = [r / 255, g / 255, b / 255, a / 255];
    if (!trimmed.includes("var(") && !/currentcolor/i.test(trimmed)) {
      if (colorCache.size > 300) colorCache.clear();
      colorCache.set(trimmed, rgba);
    }
    return rgba;
  };

  const hostOf = (v: ToneLiquidView) => v.canvas.parentElement;

  /* ── Surface press LIGHT ────────────────────────────────────────────────── */

  const beam = { x: 0, y: 0, over: null as EventTarget | null, id: -1 };
  type Lit = {
    glow: ToneLiquidSpring;
    x: number;
    y: number;
    press: boolean;
    key: boolean;
    free: boolean;
    sx: number;
    sy: number;
    hx: number;
    hy: number;
    bodyX: number;
  };
  const lights = new Map<ToneLiquidView, Lit>();
  let relit = false;

  const isUnder = (v: ToneLiquidView, s: Lit) => {
    if (Math.abs(beam.x - s.sx) > s.hx || Math.abs(beam.y - s.sy) > s.hy) return false;
    if (s.free) return true;
    const host = hostOf(v);
    return (
      Boolean(host) &&
      beam.over instanceof Node &&
      host!.contains(beam.over) &&
      !host!.matches(':disabled, [data-disabled], [aria-disabled="true"]')
    );
  };

  const isInnermost = (v: ToneLiquidView) => {
    const host = hostOf(v);
    for (const [other, s] of lights) {
      const inner = hostOf(other);
      if (
        other !== v &&
        !s.free &&
        other.visible &&
        host &&
        inner &&
        inner !== host &&
        host.contains(inner) &&
        isUnder(other, s)
      ) {
        return false;
      }
    }
    return true;
  };

  const stepLight = (v: ToneLiquidView, dt: number, still: boolean) => {
    const s = lights.get(v);
    if (!s) return false;
    const isHeld = s.press || s.key;
    const target = TONE_LIQUID_LIGHT.on && isHeld ? TONE_LIQUID_LIGHT.press : 0;
    if (still) {
      const changed = s.glow.x !== target;
      s.glow.x = target;
      s.glow.v = 0;
      return changed;
    }
    return stepToneSpring(
      s.glow,
      target,
      isHeld
        ? {
            omega: (2 * Math.PI) / Math.max(TONE_LIQUID_LIGHT.rise, 0.01),
            zeta: toneLiquidClamp(1 - TONE_LIQUID_LIGHT.riseBounce, 0.2, 1),
          }
        : { omega: (2 * Math.PI) / Math.max(TONE_LIQUID_LIGHT.fade, 0.01), zeta: 1 },
      dt,
    );
  };

  const shineOf = (lit: Lit, m: ToneLiquidLensFrame): [number, number, number, number] | null => {
    const shine =
      TONE_LIQUID_LIGHT.on && m.pointerLight !== false ? toneLiquidClamp(lit.glow.x) : 0;
    if (shine <= 0) return null;
    const pageL = 0.2126 * m.surface[0] + 0.7152 * m.surface[1] + 0.0722 * m.surface[2];
    const side = Math.max(m.hx, m.hy);
    const span = toneLiquidClamp(
      TONE_LIQUID_LIGHT.size * 2 * side,
      TONE_LIQUID_LIGHT.sizeMin,
      TONE_LIQUID_LIGHT.sizeMax,
    );
    return [
      lit.x,
      lit.y,
      span,
      shine *
        toneLiquidClamp(
          toneLiquidLerp(
            TONE_LIQUID_LIGHT.strengthDark,
            TONE_LIQUID_LIGHT.strength,
            toneLiquidSmooth(0.25, 0.6, pageL),
          ),
        ),
    ];
  };

  /* ── Button press GLOW ──────────────────────────────────────────────────── */

  type Flash = {
    glow: ToneLiquidSpring;
    spread: ToneLiquidSpring;
    x: number;
    y: number;
    hold: number;
    level: number;
    small: number;
    height: number;
    by: number;
    key: boolean;
    choice: boolean;
    halo: boolean;
    brief: boolean;
  };
  const flashes = new Map<ToneLiquidView, Flash>();

  const flashTune = (small: number, brief = false) => {
    const base =
      small <= 0
        ? TONE_LIQUID_GLOW
        : small >= 1
          ? TONE_LIQUID_GLOW_SMALL
          : {
              ...TONE_LIQUID_GLOW,
              reach: toneLiquidLerp(TONE_LIQUID_GLOW.reach, TONE_LIQUID_GLOW_SMALL.reach, small),
              spread: toneLiquidLerp(TONE_LIQUID_GLOW.spread, TONE_LIQUID_GLOW_SMALL.spread, small),
              riseSpeed: toneLiquidLerp(
                TONE_LIQUID_GLOW.riseSpeed,
                TONE_LIQUID_GLOW_SMALL.riseSpeed,
                small,
              ),
            };
    return brief ? { ...base, ...TONE_LIQUID_GLOW_BRIEF } : base;
  };

  const triggerFlash = (
    v: ToneLiquidView,
    x?: number,
    y?: number,
    choice?: HTMLElement,
    on?: HTMLElement,
    halo = false,
    brief = false,
  ) => {
    const host = hostOf(v);
    if (!host) return null;
    let f = flashes.get(v);
    if (!f) {
      f = {
        glow: { x: 0, v: 0 },
        spread: { x: 0, v: 0 },
        x: 0,
        y: 0,
        hold: 0,
        level: 0,
        small: 0,
        height: 0,
        by: -1,
        key: false,
        choice: false,
        halo: false,
        brief: false,
      };
      flashes.set(v, f);
    }
    const r = host.getBoundingClientRect();
    if (f.glow.x < 0.08) f.spread.x = f.spread.v = 0;
    f.x =
      x === undefined ? 0 : toneLiquidClamp(x - (r.left + r.width / 2), -r.width / 2, r.width / 2);
    f.y =
      y === undefined
        ? 0
        : toneLiquidClamp(y - (r.top + r.height / 2), -r.height / 2, r.height / 2);
    f.choice = Boolean(choice);
    f.halo = halo;
    f.brief = brief;
    f.height = (choice ?? on ?? host).offsetHeight || 40;
    f.small = choice
      ? 0
      : 1 - toneLiquidSmooth(2, 2.4, ((on ?? host).offsetWidth || 40) / Math.max(f.height, 1));
    const tune = flashTune(f.small, f.brief);
    f.level = Math.min(Math.max(f.glow.x, 0) + (choice ? tune.select : 1), tune.stack);
    f.hold = tune.hold;
    wake();
    return f;
  };

  const stepFlash = (v: ToneLiquidView, dt: number, still: boolean) => {
    const f = flashes.get(v);
    if (!f) return false;
    if (still) {
      const changed = f.glow.x !== 0;
      f.glow.x = f.glow.v = f.spread.x = f.spread.v = f.hold = 0;
      return changed;
    }
    const active = f.by !== -1 || f.key || f.hold > 0;
    const holding = f.hold > 0;
    f.hold = Math.max(0, f.hold - dt);
    const tune = flashTune(f.small, f.brief);
    const a = stepToneSpring(
      f.glow,
      active ? f.level : 0,
      { omega: active ? tune.riseSpeed : tune.fadeSpeed, zeta: 1 },
      dt,
    );
    const b = stepToneSpring(
      f.spread,
      active || f.glow.x > 0.004 ? 1 : 0,
      { omega: tune.spreadSpeed, zeta: 1 },
      dt,
    );
    return holding || a || (b && f.glow.x > 0.004);
  };

  const flashOf = (v: ToneLiquidView): ToneLiquidLensFrame["glow"] => {
    const f = flashes.get(v);
    if (!f || f.glow.x <= 0.004) return undefined;
    const tune = flashTune(f.small, f.brief);
    const k = Math.max(0.5, v.grow ?? 1);
    const far = toneLiquidClamp(f.spread.x);
    const reach = f.choice
      ? tune.selectReach + tune.selectSpread * far
      : tune.reach + tune.spread * far;
    return {
      x: f.x / k,
      y: f.y / k,
      r: f.height * reach,
      amount: Math.max(0, f.glow.x) * tune.amount,
      halo: f.halo ? { amount: tune.halo } : undefined,
    };
  };

  /* ── Restrained Rubber-Band PULL ────────────────────────────────────────── */

  type Pulled = {
    x: ToneLiquidSpring;
    y: ToneLiquidSpring;
    by: {
      id: number;
      x: number;
      y: number;
      nowX: number;
      nowY: number;
      cx: number;
      cy: number;
      lastX: number;
      lastY: number;
      size: number;
    } | null;
    driftX: number;
    driftY: number;
    own: string[] | null;
    moved: string;
    scaled: string;
  };
  const pulls = new Map<ToneLiquidView, Pulled>();
  const pulledOf = (v: ToneLiquidView) => {
    let p = pulls.get(v);
    if (!p) {
      p = {
        x: { x: 0, v: 0 },
        y: { x: 0, v: 0 },
        by: null,
        driftX: 0,
        driftY: 0,
        own: null,
        moved: "",
        scaled: "",
      };
      pulls.set(v, p);
    }
    return p;
  };
  const restOf = (host: HTMLElement, p: Pulled) => {
    const r = host.getBoundingClientRect();
    return { x: r.left + r.width / 2 - p.x.x, y: r.top + r.height / 2 - p.y.x };
  };
  const letGoPull = (v: ToneLiquidView, p: Pulled) => {
    p.by = null;
    v.held = false;
  };

  const stepPull = (v: ToneLiquidView, dt: number, still: boolean) => {
    const p = pulls.get(v);
    if (!p && v.grow === undefined) return false;
    const host = hostOf(v);
    if (!host) return false;
    const s = p ?? pulledOf(v);
    if (s.by && (v.pull !== true || !TONE_LIQUID_PULL.on)) letGoPull(v, s);
    let sx = 1;
    let sy = 1;
    let moving = false;
    if (still) {
      s.x.x = s.x.v = s.y.x = s.y.v = s.driftX = s.driftY = 0;
    } else if (
      s.by ||
      s.x.x !== 0 ||
      s.y.x !== 0 ||
      s.x.v !== 0 ||
      s.y.v !== 0 ||
      s.driftX !== 0 ||
      s.driftY !== 0
    ) {
      const w = Math.max(host.offsetWidth, 1);
      const h = Math.max(host.offsetHeight, 1);
      const size = Math.max(w, h);
      const small = size <= TONE_LIQUID_PULL.smallUntil;
      let tx = 0;
      let ty = 0;
      const by = s.by;
      if (by) {
        const at = restOf(host, s);
        const dx = small
          ? by.nowX - by.x - (at.x - by.cx)
          : by.nowX - toneLiquidClamp(by.nowX, at.x - w / 2, at.x + w / 2);
        const dy = small
          ? by.nowY - by.y - (at.y - by.cy)
          : by.nowY - toneLiquidClamp(by.nowY, at.y - h / 2, at.y + h / 2);
        const limit = small
          ? TONE_LIQUID_PULL.smallReach + TONE_LIQUID_PULL.smallReachPerPx * size
          : Math.min(
              TONE_LIQUID_PULL.reachMax,
              TONE_LIQUID_PULL.reach + TONE_LIQUID_PULL.reachPerPx * size,
            );
        tx = toneLiquidRubberBand(dx, limit, TONE_LIQUID_PULL.resistance);
        ty = toneLiquidRubberBand(dy, limit, TONE_LIQUID_PULL.resistance);
        if (dt > 0) {
          s.driftX +=
            ((at.x - by.lastX) / dt - s.driftX) * Math.min(1, dt * TONE_LIQUID_PULL.driftIn);
          s.driftY +=
            ((at.y - by.lastY) / dt - s.driftY) * Math.min(1, dt * TONE_LIQUID_PULL.driftIn);
        }
        by.lastX = at.x;
        by.lastY = at.y;
      } else {
        s.driftX =
          Math.abs(s.driftX) < 1 ? 0 : s.driftX * Math.exp(-dt * TONE_LIQUID_PULL.driftOut);
        s.driftY =
          Math.abs(s.driftY) < 1 ? 0 : s.driftY * Math.exp(-dt * TONE_LIQUID_PULL.driftOut);
      }
      const spring = by
        ? {
            omega:
              (2 * Math.PI) / (TONE_LIQUID_PULL.follow + TONE_LIQUID_PULL.followPerPx * by.size),
            zeta: 1,
          }
        : {
            omega: (2 * Math.PI) / TONE_LIQUID_PULL.release,
            zeta: 1 - TONE_LIQUID_PULL.releaseBounce,
          };
      const mx = stepToneSpring(s.x, tx, spring, dt);
      const my = stepToneSpring(s.y, ty, spring, dt);
      const most = small ? TONE_LIQUID_PULL.smallStretchMax : TONE_LIQUID_PULL.stretchMax;
      const along = (pullS: ToneLiquidSpring, length: number, drift: number) =>
        Math.min(
          most,
          (TONE_LIQUID_PULL.stretch * Math.abs(pullS.x)) / length +
            TONE_LIQUID_PULL.stretchPerSpeed * Math.abs(pullS.v) +
            TONE_LIQUID_PULL.stretchPerDrift * Math.abs(drift),
        );
      const kx = along(s.x, w, s.driftX);
      const ky = along(s.y, h, s.driftY);
      sx = (1 + kx) / Math.sqrt(1 + ky);
      sy = (1 + ky) / Math.sqrt(1 + kx);
      moving = Boolean(by) || mx || my || s.driftX !== 0 || s.driftY !== 0;
    }
    const on = Math.abs(s.x.x) > 0.01 || Math.abs(s.y.x) > 0.01;
    const px = `${s.x.x.toFixed(3)}px`;
    const py = `${s.y.x.toFixed(3)}px`;
    const moved = !on
      ? ""
      : s.own
        ? `calc(${s.own[0]} + ${px}) calc(${s.own[1] ?? "0px"} + ${py})`
        : `${px} ${py}`;
    const grow = v.grow ?? 1;
    const even = Math.abs(sx - 1) < 1e-4 && Math.abs(sy - 1) < 1e-4;
    const scaled = even
      ? grow === 1
        ? ""
        : grow.toFixed(4)
      : `${(grow * sx).toFixed(5)} ${(grow * sy).toFixed(5)}`;
    if (moved !== s.moved || scaled !== s.scaled) moving = true;
    if (moved !== s.moved) host.style.translate = s.moved = moved;
    if (scaled !== s.scaled) host.style.scale = s.scaled = scaled;
    const at = v.pulled ?? (v.pulled = { x: 0, y: 0, sx: 1, sy: 1 });
    at.x = on ? s.x.x : 0;
    at.y = on ? s.y.x : 0;
    at.sx = even ? 1 : sx;
    at.sy = even ? 1 : sy;
    return moving;
  };

  /* ── Opt-in COHESION (adjacent button SDF melting) ──────────────────────── */

  type Melt = {
    v: ToneLiquidView;
    m: ToneLiquidLensFrame;
    host: Element;
    g: number;
    sx: number;
    sy: number;
    x: number;
    y: number;
    hx: number;
    hy: number;
    r: number;
    fr: number;
    rest: number;
    du: number;
  };
  const NEAR_MAX = 4;
  const NEAR_NAMES = Array.from({ length: NEAR_MAX }, (_, i) =>
    [
      "uNear",
      "uNearShape",
      "uNearTint",
      "uNearLine",
      "uNearLook",
      "uNearShade",
      "uNearMirror",
      "uNearGlow",
      "uNearLight",
    ].map((name) => `${name}[${i}]`),
  );
  const NEAR_PAIR = Array.from({ length: NEAR_MAX }, (_, i) => `uNearPair[${i}]`);
  const NEAR_VALUES = (NEAR_NAMES[0]?.length ?? 0) * 4 + 2;

  const mirrorOf = (m: ToneLiquidLensFrame) =>
    m.refraction
      ? m.strength *
        Math.max(0, m.tune?.mirror ?? 1) *
        toneLiquidClamp((1 - m.refraction.frost) / 0.4)
      : 0;

  const mirrorShapeOf = (m: ToneLiquidLensFrame) => {
    const reached = m.reflection
      ? toneLiquidClamp(
          m.reflection.height * TONE_LIQUID_MIRROR.reach,
          TONE_LIQUID_MIRROR.reachMin,
          TONE_LIQUID_MIRROR.reachMax,
        )
      : 0;
    const deep =
      Math.max(0.01, TONE_LIQUID_MIRROR.depth) *
      Math.max(1, Math.min(m.hx, m.hy, reached || Infinity));
    return {
      deep,
      reach: mirrorOf(m) > 0 && m.reflection ? reached : 0,
      soft: Math.max(0, TONE_LIQUID_MIRROR.soft) * reached,
    };
  };

  const nears = new Map<ToneLiquidView, number[]>();
  let shownCohesive = new Set<ToneLiquidView>();
  let meltsChanged = false;

  const measureMelt = (
    v: ToneLiquidView,
    m: ToneLiquidLensFrame | null | undefined,
  ): Melt | null => {
    const host = hostOf(v);
    if (!host || !m || m.width < 2 || m.height < 2) return null;
    const g = m.scale && m.scale > 0 ? m.scale : 1;
    const radius = Math.max(0, Math.min(m.radius, m.hx - 0.5, m.hy - 0.5));
    const band = m.refraction ? (m.band ?? 0) * m.unit : 0;
    return {
      v,
      m,
      host,
      g,
      sx: m.screenX,
      sy: m.screenY,
      x: m.screenX + m.bodyX * g,
      y: m.screenY,
      hx: Math.max(m.hx, 0.5 * m.unit) * g,
      hy: Math.max(m.hy, 0.5 * m.unit) * g,
      r: radius * g,
      fr: Math.min(Math.max(radius, band), Math.max(0, Math.min(m.hx, m.hy) - 0.5)) * g,
      rest: TONE_LIQUID_DESIGN_HEIGHT * m.unit * g,
      du: m.unit * g,
    };
  };

  const pushNearValues = (a: Melt, b: Melt, k: number, join: number, out: number[]) => {
    const to = 1 / a.du;
    const m = b.m;
    const r = m.refraction;
    const width = m.border ? Math.max(0, m.borderWidth ?? 1) : 0;
    const line = m.border ?? m.color;
    out.push((b.x - a.sx) * to, (b.y - a.sy) * to, b.hx * to, b.hy * to);
    out.push(b.r * to, b.fr * to, Math.max(k * to, 1e-3), Math.max(m.bevel, 2) * b.du * to);
    out.push(m.color[0], m.color[1], m.color[2], r ? toneLiquidClamp(r.frost) : 0);
    out.push(line[0], line[1], line[2], width > 0 ? toneLiquidClamp(m.borderAlpha ?? 1) : 0);
    out.push((r?.refract ?? 0) * b.du * to, r ? 1 : 0, width * b.g * to, 0);
    out.push(
      m.shadow * m.strength,
      m.shadowSoftness * b.du * to,
      m.shadowOffset * b.du * to,
      b.du * to,
    );
    const shapeB = mirrorShapeOf(m);
    const mine = mirrorOf(a.m);
    out.push(
      shapeB.deep * b.g * to,
      shapeB.reach * b.g * to,
      shapeB.soft * b.g * to,
      mine > 0 ? mirrorOf(m) / mine : 0,
    );
    const glow = m.glow ?? flashOf(b.v);
    if (glow) {
      out.push(
        (b.sx + glow.x * b.g - a.sx) * to,
        (b.sy + glow.y * b.g - a.sy) * to,
        glow.r * b.g * to,
        Math.max(0, glow.amount),
      );
    } else {
      out.push(0, 0, 1, 0);
    }
    const lit = lights.get(b.v);
    const light = lit ? shineOf(lit, m) : null;
    if (light) {
      out.push(
        (b.sx + light[0] * b.g - a.sx) * to,
        (b.sy + light[1] * b.g - a.sy) * to,
        light[2] * b.g * to,
        light[3],
      );
    } else {
      out.push(0, 0, 1, 0);
    }
    out.push(
      a.host.compareDocumentPosition(b.host) & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : 0,
      join,
    );
  };

  const cohere = (lensOf: Map<ToneLiquidView, ToneLiquidLensFrame | null>) => {
    const pool: Melt[] = [];
    const showing = new Set<ToneLiquidView>();
    for (const v of views) {
      if (v.cohesion !== true || !v.visible) continue;
      showing.add(v);
      let m = lensOf.get(v);
      if (m === undefined) lensOf.set(v, (m = v.lens(false)));
      const at = measureMelt(v, m);
      if (at) pool.push(at);
    }
    shownCohesive = showing;
    const changed = new Set<ToneLiquidView>();
    const regrouped = new Set<ToneLiquidView>();
    const melted = new Set<ToneLiquidView>();
    for (const a of pool) {
      const found: { b: Melt; gap: number; k: number; join: number }[] = [];
      for (const b of pool) {
        if (b === a || a.host.contains(b.host) || b.host.contains(a.host)) continue;
        const soft = toneCohesionSoftness(Math.min(a.rest, b.rest));
        if (soft <= 0) continue;
        const gap = Math.max(Math.abs(b.x - a.x) - a.hx - b.hx, Math.abs(b.y - a.y) - a.hy - b.hy);
        const k = soft * (1 - toneLiquidSmooth(0.5, 1, gap / soft));
        if (k > 0.05) {
          found.push({
            b,
            gap,
            k,
            join:
              (1 - toneLiquidSmooth(soft / 4, soft / 2, gap)) *
              toneLiquidClamp(TONE_LIQUID_COHESION.light),
          });
        }
      }
      found.sort((p, q) => p.gap - q.gap);
      const values: number[] = [];
      const hosts: Element[] = [];
      for (const { b, k, join } of found.slice(0, NEAR_MAX)) {
        pushNearValues(a, b, k, join, values);
        hosts.push(b.host);
      }
      const was = nears.get(a.v);
      if ((was?.length ?? 0) !== values.length || values.some((x, i) => x !== was![i])) {
        changed.add(a.v);
      }
      if (values.length) {
        nears.set(a.v, values);
        melted.add(a.v);
      } else {
        nears.delete(a.v);
      }
      const before = a.v.near ?? [];
      if (before.length !== hosts.length || hosts.some((h) => !before.includes(h))) {
        a.v.near = hosts.length ? hosts : undefined;
        regrouped.add(a.v);
      }
    }
    for (const v of [...nears.keys()]) {
      if (melted.has(v)) continue;
      nears.delete(v);
      changed.add(v);
    }
    return { changed, regrouped };
  };

  /* ── Partial texture upload & scissor tight bounds ──────────────────────── */

  const PART = { grain: 32, most: 0.85 };
  const partOf = (
    v: ToneLiquidView,
    m: ToneLiquidLensFrame,
    dpr: number,
    devW: number,
    devH: number,
    skip: number,
  ): Part | null => {
    const r = m.refraction;
    if (
      !r?.part ||
      skip ||
      (r.blur ?? 0) > 0 ||
      (r.radial ?? 0) > 0 ||
      (r.bezel && r.bezel.depth > 0) ||
      r.magnify <= -1
    ) {
      return null;
    }
    if (m.droplet && m.droplet.r > 0) return null;
    if (v.cohesion && nears.get(v)?.length) return null;
    const unit = m.unit;
    const s = r.magnify >= 0 ? 1 : 1 / (1 + r.magnify);
    const hx = Math.max(m.hx, unit / 2) + 2;
    const hy = Math.max(m.hy, unit / 2) + 2;
    const push = Math.abs(r.refract) * (1 + 0.35 * Math.abs(r.dispersion)) * unit;
    const lod = Math.max(r.blurCenter, r.blurEdge) + Math.log2(Math.max((unit * dpr) / 2.27, 1e-3));
    const reach = 2 ** (Math.ceil(Math.max(lod, 0)) + 2) + 4;
    const span = (lo: number, hi: number, size: number) => {
      const from = Math.max(0, Math.floor(toneLiquidClamp(lo * dpr, 0, size) - reach));
      const to = Math.min(size, Math.ceil(toneLiquidClamp(hi * dpr, 0, size) + reach));
      const length = Math.min(size, Math.ceil((to - from) / PART.grain) * PART.grain);
      return [Math.max(0, Math.min(from, size - length)), length];
    };
    const [x = 0, w = 0] = span(
      m.cx + Math.min(0, s * (m.bodyX - hx)) - push,
      m.cx + Math.max(0, s * (m.bodyX + hx)) + push,
      devW,
    );
    const [y = 0, h = 0] = span(m.cy - s * hy - push, m.cy + s * hy + push, devH);
    return w * h < PART.most * devW * devH ? { x, y, w, h } : null;
  };

  const holdsPart = (heldP: Part | null, part: Part | null) =>
    !heldP ||
    (Boolean(part) &&
      heldP.x <= part!.x &&
      heldP.y <= part!.y &&
      heldP.x + heldP.w >= part!.x + part!.w &&
      heldP.y + heldP.h >= part!.y + part!.h);

  const SHOWN = { pad: 2, most: 0.9 };
  const shownOf = (
    m: ToneLiquidLensFrame,
    dpr: number,
    devW: number,
    devH: number,
    nearCount: number,
    hasHalo: boolean,
  ): Part | null => {
    if (nearCount > 0 || hasHalo || (m.droplet && m.droplet.r > 0)) return null;
    const unit = m.unit;
    const k = unit * dpr;
    const cast = m.shadow * m.strength > 1e-4;
    const padS = cast ? Math.max(0, m.shadowSoftness) * 1.5 : 0;
    const offY = cast ? Math.max(0, m.shadowOffset) * 1.6 : 0;
    const hx = Math.max(m.hx / unit, 0.5);
    const hy = Math.max(m.hy / unit, 0.5);
    const side = hx + Math.max(2 / k, padS);
    const up = hy + Math.max(2 / k, padS);
    const down = hy + Math.max(2 / k, offY + padS);
    const cx = (m.cx + m.bodyX) / unit;
    const cy = m.cy / unit;
    const x0 = Math.max(0, Math.floor((cx - side) * k) - SHOWN.pad);
    const x1 = Math.min(devW, Math.ceil((cx + side) * k) + SHOWN.pad);
    const y0 = Math.max(0, Math.floor((cy - up) * k) - SHOWN.pad);
    const y1 = Math.min(devH, Math.ceil((cy + down) * k) + SHOWN.pad);
    if (!(x1 > x0 && y1 > y0)) return null;
    return (x1 - x0) * (y1 - y0) < SHOWN.most * devW * devH
      ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
      : null;
  };

  /* ── Single-View Draw ───────────────────────────────────────────────────── */

  const draw = (
    v: ToneLiquidView,
    refresh: boolean,
    repaint: boolean,
    preRead?: ToneLiquidLensFrame | null,
  ) => {
    const m = preRead !== undefined ? preRead : v.lens(refresh);
    let on = shown.get(v);
    if (!on) shown.set(v, (on = { sent: [], box: "" }));
    if (!m || m.width < 2 || m.height < 2) {
      v.ctx.clearRect(0, 0, v.canvas.width, v.canvas.height);
      on.sent.length = 0;
      return;
    }

    const box = `${m.left}|${m.top}|${m.width}|${m.height}`;
    if (box !== on.box) {
      on.box = box;
      const st = v.canvas.style;
      st.left = `${m.left}px`;
      st.top = `${m.top}px`;
      st.width = `${m.width}px`;
      st.height = `${m.height}px`;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const devW = Math.max(2, Math.round(m.width * dpr));
    const devH = Math.max(2, Math.round(m.height * dpr));
    if (v.canvas.width !== devW || v.canvas.height !== devH) {
      v.canvas.width = devW;
      v.canvas.height = devH;
      on.sent.length = 0;
    }

    const unit = m.unit;
    const r = m.refraction;
    let fresh = true;
    let p: Painted | undefined;
    let layers: Layers | undefined;
    const fronted = Boolean(r) && r!.paint.length > 1;
    const skip = backSkipOf(m, dpr);
    const part = r?.part ? partOf(v, m, dpr, devW, devH, skip) : null;

    if (r) {
      p = painted.get(v);
      if (!p) {
        p = {
          back: { tex: null, w: 0, h: 0 },
          front: { tex: null, w: 0, h: 0 },
          w: 0,
          h: 0,
          skip: 0,
          at: 0,
          held: null,
        };
        painted.set(v, p);
      }
      const now = performance.now();
      const sized = p.w === devW && p.h === devH && p.skip === skip;
      const heldP = holdsPart(p.held, part);
      fresh = !repaint && sized && heldP && now - p.at < REPAINT_EVERY;
      if (!fresh) {
        const bw = skip ? Math.max(2, Math.ceil(devW / 2 ** skip)) : devW;
        const bh = skip ? Math.max(2, Math.ceil(devH / 2 ** skip)) : devH;
        const l = layersFor(bw, bh, fronted ? devW : 0, fronted ? devH : 0);
        l.back.ctx!.setTransform(1, 0, 0, 1, 0, 0);
        l.back.ctx!.clearRect(0, 0, bw, bh);
        if (skip) l.back.ctx!.setTransform(bw / m.width, 0, 0, bh / m.height, 0, 0);
        else l.back.ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
        if (fronted && l.front) {
          l.front.ctx!.setTransform(1, 0, 0, 1, 0, 0);
          l.front.ctx!.clearRect(0, 0, devW, devH);
          l.front.ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
        }
        fresh = r.paint(l.back.ctx!, (l.front ?? fallbackFront).ctx!) === false && sized && heldP;
        if (!fresh) {
          layers = l;
          p.w = devW;
          p.h = devH;
          p.skip = skip;
          p.at = now;
        }
      }
    }

    sent.length = names.length = sizes.length = 0;

    // Surrounding environment mirror capture (MIRROR)
    const clearAmt = r ? toneLiquidClamp((1 - r.frost) / 0.4) : 0;
    const mirror = m.strength * Math.max(0, m.tune?.mirror ?? 1) * clearAmt;
    const refl = mirror > 1e-3 ? m.reflection : undefined;
    if (refresh && m.reflection && !refl) {
      const idle = mirrored.get(v);
      if (idle) idle.due = true;
    }
    let picture: Mirrored | undefined;
    if (refl) {
      let a = mirrored.get(v);
      if (!a) {
        a = {
          pic: { tex: null, w: 0, h: 0 },
          w: 0,
          h: 0,
          at: 0,
          left: 0,
          top: 0,
          reach: 0,
          due: true,
          timer: 0,
          busy: false,
        };
        mirrored.set(v, a);
      }
      const taken = a;
      const reach = toneLiquidClamp(
        refl.height * TONE_LIQUID_MIRROR.reach,
        TONE_LIQUID_MIRROR.reachMin,
        TONE_LIQUID_MIRROR.reachMax,
      );
      const aw = Math.max(2, Math.ceil((m.width + 2 * reach) * AROUND_SCALE));
      const ah = Math.max(2, Math.ceil((m.height + 2 * reach) * AROUND_SCALE));
      const now = performance.now();
      if (refresh || (refl.live && repaint) || a.w !== aw || a.h !== ah || a.reach !== reach) {
        a.due = true;
      }
      if (a.due && a.w && busy && !refl.live && now - a.at < AROUND_WAIT) {
        a.busy = true;
      } else if (a.due && a.w && now - a.at < AROUND_EVERY) {
        if (!a.timer) {
          a.timer = window.setTimeout(
            () => {
              taken.timer = 0;
              if (mirrored.get(v) !== taken) return;
              v.repaint = true;
              wake();
            },
            AROUND_EVERY - (now - a.at),
          );
        }
      } else if (a.due) {
        a.due = false;
        if (aroundLayer.canvas.width !== aw || aroundLayer.canvas.height !== ah) {
          aroundLayer.canvas.width = aw;
          aroundLayer.canvas.height = ah;
        }
        const c = aroundLayer.ctx!;
        c.setTransform(1, 0, 0, 1, 0, 0);
        c.clearRect(0, 0, aw, ah);
        c.setTransform(
          AROUND_SCALE,
          0,
          0,
          AROUND_SCALE,
          reach * AROUND_SCALE,
          reach * AROUND_SCALE,
        );
        refl.paint(c, reach);
        picture = a;
        a.w = aw;
        a.h = ah;
        a.at = now;
        a.left = m.left;
        a.top = m.top;
        a.reach = reach;
        pictured.push(a);
        fresh = false;
      }
      set(
        "uAroundBox",
        (a.left - m.left - a.reach) / unit,
        (a.top - m.top - a.reach) / unit,
        a.w / AROUND_SCALE / unit,
        a.h / AROUND_SCALE / unit,
      );
      set("uAroundScale", AROUND_SCALE * unit);
      set("uReach", reach / unit);
    } else {
      set("uAroundBox", 0, 0, 1, 1);
      set("uAroundScale", 1);
      set("uReach", 0);
    }

    set("uTextured", r ? 1 : 0);
    set("uRefract", r?.refract ?? 0);
    set("uMag", r?.magnify ?? 0);
    set("uDisp", r?.dispersion ?? 0);
    set("uBlurCenter", r?.blurCenter ?? 0);
    set("uBlurEdge", r?.blurEdge ?? 0);
    set("uBlurShift", Math.log2(Math.max((unit * dpr) / 2.27, 1e-3)));
    set("uFrost", r?.frost ?? 0);
    set("uBackSkip", skip);
    set("uFrostBlur", Math.max(0, r?.blur ?? 0) / unit);
    set("uFrostMix", toneLiquidClamp(r?.blurMix ?? 1));
    const radial = Math.max(0, r?.radial ?? 0);
    set("uRadial", (radial * window.innerWidth) / unit, (radial * window.innerHeight) / unit);
    const bezel = r?.bezel && r.bezel.depth > 0 ? r.bezel : undefined;
    set(
      "uBezel",
      bezel ? bezel.depth / unit : 0,
      bezel ? bezel.bend / unit : 0,
      bezel ? toneLiquidClamp(bezel.zoom ?? 1, 0.25, 8) : 1,
      bezel ? Math.max(0, bezel.split ?? 0) : 0,
    );
    set("uBezelShine", toneLiquidClamp(bezel ? (bezel.shine ?? 0.68) : (m.rimShine ?? 0)));
    set("uCssPx", 1 / unit);
    set("uSize", devW, devH);
    set("uUnit", unit * dpr);
    set("uDevicePx", 1 / (unit * dpr));
    set("uCenter", m.cx / unit, m.cy / unit);
    set("uHalf", Math.max(m.hx / unit, 0.5), Math.max(m.hy / unit, 0.5));
    const radius = Math.max(0, Math.min(m.radius, m.hx - 0.5, m.hy - 0.5) / unit);
    set("uRadius", radius);
    const band = r ? (bezel ? bezel.depth / unit : (m.band ?? 0)) : 0;
    set("uBand", band);
    const fieldOf = (corner: number) =>
      Math.min(Math.max(corner, band), Math.max(0, (Math.min(m.hx, m.hy) - 0.5) / unit));
    set("uFieldRadius", fieldOf(radius));
    const [tl = radius, tr = radius, br = radius, bl = radius] = m.corners
      ? m.corners.map((corner) => Math.max(0, Math.min(corner, m.hx - 0.5, m.hy - 0.5) / unit))
      : [radius, radius, radius, radius];
    set("uCorners", tl, tr, br, bl);
    set("uFieldCorners", fieldOf(tl), fieldOf(tr), fieldOf(br), fieldOf(bl));
    set("uBodyX", m.bodyX / unit);
    set(
      "uDrop",
      (m.droplet?.x ?? 0) / unit,
      (m.droplet?.r ?? 0) / unit,
      (m.droplet?.k ?? 0) / unit,
    );
    set("uBevel", Math.max(m.bevel, 2));

    const k = m.tune ?? {};
    set("uRim", 0.58 * m.strength * (k.rim ?? 1));
    set("uCaustic", 0.08 * m.strength * (k.caustic ?? 1));
    set("uInner", 0.105 * m.strength * (k.inner ?? 1));
    set("uTopRefl", 0.3 * m.strength * (k.reflection ?? 1));
    set("uTopBase", 0.02 * m.strength * (k.reflection ?? 1));
    set("uRimWidth", Math.max(0.05, k.rimWidth ?? 1));
    set("uFresnel", 0.04 * (k.fresnel ?? 1));
    const wantsCursor = m.cursorLight !== false && m.strength > 0.01;
    if (wantsCursor) cursorViews.add(v);
    else cursorViews.delete(v);
    const useCursor = wantsCursor && !isReducedMotion() && cursorMix > 0.002;
    let ldx = 0;
    let ldy = -1;
    if (useCursor) {
      const dx = cursor.x - m.screenX;
      const dy = cursor.y - m.screenY;
      if (Math.hypot(dx, dy) > 1) {
        const angle = Math.round(Math.atan2(dy, dx) * 90) / 90;
        ldx = Math.cos(angle);
        ldy = Math.sin(angle);
      }
    }
    set("uLightDir", ldx, ldy);
    set("uLightMix", useCursor ? Number(cursorMix.toFixed(3)) : 0);

    const reached = m.reflection
      ? toneLiquidClamp(
          m.reflection.height * TONE_LIQUID_MIRROR.reach,
          TONE_LIQUID_MIRROR.reachMin,
          TONE_LIQUID_MIRROR.reachMax,
        )
      : 0;
    const deep =
      (Math.max(0.01, TONE_LIQUID_MIRROR.depth) *
        Math.max(1, Math.min(m.hx, m.hy, reached || Infinity))) /
      unit;
    set(
      "uMirror",
      toneLiquidClamp(TONE_LIQUID_MIRROR.line) * mirror,
      TONE_LIQUID_MIRROR.band * mirror,
      deep,
      toneLiquidClamp(TONE_LIQUID_MIRROR.dim),
    );
    set("uSoft", (Math.max(0, TONE_LIQUID_MIRROR.soft) * reached) / unit);
    const shares = Math.max(
      TONE_LIQUID_MIRROR.near + TONE_LIQUID_MIRROR.mid + TONE_LIQUID_MIRROR.far,
      1e-3,
    );
    set(
      "uSeen",
      TONE_LIQUID_MIRROR.near / shares,
      TONE_LIQUID_MIRROR.mid / shares,
      TONE_LIQUID_MIRROR.far / shares,
      Math.max(0, TONE_LIQUID_MIRROR.gain),
    );
    set(
      "uBounce",
      Math.max(0, TONE_LIQUID_MIRROR.bounce),
      toneLiquidClamp(TONE_LIQUID_MIRROR.tint) * clearAmt,
    );
    set("uFall", Math.max(0.05, TONE_LIQUID_MIRROR.fall));
    set(
      "uUnder",
      Math.max(0, TONE_LIQUID_MIRROR.under),
      Math.max(TONE_LIQUID_MIRROR.under + 1e-3, TONE_LIQUID_MIRROR.underFull),
    );
    set("uBendCurve", Math.max(0.05, k.bendCurve ?? 1.6));
    set("uEdgeBand", 0.35 * Math.max(0.05, k.bendDepth ?? 1));
    set("uSaturation", Math.max(0, k.saturation ?? 1.45));
    set("uFrostEdge", Math.max(0.05, k.frostEdge ?? 1));
    set("uShadow", m.shadow * m.strength);
    set("uShadowSoft", m.shadowSoftness);
    set("uShadowOffset", m.shadowOffset);
    set("uShadowFlush", m.shadowFlush ? 1 : 0);
    set("uSurface", ...m.surface);
    set("uColor", ...m.color);
    set("uEdgeClear", m.edgeClear);
    set("uBorder", ...(m.border ?? m.color));
    const outlined = m.outline && m.outline.alpha > 0 ? Math.max(0, m.outline.width) : 0;
    set("uBorderWidth", m.border ? (Math.max(0, m.borderWidth ?? 1) + outlined) / unit : 0);
    set(
      "uOutline",
      ...(m.outline?.color ?? m.color),
      outlined ? toneLiquidClamp(m.outline!.alpha) : 0,
    );
    set("uOutlineWidth", outlined / unit);
    set("uBorderAlpha", toneLiquidClamp(m.borderAlpha ?? 1));

    const glow = m.glow ?? flashOf(v);
    set(
      "uGlow",
      (glow?.x ?? 0) / unit,
      (glow?.y ?? 0) / unit,
      (glow?.r ?? 0) / unit,
      Math.max(0, glow?.amount ?? 0),
    );
    set("uGlowHalo", glow?.halo ? 1 : 0, toneLiquidClamp(glow?.halo?.amount ?? 0));

    let lit = lights.get(v);
    if (TONE_LIQUID_LIGHT.on && m.pointerLight !== false) {
      if (!lit) {
        const host = hostOf(v);
        lit = {
          glow: { x: 0, v: 0 },
          x: 0,
          y: 0,
          press: false,
          key: false,
          free: Boolean(host) && window.getComputedStyle(host!).pointerEvents === "none",
          sx: 0,
          sy: 0,
          hx: 0,
          hy: 0,
          bodyX: 0,
        };
        lights.set(v, lit);
      }
      lit.sx = m.screenX + m.bodyX;
      lit.sy = m.screenY;
      lit.hx = m.hx;
      lit.hy = m.hy;
      lit.bodyX = m.bodyX;
      const press = lit.press || (beam.id !== -1 && isUnder(v, lit) && isInnermost(v));
      if (press !== lit.press) {
        relit = true;
        if (press) {
          lit.x = beam.x - m.screenX;
          lit.y = beam.y - m.screenY;
        }
      }
      lit.press = press;
    }
    const light = lit ? shineOf(lit, m) : null;
    if (light) set("uLight", light[0] / unit, light[1] / unit, light[2] / unit, light[3]);
    else set("uLight", 0, 0, 1, 0);

    const near = v.cohesion === true ? nears.get(v) : undefined;
    const nearCount = near ? Math.min(NEAR_MAX, near.length / NEAR_VALUES) : 0;
    set("uNearCount", nearCount);
    if (nearCount) set("uNearFade", Math.max(0.01, TONE_LIQUID_COHESION.lightFade));
    for (let i = 0; i < nearCount; i++) {
      const grp = NEAR_NAMES[i];
      if (!grp) continue;
      for (let j = 0; j < grp.length; j++) {
        const at = i * NEAR_VALUES + j * 4;
        const uname = grp[j];
        if (uname)
          set(uname, near![at] ?? 0, near![at + 1] ?? 0, near![at + 2] ?? 0, near![at + 3] ?? 0);
      }
      const pairName = NEAR_PAIR[i];
      if (pairName) {
        set(
          pairName,
          near![i * NEAR_VALUES + NEAR_VALUES - 2] ?? 0,
          near![i * NEAR_VALUES + NEAR_VALUES - 1] ?? 0,
        );
      }
    }

    // Identical frame short-circuit — zero GPU calls
    if (
      fresh &&
      on.sent.length === sent.length &&
      sent.every((val, idx) => val === on!.sent[idx])
    ) {
      stats.skipped++;
      return;
    }
    on.sent = sent.slice();

    if (glCanvas.width < devW || glCanvas.height < devH) {
      glCanvas.width = Math.max(glCanvas.width, devW);
      glCanvas.height = Math.max(glCanvas.height, devH);
    }
    gl.viewport(0, 0, devW, devH);

    gl.activeTexture(gl.TEXTURE0);
    if (p && layers) p.held = upload(p.back, layers.back.canvas, true, part);
    else gl.bindTexture(gl.TEXTURE_2D, p?.back.tex ?? blank.back);

    gl.activeTexture(gl.TEXTURE1);
    if (p && layers?.front && fronted) upload(p.front, layers.front.canvas, false);
    else gl.bindTexture(gl.TEXTURE_2D, (fronted && p?.front.tex) || blank.front);

    gl.activeTexture(gl.TEXTURE2);
    if (picture) upload(picture.pic, aroundLayer.canvas, true);
    else gl.bindTexture(gl.TEXTURE_2D, (refl && mirrored.get(v)?.pic.tex) || blank.back);

    send();

    const sigma = r
      ? Math.max(0, r.blur ?? 0) * Math.min(1, Math.max(0.05, k.frostEdge ?? 1)) * dpr
      : 0;
    const texel =
      sigma >= FROST_PASS.sigma && 4 * m.hx * m.hy * dpr * dpr >= FROST_PASS.area
        ? Math.min(FROST_PASS.most, Math.floor(sigma / FROST_PASS.texel))
        : 0;
    const fw = texel >= 2 ? Math.ceil(devW / texel) + 1 : 0;
    const fh = texel >= 2 ? Math.ceil(devH / texel) + 1 : 0;

    if (texel >= 2 && frostRoom(fw, fh)) {
      const sx = 1 / (texel * frostPic.w);
      const sy = 1 / (texel * frostPic.h);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, blank.front);
      gl.bindFramebuffer(gl.FRAMEBUFFER, frostPic.fbo);
      gl.invalidateFramebuffer(gl.FRAMEBUFFER, [gl.COLOR_ATTACHMENT0]);
      gl.viewport(0, 0, fw, fh);
      gl.uniform4f(frostPassAt, 1, texel, sx, sy);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, devW, devH);
      gl.bindTexture(gl.TEXTURE_2D, frostPic.tex);
      gl.uniform4f(frostPassAt, 2, texel, sx, sy);
      frostPassHeld = 2;
    } else if (frostPassHeld) {
      gl.uniform4f(frostPassAt, 0, 1, 0, 0);
      frostPassHeld = 0;
    }

    const only = shownOf(m, dpr, devW, devH, nearCount, Boolean(glow?.halo));
    if (only) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(only.x, devH - only.y - only.h, only.w, only.h);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    stats.draws++;
    v.ctx.clearRect(0, 0, devW, devH);
    if (only) {
      gl.disable(gl.SCISSOR_TEST);
      v.ctx.drawImage(
        glCanvas,
        only.x,
        glCanvas.height - devH + only.y,
        only.w,
        only.h,
        only.x,
        only.y,
        only.w,
        only.h,
      );
    } else {
      v.ctx.drawImage(glCanvas, 0, glCanvas.height - devH, devW, devH, 0, 0, devW, devH);
    }
    v.drawn?.();
  };

  /* ── Frame Loop (Idle 0-rAF) ────────────────────────────────────────────── */

  const drivers = new Set<(dt: number) => boolean>();
  const stepDrivers = (dt: number) => {
    let moving = false;
    for (const step of [...drivers]) {
      if (step(dt)) moving = true;
      else drivers.delete(step);
    }
    return moving;
  };

  let raf = 0;
  let last = 0;

  const frame = (now: number) => {
    raf = 0;
    if (dead) return;
    if (isToneLiquidWindowHidden()) {
      pausedDirty = true;
      last = 0;
      return;
    }
    const dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60;
    last = now;
    const still = isReducedMotion();
    let running = false;
    busy = ranLast;

    if (stepDrivers(dt)) running = busy = true;

    // Gentle cursorLight mix (strict Idle 0-rAF once mix settles and pointer stops)
    const cursorGoal = cursor.active && !still ? 1 : 0;
    const prevCursorMix = cursorMix;
    if (still) {
      cursorMix = 0;
    } else if (cursorMix !== cursorGoal) {
      cursorMix += (cursorGoal - cursorMix) * Math.min(1, dt * 11);
      if (Math.abs(cursorMix - cursorGoal) < 0.004) cursorMix = cursorGoal;
      else running = true;
    }
    const cursorAimDirty = cursor.moved || cursorMix !== prevCursorMix;
    cursor.moved = false;

    const due: { v: ToneLiquidView; refresh: boolean; repaint: boolean }[] = [];
    let regroup = meltsChanged;
    meltsChanged = false;

    for (const v of views) {
      const stepped = v.step(dt, still);
      const pulled = stepPull(v, dt, still);
      const moving = stepped || pulled;
      const lit = stepLight(v, dt, still);
      const flashing = stepFlash(v, dt, still);
      const glowing = lit || flashing;
      if (moving || glowing) running = busy = true;
      const melts = v.cohesion === true;
      if (melts && v.visible !== shownCohesive.has(v)) regroup = true;
      if (!v.visible) continue;
      const again = v.repaint === true;
      const aimed = cursorAimDirty && cursorViews.has(v);
      if (moving || glowing || v.dirty || again || aimed) {
        const refresh = v.dirty;
        v.dirty = false;
        v.repaint = false;
        const needRepaint = moving || refresh || again;
        if (melts) due.push({ v, refresh, repaint: needRepaint });
        else draw(v, refresh, needRepaint);
      }
    }

    if (due.length || regroup) {
      const lensOf = new Map<ToneLiquidView, ToneLiquidLensFrame | null>();
      for (const d of due) lensOf.set(d.v, d.v.lens(d.refresh));
      const { changed, regrouped } = cohere(lensOf);
      for (const d of due) {
        draw(d.v, d.refresh, d.repaint || regrouped.has(d.v), lensOf.get(d.v));
      }
      for (const v of changed) {
        if (v.visible && !due.some((d) => d.v === v)) {
          draw(v, false, regrouped.has(v), lensOf.get(v));
        }
      }
    }

    if (relit) running = true;
    relit = false;
    if (running) for (const a of pictured) a.busy = true;
    pictured.length = 0;
    ranLast = running;

    if (running) {
      wake();
    } else {
      if (!raf) last = 0;
      let again = false;
      for (const [v, a] of mirrored) {
        if (!a.busy) continue;
        a.busy = false;
        a.due = true;
        a.at = 0;
        v.repaint = true;
        again = true;
      }
      if (again) wake();
    }
  };

  const wake = () => {
    if (dead) return;
    if (isToneLiquidWindowHidden()) {
      pausedDirty = true;
      if (raf) {
        window.cancelAnimationFrame(raf);
        raf = 0;
        last = 0;
      }
      return;
    }
    if (!raf) raf = window.requestAnimationFrame(frame);
  };

  const invalidateAll = () => {
    if (dead) return;
    if (isToneLiquidWindowHidden()) {
      pausedDirty = true;
      return;
    }
    colorCache.clear();
    for (const v of views) {
      v.dirty = true;
      v.repaint = true;
    }
    for (const a of mirrored.values()) {
      a.due = true;
      a.at = 0;
    }
    wake();
  };

  // Ref-counted observers for scoped theme containers (e.g. BrandPreviewFrame [data-tn-brand][data-tn-mode]/.dark)
  const THEME_SCOPE_SELECTOR =
    "[data-tn-mode], [data-tone-mode], [data-theme], [data-tn-brand], [data-tone-surface], .dark, .light";
  const THEME_SCOPE_ATTRS = [
    "class",
    "data-theme",
    "data-tone-mode",
    "data-tn-mode",
    "data-tn-brand",
    "data-tone-surface",
    "style",
  ];
  const scopeObservers = new Map<Element, { count: number; obs: MutationObserver }>();
  const viewScopes = new WeakMap<ToneLiquidView, Element[]>();

  const watchScopesFor = (v: ToneLiquidView) => {
    const host = hostOf(v);
    if (!host) return;
    const scopes: Element[] = [];
    for (
      let el = host.parentElement;
      el && el !== document.documentElement;
      el = el.parentElement
    ) {
      if (el.matches(THEME_SCOPE_SELECTOR)) scopes.push(el);
    }
    if (!scopes.length) return;
    viewScopes.set(v, scopes);
    for (const el of scopes) {
      const entry = scopeObservers.get(el);
      if (entry) {
        entry.count++;
      } else {
        const obs = new MutationObserver(invalidateAll);
        if (!pausedHidden) {
          obs.observe(el, { attributes: true, attributeFilter: THEME_SCOPE_ATTRS });
        }
        scopeObservers.set(el, { count: 1, obs });
      }
    }
  };

  const unwatchScopesFor = (v: ToneLiquidView) => {
    const scopes = viewScopes.get(v);
    if (!scopes) return;
    viewScopes.delete(v);
    for (const el of scopes) {
      const entry = scopeObservers.get(el);
      if (!entry) continue;
      entry.count--;
      if (entry.count <= 0) {
        entry.obs.disconnect();
        scopeObservers.delete(el);
      }
    }
  };

  /* ── Global Pointer / Keyboard Press & Pull Arbitrators ─────────────────── */

  const onPointerDown = (e: PointerEvent) => {
    if (dead || isToneLiquidWindowHidden()) return;
    if (e.button !== 0 || !(e.target instanceof Node)) return;

    // Surface LIGHT
    if (TONE_LIQUID_LIGHT.on) {
      beam.x = e.clientX;
      beam.y = e.clientY;
      beam.over = e.target;
      beam.id = e.pointerId;
      wake();
    }

    // Button GLOW
    let hit: ToneLiquidView | null = null;
    let hitHost: HTMLElement | null = null;
    for (const v of views) {
      const host = hostOf(v);
      if (!host || host.matches(':disabled, [data-disabled], [aria-disabled="true"]')) continue;
      if (v.button !== true || !(v.pressArea ?? host).contains(e.target)) continue;
      if (!hitHost || hitHost.contains(host)) {
        hit = v;
        hitHost = host;
      }
    }
    if (hit) {
      const f = triggerFlash(hit, e.clientX, e.clientY);
      if (f) f.by = e.pointerId;
    }

    // Rubber-band PULL
    if (!TONE_LIQUID_PULL.on || isReducedMotion()) return;
    let heldV: ToneLiquidView | null = null;
    let heldHost: HTMLElement | null = null;
    for (const v of views) {
      const host = hostOf(v);
      if (
        v.pull !== true ||
        !host ||
        !host.contains(e.target) ||
        host.matches(':disabled, [data-disabled], [aria-disabled="true"]')
      ) {
        continue;
      }
      if (pulls.get(v)?.by) return;
      if (!heldHost || heldHost.contains(host)) {
        heldV = v;
        heldHost = host;
      }
    }
    if (!heldV || !heldHost) return;
    const p = pulledOf(heldV);
    if (!p.moved) {
      const own = window.getComputedStyle(heldHost).translate;
      p.own = !own || own === "none" ? null : own.split(" ");
    }
    const at = restOf(heldHost, p);
    p.by = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      nowX: e.clientX,
      nowY: e.clientY,
      cx: at.x,
      cy: at.y,
      lastX: at.x,
      lastY: at.y,
      size: Math.max(heldHost.offsetWidth, heldHost.offsetHeight),
    };
    p.driftX = p.driftY = 0;
    heldV.held = true;
    wake();
  };
  window.addEventListener("pointerdown", onPointerDown, { passive: true, capture: true });

  const onPointerMove = (e: PointerEvent) => {
    if (dead || isToneLiquidWindowHidden()) return;
    if (e.pointerType !== "touch" && !isReducedMotion()) {
      if (cursor.x !== e.clientX || cursor.y !== e.clientY || !cursor.active) {
        cursor.x = e.clientX;
        cursor.y = e.clientY;
        cursor.active = true;
        cursor.moved = true;
        for (const v of views) {
          if (v.visible && cursorViews.has(v)) {
            wake();
            break;
          }
        }
      }
    }
    if (TONE_LIQUID_LIGHT.on && e.pointerId === beam.id) {
      beam.x = e.clientX;
      beam.y = e.clientY;
      beam.over = e.target;
      wake();
    }
    for (const p of pulls.values()) {
      if (p.by?.id !== e.pointerId) continue;
      p.by.nowX = e.clientX;
      p.by.nowY = e.clientY;
      wake();
    }
  };
  window.addEventListener("pointermove", onPointerMove, { passive: true, capture: true });

  const onCursorLeave = () => {
    if (!cursor.active && cursorMix === 0) return;
    cursor.active = false;
    cursor.moved = true;
    if (!isToneLiquidWindowHidden()) wake();
  };
  document.documentElement.addEventListener("pointerleave", onCursorLeave, { passive: true });
  window.addEventListener("blur", onCursorLeave, { passive: true });

  const onPointerEnd = (e: PointerEvent) => {
    if (dead || isToneLiquidWindowHidden()) return;
    if (e.pointerId === beam.id) {
      beam.id = -1;
      for (const s of lights.values()) s.press = false;
      wake();
    }
    for (const f of flashes.values()) {
      if (f.by === e.pointerId) {
        f.by = -1;
        wake();
      }
    }
    for (const [v, p] of pulls) {
      if (p.by?.id === e.pointerId) {
        letGoPull(v, p);
        wake();
      }
    }
  };
  window.addEventListener("pointerup", onPointerEnd, { passive: true, capture: true });
  window.addEventListener("pointercancel", onPointerEnd, { passive: true, capture: true });

  const onKey = (e: KeyboardEvent) => {
    if (dead || isToneLiquidWindowHidden()) return;
    if (e.key !== " " && e.key !== "Enter") return;
    const down = e.type === "keydown";
    if (down && e.repeat) return;
    if (!down) {
      for (const f of flashes.values()) f.key = false;
      for (const s of lights.values()) s.key = false;
      wake();
      return;
    }
    const focused = document.activeElement;
    if (!focused) return;
    for (const v of views) {
      const host = hostOf(v);
      if (!host || host.matches(':disabled, [data-disabled], [aria-disabled="true"]')) continue;
      if (v.button === true && focused.contains(v.canvas)) {
        const f = triggerFlash(v);
        if (f) f.key = true;
      }
    }
    for (const [v, s] of lights) {
      const isHeld = !s.free && focused.contains(v.canvas);
      if (isHeld && !s.key && !s.press) {
        s.x = s.bodyX;
        s.y = 0;
      }
      s.key = isHeld;
    }
    wake();
  };
  const onFocusOut = () => {
    if (dead || isToneLiquidWindowHidden()) return;
    for (const f of flashes.values()) f.key = false;
    for (const s of lights.values()) s.key = false;
    wake();
  };
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", onKey, true);
  window.addEventListener("focusout", onFocusOut, true);

  // Sync root & scoped theme polarity & viewport changes (paused automatically when backgrounded)
  const rootThemeObserver = new MutationObserver(invalidateAll);
  const scopedAttrObserver = new MutationObserver(invalidateAll);
  const connectThemeObservers = () => {
    rootThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "data-tone-mode", "data-tn-mode", "style"],
    });
    if (document.body) {
      scopedAttrObserver.observe(document.body, {
        subtree: true,
        attributes: true,
        attributeFilter: ["data-theme", "data-tone-mode", "data-tn-mode", "data-tone-surface"],
      });
    }
    for (const [el, entry] of scopeObservers) {
      entry.obs.observe(el, { attributes: true, attributeFilter: THEME_SCOPE_ATTRS });
    }
  };
  const disconnectThemeObservers = () => {
    rootThemeObserver.disconnect();
    scopedAttrObserver.disconnect();
    for (const entry of scopeObservers.values()) entry.obs.disconnect();
  };
  if (!pausedHidden) {
    connectThemeObservers();
  }

  const onReducedMotionChange = () => {
    if (dead) return;
    if (isToneLiquidWindowHidden()) {
      pausedDirty = true;
      return;
    }
    if (isReducedMotion()) {
      cursor.active = false;
      cursor.moved = true;
      cursorMix = 0;
    }
    invalidateAll();
  };

  const syncVisibility = () => {
    if (dead) return;
    const hidden = isToneLiquidWindowHidden();
    if (hidden) {
      if (!pausedHidden) {
        pausedHidden = true;
        disconnectThemeObservers();
      }
      if (raf) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
      last = 0;
      for (const a of mirrored.values()) {
        if (a.timer) {
          window.clearTimeout(a.timer);
          a.timer = 0;
          a.due = true;
        }
      }
      return;
    }
    if (pausedHidden) {
      pausedHidden = false;
      connectThemeObservers();
      if (pausedDirty || views.size > 0) {
        pausedDirty = false;
        invalidateAll();
      }
    }
  };

  const visibilityObserver = new MutationObserver((records) => {
    let sawVisibility = false;
    let sawReducedMotion = false;
    for (const record of records) {
      if (record.attributeName === "data-window-visible") sawVisibility = true;
      if (record.attributeName === "data-reduced-motion") sawReducedMotion = true;
    }
    if (sawVisibility) syncVisibility();
    if (sawReducedMotion) onReducedMotionChange();
  });
  visibilityObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-window-visible", "data-reduced-motion"],
  });
  document.addEventListener("visibilitychange", syncVisibility);

  const darkSchemeMq = window.matchMedia("(prefers-color-scheme: dark)");
  if (typeof darkSchemeMq.addEventListener === "function") {
    darkSchemeMq.addEventListener("change", invalidateAll);
  }
  if (typeof reducedMotionMq.addEventListener === "function") {
    reducedMotionMq.addEventListener("change", onReducedMotionChange);
  }
  window.addEventListener("resize", invalidateAll, { passive: true });

  glCanvas.addEventListener("webglcontextlost", () => {
    dead = true;
    if (raf) {
      window.cancelAnimationFrame(raf);
      raf = 0;
    }
    last = 0;
    visibilityObserver.disconnect();
    document.removeEventListener("visibilitychange", syncVisibility);
    disconnectThemeObservers();
    scopeObservers.clear();
    if (typeof darkSchemeMq.removeEventListener === "function") {
      darkSchemeMq.removeEventListener("change", invalidateAll);
    }
    if (typeof reducedMotionMq.removeEventListener === "function") {
      reducedMotionMq.removeEventListener("change", onReducedMotionChange);
    }
    window.removeEventListener("resize", invalidateAll);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointermove", onPointerMove, true);
    document.documentElement.removeEventListener("pointerleave", onCursorLeave);
    window.removeEventListener("blur", onCursorLeave);
    window.removeEventListener("pointerup", onPointerEnd, true);
    window.removeEventListener("pointercancel", onPointerEnd, true);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keyup", onKey, true);
    window.removeEventListener("focusout", onFocusOut, true);
    for (const v of views) {
      v.lost();
      v.ctx.clearRect(0, 0, v.canvas.width, v.canvas.height);
    }
    for (const [v, p] of pulls) {
      const host = hostOf(v);
      v.held = false;
      if (host && p.moved) host.style.translate = "";
      if (host && p.scaled) host.style.scale = "";
    }
    pulls.clear();
    setGlobalToneLiquidEngine(undefined);
  });

  return {
    add: (v) => {
      views.add(v);
      watchScopesFor(v);
      meltsChanged = true;
      wake();
    },
    remove: (v) => {
      views.delete(v);
      unwatchScopesFor(v);
      lights.delete(v);
      flashes.delete(v);
      if (v.cohesion) {
        meltsChanged = true;
        wake();
      }
      nears.delete(v);
      shownCohesive.delete(v);
      v.near = undefined;
      const pulled = pulls.get(v);
      if (pulled) {
        pulls.delete(v);
        v.held = false;
        const host = hostOf(v);
        if (host && pulled.moved) host.style.translate = "";
        if (host && pulled.scaled) host.style.scale = "";
      }
      const a = mirrored.get(v);
      if (a) {
        mirrored.delete(v);
        window.clearTimeout(a.timer);
        gl.deleteTexture(a.pic.tex);
      }
      const p = painted.get(v);
      if (!p) return;
      painted.delete(v);
      gl.deleteTexture(p.back.tex);
      gl.deleteTexture(p.front.tex);
    },
    wake,
    light: (v, how) => {
      if (v.button === true || how?.press) {
        triggerFlash(
          v,
          undefined,
          undefined,
          undefined,
          how?.on,
          how?.press === true && v.button !== true,
          how?.brief,
        );
      } else {
        triggerFlash(
          v,
          undefined,
          undefined,
          how?.on ?? hostOf(v) ?? undefined,
          undefined,
          false,
          how?.brief,
        );
      }
    },
    lit: (v) => (flashes.get(v)?.glow.x ?? 0) > 0.004 || (lights.get(v)?.glow.x ?? 0) > 0.004,
    drive: (step) => {
      drivers.add(step);
      wake();
      return () => {
        drivers.delete(step);
      };
    },
    resolveColor,
    getStats: () => ({
      draws: stats.draws,
      skipped: stats.skipped,
      uploads: stats.uploads,
      activeViews: views.size,
      running: raf !== 0,
    }),
  };
}

const TONE_LIQUID_ENGINE_GLOBAL_KEY = "__toneLiquidEngineV2__";

function getGlobalToneLiquidEngine(): ToneLiquidEngine | null | undefined {
  return (globalThis as unknown as Record<string, ToneLiquidEngine | null | undefined>)[
    TONE_LIQUID_ENGINE_GLOBAL_KEY
  ];
}

function setGlobalToneLiquidEngine(engine: ToneLiquidEngine | null | undefined): void {
  (globalThis as unknown as Record<string, ToneLiquidEngine | null | undefined>)[
    TONE_LIQUID_ENGINE_GLOBAL_KEY
  ] = engine;
}

function getToneLiquidEngine(): ToneLiquidEngine | null {
  if (typeof window === "undefined") return null;
  if (isToneLiquidOpticsRestricted()) return null;
  let singleton = getGlobalToneLiquidEngine();
  if (singleton === undefined) {
    singleton = createToneLiquidEngine();
    setGlobalToneLiquidEngine(singleton);
  }
  return singleton;
}

export type ToneGlassGlintMode = "press" | "hover" | "both";

/**
 * Zero-rerender optical glint & press-glow handler for Liquid Glass controls.
 * - `"press"` (default, restrained Apple GLOW rule): never chases a resting pointer; fires a
 *   localized luminance burst at the press landing point (`pointerdown` / `Space` / `Enter`) and
 *   fades cleanly on release.
 * - `"hover"`: tracks fine pointers softly on hover.
 * - `"both"`: subtle hover sheen plus full press burst.
 */
export function useToneGlassGlint(enabled = true, options: { mode?: ToneGlassGlintMode } = {}) {
  const mode = options.mode ?? "press";
  const allowHover = mode === "hover" || mode === "both";
  const allowPress = mode === "press" || mode === "both";

  const setPoint = React.useCallback((el: HTMLElement, clientX: number, clientY: number) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.round(((clientX - rect.left) / rect.width) * 1000) / 10;
    const y = Math.round(((clientY - rect.top) / rect.height) * 1000) / 10;
    el.style.setProperty("--tone-glint-x", `${x}%`);
    el.style.setProperty("--tone-glint-y", `${y}%`);
  }, []);

  const onPointerMove = React.useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (!enabled || !allowHover || e.pointerType !== "mouse") return;
      const el = e.currentTarget;
      setPoint(el, e.clientX, e.clientY);
      el.style.setProperty("--tone-glint-o", "0.55");
    },
    [enabled, allowHover, setPoint],
  );

  const onPointerDown = React.useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (!enabled || !allowPress || e.button !== 0) return;
      const el = e.currentTarget;
      setPoint(el, e.clientX, e.clientY);
      el.dataset.toneGlassPress = "true";
      el.style.setProperty("--tone-glint-o", "1");
    },
    [enabled, allowPress, setPoint],
  );

  const releasePress = React.useCallback(
    (el: HTMLElement) => {
      delete el.dataset.toneGlassPress;
      if (!allowHover) {
        el.style.setProperty("--tone-glint-o", "0");
      }
    },
    [allowHover],
  );

  const onPointerUp = React.useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      releasePress(e.currentTarget);
    },
    [releasePress],
  );

  const onPointerCancel = React.useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      releasePress(e.currentTarget);
    },
    [releasePress],
  );

  const onPointerLeave = React.useCallback((e: React.PointerEvent<HTMLElement>) => {
    delete e.currentTarget.dataset.toneGlassPress;
    e.currentTarget.style.setProperty("--tone-glint-o", "0");
  }, []);

  const onKeyDown = React.useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      if (!enabled || !allowPress || e.repeat) return;
      if (e.key !== " " && e.key !== "Enter") return;
      const el = e.currentTarget;
      el.style.setProperty("--tone-glint-x", "50%");
      el.style.setProperty("--tone-glint-y", "50%");
      el.dataset.toneGlassPress = "true";
      el.style.setProperty("--tone-glint-o", "1");
    },
    [enabled, allowPress],
  );

  const onKeyUp = React.useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key !== " " && e.key !== "Enter") return;
      releasePress(e.currentTarget);
    },
    [releasePress],
  );

  const onBlur = React.useCallback((e: React.FocusEvent<HTMLElement>) => {
    delete e.currentTarget.dataset.toneGlassPress;
    e.currentTarget.style.setProperty("--tone-glint-o", "0");
  }, []);

  return {
    onPointerMove,
    onPointerDown,
    onPointerUp,
    onPointerCancel,
    onPointerLeave,
    onKeyDown,
    onKeyUp,
    onBlur,
  };
}

/* Zero-dependency Snell's Law convex bezel displacement map (opt-in Chromium native backdrop refraction) */
const TONE_SNELL_CACHE = new Map<string, string>();
let TONE_SNELL_LUT: Float32Array | null = null;

function getToneSnellLut(): Float32Array {
  if (TONE_SNELL_LUT) return TONE_SNELL_LUT;
  const n = 64;
  const lut = new Float32Array(n);
  let maxM = 1e-4;
  for (let i = 0; i < n; i++) {
    const inv = 1 - (i + 0.5) / n;
    const base = Math.max(1e-4, 1 - inv ** 4);
    const t1 = Math.atan(Math.min(12, inv ** 3 / base ** 0.75));
    const t2 = Math.asin(Math.max(-0.999, Math.min(0.999, Math.sin(t1) / 1.52)));
    const val = Math.tan(t1 - t2);
    lut[i] = val;
    if (Math.abs(val) > maxM) maxM = Math.abs(val);
  }
  for (let i = 0; i < n; i++) lut[i] = (lut[i] ?? 0) / maxM;
  TONE_SNELL_LUT = lut;
  return lut;
}

/**
 * Legacy boolean context tracking whether the current subtree is inside an elevated
 * floating Liquid Glass overlay (`ToneDialog`, `ToneSheet`, `TonePopover`, `ToneGlass` floating).
 * Preserved for 100% backward compatibility with all overlay primitives.
 */
export const ToneGlassSurfaceContext = React.createContext<boolean>(false);

export type ToneGlassTier = "substrate" | "vessel" | "lens" | "floating";
export type ToneGlassSurfaceLevel = ToneGlassTier | "none";

/**
 * Tier-aware Liquid Glass context distinguishing structural/container glass
 * (`"substrate"` / `"vessel"`) from focal interactive lenses (`"lens"`) and elevated
 * floating chrome (`"floating"`), so interactive controls inside glass cards never lose
 * their WebGL2 / Snell liquid refraction.
 */
export const ToneGlassTierContext = React.createContext<ToneGlassSurfaceLevel>("none");

export interface ToneGlassContextState {
  tier: ToneGlassSurfaceLevel;
  insideGlass: boolean;
  isInsideContainer: boolean;
  isInsideFloating: boolean;
  isInsideLens: boolean;
}

export function useToneGlassContext(): ToneGlassContextState {
  const legacyFloating = React.useContext(ToneGlassSurfaceContext);
  const tier = React.useContext(ToneGlassTierContext);
  const resolvedTier: ToneGlassSurfaceLevel =
    tier !== "none" ? tier : legacyFloating ? "floating" : "none";
  return {
    tier: resolvedTier,
    insideGlass: resolvedTier !== "none",
    isInsideContainer: resolvedTier === "substrate" || resolvedTier === "vessel",
    isInsideFloating: resolvedTier === "floating",
    isInsideLens: resolvedTier === "lens",
  };
}

function isChromiumSvgBackdropSupported(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  const isAppleMobileWebKit =
    /iPhone|iPad|iPod|FxiOS|EdgiOS/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (isAppleMobileWebKit) return false;
  return /(?:Chrome|Chromium|Edg)\//.test(ua) && !/Firefox/i.test(ua);
}

function isGlassOpticsRestricted(): boolean {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (root?.dataset.highContrast === "true" || root?.dataset.toneSurface === "solid") {
      return true;
    }
  }
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return Boolean(
    window.matchMedia("(prefers-reduced-transparency: reduce)").matches ||
      window.matchMedia("(prefers-contrast: more)").matches ||
      window.matchMedia("(forced-colors: active)").matches,
  );
}

function canUseToneSvgBackdrop(): boolean {
  if (!isChromiumSvgBackdropSupported()) return false;
  if (isGlassOpticsRestricted()) return false;
  return true;
}

function buildToneSnellMap(
  w: number,
  h: number,
  r: number,
  bezel: number,
  squircle = false,
): string | null {
  if (typeof document === "undefined" || w < 18 || h < 18) return null;
  const s = Math.min(1, 160 / Math.max(w, h));
  const cw = Math.max(20, Math.round(w * s));
  const ch = Math.max(20, Math.round(h * s));
  const cr = Math.min(cw / 2, ch / 2, Math.max(2, r * s));
  const cb = Math.max(3, Math.min(cw / 2, ch / 2, bezel * s));
  const useSquircle = squircle && cr < Math.min(cw, ch) / 2 - 1;
  const key = `${cw}x${ch}:${Math.round(cr)}:${Math.round(cb)}:${useSquircle ? "sq" : "rd"}`;
  const hit = TONE_SNELL_CACHE.get(key);
  if (hit) return hit;

  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const lut = getToneSnellLut();
  const img = ctx.createImageData(cw, ch);
  const d = img.data;
  const hx = cw / 2;
  const hy = ch / 2;
  const ix = hx - cr;
  const iy = hy - cr;
  // Decoupled smooth refraction field radius (field vs. shape):
  // When a box has tight corners (cr < cb), computing bend direction from a virtual field whose
  // corner radius is at least `cb` eliminates harsh 45° diagonal crease seams inside square cards.
  const fieldR = Math.min(hx, hy, Math.max(cr, cb));
  const fix = hx - fieldR;
  const fiy = hy - fieldR;
  const decoupleField = fieldR > cr + 0.5;

  for (let y = 0; y < ch; y++) {
    const py = y + 0.5 - hy;
    const qy = Math.abs(py) - iy;
    const fqy = Math.abs(py) - fiy;
    for (let x = 0; x < cw; x++) {
      const px = x + 0.5 - hx;
      const qx = Math.abs(px) - ix;
      let sdf: number;
      let nx = 0;
      let ny = 0;
      if (qx > 0 && qy > 0) {
        if (useSquircle) {
          const qx2 = qx * qx;
          const qy2 = qy * qy;
          const g = Math.pow(qx2 * qx2 + qy2 * qy2, 0.25);
          if (g > 1e-5) {
            const g3 = g * g * g;
            const gx = (qx * qx2) / g3;
            const gy = (qy * qy2) / g3;
            const gradLen = Math.hypot(gx, gy) || 1;
            sdf = (g - cr) / gradLen;
            nx = (px < 0 ? -1 : 1) * (gx / gradLen);
            ny = (py < 0 ? -1 : 1) * (gy / gradLen);
          } else {
            sdf = -cr;
          }
        } else {
          const len = Math.hypot(qx, qy);
          sdf = len - cr;
          if (len > 1e-5) {
            nx = (px < 0 ? -1 : 1) * (qx / len);
            ny = (py < 0 ? -1 : 1) * (qy / len);
          }
        }
      } else if (qx > qy) {
        sdf = qx - cr;
        nx = px < 0 ? -1 : 1;
      } else {
        sdf = qy - cr;
        ny = py < 0 ? -1 : 1;
      }
      const distIn = -sdf;
      let rv = 128;
      let gv = 128;
      if (distIn > 0 && distIn < cb) {
        if (decoupleField) {
          const fqx = Math.abs(px) - fix;
          if (fqx > 0 && fqy > 0) {
            const flen = Math.hypot(fqx, fqy);
            if (flen > 1e-5) {
              nx = (px < 0 ? -1 : 1) * (fqx / flen);
              ny = (py < 0 ? -1 : 1) * (fqy / flen);
            }
          } else if (fqx > fqy) {
            nx = px < 0 ? -1 : 1;
            ny = 0;
          } else {
            nx = 0;
            ny = py < 0 ? -1 : 1;
          }
        }
        const mag = lut[Math.min(lut.length - 1, Math.floor((distIn / cb) * lut.length))] ?? 0;
        rv = Math.max(0, Math.min(255, Math.round(128 - nx * mag * 127)));
        gv = Math.max(0, Math.min(255, Math.round(128 - ny * mag * 127)));
      }
      const o = (y * cw + x) * 4;
      d[o] = rv;
      d[o + 1] = gv;
      d[o + 2] = 128;
      d[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const url = canvas.toDataURL("image/png");
  if (TONE_SNELL_CACHE.size > 40) {
    const first = TONE_SNELL_CACHE.keys().next().value;
    if (first) TONE_SNELL_CACHE.delete(first);
  }
  TONE_SNELL_CACHE.set(key, url);
  return url;
}

export type ToneGlassVariant = "regular" | "clear" | "elevated";
export type ToneGlassRadius = "md" | "lg" | "xl" | "2xl" | "pill";
export type ToneGlassClarity = "clear" | "regular" | "frosted" | "tinted";
export type ToneGlassOptical = "liquid" | "refraction" | "neutral";
export type ToneGlassPreset = "clear" | "tinted" | "card" | "dialog" | "pill";

export interface ToneGlassOptics {
  frost: number;
  clarity: ToneGlassClarity;
  blurPx: number;
  barBlurPx: number;
  svgBlur: number;
  refractionScale: number;
  dispersionPx: number;
  saturate: number;
  tintPercent: number;
  barTintPercent: number;
  sheenPercent: number;
}

/**
 * Single-source optical clarity curve — 1:1 aligned with `tokens.css` `[data-tone-glass-clarity]`.
 * Clean achromatic Snell bezel refraction with subtle physical edge calibration (zero garish RGB haze).
 */
export const TONE_GLASS_CLARITY_STOPS: ReadonlyArray<ToneGlassOptics & { id: ToneGlassClarity }> = [
  {
    id: "clear",
    clarity: "clear",
    frost: 0,
    blurPx: 4,
    barBlurPx: 14,
    svgBlur: 0.5,
    refractionScale: 24,
    dispersionPx: 0.12,
    saturate: 1.5,
    tintPercent: 18,
    barTintPercent: 46,
    sheenPercent: 34,
  },
  {
    id: "regular",
    clarity: "regular",
    frost: 33,
    blurPx: 10,
    barBlurPx: 18,
    svgBlur: 4,
    refractionScale: 18,
    dispersionPx: 0.12,
    saturate: 1.5,
    tintPercent: 52,
    barTintPercent: 72,
    sheenPercent: 40,
  },
  {
    id: "frosted",
    clarity: "frosted",
    frost: 67,
    blurPx: 18,
    barBlurPx: 24,
    svgBlur: 8.5,
    refractionScale: 12,
    dispersionPx: 0,
    saturate: 1.48,
    tintPercent: 72,
    barTintPercent: 82,
    sheenPercent: 46,
  },
  {
    id: "tinted",
    clarity: "tinted",
    frost: 100,
    blurPx: 28,
    barBlurPx: 32,
    svgBlur: 12,
    refractionScale: 6,
    dispersionPx: 0,
    saturate: 1.4,
    tintPercent: 86,
    barTintPercent: 90,
    sheenPercent: 50,
  },
];

/**
 * Interpolates continuous optical blur, tint opacity, saturation, Snell bezel refraction,
 * and refined prismatic edge dispersion across Tone UI's 4 Liquid Glass clarity stops
 * (Clear -> Regular -> Frosted -> Tinted).
 */
export function resolveToneGlassOptics(frostInput: number): ToneGlassOptics {
  const frost = Math.max(0, Math.min(100, Number.isFinite(frostInput) ? frostInput : 33));
  let lo = TONE_GLASS_CLARITY_STOPS[0]!;
  let hi = TONE_GLASS_CLARITY_STOPS[TONE_GLASS_CLARITY_STOPS.length - 1]!;
  for (let i = 0; i < TONE_GLASS_CLARITY_STOPS.length - 1; i++) {
    const a = TONE_GLASS_CLARITY_STOPS[i]!;
    const b = TONE_GLASS_CLARITY_STOPS[i + 1]!;
    if (frost >= a.frost && frost <= b.frost) {
      lo = a;
      hi = b;
      break;
    }
  }
  const span = Math.max(1, hi.frost - lo.frost);
  const t = (frost - lo.frost) / span;
  const lerp = (a: number, b: number) => a + (b - a) * t;
  const clarity: ToneGlassClarity =
    frost < 17 ? "clear" : frost < 50 ? "regular" : frost < 84 ? "frosted" : "tinted";

  return {
    frost: Math.round(frost),
    clarity,
    blurPx: Math.round(lerp(lo.blurPx, hi.blurPx)),
    barBlurPx: Math.round(lerp(lo.barBlurPx, hi.barBlurPx)),
    svgBlur: Number(lerp(lo.svgBlur, hi.svgBlur).toFixed(2)),
    refractionScale: Math.round(lerp(lo.refractionScale, hi.refractionScale)),
    dispersionPx: Number(lerp(lo.dispersionPx, hi.dispersionPx).toFixed(2)),
    saturate: Number(lerp(lo.saturate, hi.saturate).toFixed(2)),
    tintPercent: Math.round(lerp(lo.tintPercent, hi.tintPercent)),
    barTintPercent: Math.round(lerp(lo.barTintPercent, hi.barTintPercent)),
    sheenPercent: Math.round(lerp(lo.sheenPercent, hi.sheenPercent)),
  };
}

const TONE_REFRACTION_SPEC: Record<
  ToneGlassVariant,
  { scale: number; blur: number; dispersion: number; sat: string }
> = {
  clear: { scale: 24, blur: 0.5, dispersion: 0.12, sat: "1.5" },
  regular: { scale: 18, blur: 4.5, dispersion: 0.12, sat: "1.5" },
  elevated: { scale: 14, blur: 8.5, dispersion: 0, sat: "1.5" },
};

const TONE_TIER_REFRACTION_SPEC: Record<
  ToneGlassTier,
  { scale: number; blur: number; dispersion: number; sat: string; bezel: number }
> = {
  substrate: { scale: 10, blur: 10, dispersion: 0, sat: "1.4", bezel: 24 },
  vessel: { scale: 16, blur: 3, dispersion: 0, sat: "1.5", bezel: 22 },
  lens: { scale: 24, blur: 0.5, dispersion: 0.12, sat: "1.5", bezel: 20 },
  floating: { scale: 18, blur: 9.5, dispersion: 0, sat: "1.5", bezel: 24 },
};

export function useToneLiquidRefraction(
  ref: React.RefObject<HTMLElement | null>,
  options: {
    enabled?: boolean;
    tier?: ToneGlassTier;
    variant?: ToneGlassVariant;
    optical?: ToneGlassOptical;
    bezelWidth?: number;
    strength?: number;
    dispersion?: number;
    blur?: number;
    saturate?: number;
    shapeKey?: string;
  } = {},
) {
  const {
    enabled = true,
    tier,
    variant = "regular",
    optical = "refraction",
    bezelWidth,
    strength,
    dispersion,
    blur,
    saturate,
    shapeKey,
  } = options;
  const glassCtx = useToneGlassContext();
  const filterId = `tn-lg-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [box, setBox] = React.useState({ w: 0, h: 0, r: 16, squircle: false });
  const [dispUrl, setDispUrl] = React.useState<string | null>(null);
  const [browserSupported] = React.useState(isChromiumSvgBackdropSupported);
  const [opticsRestricted, setOpticsRestricted] = React.useState(isGlassOpticsRestricted);
  const [surfaceDisabled, setSurfaceDisabled] = React.useState(false);

  const allowNestedLens = tier === "lens";

  React.useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const queries = [
      window.matchMedia("(prefers-reduced-transparency: reduce)"),
      window.matchMedia("(prefers-contrast: more)"),
      window.matchMedia("(forced-colors: active)"),
    ];
    const sync = () => setOpticsRestricted(queries.some((mq) => mq.matches));
    sync();
    for (const mq of queries) {
      if (typeof mq.addEventListener === "function") mq.addEventListener("change", sync);
      else mq.addListener(sync);
    }
    return () => {
      for (const mq of queries) {
        if (typeof mq.removeEventListener === "function") mq.removeEventListener("change", sync);
        else mq.removeListener(sync);
      }
    };
  }, []);

  React.useEffect(() => {
    const el = ref.current;
    if (!el || typeof document === "undefined") {
      setSurfaceDisabled(false);
      return;
    }

    const checkSurface = () => {
      const hasSolidOptOut = Boolean(
        el.closest(
          '[data-tone-surface="solid"], [data-tone-surface="crisp"], [data-high-contrast="true"]',
        ),
      );
      // Only suppress redundant double SVG refraction when a non-lens glass sits inside a floating chrome overlay.
      // Interactive lenses and elements inside container glass (substrate / vessel) retain full Snell refraction!
      const hasFloatingAncestor =
        !allowNestedLens && Boolean(el.parentElement?.closest('[data-tone-glass-surface="true"]'));
      setSurfaceDisabled(hasSolidOptOut || hasFloatingAncestor);
    };

    checkSurface();
    if (typeof MutationObserver === "undefined") return;

    const observed: HTMLElement[] = [];
    let node: HTMLElement | null = el;
    while (node) {
      observed.push(node);
      if (node === document.documentElement) break;
      node = node.parentElement;
    }

    const observer = new MutationObserver(checkSurface);
    for (const target of observed) {
      observer.observe(target, {
        attributes: true,
        attributeFilter: ["data-tone-surface", "data-tone-glass-surface"],
      });
    }
    return () => observer.disconnect();
  }, [ref, enabled, allowNestedLens, glassCtx.isInsideFloating]);

  const effectiveEnabled = Boolean(
    enabled &&
      browserSupported &&
      !opticsRestricted &&
      (allowNestedLens || !glassCtx.isInsideFloating) &&
      !surfaceDisabled &&
      canUseToneSvgBackdrop(),
  );

  const spec = tier ? TONE_TIER_REFRACTION_SPEC[tier] : TONE_REFRACTION_SPEC[variant];
  const resolvedBezelWidth = bezelWidth ?? (tier ? TONE_TIER_REFRACTION_SPEC[tier].bezel : 24);

  React.useEffect(() => {
    if (!effectiveEnabled) {
      setDispUrl(null);
      return;
    }
    const el = ref.current;
    if (!el) {
      setDispUrl(null);
      return;
    }
    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const rect = el.getBoundingClientRect();
      const w = Math.round(el.offsetWidth || rect.width);
      const h = Math.round(el.offsetHeight || rect.height);
      const cs = window.getComputedStyle(el);
      const pr = parseFloat(cs.borderTopLeftRadius) || 16;
      const maxR = Math.min(w, h) / 2;
      const r = Math.min(maxR, Math.round(pr));
      const cornerShape = cs.getPropertyValue("corner-shape").trim();
      const squircle =
        r < maxR - 1 &&
        (cornerShape.includes("squircle") || cornerShape.includes("superellipse(2)"));
      setBox((p) =>
        p.w === w && p.h === h && p.r === r && p.squircle === squircle ? p : { w, h, r, squircle },
      );
    };
    const scheduleMeasure = () => {
      if (isToneLiquidWindowHidden()) return;
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(measure);
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleMeasure) : null;
    ro?.observe(el);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [effectiveEnabled, ref, shapeKey]);

  React.useEffect(() => {
    if (!effectiveEnabled || box.w < 18 || box.h < 18) {
      setDispUrl(null);
      return;
    }
    let rafId = 0;
    rafId = window.requestAnimationFrame(() => {
      setDispUrl(buildToneSnellMap(box.w, box.h, box.r, resolvedBezelWidth, box.squircle));
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [effectiveEnabled, box.w, box.h, box.r, box.squircle, resolvedBezelWidth]);

  const active = Boolean(effectiveEnabled && dispUrl && box.w > 0);
  const liquidBoost = optical === "liquid" ? 1.25 : 1;
  const baseScale = strength ?? spec.scale;
  const scale = Number((baseScale * liquidBoost).toFixed(2));
  const resolvedDispersion = Math.max(
    0,
    Number(((dispersion ?? spec.dispersion) * (optical === "liquid" ? 1.3 : 1)).toFixed(2)),
  );
  const resolvedBlur = blur ?? spec.blur;
  const resolvedSat = saturate !== undefined ? String(saturate) : spec.sat;
  const useRgbDispersion = resolvedDispersion >= 0.4 && scale > 0;
  const rScale = Math.max(0, Number((scale - resolvedDispersion).toFixed(2)));
  const bScale = Number((scale + resolvedDispersion).toFixed(2));

  const backdropStyle: React.CSSProperties | undefined = active
    ? { backdropFilter: `url(#${filterId})`, WebkitBackdropFilter: `url(#${filterId})` }
    : undefined;

  const filterNode =
    active && dispUrl ? (
      <svg
        data-tone-glass-layer="true"
        width="0"
        height="0"
        className="pointer-events-none fixed h-0 w-0 overflow-hidden"
        aria-hidden="true"
      >
        <defs>
          <filter
            id={filterId}
            x="0%"
            y="0%"
            width="100%"
            height="100%"
            colorInterpolationFilters="sRGB"
          >
            <feImage
              href={dispUrl}
              x="0"
              y="0"
              width={box.w}
              height={box.h}
              preserveAspectRatio="none"
              result="map"
            />
            {useRgbDispersion ? (
              <>
                {(
                  [
                    ["R", rScale, "1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0"],
                    ["G", scale, "0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0"],
                    ["B", bScale, "0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0"],
                  ] as const
                ).map(([ch, sc, mat]) => (
                  <React.Fragment key={ch}>
                    <feDisplacementMap
                      in="SourceGraphic"
                      in2="map"
                      scale={sc}
                      xChannelSelector="R"
                      yChannelSelector="G"
                      result={`d${ch}`}
                    />
                    <feColorMatrix in={`d${ch}`} type="matrix" values={mat} result={`c${ch}`} />
                  </React.Fragment>
                ))}
                <feBlend in="cR" in2="cG" mode="screen" result="cRG" />
                <feBlend in="cRG" in2="cB" mode="screen" result="disp" />
              </>
            ) : (
              <feDisplacementMap
                in="SourceGraphic"
                in2="map"
                scale={scale}
                xChannelSelector="R"
                yChannelSelector="G"
                result="disp"
              />
            )}
            <feColorMatrix in="disp" type="saturate" values={resolvedSat} result="sat" />
            <feGaussianBlur
              in="sat"
              stdDeviation={Math.max(0.01, resolvedBlur)}
              edgeMode="duplicate"
            />
          </filter>
        </defs>
      </svg>
    ) : null;

  return { backdropStyle, filterNode, active };
}

const GLASS_VARIANT_CLASS: Record<ToneGlassVariant, string> = {
  regular: "tone-glass",
  clear: "tone-glass-clear",
  elevated: "tone-glass-elevated",
};

const GLASS_TIER_CLASS: Record<ToneGlassTier, string> = {
  substrate: "tone-glass-substrate",
  vessel: "tone-glass-vessel",
  lens: "tone-glass-lens",
  floating: "tone-glass-floating",
};

const GLASS_RADIUS_CLASS: Record<ToneGlassRadius, string> = {
  md: "rounded-[var(--tone-radius-md)]",
  lg: "rounded-[var(--tone-radius-lg)]",
  xl: "rounded-[var(--tone-radius-xl)]",
  "2xl": "rounded-[var(--tone-radius-2xl)]",
  pill: "rounded-[var(--tone-radius-pill)]",
};

const GLASS_TONE_VARS: Record<"dark" | "light", Record<string, string>> = {
  dark: {
    "--tone-ink": "#fafafa",
    "--tone-ink-secondary": "#e0e0e6",
    "--tone-ink-muted": "rgba(250, 250, 250, 0.74)",
    "--tone-bg-hover": "rgba(255, 255, 255, 0.1)",
    "--tone-glass-tint-base": "#141518",
    "--tone-glass-bg": "rgba(24, 25, 28, 0.66)",
    "--tone-glass-bg-clear": "rgba(24, 25, 28, 0.34)",
    "--tone-glass-bg-elevated": "rgba(28, 29, 34, 0.78)",
    "--tone-glass-substrate-bg": "rgba(13, 14, 16, 0.86)",
    "--tone-glass-vessel-bg": "rgba(40, 40, 42, 0.64)",
    "--tone-glass-lens-bg": "rgba(28, 29, 34, 0.56)",
    "--tone-glass-floating-bg": "rgba(14, 15, 18, 0.78)",
    "--tone-glass-border": "rgba(255, 255, 255, 0.14)",
    "--tone-glass-specular": "rgba(255, 255, 255, 0.42)",
    "--tone-glass-specular-mid": "rgba(255, 255, 255, 0.08)",
    "--tone-glass-specular-bottom": "rgba(255, 255, 255, 0.2)",
    "--tone-glass-glint": "rgba(255, 255, 255, 0.24)",
    "--tone-glass-press-glow": "rgba(255, 255, 255, 0.36)",
    "--tone-glass-shadow":
      "0 20px 48px -10px rgba(0, 0, 0, 0.62), 0 4px 12px -2px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.2)",
    "--tone-glass-shadow-sm":
      "0 6px 18px -5px rgba(0, 0, 0, 0.48), 0 1.5px 4px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.18)",
    "--tone-bg-popover": "#141519",
  },
  light: {
    "--tone-ink": "#09090b",
    "--tone-ink-secondary": "#3f3f46",
    "--tone-ink-muted": "#52525b",
    "--tone-bg-hover": "rgba(10, 20, 40, 0.05)",
    "--tone-glass-tint-base": "#ffffff",
    "--tone-glass-bg": "rgba(255, 255, 255, 0.72)",
    "--tone-glass-bg-clear": "rgba(255, 255, 255, 0.32)",
    "--tone-glass-bg-elevated": "rgba(255, 255, 255, 0.84)",
    "--tone-glass-substrate-bg": "rgba(255, 255, 255, 0.86)",
    "--tone-glass-vessel-bg": "rgba(255, 255, 255, 0.82)",
    "--tone-glass-lens-bg": "rgba(255, 255, 255, 0.58)",
    "--tone-glass-floating-bg": "rgba(255, 255, 255, 0.78)",
    "--tone-glass-border": "rgba(10, 20, 40, 0.08)",
    "--tone-glass-specular": "rgba(255, 255, 255, 0.92)",
    "--tone-glass-specular-mid": "rgba(255, 255, 255, 0.22)",
    "--tone-glass-specular-bottom": "rgba(255, 255, 255, 0.62)",
    "--tone-glass-glint": "rgba(255, 255, 255, 0.82)",
    "--tone-glass-press-glow": "rgba(255, 255, 255, 0.94)",
    "--tone-glass-shadow":
      "0 16px 36px -8px rgba(0, 0, 0, 0.095), 0 3px 10px -2px rgba(0, 0, 0, 0.045), inset 0 1px 0 rgba(255, 255, 255, 0.92)",
    "--tone-glass-shadow-sm":
      "0 4px 14px -3px rgba(0, 0, 0, 0.08), 0 1px 3px rgba(0, 0, 0, 0.045), inset 0 1px 0 rgba(255, 255, 255, 0.9)",
    "--tone-bg-popover": "#ffffff",
  },
};

const GLASS_PRESET_TO_TIER: Record<ToneGlassPreset, ToneGlassTier> = {
  clear: "lens",
  tinted: "lens",
  card: "vessel",
  dialog: "floating",
  pill: "floating",
};

export interface ToneGlassProps extends React.HTMLAttributes<HTMLElement> {
  /**
   * Calibrated optical preset aligned with WebGL2 `ToneLiquidLayer` presets:
   * `"clear" | "tinted" | "card" | "dialog" | "pill"`.
   */
  preset?: ToneGlassPreset;
  /**
   * 4-Tier Liquid Glass hierarchy:
   * - `"substrate"`: Tier 1 calm architectural glass fallback.
   * - `"vessel"`: Tier 2 radial glass card surface (`blur = 3px`, borderless in light mode).
   * - `"lens"`: Tier 3 focal interactive crystal glass (buttons, switches, sliders, pills).
   * - `"floating"`: Tier 4 elevated refractive chrome (dialogs, sheets, popovers, docks).
   * When omitted, preserves backward-compatible `variant` mapping (`floating` chrome semantics).
   */
  tier?: ToneGlassTier;
  variant?: ToneGlassVariant;
  rounded?: ToneGlassRadius;
  interactive?: boolean;
  specularGlint?: boolean;
  /**
   * Glint & press light policy:
   * - `"press"` (default): localized press-point burst only (never chases a resting hover cursor).
   * - `"hover"`: soft fine-pointer hover sheen.
   * - `"both"`: soft hover sheen plus press burst.
   */
  glintMode?: ToneGlassGlintMode;
  /**
   * Optical rendering mode:
   * - `"refraction"` (DEFAULT): Real Snell's Law bezel refraction + subtle prismatic edge dispersion + 45° Fresnel rim.
   * - `"liquid"`: High-energy expressive crystal refraction & enhanced prism edge (for hero pills/docks; full WebGL2 primitives live in `glass-liquid`).
   * - `"neutral"`: Pure CSS `backdrop-filter` + 45° Fresnel specular rim without SVG displacement.
   */
  optical?: ToneGlassOptical;
  /** Legacy boolean toggle for SVG bezel refraction; prefer `optical="refraction" | "neutral" | "liquid"`. */
  refraction?: boolean;
  bezelWidth?: number;
  refractionStrength?: number;
  dispersion?: number;
  frost?: number;
  tone?: "auto" | "light" | "dark";
  as?: "div" | "nav" | "header" | "section" | "aside" | "button";
  type?: "button" | "submit" | "reset";
}

/** Unified 4-tier radical Liquid Glass optical surface with Snell refraction enabled by default. */
export const ToneGlass = React.forwardRef<HTMLElement, ToneGlassProps>(function ToneGlass(
  {
    preset,
    tier,
    variant = "regular",
    rounded = "2xl",
    interactive = false,
    specularGlint = true,
    glintMode = "press",
    optical,
    refraction,
    bezelWidth,
    refractionStrength,
    dispersion,
    frost,
    tone = "auto",
    as = "div",
    className = "",
    style,
    onPointerMove,
    onPointerDown,
    onPointerUp,
    onPointerCancel,
    onPointerLeave,
    onKeyDown,
    onKeyUp,
    onBlur,
    children,
    ...rest
  },
  forwardedRef,
) {
  const glassCtx = useToneGlassContext();
  const explicitSurface = (rest as Record<string, unknown>)["data-tone-surface"];
  const isExplicitSolid = explicitSurface === "solid" || explicitSurface === "crisp";
  const resolvedTierProp = tier ?? (preset ? GLASS_PRESET_TO_TIER[preset] : undefined);
  const effectiveTier: ToneGlassTier = resolvedTierProp ?? "floating";
  const resolvedVariant: ToneGlassVariant =
    preset === "clear" ? "clear" : preset === "dialog" ? "elevated" : variant;
  const isNested = glassCtx.insideGlass;
  const hostRef = React.useRef<HTMLElement | null>(null);
  const setRefs = React.useCallback(
    (node: HTMLElement | null) => {
      hostRef.current = node;
      if (typeof forwardedRef === "function") forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    },
    [forwardedRef],
  );

  const frostOptics = React.useMemo(
    () => (frost !== undefined ? resolveToneGlassOptics(frost) : null),
    [frost],
  );

  const resolvedOptical: ToneGlassOptical =
    optical !== undefined
      ? optical
      : refraction !== undefined
        ? refraction
          ? "refraction"
          : "neutral"
        : "refraction";

  const enableRefraction = resolvedOptical === "refraction" || resolvedOptical === "liquid";
  const isActiveGlassSurface = !isExplicitSolid;

  const glint = useToneGlassGlint(
    (interactive || effectiveTier === "lens") && specularGlint && !isExplicitSolid,
    { mode: glintMode },
  );
  const optics = useToneLiquidRefraction(hostRef, {
    enabled: enableRefraction && isActiveGlassSurface,
    tier: resolvedTierProp,
    variant: resolvedVariant,
    optical: resolvedOptical,
    bezelWidth,
    strength: refractionStrength ?? frostOptics?.refractionScale,
    dispersion: dispersion ?? frostOptics?.dispersionPx,
    blur: frostOptics?.svgBlur,
    saturate: frostOptics?.saturate,
    shapeKey: rounded,
  });

  const Comp = as as React.ElementType;
  const resolvedSurfaceAttr = explicitSurface as string | undefined;

  const isBarEdge = (rest as Record<string, unknown>)["data-tone-glass-edge"] === "bar";
  const opticalVars = React.useMemo<React.CSSProperties | undefined>(() => {
    if (!isActiveGlassSurface) return undefined;
    const vars: Record<string, string> = tone !== "auto" ? { ...GLASS_TONE_VARS[tone] } : {};
    if (frostOptics) {
      const baseColor =
        tone === "dark" ? "#141518" : tone === "light" ? "#ffffff" : "var(--tone-glass-tint-base)";
      const sheenColor =
        tone === "dark"
          ? "rgba(255, 255, 255, 0.16)"
          : tone === "light"
            ? "rgba(255, 255, 255, 0.88)"
            : "var(--tone-glass-sheen, rgba(255, 255, 255, 0.16))";
      const tintPct = isBarEdge ? frostOptics.barTintPercent : frostOptics.tintPercent;
      const blurVal = isBarEdge ? frostOptics.barBlurPx : frostOptics.blurPx;
      const tint = `color-mix(in srgb, ${baseColor} ${tintPct}%, transparent)`;
      const sheenTop = `color-mix(in srgb, ${sheenColor} ${frostOptics.sheenPercent}%, transparent)`;
      const sheenMid = `color-mix(in srgb, ${sheenColor} ${Math.round(frostOptics.sheenPercent * 0.24)}%, transparent)`;
      const sheenBottom = `color-mix(in srgb, ${sheenColor} ${Math.round(frostOptics.sheenPercent * 0.34)}%, transparent)`;
      const fill = `linear-gradient(180deg, ${sheenTop} 0%, ${sheenMid} 42%, transparent 76%, ${sheenBottom} 100%)`;
      vars["--tone-glass-bg"] =
        vars["--tone-glass-bg-clear"] =
        vars["--tone-glass-bg-elevated"] =
        vars["--tone-glass-substrate-bg"] =
        vars["--tone-glass-vessel-bg"] =
        vars["--tone-glass-lens-bg"] =
        vars["--tone-glass-floating-bg"] =
          tint;
      vars["--tone-glass-fill"] =
        vars["--tone-glass-fill-clear"] =
        vars["--tone-glass-fill-elevated"] =
        vars["--tone-glass-substrate-fill"] =
        vars["--tone-glass-vessel-fill"] =
        vars["--tone-glass-lens-fill"] =
        vars["--tone-glass-floating-fill"] =
          fill;
      vars["--tone-glass-blur"] =
        vars["--tone-glass-blur-clear"] =
        vars["--tone-glass-substrate-blur"] =
        vars["--tone-glass-vessel-blur"] =
        vars["--tone-glass-lens-blur"] =
        vars["--tone-glass-floating-blur"] =
          `${blurVal}px`;
      const satStr = `${Math.round(frostOptics.saturate * 100)}%`;
      vars["--tone-glass-saturate"] =
        vars["--tone-glass-substrate-saturate"] =
        vars["--tone-glass-vessel-saturate"] =
        vars["--tone-glass-lens-saturate"] =
        vars["--tone-glass-floating-saturate"] =
          satStr;
    }
    return Object.keys(vars).length > 0 ? (vars as React.CSSProperties) : undefined;
  }, [frostOptics, tone, isActiveGlassSurface, isBarEdge]);

  const mergedStyle: React.CSSProperties | undefined =
    opticalVars || optics.backdropStyle || style
      ? { ...opticalVars, ...optics.backdropStyle, ...style }
      : undefined;

  const surfaceClass = resolvedTierProp
    ? toneCn(
        GLASS_TIER_CLASS[resolvedTierProp],
        (resolvedTierProp === "floating" || preset === "clear") &&
          resolvedVariant === "clear" &&
          "tone-glass-clear",
      )
    : GLASS_VARIANT_CLASS[resolvedVariant];

  const surfaceDataValue = !isActiveGlassSurface
    ? undefined
    : effectiveTier === "floating"
      ? "true"
      : effectiveTier;

  return (
    <Comp
      ref={setRefs}
      style={mergedStyle}
      data-tone-glass-tone={tone !== "auto" ? tone : undefined}
      data-tone-glass-radius={rounded}
      data-tone-glass-tier={isActiveGlassSurface ? effectiveTier : undefined}
      data-tone-glass-preset={isActiveGlassSurface ? preset : undefined}
      data-tone-glass-nested={isActiveGlassSurface && isNested ? "true" : undefined}
      data-tone-glass-optical={isActiveGlassSurface ? resolvedOptical : undefined}
      onPointerMove={(e: React.PointerEvent<HTMLElement>) => {
        glint.onPointerMove(e);
        onPointerMove?.(e);
      }}
      onPointerDown={(e: React.PointerEvent<HTMLElement>) => {
        glint.onPointerDown(e);
        onPointerDown?.(e);
      }}
      onPointerUp={(e: React.PointerEvent<HTMLElement>) => {
        glint.onPointerUp(e);
        onPointerUp?.(e);
      }}
      onPointerCancel={(e: React.PointerEvent<HTMLElement>) => {
        glint.onPointerCancel(e);
        onPointerCancel?.(e);
      }}
      onPointerLeave={(e: React.PointerEvent<HTMLElement>) => {
        glint.onPointerLeave(e);
        onPointerLeave?.(e);
      }}
      onKeyDown={(e: React.KeyboardEvent<HTMLElement>) => {
        glint.onKeyDown(e);
        onKeyDown?.(e);
      }}
      onKeyUp={(e: React.KeyboardEvent<HTMLElement>) => {
        glint.onKeyUp(e);
        onKeyUp?.(e);
      }}
      onBlur={(e: React.FocusEvent<HTMLElement>) => {
        glint.onBlur(e);
        onBlur?.(e);
      }}
      className={toneCn(
        "border",
        surfaceClass,
        GLASS_RADIUS_CLASS[rounded],
        (interactive || effectiveTier === "lens") && !isExplicitSolid && "tone-glass-interactive",
        className,
      )}
      {...rest}
      data-tone-surface={resolvedSurfaceAttr}
      data-tone-glass-surface={surfaceDataValue}
    >
      {optics.filterNode}
      <ToneGlassTierContext.Provider value={isActiveGlassSurface ? effectiveTier : glassCtx.tier}>
        <ToneGlassSurfaceContext.Provider
          value={
            isActiveGlassSurface
              ? effectiveTier === "floating" || glassCtx.isInsideFloating
              : glassCtx.isInsideFloating
          }
        >
          {children}
        </ToneGlassSurfaceContext.Provider>
      </ToneGlassTierContext.Provider>
    </Comp>
  );
});

export interface ToneGlassPillProps extends React.HTMLAttributes<HTMLDivElement> {
  tier?: ToneGlassTier;
  variant?: "regular" | "clear";
  interactive?: boolean;
  optical?: ToneGlassOptical;
  frost?: number;
  tone?: "auto" | "light" | "dark";
  icon?: React.ReactNode;
  badge?: React.ReactNode;
}

/**
 * Floating Liquid Glass crystal capsule pill for status strips, media controls, and compact chrome.
 */
export function ToneGlassPill({
  tier = "lens",
  variant = "regular",
  interactive = true,
  optical = "refraction",
  frost,
  tone = "auto",
  icon,
  badge,
  className = "",
  children,
  ...rest
}: ToneGlassPillProps) {
  return (
    <ToneGlass
      tier={tier}
      variant={variant}
      rounded="pill"
      interactive={interactive}
      optical={optical}
      frost={frost}
      tone={tone}
      className={toneCn(
        "inline-flex items-center gap-2 px-3.5 py-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]",
        className,
      )}
      {...rest}
    >
      {icon && <span className="shrink-0 text-[var(--tone-ink-secondary)]">{icon}</span>}
      <span className="inline-flex min-w-0 items-center gap-1.5">{children}</span>
      {badge && <span className="shrink-0">{badge}</span>}
    </ToneGlass>
  );
}

export type ToneProgressiveBlurEdge = "top" | "bottom" | "left" | "right";
export type ToneProgressiveBlurIntensity = "subtle" | "regular" | "strong";

export interface ToneProgressiveBlurProps extends React.HTMLAttributes<HTMLDivElement> {
  edge?: ToneProgressiveBlurEdge;
  height?: number | string;
  intensity?: ToneProgressiveBlurIntensity;
  layers?: number;
}

const BLUR_DIR: Record<ToneProgressiveBlurEdge, string> = {
  top: "to bottom",
  bottom: "to top",
  left: "to right",
  right: "to left",
};
const BLUR_MAX: Record<ToneProgressiveBlurIntensity, number> = {
  subtle: 8,
  regular: 16,
  strong: 28,
};

/** Multi-layer progressive edge blur with canvas-fade fallback under nested glass or solid/reduced-transparency modes. */
export function ToneProgressiveBlur({
  edge = "top",
  height = 48,
  intensity = "regular",
  layers = 4,
  className = "",
  style,
  ...rest
}: ToneProgressiveBlurProps) {
  const glassCtx = useToneGlassContext();
  const explicit = (rest as Record<string, unknown>)["data-tone-surface"];
  const isSolid = glassCtx.isInsideFloating || explicit === "solid" || explicit === "crisp";
  const n = Math.max(2, Math.min(6, Math.round(layers)));
  const dir = BLUR_DIR[edge];
  const size = typeof height === "number" ? `${height}px` : height;
  const maxBlur = BLUR_MAX[intensity];
  const zeroBg = "color-mix(in srgb, var(--tone-bg) 0%, transparent)";
  const fadeBg = `linear-gradient(${dir}, var(--tone-bg) 0%, ${zeroBg} 100%)`;
  const veilBg = `linear-gradient(${dir}, color-mix(in srgb, var(--tone-bg) 52%, transparent) 0%, ${zeroBg} 100%)`;

  return (
    <div
      aria-hidden="true"
      data-tone-progressive-blur={edge}
      data-tone-surface={isSolid ? "solid" : undefined}
      className={toneCn("relative pointer-events-none select-none overflow-hidden", className)}
      style={{
        ...(edge === "top" || edge === "bottom" ? { height: size } : { width: size }),
        ...(isSolid ? { backgroundImage: fadeBg } : {}),
        ...style,
      }}
      {...rest}
    >
      {!isSolid &&
        Array.from({ length: n }, (_, i) => {
          const end = Math.round(((n - i) / n) * 100);
          const hold = Math.max(0, Math.round(((n - i - 1) / n) * 100));
          const filter = `blur(${Number((maxBlur * ((i + 1) / n) ** 1.65 * 0.62).toFixed(1))}px)`;
          const mask =
            hold > 0
              ? `linear-gradient(${dir}, #000 0%, #000 ${hold}%, transparent ${end}%)`
              : `linear-gradient(${dir}, #000 0%, transparent ${end}%)`;
          return (
            <div
              key={i}
              data-tone-progressive-blur-layer="true"
              className="absolute inset-0"
              style={{
                backdropFilter: filter,
                WebkitBackdropFilter: filter,
                maskImage: mask,
                WebkitMaskImage: mask,
              }}
            />
          );
        })}
      {!isSolid && (
        <div
          data-tone-progressive-blur-layer="true"
          className="absolute inset-0"
          style={{ backgroundImage: veilBg }}
        />
      )}
    </div>
  );
}

export interface ToneScrollHeaderProps extends React.HTMLAttributes<HTMLElement> {
  threshold?: number;
  scrollTargetRef?: React.RefObject<HTMLElement | null>;
  sticky?: boolean;
  /** Appends a restrained progressive blur edge beneath the header once scrolled (default `false`). */
  progressiveBlur?: boolean;
  children: React.ReactNode;
}

/**
 * Scroll-aware header: flush and borderless against the canvas at rest,
 * smoothly floating into Apple Liquid Glass once scrolled past `threshold`.
 */
export function ToneScrollHeader({
  threshold = 8,
  scrollTargetRef,
  sticky = true,
  progressiveBlur = false,
  className = "",
  children,
  ...rest
}: ToneScrollHeaderProps) {
  const headerRef = React.useRef<HTMLElement | null>(null);
  const [scrolled, setScrolled] = React.useState(false);

  React.useEffect(() => {
    const computeScrolled = (): boolean => {
      const explicit = scrollTargetRef?.current;
      if (explicit) return explicit.scrollTop > threshold;
      if (typeof window !== "undefined" && window.scrollY > threshold) return true;
      let el = headerRef.current?.parentElement ?? null;
      while (el && el !== document.documentElement) {
        if (el.scrollTop > threshold) return true;
        el = el.parentElement;
      }
      return false;
    };

    const sync = () => {
      const next = computeScrolled();
      setScrolled((prev) => (prev === next ? prev : next));
    };

    sync();
    const explicit = scrollTargetRef?.current;
    if (explicit) {
      explicit.addEventListener("scroll", sync, { passive: true });
      return () => explicit.removeEventListener("scroll", sync);
    }

    const onCaptureScroll = (e: Event) => {
      const target = e.target;
      if (
        target === document ||
        target === document.documentElement ||
        target === document.body ||
        target === window ||
        (target instanceof HTMLElement &&
          headerRef.current !== null &&
          target.contains(headerRef.current))
      ) {
        sync();
      }
    };

    window.addEventListener("scroll", sync, { passive: true });
    document.addEventListener("scroll", onCaptureScroll, { capture: true, passive: true });
    return () => {
      window.removeEventListener("scroll", sync);
      document.removeEventListener("scroll", onCaptureScroll, { capture: true });
    };
  }, [threshold, scrollTargetRef]);

  const glassCtx = useToneGlassContext();
  const insideFloating = glassCtx.isInsideFloating;

  return (
    <header
      ref={headerRef}
      data-scrolled={scrolled ? "true" : "false"}
      data-tone-glass-tier={scrolled ? "floating" : undefined}
      data-tone-glass-surface={scrolled && !insideFloating ? "true" : undefined}
      className={toneCn(
        "tone-scroll-header z-[var(--tone-z-header)] w-full",
        sticky ? "sticky top-0" : progressiveBlur && "relative",
        className,
      )}
      {...rest}
    >
      <ToneGlassTierContext.Provider value={scrolled ? "floating" : glassCtx.tier}>
        <ToneGlassSurfaceContext.Provider value={scrolled || insideFloating}>
          {children}
        </ToneGlassSurfaceContext.Provider>
      </ToneGlassTierContext.Provider>
      {progressiveBlur && scrolled && !insideFloating && (
        <ToneProgressiveBlur
          edge="top"
          height={24}
          intensity="subtle"
          className="absolute inset-x-0 top-full"
        />
      )}
    </header>
  );
}

/* ==========================================================================
 * ToneGlassSwap & ToneGlassReveal — Micro-Interaction Typography Primitives
 *   Zero-dependency, CJK & Emoji grapheme-safe (Intl.Segmenter), reduced-motion aware
 * ========================================================================== */

let TONE_GRAPHEME_SEGMENTER:
  | { segment: (input: string) => Iterable<{ segment: string }> }
  | null
  | undefined;

function splitToneGraphemes(text: string): string[] {
  if (TONE_GRAPHEME_SEGMENTER === undefined) {
    const IntlWithSeg = Intl as unknown as {
      Segmenter?: new (
        locales?: string,
        options?: { granularity: "grapheme" },
      ) => { segment: (input: string) => Iterable<{ segment: string }> };
    };
    TONE_GRAPHEME_SEGMENTER =
      typeof Intl !== "undefined" && typeof IntlWithSeg.Segmenter === "function"
        ? new IntlWithSeg.Segmenter(undefined, { granularity: "grapheme" })
        : null;
  }
  if (TONE_GRAPHEME_SEGMENTER) {
    const out: string[] = [];
    for (const part of TONE_GRAPHEME_SEGMENTER.segment(text)) out.push(part.segment);
    return out;
  }
  return Array.from(text);
}

function sameToneSwapLook(a: React.ReactNode, b: React.ReactNode): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => sameToneSwapLook(item, b[idx]));
  }
  if (!React.isValidElement(a) || !React.isValidElement(b)) return false;
  if (a.type !== b.type || a.key !== b.key) return false;
  const pa = a.props as Record<string, unknown>;
  const pb = b.props as Record<string, unknown>;
  for (const key of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
    const x = pa[key];
    const y = pb[key];
    if (key === "children") {
      if (!sameToneSwapLook(x as React.ReactNode, y as React.ReactNode)) return false;
    } else if (
      key === "icon" ||
      ((x === null || typeof x !== "object") && typeof x !== "function") ||
      ((y === null || typeof y !== "object") && typeof y !== "function")
    ) {
      if (!Object.is(x, y) && !(typeof x === "function" && typeof y === "function")) return false;
    }
  }
  return true;
}

export interface ToneGlassSwapProps {
  children?: React.ReactNode;
  /** Optional explicit key to force a subtle swap transition. */
  swapKey?: string | number;
  className?: string;
}

/**
 * Restrained label/icon swapper for glass controls.
 * - Initial paint renders static children with zero entrance flicker.
 * - Subsequent plain text changes emerge grapheme-by-grapheme (CJK/Emoji safe via `Intl.Segmenter`)
 *   out of a soft 4px blur; icons and elements rise gently as a single unit.
 * - Collapses automatically to calm 120ms opacity under `prefers-reduced-motion: reduce`.
 */
export function ToneGlassSwap({ children, swapKey, className = "" }: ToneGlassSwapProps) {
  const [state, setState] = React.useState<{
    look: React.ReactNode;
    key: string | number | undefined;
    turn: number;
  }>({ look: children, key: swapKey, turn: 0 });

  const many = Array.isArray(children);
  if (
    !many &&
    ((swapKey !== undefined && !Object.is(state.key, swapKey)) ||
      (swapKey === undefined && !sameToneSwapLook(state.look, children)))
  ) {
    setState({ look: children, key: swapKey, turn: state.turn + 1 });
  }

  if (many) {
    return (
      <>
        {children.map((child, idx) => (
          <ToneGlassSwap key={idx}>{child}</ToneGlassSwap>
        ))}
      </>
    );
  }

  if (
    state.turn === 0 ||
    children === null ||
    children === undefined ||
    typeof children === "boolean"
  ) {
    return className ? <span className={className}>{children}</span> : <>{children}</>;
  }

  if (typeof children === "string" || typeof children === "number") {
    const text = String(children);
    const graphemes = splitToneGraphemes(text);
    return (
      <span className={toneCn("inline-flex items-baseline", className)}>
        <span key={state.turn} aria-hidden="true" className="inline-flex whitespace-pre">
          {graphemes.map((char, idx) => (
            <span
              key={idx}
              data-tone-glass-swap-char=""
              style={{ "--tone-swap-i": idx } as React.CSSProperties}
            >
              {char}
            </span>
          ))}
        </span>
        <span className="sr-only">{text}</span>
      </span>
    );
  }

  return (
    <span
      key={state.turn}
      data-tone-glass-swap-in=""
      className={toneCn("inline-flex items-center", className)}
    >
      {children}
    </span>
  );
}

export interface ToneGlassRevealProps {
  /** Text label revealed alongside or in place of the icon. */
  label: React.ReactNode;
  /** Whether the text label is currently expanded. */
  shown: boolean;
  /** When `true`, keeps the leading icon visible and opens `label` beside it; otherwise cross-fades. */
  keepIcon?: boolean;
  children?: React.ReactNode;
  className?: string;
}

const useToneGlassLayoutEffect =
  typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

/**
 * Smooth width-measuring icon-to-label reveal for compact Liquid Glass toolbar buttons.
 */
export function ToneGlassReveal({
  label,
  shown,
  keepIcon = true,
  children,
  className = "",
}: ToneGlassRevealProps) {
  const textRef = React.useRef<HTMLSpanElement | null>(null);
  const iconRef = React.useRef<HTMLSpanElement | null>(null);
  const [dims, setDims] = React.useState<{ word: number; icon: number } | null>(null);

  useToneGlassLayoutEffect(() => {
    const textEl = textRef.current;
    const iconEl = iconRef.current;
    if (!textEl) return;
    const measure = () => {
      const word = parseFloat(window.getComputedStyle(textEl).width) || textEl.offsetWidth;
      const icon = iconEl
        ? parseFloat(window.getComputedStyle(iconEl).width) || iconEl.offsetWidth
        : 0;
      if (word > 0 && (icon > 0 || !iconEl)) {
        setDims((prev) =>
          prev && Math.abs(prev.word - word) < 0.2 && Math.abs(prev.icon - icon) < 0.2
            ? prev
            : { word, icon },
        );
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(textEl);
    if (iconEl) ro.observe(iconEl);
    return () => ro.disconnect();
  }, [keepIcon, label]);

  if (keepIcon) {
    return (
      <span className={toneCn("inline-flex items-center", className)}>
        {children}
        <span
          aria-hidden={!shown}
          className="block overflow-hidden transition-[width,opacity] duration-[var(--tone-dur-surface)] ease-[var(--tone-ease-out)] motion-reduce:transition-none"
          style={
            dims
              ? { width: shown ? dims.word : 0, opacity: shown ? 1 : 0 }
              : { maxWidth: shown ? 320 : 0, opacity: shown ? 1 : 0 }
          }
        >
          <span ref={textRef} className="block w-max ps-1.5 whitespace-nowrap">
            {label}
          </span>
        </span>
      </span>
    );
  }

  return (
    <span
      className={toneCn(
        "relative grid items-center overflow-hidden transition-[width] duration-[var(--tone-dur-surface)] ease-[var(--tone-ease-out)] motion-reduce:transition-none",
        className,
      )}
      style={{ width: dims ? (shown ? dims.word : dims.icon) : undefined }}
    >
      <span
        aria-hidden={!shown}
        className={toneCn(
          "col-start-1 row-start-1 block transition-opacity duration-[var(--tone-dur-surface)] ease-[var(--tone-ease-out)] motion-reduce:transition-none",
          !dims && !shown && "w-0",
        )}
        style={{ opacity: shown ? 1 : 0 }}
      >
        <span ref={textRef} className="block w-max whitespace-nowrap">
          {label}
        </span>
      </span>
      <span
        ref={iconRef}
        aria-hidden={shown}
        className="col-start-1 row-start-1 flex w-max items-center justify-self-start transition-opacity duration-[var(--tone-dur-surface)] ease-[var(--tone-ease-out)] motion-reduce:transition-none"
        style={{ opacity: shown ? 0 : 1 }}
      >
        {children}
      </span>
    </span>
  );
}

export type ToneSpatialAmbient = "none" | "warm" | "cool" | "neutral" | "prism";

export interface ToneSpatialStageProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Render crisp architectural corner registration brackets (`┌ ┐ └ ┘`, default `true`). */
  frameMarks?: boolean;
  /** Subtle precision coordinate grid behind the focal visual (default `false`). */
  grid?: boolean;
  /** Crisp 40px radial-faded `.tone-optical-grid` refraction grid behind clear WebGL2 glass (default `false`). */
  opticalGrid?: boolean;
  /** Functional stateful radial ambient bloom (e.g. lamp warmth or climate state; default `"none"`). */
  ambient?: ToneSpatialAmbient;
  /** Normalized ambient glow intensity `0..1` (default `0.75`). */
  ambientIntensity?: number;
  /** Focal origin of the ambient radial bloom (default `"center"`). */
  ambientPosition?: "center" | "top";
}

/**
 * Architectural spatial focal stage with corner registration marks, optional crisp optical grid,
 * and coordinate-anchored `ToneSpatialPin` floating Liquid Glass callouts.
 */
export const ToneSpatialStage = React.forwardRef<HTMLDivElement, ToneSpatialStageProps>(
  function ToneSpatialStage(
    {
      frameMarks = true,
      grid = false,
      opticalGrid = false,
      ambient = "none",
      ambientIntensity = 0.75,
      ambientPosition = "center",
      className = "",
      style,
      children,
      ...props
    },
    ref,
  ) {
    const clampedIntensity = Math.min(1, Math.max(0, ambientIntensity));
    const ambientOrigin = ambientPosition === "top" ? "50% 24%" : "50% 50%";
    const ambientBg =
      ambient === "warm"
        ? `radial-gradient(circle at ${ambientOrigin}, var(--tone-spectrum-glow-warm) 0%, transparent 66%)`
        : ambient === "cool"
          ? `radial-gradient(circle at ${ambientOrigin}, var(--tone-spectrum-glow-cool) 0%, transparent 66%)`
          : ambient === "neutral" || ambient === "prism"
            ? `radial-gradient(circle at ${ambientOrigin}, var(--tone-bg-hover) 0%, transparent 66%)`
            : null;

    return (
      <div
        ref={ref}
        data-tone-liquid-stage=""
        style={style}
        className={toneCn(
          "relative flex items-center justify-center",
          frameMarks && "tone-stage-frame",
          grid && "tone-precision-grid",
          className,
        )}
        {...props}
      >
        {opticalGrid && (
          <div
            aria-hidden="true"
            className="tone-optical-grid pointer-events-none absolute inset-0"
          />
        )}
        {ambientBg && clampedIntensity > 0 && (
          <div
            aria-hidden="true"
            style={{
              opacity: clampedIntensity,
              background: ambientBg,
            }}
            className="tone-stage-ambient pointer-events-none absolute inset-0 transition-opacity duration-[var(--tone-dur-surface)] ease-[var(--tone-ease-out)] motion-reduce:transition-none"
          />
        )}
        {children}
      </div>
    );
  },
);

ToneSpatialStage.displayName = "ToneSpatialStage";

export interface ToneSpatialPinProps {
  /** Horizontal coordinate inside `ToneSpatialStage` (e.g. `"50%"`, `"14%"`, `24`). */
  x: number | string;
  /** Vertical coordinate inside `ToneSpatialStage` (e.g. `"12%"`, `"84%"`, `16`). */
  y: number | string;
  /** Optional live status dot preceding the label. */
  dot?: boolean;
  /** Status dot hue (default `"neutral"`). */
  dotTone?: "neutral" | "accent" | "warm" | "success" | "danger";
  glassTone?: "auto" | "light" | "dark";
  interactive?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
  className?: string;
  children: React.ReactNode;
}

/**
 * Coordinate-anchored floating Liquid Glass status callout pill for `ToneSpatialStage`.
 */
export function ToneSpatialPin({
  x,
  y,
  dot = false,
  dotTone = "neutral",
  glassTone = "auto",
  interactive = false,
  onClick,
  ariaLabel,
  className = "",
  children,
}: ToneSpatialPinProps) {
  const left = typeof x === "number" ? `${x}px` : x;
  const top = typeof y === "number" ? `${y}px` : y;
  const dotColor =
    dotTone === "warm"
      ? "bg-[var(--tone-spectrum-warm)]"
      : dotTone === "accent"
        ? "bg-[var(--tone-accent)]"
        : dotTone === "success"
          ? "bg-[var(--tone-success)]"
          : dotTone === "danger"
            ? "bg-[var(--tone-danger)]"
            : "bg-[var(--tone-ink-muted)]";

  const isButton = Boolean(onClick);

  return (
    <div
      style={{ left, top }}
      className={toneCn(
        "absolute z-10 -translate-x-1/2 -translate-y-1/2",
        !isButton && "pointer-events-none",
        className,
      )}
    >
      <ToneGlass
        as={isButton ? "button" : "div"}
        type={isButton ? "button" : undefined}
        tier="lens"
        variant="elevated"
        rounded="pill"
        optical="refraction"
        tone={glassTone}
        interactive={interactive || isButton}
        onClick={onClick}
        aria-label={ariaLabel}
        className={toneCn(
          "tone-tabular inline-flex items-center gap-1.5 px-2.5 py-1 text-[length:var(--tone-text-xs)] leading-none font-medium whitespace-nowrap text-[var(--tone-ink)] shadow-[var(--tone-shadow-soft)]",
          isButton && "tone-focus tone-pressable cursor-pointer",
        )}
      >
        {dot && (
          <span
            aria-hidden="true"
            className={toneCn("h-1.5 w-1.5 shrink-0 rounded-full", dotColor)}
          />
        )}
        <span>{children}</span>
      </ToneGlass>
    </div>
  );
}

export type {
  ToneLiquidBendMode,
  ToneLiquidEngine,
  ToneLiquidEngineStats,
  ToneLiquidLensFrame,
  ToneLiquidOptics,
  ToneLiquidRgb,
  ToneLiquidSpring,
  ToneLiquidView,
};
export {
  getToneLiquidEngine,
  isToneLiquidOpticsRestricted,
  isToneLiquidReducedMotion,
  isToneLiquidWindowHidden,
  stepToneSpring,
  TONE_LIQUID_DESIGN_HEIGHT,
  TONE_LIQUID_SPRINGS,
  toneLiquidClamp,
  toneLiquidLerp,
  toneLiquidSurfaceColorOf,
};

/* ==========================================================================
 * Tone UI Core · Unified WebGL2 Radical Liquid Glass Primitives & Controls
 *   - Unified singleton WebGL2 engine (zero context exhaustion, Idle 0-rAF)
 *   - Seamless CSS fallback until first GPU frame (`data-tone-glass-ready`)
 *   - Tier-aware ToneGlassTierContext: interactive lenses work inside glass cards & overlays
 *   - Respects explicit `data-tone-surface="solid"` and OS accessibility media queries
 * ========================================================================== */

export type ToneLiquidMaterial = "clear" | "tinted";
export type ToneLiquidDropletMode = "none" | "apart" | "merged";
export type ToneLiquidPreset = "clear" | "tinted" | "card" | "dialog" | "pill";

export interface ToneLiquidPresetSpec {
  material: ToneLiquidMaterial;
  tint: number;
  blur: number;
  swell: boolean;
  pull: boolean;
  cursorLight: boolean;
  optics: ToneLiquidOptics;
}

/**
 * Calibrated physical WebGL2 Liquid Glass presets:
 * - `"clear"`: 0-blur crystal bevel for buttons, inputs, triggers (bends straight lines & grid cleanly)
 * - `"tinted"`: glossy solid-fill crystal pill with press GLOW, PULL, SWELL & cursorLight
 * - `"card"`: 3px low-frost radial rim warp (`bendCurve: 12`, borderless light / fine specular dark)
 * - `"dialog"`: 10.25px radial frosted overlay with `frostMix: 0.89` (11% sharp bent backdrop bleeds through)
 * - `"pill"`: floating bar/dock/segmented chrome with subtle frost & optical edge refraction
 */
export const TONE_LIQUID_PRESETS: Record<ToneLiquidPreset, ToneLiquidPresetSpec> = {
  clear: {
    material: "clear",
    tint: 0,
    blur: 0,
    swell: true,
    pull: true,
    cursorLight: true,
    optics: {
      bendMode: "edge",
      refraction: 1.05,
      dispersion: 0.12,
      clearBlur: 0.35,
      clearBlurEdge: 2.2,
      saturation: 1.4,
      mirror: 1,
      rimShine: 0,
      borderAlpha: 0,
      borderWidth: 0.6,
      cursorLight: true,
      dark: {
        tint: 0.08,
        tintColor: "#121315",
        borderColor: "#ffffff",
        borderAlpha: 0.28,
      },
    },
  },
  tinted: {
    material: "tinted",
    tint: 1,
    blur: 0,
    swell: true,
    pull: true,
    cursorLight: true,
    optics: {
      dispersion: 0.12,
      rimShine: 0,
      cursorLight: true,
    },
  },
  card: {
    material: "clear",
    tint: 0.85,
    blur: 3,
    swell: false,
    pull: false,
    cursorLight: false,
    optics: {
      bendMode: "radial",
      bendDepth: 0.7,
      bendCurve: 12,
      refraction: 1,
      dispersion: 0,
      saturation: 1.5,
      light: 0,
      rimShine: 0,
      mirror: 0,
      shadow: 0,
      borderAlpha: 0,
      borderWidth: 1,
      outlineWidth: 1,
      cursorLight: false,
      dark: {
        tint: 0.62,
        tintColor: "#282828",
        borderColor: "#ffffff",
        borderAlpha: 0.45,
        outlineColor: "#000000",
        outlineAlpha: 0.17,
      },
    },
  },
  dialog: {
    material: "clear",
    tint: 0.6,
    blur: 10.25,
    swell: false,
    pull: false,
    cursorLight: false,
    optics: {
      bendMode: "radial",
      bendDepth: 0.7,
      bendCurve: 12,
      refraction: 1,
      dispersion: 0,
      frostMix: 0.89,
      frostEdge: 1.15,
      saturation: 1.5,
      light: 0,
      rimShine: 0,
      mirror: 0,
      shadow: 0,
      borderColor: "#000000",
      borderAlpha: 0.08,
      borderWidth: 0.3,
      cursorLight: false,
      dark: {
        tint: 0.6,
        tintColor: "#000000",
        borderColor: "#ffffff",
        borderAlpha: 0.79,
      },
    },
  },
  pill: {
    material: "clear",
    tint: 0.52,
    blur: 6,
    swell: false,
    pull: false,
    cursorLight: true,
    optics: {
      bendMode: "edge",
      refraction: 1,
      dispersion: 0.12,
      frostMix: 0.85,
      saturation: 1.45,
      light: 0.85,
      rimShine: 0,
      mirror: 0.85,
      shadow: 0.85,
      borderColor: "#000000",
      borderAlpha: 0.06,
      borderWidth: 0.5,
      cursorLight: true,
      dark: {
        tint: 0.48,
        tintColor: "#141518",
        borderColor: "#ffffff",
        borderAlpha: 0.3,
      },
    },
  },
};

function mergeToneLiquidOptics(
  base?: ToneLiquidOptics,
  override?: ToneLiquidOptics,
): ToneLiquidOptics | undefined {
  if (!base) return override;
  if (!override) return base;
  return {
    ...base,
    ...override,
    dark: base.dark || override.dark ? { ...base.dark, ...override.dark } : undefined,
  };
}

export interface ToneLiquidLayerProps {
  /** Calibrated physical WebGL2 preset (`"clear" | "tinted" | "card" | "dialog" | "pill"`). */
  preset?: ToneLiquidPreset;
  /** `clear`: refracts backdrop behind host; `tinted`: shades host's CSS fill color. */
  material?: ToneLiquidMaterial;
  /** Gooey droplet separation mode for direct `[data-tone-glass-drop]` child. */
  droplet?: ToneLiquidDropletMode;
  /** Tint cover opacity over backdrop (0..1). */
  tint?: number;
  /** Frosted Gaussian blur sigma in CSS px (default 0: sharp optical lens). */
  blur?: number;
  /** Optional continuous Tone frost value (0..100) calibrated with ToneGlass clarity stops. */
  frost?: number;
  /** CSS selector for bounded backdrop root (defaults to closest stage or body). */
  backdrop?: string;
  /** Optional React ref for bounded backdrop container (recommended for large app pages). */
  backdropRef?: React.RefObject<HTMLElement | null>;
  /** Repaint backdrop every frame when animated content moves behind glass. */
  live?: boolean;
  /** Extra buffer room (px) in backdrop snapshot while glass translates/resizes. */
  slack?: number | { x?: number; y?: number };
  /** CSS selector for elements excluded from backdrop sampling. */
  except?: string;
  /** Disable WebGL2 rendering and keep crisp CSS fallback. */
  disabled?: boolean;
  /** Expressive hover/press liquid drop swell (true for buttons, false for static cards/dialogs). */
  swell?: boolean;
  /** Rubber-band drag pull on held buttons (default true when swell=true). */
  pull?: boolean;
  /** Gentle 40% rim light lean toward pointer while moving (strict Idle 0-rAF when pointer stops). */
  cursorLight?: boolean;
  /** Explicit opt-in for adjacent button SDF bridge fusion (COHESION; default false). */
  cohesion?: boolean;
  /** Increment/change to trigger a brief celebratory swell & press-glow pulse. */
  pulse?: unknown;
  /** Override surface polarity (`auto` detects backdrop luminance). */
  tone?: "auto" | "light" | "dark";
  /** Allow WebGL2 rendering even when nested inside a floating glass overlay (interactive lenses always allowed). */
  allowNested?: boolean;
  /** Fine-grained optical tuning (bendMode, MIRROR, dispersion, shadow, borders). */
  optics?: ToneLiquidOptics;
}

const LIQUID_PRESS_SCALE = 1.075;
const LIQUID_HOVER_SCALE = 1.035;
const LIQUID_HOVER_GROW = 0.075;
const LIQUID_MAX_GROW_PX = 6;
const LIQUID_DROPLET_GAP = 0.24;
const LIQUID_GROW_STEP = 24;
const LIQUID_PULSE_HOLD = 0.16;

/**
 * Headless WebGL2 Liquid Glass layer. Mount as the FIRST child inside any positioned
 * `data-tone-glass-host` element. Keeps pure CSS appearance during SSR/initial paint and
 * hands over seamlessly on the first rendered WebGL2 frame (`data-tone-glass-ready="true"`).
 */
export function ToneLiquidLayer({
  preset,
  material,
  droplet = "none",
  tint,
  blur,
  frost,
  backdrop,
  backdropRef,
  live = false,
  slack = 0,
  except,
  disabled = false,
  swell,
  pull,
  cursorLight,
  cohesion = false,
  pulse,
  tone = "auto",
  allowNested = false,
  optics,
}: ToneLiquidLayerProps) {
  const glassCtx = useToneGlassContext();
  const presetSpec = preset ? TONE_LIQUID_PRESETS[preset] : null;
  const resolvedMaterial: ToneLiquidMaterial = material ?? presetSpec?.material ?? "clear";
  const resolvedSwell = swell ?? presetSpec?.swell ?? true;
  const resolvedPull = pull ?? presetSpec?.pull ?? resolvedSwell;
  const resolvedCursorLight =
    cursorLight ?? optics?.cursorLight ?? presetSpec?.cursorLight ?? resolvedSwell;
  const mergedOptics = React.useMemo(
    () => mergeToneLiquidOptics(presetSpec?.optics, optics),
    [presetSpec, optics],
  );

  // Interactive lenses, explicit presets ("dialog"/"card"/"clear"/"tinted"/"pill") and container glass
  // NEVER get suppressed; only unlabeled static sub-surfaces inside floating overlays yield.
  const blockedByFloatingNest =
    glassCtx.isInsideFloating && !resolvedSwell && !allowNested && !preset;
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const dropletRef = React.useRef(droplet);
  dropletRef.current = droplet;

  const frostSpec = React.useMemo(
    () => (frost !== undefined ? resolveToneGlassOptics(frost) : null),
    [frost],
  );
  const resolvedTint =
    tint ??
    (frostSpec
      ? Math.min(0.86, Math.max(0.12, frostSpec.tintPercent / 100))
      : presetSpec !== null
        ? presetSpec.tint
        : 0.48);
  const resolvedBlur =
    blur ?? (frostSpec ? Math.max(0, frostSpec.svgBlur * 0.85) : (presetSpec?.blur ?? 0));
  const resolvedSat = mergedOptics?.saturation ?? (frostSpec ? frostSpec.saturate : 1.45);

  const roomX = Math.max(0, typeof slack === "number" ? slack : (slack.x ?? 0));
  const roomY = Math.max(0, typeof slack === "number" ? slack : (slack.y ?? 0));

  const tuneRef = React.useRef({
    preset,
    tint: resolvedTint,
    blur: resolvedBlur,
    sat: resolvedSat,
    tone,
    cursorLight: resolvedCursorLight,
    optics: mergedOptics,
    backdropRef,
  });
  tuneRef.current = {
    preset,
    tint: resolvedTint,
    blur: resolvedBlur,
    sat: resolvedSat,
    tone,
    cursorLight: resolvedCursorLight,
    optics: mergedOptics,
    backdropRef,
  };

  const pokeRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => {
    pokeRef.current?.();
  }, [
    droplet,
    preset,
    resolvedTint,
    resolvedBlur,
    resolvedSat,
    tone,
    resolvedCursorLight,
    mergedOptics,
  ]);

  const pulseRef = React.useRef<(() => void) | null>(null);
  const lastPulseRef = React.useRef(pulse);
  React.useEffect(() => {
    if (Object.is(lastPulseRef.current, pulse)) return;
    lastPulseRef.current = pulse;
    pulseRef.current?.();
  }, [pulse]);

  React.useEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.parentElement;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !host || !ctx) return;

    const isBlocked = () =>
      disabled ||
      blockedByFloatingNest ||
      isToneLiquidOpticsRestricted() ||
      Boolean(host.closest('[data-tone-surface="solid"], [data-tone-surface="crisp"]'));

    if (isBlocked()) {
      delete host.dataset.toneGlassReady;
      return;
    }

    const engine = getToneLiquidEngine();
    if (!engine) return;

    const clear = resolvedMaterial === "clear";
    let w = 0;
    let h = 0;
    let hasDroplet = false;
    let corner: number | null = null;
    let corners: [number, number, number, number] | null = null;
    let surface: ToneLiquidRgb = [1, 1, 1];
    let color: [ToneLiquidRgb, ToneLiquidRgb] = [
      [1, 1, 1],
      [1, 1, 1],
    ];
    let border: [ToneLiquidRgb, ToneLiquidRgb] | null = null;
    let borderAlpha = 1;
    let outline: { color: ToneLiquidRgb; alpha: number } | null = null;
    let darkGlass = false;
    let prevSurfLum = -1;
    let colorT = 1;
    let sampled = false;
    let pressed = false;
    let hovered = false;
    let ready = false;
    let settleTimer = 0;
    let pulseClock = 0;
    let closing = 0;
    let unstretched = "";
    let unstretchedAt = "";

    const pressSpring: ToneLiquidSpring = { x: 0, v: 0 };
    const growX: ToneLiquidSpring = { x: 0, v: 0 };
    const growY: ToneLiquidSpring = { x: 0, v: 0 };
    const scaleSpring: ToneLiquidSpring = { x: 1, v: 0 };
    const dropSpring: ToneLiquidSpring = { x: dropletRef.current === "apart" ? 1 : 0, v: 0 };

    const page = {
      canvas: document.createElement("canvas"),
      ctx: null as CanvasRenderingContext2D | null,
      key: "",
      at: 0,
      stale: true,
      fill: "",
      size: "",
      lx: 0,
      ly: 0,
      sx: 0,
      sy: 0,
      pinned: [] as Element[],
      painted: [] as Element[],
      pins: [] as { left: number; top: number; right: number; bottom: number }[],
      rigid: false,
      ex: 0,
      ey: 0,
      a: 1,
      d: 1,
      e: 0,
      f: 0,
      box: { left: 0, top: 0, right: 0, bottom: 0 },
      read: "",
      scrolled: false,
      near: undefined as Element[] | undefined,
    };

    const maxScale = () => 1 + (2 * LIQUID_MAX_GROW_PX) / Math.max(w, 1);

    const view: ToneLiquidView = {
      canvas,
      ctx,
      dirty: true,
      visible: false,
      button: resolvedSwell,
      pull: resolvedPull && resolvedSwell,
      cohesion: cohesion && resolvedSwell,
      grow: 1,
      step: (dt, still) => {
        if (still) {
          pressSpring.x = growX.x = growY.x = pressSpring.v = growX.v = growY.v = 0;
          dropSpring.x = hasDroplet && dropletRef.current === "apart" ? 1 : 0;
          dropSpring.v = 0;
          closing = dropSpring.x ? 0 : 1;
          pulseClock = 0;
          scaleSpring.x = 1;
          view.grow = 1;
          if (colorT !== 1) view.dirty = true;
          colorT = 1;
          return false;
        }
        const pulsing = pulseClock > 0;
        pulseClock = Math.max(0, pulseClock - dt);
        const hov = hovered || pulsing ? 1 : 0;
        const down = pressed || (resolvedSwell && view.held === true) || pulsing;
        const target = down
          ? Math.min(LIQUID_PRESS_SCALE, maxScale())
          : hov
            ? Math.min(LIQUID_HOVER_SCALE, maxScale())
            : 1;
        const a = stepToneSpring(pressSpring, down ? 1 : 0, TONE_LIQUID_SPRINGS.press, dt);
        const b = stepToneSpring(growX, hov, TONE_LIQUID_SPRINGS.hoverX, dt);
        const c = stepToneSpring(growY, hov, TONE_LIQUID_SPRINGS.hoverY, dt);
        const d = stepToneSpring(scaleSpring, target, TONE_LIQUID_SPRINGS.press, dt);
        const apart = dropletRef.current === "apart" && view.visible && !pressed;
        const e = hasDroplet
          ? stepToneSpring(
              dropSpring,
              apart ? 1 : 0,
              apart ? TONE_LIQUID_SPRINGS.dropletOut : TONE_LIQUID_SPRINGS.dropletIn,
              dt,
            )
          : false;
        closing = toneLiquidClamp(closing + (apart ? -1 : 1) * dt * 12);
        view.grow = scaleSpring.x;
        const fading = 1 - colorT > 0.004;
        colorT = fading ? colorT + (1 - colorT) * Math.min(1, dt * 14) : 1;
        return a || b || c || d || e || pulsing || fading || (clear && live && view.visible);
      },
      lens: (refresh) => {
        if (isBlocked()) {
          if (ready) {
            ready = false;
            delete host.dataset.toneGlassReady;
          }
          return null;
        }
        if (refresh) {
          page.stale = true;
          w = host.offsetWidth;
          h = host.offsetHeight;
          const style = window.getComputedStyle(host);
          const pxOf = (val: string) =>
            val.endsWith("%") ? (Math.min(w, h) * parseFloat(val)) / 100 : parseFloat(val) || 0;
          const px = pxOf(style.borderTopLeftRadius);
          corner = px >= Math.min(w, h) / 2 - 0.5 ? null : px;
          const four: [number, number, number, number] = [
            px,
            pxOf(style.borderTopRightRadius),
            pxOf(style.borderBottomRightRadius),
            pxOf(style.borderBottomLeftRadius),
          ];
          corners = corner !== null && four.some((r) => Math.abs(r - px) > 0.01) ? four : null;

          const hadDrop = hasDroplet;
          hasDroplet =
            dropletRef.current !== "none" &&
            [...host.children].some((el) => el.hasAttribute("data-tone-glass-drop"));
          if (hasDroplet !== hadDrop) engine.wake();

          const s = engine.resolveColor(toneLiquidSurfaceColorOf(host.parentElement));
          surface = [s[0], s[1], s[2]];
          const surfLum = 0.2126 * surface[0] + 0.7152 * surface[1] + 0.0722 * surface[2];
          const polarityFlipped = prevSurfLum >= 0 && Math.abs(surfLum - prevSurfLum) > 0.25;
          prevSurfLum = surfLum;
          const { optics: o, tone: toneMode } = tuneRef.current;

          if (clear) {
            const preferDark =
              toneMode === "dark" ? true : toneMode === "light" ? false : surfLum <= 0.45;
            const custom =
              o?.tintColor || (preferDark ? (o?.dark?.tintColor ?? "#141518") : "#ffffff");
            const resolved = engine.resolveColor(custom);
            const tc: ToneLiquidRgb = [resolved[0], resolved[1], resolved[2]];
            darkGlass = preferDark;
            host.dataset.toneGlassTone = preferDark ? "dark" : "light";
            color = [tc, tc];

            const line = preferDark ? { ...o, ...o?.dark } : o;
            const defaultBorderCol = preferDark ? "#ffffff" : "#000000";
            const defaultBorderAlpha = preferDark ? 0.28 : 0;
            const bAlpha = line?.borderAlpha ?? defaultBorderAlpha;
            const bc =
              bAlpha > 0 ? engine.resolveColor(line?.borderColor ?? defaultBorderCol) : null;
            border = bc
              ? [
                  [bc[0], bc[1], bc[2]],
                  [bc[0], bc[1], bc[2]],
                ]
              : null;
            borderAlpha = bc ? toneLiquidClamp(bAlpha * bc[3]) : 0;

            const oAlpha = line?.outlineAlpha ?? 0;
            const oc = oAlpha > 0 ? engine.resolveColor(line?.outlineColor ?? "#000000") : null;
            outline = oc
              ? { color: [oc[0], oc[1], oc[2]], alpha: toneLiquidClamp(oAlpha * oc[3]) }
              : null;

            colorT = 1;
            sampled = true;
          } else {
            const hadReady = host.dataset.toneGlassReady === "true";
            const prevTransition = host.style.transition;
            host.style.transition = "none";
            if (hadReady) delete host.dataset.toneGlassReady;
            const st = window.getComputedStyle(host);
            const fill = engine.resolveColor(st.backgroundColor);
            const bw = st.borderTopStyle === "solid" ? parseFloat(st.borderTopWidth) || 0 : 0;
            const bc = engine.resolveColor(st.borderTopColor);
            if (hadReady) {
              host.dataset.toneGlassReady = "true";
              void window.getComputedStyle(host).backgroundColor;
            }
            host.style.transition = prevTransition;
            const next = toneLiquidMixRgb(surface, [fill[0], fill[1], fill[2]], fill[3]);
            const nextBorder: ToneLiquidRgb | null =
              bw > 0 && bc[3] > 0.02 ? toneLiquidMixRgb(next, [bc[0], bc[1], bc[2]], bc[3]) : null;
            if (polarityFlipped || !sampled) {
              color = [next, next];
              border = nextBorder ? [nextBorder, nextBorder] : null;
              colorT = 1;
              sampled = true;
            } else {
              const now = toneLiquidMixRgb(color[0], color[1], colorT);
              const nowBorder = border
                ? toneLiquidMixRgb(border[0], border[1], colorT)
                : (nextBorder ?? next);
              const changed =
                now.some((val, idx) => Math.abs(val - (next[idx] ?? 0)) > 0.004) ||
                Boolean(border) !== Boolean(nextBorder);
              color = [now, next];
              border = nextBorder ? [nowBorder, nextBorder] : null;
              colorT = changed ? 0 : 1;
              if (changed) engine.wake();
            }
            borderAlpha = 1;
            outline = null;
          }
        }
        if (w < 2 || h < 2) return null;

        const p = toneLiquidClamp(pressSpring.x, -0.06, 1.08);
        const s = Math.max(0.5, scaleSpring.x);
        const k = toneLiquidLerp(1, Math.min(LIQUID_PRESS_SCALE, maxScale()), p) / s;
        const grow = (h * LIQUID_HOVER_GROW) / s;
        const t = hasDroplet ? toneLiquidClamp(dropSpring.x, 0, 1.04) : 0;
        const pullDrop = h * (1 + LIQUID_DROPLET_GAP) * t;
        const hy = (h / 2) * k + grow * growY.x;
        const dropX =
          (w / 2 - h / 2) * k +
          grow * toneLiquidLerp(growX.x - growY.x, growX.x * 0.5, toneLiquidSmooth(0, 0.15, t));
        const reach = Math.max((w / 2) * k + grow * growX.x, t > 0.001 ? dropX + hy : 0);

        // Undo host pull stretch on the canvas so pill geometry stays circular & refraction unwarped
        const px = view.pulled?.sx ?? 1;
        const py = view.pulled?.sy ?? 1;
        const most =
          px === 1 && py === 1
            ? 0
            : Math.max(w, h) <= TONE_LIQUID_PULL.smallUntil
              ? TONE_LIQUID_PULL.smallStretchMax
              : TONE_LIQUID_PULL.stretchMax;
        const meltPad = cohesion && resolvedSwell ? Math.ceil(toneCohesionSoftness(h) / 4) + 3 : 0;

        const {
          preset: activePreset,
          tint: tintVal,
          blur: blurVal,
          sat,
          cursorLight: useCursorLight,
          optics: o,
          backdropRef: bRef,
        } = tuneRef.current;
        const cast = (o?.shadow ?? 1) > 0;
        host.dataset.toneGlassShadow = cast ? "canvas" : "css";
        if (activePreset) host.dataset.toneGlassPreset = activePreset;
        else delete host.dataset.toneGlassPreset;
        const softly = (resolvedSwell ? 34 : 20) * Math.max(0.05, o?.shadowSoftness ?? 1) * 1.5;
        const below =
          ((resolvedSwell ? 22 : 11) * Math.max(0, o?.shadowOffset ?? 1) * 1.6 + softly) /
          TONE_LIQUID_DESIGN_HEIGHT;
        const bevelWidth =
          o?.bendMode !== "bezel"
            ? 0
            : o.bendDepth === undefined
              ? Math.min(0.3 * Math.min(w, h), 36)
              : (toneLiquidClamp(o.bendDepth) * Math.min(w, h)) / 2;
        const bezel =
          bevelWidth > 0
            ? {
                depth: bevelWidth,
                bend: (o?.refraction ?? 2) * 0.5 * bevelWidth,
                zoom: o?.zoom,
                split: 0.2 * Math.max(0, o?.dispersion ?? 0.35),
                shine: o?.rimShine ?? 0.65,
              }
            : undefined;

        const padX = Math.max(8, Math.ceil(reach * (1 + most) - w / 2 + 2), meltPad);
        const above = Math.max(10, Math.ceil(hy * (1 + most) - h / 2 + 2), meltPad);
        const padBottom = !cast ? above : Math.round(h * Math.max(0.8, below + 0.08) + 4);
        const padTop =
          above +
          (roomX > 0 || roomY > 0
            ? (LIQUID_GROW_STEP - ((Math.ceil(h) + above + padBottom) % LIQUID_GROW_STEP)) %
              LIQUID_GROW_STEP
            : 0);

        const originStr = `${padX + w / 2}px ${padTop + h / 2}px`;
        const undoStr = px === 1 && py === 1 ? "" : `${(1 / px).toFixed(6)} ${(1 / py).toFixed(6)}`;
        if (undoStr !== unstretched || (undoStr && originStr !== unstretchedAt)) {
          canvas.style.transformOrigin = unstretchedAt = originStr;
          canvas.style.scale = unstretched = undoStr;
        }

        const rect = host.getBoundingClientRect();
        const pc = toneLiquidClamp(pressSpring.x);
        const unit = h / TONE_LIQUID_DESIGN_HEIGHT;
        const bevel = toneLiquidLerp(TONE_LIQUID_DESIGN_HEIGHT * 0.42, 62, pc);
        const radius = corner === null ? 999 : corner * (hy / (h / 2));
        const each = corners
          ? (corners.map((r) => r * (hy / (h / 2))) as [number, number, number, number])
          : undefined;
        const strength = Math.max(toneLiquidClamp(o?.light ?? 1, 0, 3), 1e-4);
        const bridge =
          h * 0.34 * py * toneLiquidSmooth(0, 0.15, t) * (1 - toneLiquidSmooth(0.8, 1, t));
        const dip = Math.hypot(hy * py, (pullDrop * k * px) / 2) - hy * py;

        const resolveRoot = () => {
          if (bRef?.current) return bRef.current;
          if (backdrop) {
            const matched = host.closest(backdrop);
            if (matched) return matched;
          }
          if (activePreset === "dialog" || window.getComputedStyle(host).position === "fixed") {
            return document.body;
          }
          return (
            host.closest("[data-tone-liquid-stage]") ?? host.closest(".tone-stage") ?? document.body
          );
        };

        return {
          left: -padX - host.clientLeft,
          top: -padTop - host.clientTop,
          width: w + 2 * padX,
          height: h + padTop + padBottom,
          unit,
          cx: padX + w / 2,
          cy: padTop + h / 2,
          hx: ((w / 2 - pullDrop / 2) * k + grow * growX.x) * px,
          hy: hy * py,
          radius,
          corners: each,
          bodyX: (-pullDrop / 2) * k * px,
          droplet:
            t > 0.001
              ? {
                  x: dropX * px,
                  r: hy * py,
                  k: toneLiquidLerp(bridge, Math.min(bridge, 4 * dip), closing),
                }
              : undefined,
          bevel:
            (corner === null ? bevel : Math.min(bevel, (radius / unit) * 1.2)) *
            Math.max(0.05, o?.bevel ?? 1),
          band:
            corner === null || hasDroplet
              ? undefined
              : bevel * 0.35 * Math.max(0.05, o?.bendDepth ?? 1),
          shadow: (0.12 * toneLiquidLerp(0.55, 1, pc) * Math.max(0, o?.shadow ?? 1)) / strength,
          shadowSoftness: 34 * toneLiquidLerp(0.6, 1, pc) * Math.max(0.05, o?.shadowSoftness ?? 1),
          shadowOffset: 22 * toneLiquidLerp(0.5, 1, pc) * Math.max(0, o?.shadowOffset ?? 1),
          shadowFlush: o?.shadowFlush,
          strength,
          tune: {
            rim: o?.rim,
            rimWidth: o?.rimWidth,
            fresnel: o?.fresnel,
            inner: o?.inner,
            reflection: o?.reflection,
            caustic: o?.caustic,
            mirror: o?.mirror ?? 1,
            bendCurve: o?.bendCurve,
            bendDepth: o?.bendDepth,
            saturation: sat,
            frostEdge: o?.frostEdge,
          },
          color: toneLiquidMixRgb(color[0], color[1], colorT),
          border: border ? toneLiquidMixRgb(border[0], border[1], colorT) : undefined,
          borderAlpha: clear ? borderAlpha : 1,
          borderWidth: clear ? (o?.borderWidth ?? 1) : 1,
          outline:
            clear && outline ? { ...outline, width: Math.max(0, o?.outlineWidth ?? 1) } : undefined,
          surface,
          edgeClear: 0.2,
          rimShine: o?.rimShine ?? 0,
          cursorLight: useCursorLight,
          pointerLight: true,
          reflection: !clear
            ? undefined
            : {
                height: h,
                live,
                paint: (around, aroundReach) => {
                  const r = host.getBoundingClientRect();
                  const box = {
                    left: r.left + (r.width - w) / 2 - padX,
                    top: r.top + (r.height - h) / 2 - padTop,
                    width: w + 2 * padX,
                    height: h + padTop + padBottom,
                  };
                  drawToneAroundSnapshot(around, resolveRoot(), box, aroundReach, {
                    skip: (el) =>
                      el === host ||
                      el.hasAttribute("data-tone-glass-skip") ||
                      (Boolean(except) && el.matches(except!)),
                    onStale: markDirty,
                  });
                },
              },
          refraction: clear
            ? {
                paint: (back) => {
                  back.translate(padX, padTop);
                  const fill = toneLiquidRgbCss(surface);
                  const recoloured = fill !== page.fill;
                  page.fill = fill;
                  back.fillStyle = fill;
                  back.fillRect(-padX, -padTop, w + 2 * padX, h + padTop + padBottom);
                  const root = resolveRoot();
                  const r = host.getBoundingClientRect();
                  const lx = r.left + (r.width - w) / 2;
                  const ly = r.top + (r.height - h) / 2;
                  const target = back.canvas;
                  const key = `${target.width}:${target.height}:${Math.round(lx * 2)}:${Math.round(
                    ly * 2,
                  )}:${Math.round(window.scrollX)}:${Math.round(window.scrollY)}`;
                  const now = performance.now();
                  if (!page.ctx) page.ctx = page.canvas.getContext("2d");
                  const region = {
                    left: lx - padX,
                    top: ly - padTop,
                    right: lx + w + padX,
                    bottom: ly + h + padBottom,
                  };
                  const dx = lx - page.lx + window.scrollX - page.sx;
                  const dy = ly - page.ly + window.scrollY - page.sy;
                  const touching = page.pinned.filter((el) => {
                    const b = el.getBoundingClientRect();
                    return (
                      b.width > 0 &&
                      b.height > 0 &&
                      b.right > region.left &&
                      b.left < region.right &&
                      b.bottom > region.top &&
                      b.top < region.bottom
                    );
                  });
                  const still =
                    window.scrollX === page.sx && window.scrollY === page.sy
                      ? touching.every((el) => page.painted.includes(el))
                      : page.rigid &&
                        !touching.length &&
                        !page.pins.some(
                          (b) =>
                            b.right > dx - padX &&
                            b.left < dx + w + padX &&
                            b.bottom > dy - padTop &&
                            b.top < dy + h + padBottom,
                        );
                  const rides =
                    !live &&
                    still &&
                    page.size === `${target.width}:${target.height}` &&
                    Math.abs(dx) < 0.05 &&
                    Math.abs(dy) < 0.05;
                  const at = back.getTransform();
                  const moved = key !== page.key;
                  const holds =
                    !live &&
                    page.ex + page.ey > 0 &&
                    still &&
                    at.a === page.a &&
                    at.d === page.d &&
                    dx - padX > page.box.left - 0.05 &&
                    dy - padTop > page.box.top - 0.05 &&
                    dx + w + padX < page.box.right + 0.05 &&
                    dy + h + padBottom < page.box.bottom + 0.05;
                  const byScroll = page.scrolled;
                  page.scrolled = false;
                  if (page.near !== view.near) {
                    page.near = view.near;
                    page.stale = true;
                  }
                  const aged = now - page.at > (live ? 16 : 120);
                  const carried = rides && byScroll;
                  const again =
                    Boolean(page.ctx) &&
                    (page.stale ||
                      recoloured ||
                      (!holds && ((moved && !rides) || (aged && !carried))));
                  window.clearTimeout(settleTimer);
                  settleTimer = 0;

                  if (page.ctx && again) {
                    page.stale = false;
                    page.key = key;
                    page.at = now;
                    page.size = `${target.width}:${target.height}`;
                    page.lx = lx;
                    page.ly = ly;
                    page.sx = window.scrollX;
                    page.sy = window.scrollY;
                    const rx = live ? 0 : roomX;
                    const ry = live ? 0 : roomY;
                    const ex = Math.round(rx * at.a);
                    const ey = Math.round(ry * at.d);
                    page.ex = ex;
                    page.ey = ey;
                    page.a = at.a;
                    page.d = at.d;
                    page.e = at.e;
                    page.f = at.f;
                    page.box = {
                      left: -padX - rx,
                      top: -padTop - ry,
                      right: w + padX + rx,
                      bottom: h + padBottom + ry,
                    };
                    const reachBox = {
                      left: region.left - rx,
                      top: region.top - ry,
                      right: region.right + rx,
                      bottom: region.bottom + ry,
                    };
                    if (
                      page.canvas.width !== target.width + 2 * ex ||
                      page.canvas.height !== target.height + 2 * ey
                    ) {
                      page.canvas.width = target.width + 2 * ex;
                      page.canvas.height = target.height + 2 * ey;
                    }
                    const pc2 = page.ctx;
                    pc2.setTransform(1, 0, 0, 1, 0, 0);
                    pc2.clearRect(0, 0, page.canvas.width, page.canvas.height);
                    pc2.setTransform(at.a, at.b, at.c, at.d, at.e + ex, at.f + ey);
                    const found = {
                      pinned: [] as Element[],
                      touched: false,
                      loose: false,
                      truncated: false,
                    };
                    drawToneDomSnapshot(pc2, root, {
                      origin: { left: lx, top: ly },
                      region: reachBox,
                      pinnedIn: region,
                      skip: (el) =>
                        el === host ||
                        el.hasAttribute("data-tone-glass-skip") ||
                        Boolean(view.near?.includes(el)) ||
                        (Boolean(except) && el.matches(except!)),
                      onStale: () => {
                        page.stale = true;
                        view.dirty = true;
                        engine.wake();
                      },
                      found,
                    });
                    page.pinned = found.pinned;
                    page.rigid = !found.loose;
                    page.painted = [];
                    page.pins = [];
                    for (const el of found.touched ? found.pinned : []) {
                      const b = el.getBoundingClientRect();
                      if (
                        !(
                          b.width > 0 &&
                          b.height > 0 &&
                          b.right > region.left &&
                          b.left < region.right &&
                          b.bottom > region.top &&
                          b.top < region.bottom
                        )
                      ) {
                        continue;
                      }
                      page.painted.push(el);
                      page.pins.push({
                        left: b.left - lx,
                        top: b.top - ly,
                        right: b.right - lx,
                        bottom: b.bottom - ly,
                      });
                    }
                  }

                  back.save();
                  back.setTransform(1, 0, 0, 1, 0, 0);
                  const kept = holds && !again;
                  const ox = kept ? -Math.round(page.ex + page.a * dx + page.e - at.e) : -page.ex;
                  const oy = kept ? -Math.round(page.ey + page.d * dy + page.f - at.f) : -page.ey;
                  back.drawImage(page.canvas, ox, oy);
                  back.restore();

                  if (
                    kept ? !rides || (!byScroll && now - page.at > 120) : carried && aged && !again
                  ) {
                    scheduleToneLiquidSettle(
                      (timer) => {
                        settleTimer = timer;
                      },
                      () => {
                        page.stale = true;
                        view.repaint = true;
                        engine.wake();
                      },
                    );
                  }
                  const readKey = `${target.width}:${target.height}:${ox}:${oy}`;
                  const shifted = readKey !== page.read;
                  page.read = readKey;
                  if (kept && shifted) markToneLiquidMoved(now);
                  return again || recoloured || shifted;
                },
                refract: toneLiquidLerp(44, 37, pc) * Math.max(0, o?.refraction ?? 1),
                magnify: Math.max(0, o?.magnify ?? 0),
                // Clean physical crystal edge dispersion (0.12 default; 0 on radial cards/dialogs).
                dispersion: Math.max(0, o?.dispersion ?? 0.12),
                blurCenter: Math.max(0, o?.clearBlur ?? 0.35),
                blurEdge: Math.max(0, o?.clearBlurEdge ?? 2.2),
                frost: toneLiquidClamp(darkGlass ? (o?.dark?.tint ?? tintVal) : tintVal),
                blur: blurVal,
                blurMix: o?.frostMix,
                radial:
                  o?.bendMode === "radial" ? 0.065 * Math.max(0, o?.refraction ?? 1) : undefined,
                bezel,
              }
            : undefined,
          screenX: rect.left + rect.width / 2,
          screenY: rect.top + rect.height / 2,
          scale: rect.width / Math.max(w * px, 1e-3),
        };
      },
      drawn: () => {
        if (ready) return;
        ready = true;
        host.dataset.toneGlassReady = "true";
      },
      lost: () => {
        ready = false;
        delete host.dataset.toneGlassReady;
        view.grow = 1;
      },
    };

    const isDisabled = () => host.matches(':disabled, [aria-disabled="true"], [data-disabled]');
    const markDirty = () => {
      view.dirty = true;
      if (!isToneLiquidWindowHidden()) engine.wake();
    };
    pokeRef.current = markDirty;
    pulseRef.current = () => {
      if (!resolvedSwell || isDisabled()) return;
      pulseClock = LIQUID_PULSE_HOLD;
      engine.light(view);
      markDirty();
    };

    const onDown = () => {
      if (!resolvedSwell || isDisabled()) return;
      pressed = true;
      engine.wake();
    };
    const onUp = () => {
      pressed = false;
      engine.wake();
    };
    const onEnter = (e: PointerEvent) => {
      if (!resolvedSwell || e.pointerType !== "mouse" || isDisabled()) return;
      hovered = true;
      markDirty();
    };
    const onLeave = () => {
      pressed = false;
      hovered = false;
      markDirty();
    };

    host.addEventListener("pointerdown", onDown);
    host.addEventListener("pointerup", onUp);
    host.addEventListener("pointercancel", onUp);
    host.addEventListener("pointerenter", onEnter);
    host.addEventListener("pointerleave", onLeave);

    const io = new IntersectionObserver(([entry]) => {
      view.visible = Boolean(entry?.isIntersecting);
      markDirty();
    });
    io.observe(host);

    const ro = new ResizeObserver(markDirty);
    ro.observe(host);

    const mo = new MutationObserver(markDirty);
    mo.observe(host, {
      childList: true,
      attributes: true,
      attributeFilter: [
        "class",
        "disabled",
        "aria-pressed",
        "aria-checked",
        "aria-selected",
        "aria-expanded",
        "data-state",
        "data-tone-surface",
      ],
    });

    const onScroll = (e: Event) => {
      if (isToneLiquidWindowHidden()) return;
      const box = e.target instanceof Element ? e.target : null;
      if (!box) page.scrolled = true;
      else if (box.contains(host)) page.stale = true;
      else {
        const a = box.getBoundingClientRect();
        const b = canvas.getBoundingClientRect();
        if (!(a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom)) return;
      }
      view.repaint = true;
      engine.wake();
    };
    if (clear) window.addEventListener("scroll", onScroll, { passive: true, capture: true });

    engine.add(view);
    return () => {
      engine.remove(view);
      window.clearTimeout(settleTimer);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      io.disconnect();
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener("scroll", onScroll, { capture: true });
      host.removeEventListener("pointerdown", onDown);
      host.removeEventListener("pointerup", onUp);
      host.removeEventListener("pointercancel", onUp);
      host.removeEventListener("pointerenter", onEnter);
      host.removeEventListener("pointerleave", onLeave);
      delete host.dataset.toneGlassReady;
      delete host.dataset.toneGlassTone;
      delete host.dataset.toneGlassShadow;
      delete host.dataset.toneGlassPreset;
      canvas.style.scale = "";
      pokeRef.current = null;
      pulseRef.current = null;
    };
  }, [
    preset,
    resolvedMaterial,
    backdrop,
    live,
    roomX,
    roomY,
    except,
    disabled,
    resolvedSwell,
    resolvedPull,
    cohesion,
    blockedByFloatingNest,
  ]);

  return (
    <canvas
      ref={canvasRef}
      data-tone-glass-skip=""
      aria-hidden="true"
      style={{
        position: "absolute",
        zIndex: -1,
        maxWidth: "none",
        pointerEvents: "none",
        width: 0,
        height: 0,
      }}
    />
  );
}

/* ==========================================================================
 * ToneLiquidSurface — Ready-to-Use WebGL2 Liquid Glass Container
 * ========================================================================== */

export interface ToneLiquidSurfaceProps extends React.HTMLAttributes<HTMLDivElement> {
  preset?: ToneLiquidPreset;
  tier?: ToneGlassTier;
  material?: ToneLiquidMaterial;
  frost?: number;
  tint?: number;
  blur?: number;
  tone?: "auto" | "light" | "dark";
  interactive?: boolean;
  pull?: boolean;
  cursorLight?: boolean;
  cohesion?: boolean;
  live?: boolean;
  backdrop?: string;
  backdropRef?: React.RefObject<HTMLElement | null>;
  optics?: ToneLiquidOptics;
}

const LIQUID_SURFACE_TIER_CLASS: Record<ToneGlassTier, string> = {
  substrate: "tone-glass-substrate",
  vessel: "tone-glass-vessel",
  lens: "tone-glass-lens",
  floating: "tone-glass-floating",
};

const LIQUID_SURFACE_PRESET_RADIUS: Record<ToneLiquidPreset, string> = {
  clear: "rounded-[var(--tone-radius-pill)]",
  tinted: "rounded-[var(--tone-radius-pill)]",
  card: "rounded-[28px]",
  dialog: "rounded-[38px]",
  pill: "rounded-[var(--tone-radius-pill)]",
};

/**
 * Ready-to-use WebGL2 Liquid Glass surface rendered via Tone UI's singleton engine with
 * calibrated presets (`clear`, `tinted`, `card`, `dialog`, `pill`), automatic CSS fallback,
 * tier-aware context nesting, and accessibility guards.
 */
export const ToneLiquidSurface = React.forwardRef<HTMLDivElement, ToneLiquidSurfaceProps>(
  function ToneLiquidSurface(
    {
      preset,
      tier,
      material,
      frost,
      tint,
      blur,
      tone = "auto",
      interactive,
      pull,
      cursorLight,
      cohesion = false,
      live = false,
      backdrop,
      backdropRef,
      optics,
      className = "",
      children,
      ...rest
    },
    ref,
  ) {
    const glassCtx = useToneGlassContext();
    const isNested = glassCtx.insideGlass;
    const effectiveTier: ToneGlassTier =
      tier ??
      (preset === "card"
        ? "vessel"
        : preset === "clear" || preset === "tinted"
          ? "lens"
          : "floating");
    const effectiveInteractive = interactive ?? (preset === "clear" || preset === "tinted");
    const effectiveRadius = preset
      ? LIQUID_SURFACE_PRESET_RADIUS[preset]
      : "rounded-[var(--tone-radius-pill)]";
    return (
      <div
        ref={ref}
        data-tone-glass-host=""
        data-tone-glass-tier={effectiveTier}
        data-tone-glass-preset={preset}
        data-tone-glass-nested={isNested ? "true" : undefined}
        data-tone-glass-surface={effectiveTier === "floating" ? "true" : effectiveTier}
        className={toneCn(
          LIQUID_SURFACE_TIER_CLASS[effectiveTier],
          "overflow-visible border text-[var(--tone-ink)]",
          effectiveRadius,
          effectiveInteractive && "cursor-pointer",
          className,
        )}
        {...rest}
      >
        <ToneLiquidLayer
          preset={preset}
          material={material}
          frost={frost}
          tint={tint}
          blur={blur}
          tone={tone}
          swell={effectiveInteractive}
          pull={pull ?? effectiveInteractive}
          cursorLight={cursorLight}
          cohesion={cohesion}
          live={live}
          backdrop={backdrop}
          backdropRef={backdropRef}
          allowNested={
            effectiveTier === "lens" || effectiveInteractive || glassCtx.isInsideContainer
          }
          optics={optics}
        />
        <ToneGlassTierContext.Provider value={effectiveTier}>
          <ToneGlassSurfaceContext.Provider
            value={effectiveTier === "floating" || glassCtx.isInsideFloating}
          >
            {children}
          </ToneGlassSurfaceContext.Provider>
        </ToneGlassTierContext.Provider>
      </div>
    );
  },
);

/* ==========================================================================
 * ToneLiquidLens — Travelling Convex Glass Lens for Segmented Controls & Tabs
 * ========================================================================== */

export interface ToneLiquidLensProps {
  /** Current active value (triggers lens travel whenever value changes). */
  value: string;
  /** Disable WebGL2 lens and fall back cleanly to flat CSS highlight. */
  disabled?: boolean;
}

const LENS_OPTICS_SCALE = (80 * 1.35) / TONE_LIQUID_DESIGN_HEIGHT;
const LENS_TRAVEL_W = 0.12;
const LENS_TRAVEL_H = 0.35;

function paintLensOptions(
  back: CanvasRenderingContext2D,
  front: CanvasRenderingContext2D,
  root: HTMLElement,
  selectedColor: string,
  surfaceCss: string,
) {
  const o = root.getBoundingClientRect();
  const range = document.createRange();
  const walk = (el: Element) => {
    if (el instanceof HTMLCanvasElement || el.hasAttribute("data-tone-glass-highlight")) return;
    const st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden") return;
    for (const node of el.childNodes) {
      if (node instanceof Element) {
        walk(node);
      } else if (node.nodeType === Node.TEXT_NODE) {
        const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
        if (!text) continue;
        range.selectNodeContents(node);
        const rect = range.getBoundingClientRect();
        if (rect.width < 0.5) continue;
        const font = `${st.fontStyle} ${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
        for (const [ctx, col] of [
          [back, st.color],
          [front, selectedColor],
        ] as const) {
          ctx.font = font;
          ctx.fillStyle = col;
          ctx.textBaseline = "middle";
          ctx.textAlign = "left";
          ctx.fillText(text, rect.left - o.left, rect.top - o.top + rect.height / 2 + 0.5);
        }
      }
    }
  };
  const rootStyle = window.getComputedStyle(root);
  const rad = Math.min(parseFloat(rootStyle.borderTopLeftRadius) || 0, o.width / 2, o.height / 2);
  back.beginPath();
  back.roundRect(0, 0, o.width, o.height, rad);
  back.fillStyle = surfaceCss;
  back.fill();
  if (rootStyle.backgroundColor && rootStyle.backgroundColor !== "rgba(0, 0, 0, 0)") {
    back.beginPath();
    back.roundRect(0, 0, o.width, o.height, rad);
    back.fillStyle = rootStyle.backgroundColor;
    back.fill();
  }
  walk(root);
}

/**
 * Travelling optical convex lens for `role="tablist"` / `role="radiogroup"`.
 * Swells into a clear magnifying WebGL2 crystal lens while sliding between options, refracting
 * labels underneath, then settles softly back into the resting crystal indicator pill.
 * Works seamlessly inside `.tone-glass-vessel` cards, `.tone-glass-substrate` panes, and dialogs.
 */
export function ToneLiquidLens({ value, disabled = false }: ToneLiquidLensProps) {
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const valueRef = React.useRef(value);
  valueRef.current = value;
  const notifyRef = React.useRef<(() => void) | null>(null);

  React.useEffect(() => {
    notifyRef.current?.();
  }, [value]);

  React.useEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.parentElement;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !host || !ctx || disabled || isToneLiquidOpticsRestricted()) return;
    if (host.closest('[data-tone-surface="solid"], [data-tone-surface="crisp"]')) return;
    const engine = getToneLiquidEngine();
    if (!engine) return;

    type OptionBox = { x: number; y: number; w: number; h: number; r: number };
    let hostW = 0;
    let hostH = 0;
    let padX = 16;
    let padY = 20;
    let targetBox: OptionBox | null = null;
    let surface: ToneLiquidRgb = [1, 1, 1];
    let pillColor: ToneLiquidRgb = [1, 1, 1];
    let selectedTextColor = "#09090b";
    let dragging = false;
    let activeMotion = false;
    let initialized = false;

    const sx: ToneLiquidSpring = { x: 0, v: 0 };
    const sw: ToneLiquidSpring = { x: 0, v: 0 };
    const lift: ToneLiquidSpring = { x: 0, v: 0 };

    const measureActive = (): OptionBox | null => {
      const active = host.querySelector<HTMLElement>(
        '[role="tab"][aria-selected="true"], [role="radio"][aria-checked="true"]',
      );
      if (!active) return null;
      const hr = host.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      hostW = hr.width;
      hostH = hr.height;
      const surf = engine.resolveColor(toneLiquidSurfaceColorOf(host.parentElement));
      surface = [surf[0], surf[1], surf[2]];
      const hl = active.querySelector<HTMLElement>("[data-tone-glass-highlight]");
      if (hl) {
        const hs = window.getComputedStyle(hl);
        const c = engine.resolveColor(hs.backgroundColor);
        pillColor = [c[0], c[1], c[2]];
      } else {
        const isDark = 0.2126 * surface[0] + 0.7152 * surface[1] + 0.0722 * surface[2] < 0.45;
        pillColor = isDark ? [0.165, 0.169, 0.188] : [1, 1, 1];
      }
      selectedTextColor = window.getComputedStyle(active).color;
      const rad =
        parseFloat(window.getComputedStyle(hl ?? active).borderTopLeftRadius) || ar.height / 2;
      return {
        x: ar.left - hr.left + ar.width / 2,
        y: ar.top - hr.top + ar.height / 2,
        w: ar.width,
        h: ar.height,
        r: Math.min(rad, ar.height / 2),
      };
    };

    const view: ToneLiquidView = {
      canvas,
      ctx,
      dirty: true,
      visible: true,
      step: (dt, still) => {
        if (!targetBox) return false;
        if (still) {
          sx.x = targetBox.x;
          sw.x = targetBox.w;
          sx.v = sw.v = lift.x = lift.v = 0;
          activeMotion = false;
          delete host.dataset.toneLensMoving;
          return false;
        }
        const a = stepToneSpring(
          sx,
          targetBox.x,
          dragging ? TONE_LIQUID_SPRINGS.drag : TONE_LIQUID_SPRINGS.slide,
          dt,
        );
        const b = stepToneSpring(sw, targetBox.w, TONE_LIQUID_SPRINGS.slide, dt);
        const travelling = dragging || Math.abs(sx.x - targetBox.x) > 1.5 || Math.abs(sx.v) > 25;
        const c = stepToneSpring(lift, travelling ? 1 : 0, TONE_LIQUID_SPRINGS.press, dt);
        const moving = a || b || c || lift.x > 0.01 || engine.lit(view);
        if (moving !== activeMotion) {
          activeMotion = moving;
          if (moving) host.dataset.toneLensMoving = "true";
          else delete host.dataset.toneLensMoving;
        }
        return moving;
      },
      lens: (refresh) => {
        if (refresh || !targetBox) {
          const box = measureActive();
          if (!box) return null;
          targetBox = box;
          if (!initialized) {
            initialized = true;
            sx.x = box.x;
            sw.x = box.w;
          }
        }
        if (!targetBox || (!activeMotion && lift.x <= 0.01 && !engine.lit(view))) return null;
        const t = toneLiquidClamp(lift.x);
        const h = targetBox.h;
        padX = Math.max(16, Math.round(h * 0.4));
        padY = Math.max(18, Math.round(h * 0.45));
        const unit = (h / TONE_LIQUID_DESIGN_HEIGHT) * LENS_OPTICS_SCALE;
        const hx = (sw.x / 2) * (1 + LENS_TRAVEL_W * t);
        const hy = (h / 2) * (1 + LENS_TRAVEL_H * t);
        const hr = host.getBoundingClientRect();
        return {
          left: -padX,
          top: -padY,
          width: hostW + padX * 2,
          height: hostH + padY * 2,
          unit,
          cx: padX + sx.x,
          cy: padY + targetBox.y,
          hx,
          hy,
          radius: targetBox.r * (1 + LENS_TRAVEL_H * t),
          bodyX: 0,
          bevel: toneLiquidLerp(38, 62 * LENS_OPTICS_SCALE, t),
          shadow: 0.12 * toneLiquidLerp(0.55, 1, t),
          shadowSoftness: 34 * LENS_OPTICS_SCALE,
          shadowOffset: 22 * LENS_OPTICS_SCALE,
          strength: Math.max(t, 1e-4),
          color: pillColor,
          surface,
          edgeClear: 0,
          rimShine: 0,
          cursorLight: true,
          pointerLight: true,
          refraction: {
            part: true,
            paint: (back, front) => {
              back.save();
              front.save();
              back.translate(padX, padY);
              front.translate(padX, padY);
              paintLensOptions(back, front, host, selectedTextColor, toneLiquidRgbCss(surface));
              back.restore();
              front.restore();
            },
            refract: toneLiquidLerp(6, 37, t) * LENS_OPTICS_SCALE * toneLiquidLerp(0.06, 1, t),
            magnify: 0.14 * t,
            dispersion: 0.12 * t,
            blurCenter: toneLiquidLerp(0.35, 4, 1 - t),
            blurEdge: toneLiquidLerp(2.2, 4, 1 - t),
            frost: 1 - t,
          },
          screenX: hr.left + sx.x,
          screenY: hr.top + targetBox.y,
        };
      },
      lost: () => {
        delete host.dataset.toneLensMoving;
      },
    };

    const sync = () => {
      const next = measureActive();
      if (!next) return;
      const moved = initialized && targetBox && Math.abs(next.x - targetBox.x) > 1;
      targetBox = next;
      if (!initialized) {
        initialized = true;
        sx.x = next.x;
        sw.x = next.w;
      } else if (moved) {
        activeMotion = true;
        host.dataset.toneLensMoving = "true";
        engine.light(view, { brief: true });
      }
      view.dirty = true;
      engine.wake();
    };

    notifyRef.current = sync;
    sync();

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      dragging = true;
      activeMotion = true;
      host.dataset.toneLensMoving = "true";
      view.dirty = true;
      engine.wake();
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      view.dirty = true;
      engine.wake();
    };
    host.addEventListener("pointerdown", onDown, { passive: true });
    window.addEventListener("pointerup", onUp, { passive: true });
    window.addEventListener("pointercancel", onUp, { passive: true });

    const ro = new ResizeObserver(sync);
    ro.observe(host);
    engine.add(view);

    return () => {
      engine.remove(view);
      ro.disconnect();
      host.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      delete host.dataset.toneLensMoving;
      notifyRef.current = null;
    };
  }, [disabled]);

  return (
    <canvas
      ref={canvasRef}
      data-tone-glass-skip=""
      aria-hidden="true"
      style={{
        position: "absolute",
        zIndex: 15,
        maxWidth: "none",
        pointerEvents: "none",
        width: 0,
        height: 0,
      }}
    />
  );
}

/* ==========================================================================
 * ToneLiquidSegmentedControl — Tabs / Segmented Control with Travelling Lens
 * ========================================================================== */

export interface ToneLiquidSegmentedOption<T extends string = string> {
  value: T;
  label: React.ReactNode;
  disabled?: boolean;
}

export interface ToneLiquidSegmentedControlProps<T extends string = string> {
  options: ReadonlyArray<ToneLiquidSegmentedOption<T>>;
  value: T;
  onValueChange: (value: T) => void;
  size?: "sm" | "md";
  "aria-label"?: string;
  className?: string;
}

/**
 * Segmented control whose active indicator swells into a WebGL2 convex magnifying lens
 * while sliding across options, degrading gracefully to a crisp solid pill when WebGL2
 * or transparency is unavailable.
 */
export function ToneLiquidSegmentedControl<T extends string = string>({
  options,
  value,
  onValueChange,
  size = "md",
  "aria-label": ariaLabel = "Segmented control",
  className = "",
}: ToneLiquidSegmentedControlProps<T>) {
  const btnRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
  const enabledIdx = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (!enabledIdx.length) return;
    let next: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      next = enabledIdx[(enabledIdx.indexOf(idx) + 1) % enabledIdx.length] ?? null;
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      next =
        enabledIdx[(enabledIdx.indexOf(idx) - 1 + enabledIdx.length) % enabledIdx.length] ?? null;
    } else if (e.key === "Home") {
      next = enabledIdx[0] ?? null;
    } else if (e.key === "End") {
      next = enabledIdx[enabledIdx.length - 1] ?? null;
    }
    if (next !== null) {
      e.preventDefault();
      const target = options[next];
      if (target && !target.disabled) {
        onValueChange(target.value);
        btnRefs.current[next]?.focus();
      }
    }
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      data-tone-glass-host=""
      className={toneCn(
        "relative inline-flex items-center rounded-[var(--tone-radius-pill)] bg-black/[0.055] p-1 select-none dark:bg-white/[0.08]",
        className,
      )}
    >
      <ToneLiquidLens value={value} />
      {options.map((opt, idx) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              btnRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            disabled={opt.disabled}
            onClick={() => {
              if (!opt.disabled) onValueChange(opt.value);
            }}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={toneCn(
              "tone-focus relative inline-flex cursor-pointer items-center justify-center rounded-[var(--tone-radius-pill)] font-medium whitespace-nowrap transition-colors duration-[var(--tone-dur-micro)]",
              size === "sm"
                ? "h-7 px-3 text-[length:var(--tone-text-sm)]"
                : "h-8 px-3.5 text-[length:var(--tone-text-caption)]",
              active
                ? "text-[var(--tone-ink)]"
                : "text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]",
              opt.disabled && "cursor-not-allowed opacity-45",
            )}
          >
            {active && (
              <span
                data-tone-glass-highlight=""
                aria-hidden="true"
                className="tone-glass-pill-active pointer-events-none absolute inset-0 rounded-[var(--tone-radius-pill)] transition-opacity duration-100 [[data-tone-lens-moving='true']_&]:opacity-0"
              />
            )}
            <span className="relative z-10">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/* ==========================================================================
 * ToneLiquidActionButton — Async Promise Button with Gooey Droplet Merge
 * ========================================================================== */

export type ToneLiquidActionState = "idle" | "pending" | "success" | "error";

export interface ToneLiquidActionButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> {
  /** Async handler; the droplet merges into the pill until settled. */
  onAction: () => unknown | Promise<unknown>;
  pendingLabel?: string;
  successLabel?: string;
  errorLabel?: string;
  /** Milliseconds after success before splitting the droplet apart again (0 = stay merged). */
  resetAfter?: number;
  material?: ToneLiquidMaterial;
  size?: "sm" | "md" | "lg";
  /** Enable adjacent button SDF bridge fusion (default false). */
  cohesion?: boolean;
  backdropRef?: React.RefObject<HTMLElement | null>;
}

/**
 * Async action button whose trailing arrow floats apart as a separated liquid glass droplet;
 * pressing executes `onAction`, melting the droplet into the pill until completion.
 */
export function ToneLiquidActionButton({
  children,
  onAction,
  pendingLabel = "Processing…",
  successLabel = "Done",
  errorLabel = "Retry",
  resetAfter = 2400,
  material = "tinted",
  size = "md",
  cohesion = false,
  backdropRef,
  disabled = false,
  className = "",
  ...rest
}: ToneLiquidActionButtonProps) {
  const [status, setStatus] = React.useState<ToneLiquidActionState>("idle");
  const [pulseCount, setPulseCount] = React.useState(0);
  const timerRef = React.useRef<number>(0);

  React.useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const handleClick = async () => {
    if (disabled || status === "pending") return;
    window.clearTimeout(timerRef.current);
    setStatus("pending");
    try {
      await onAction();
      setStatus("success");
      setPulseCount((n) => n + 1);
      if (resetAfter > 0) {
        timerRef.current = window.setTimeout(() => setStatus("idle"), resetAfter);
      }
    } catch {
      setStatus("error");
      timerRef.current = window.setTimeout(() => setStatus("idle"), 1800);
    }
  };

  const label =
    status === "pending"
      ? pendingLabel
      : status === "success"
        ? successLabel
        : status === "error"
          ? errorLabel
          : children;

  const heightCls =
    size === "sm"
      ? "h-9 pl-4 text-[length:var(--tone-text-sm)]"
      : size === "lg"
        ? "h-12 pl-6 text-[length:var(--tone-text-base)]"
        : "h-10 pl-5 text-[length:var(--tone-text-caption)]";

  const apartPad = size === "sm" ? "pr-[56px]" : size === "lg" ? "pr-[76px]" : "pr-[64px]";
  const mergedPad = size === "sm" ? "pr-4" : size === "lg" ? "pr-6" : "pr-5";

  const dropSize = size === "sm" ? "h-9 w-9" : size === "lg" ? "h-12 w-12" : "h-10 w-10";
  const isApart = status === "idle" || status === "error";

  return (
    <button
      type="button"
      data-tone-glass-host=""
      disabled={disabled || status === "pending"}
      onClick={handleClick}
      className={toneCn(
        "tone-focus relative inline-flex cursor-pointer items-center justify-center overflow-visible rounded-[var(--tone-radius-pill)] font-medium whitespace-nowrap select-none disabled:cursor-wait",
        material === "tinted"
          ? "bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)]"
          : "tone-glass-lens text-[var(--tone-ink)]",
        heightCls,
        isApart ? apartPad : toneCn("gap-2", mergedPad),
        className,
      )}
      {...rest}
    >
      <ToneLiquidLayer
        preset={material === "tinted" ? "tinted" : "clear"}
        material={material}
        droplet={isApart ? "apart" : "merged"}
        pulse={pulseCount}
        cohesion={cohesion}
        backdropRef={backdropRef}
        disabled={disabled}
        allowNested={true}
        optics={{ dispersion: 0.12, rimShine: 0, cursorLight: true }}
      />
      <span className="relative z-10 inline-flex items-center gap-2">
        {status === "pending" && (
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
            className="tone-spinner shrink-0"
          >
            <path d="M21 12a9 9 0 1 1-6.219-8.56" />
          </svg>
        )}
        {status === "success" && (
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className="shrink-0"
          >
            <path d="M20 6 9 17l-5-5" />
          </svg>
        )}
        <ToneGlassSwap swapKey={status}>{label}</ToneGlassSwap>
      </span>
      <span
        data-tone-glass-drop=""
        aria-hidden="true"
        className={toneCn(
          "pointer-events-none absolute top-0 right-0 z-10 inline-flex items-center justify-center transition-opacity duration-200",
          dropSize,
          isApart ? "opacity-100" : "opacity-0",
        )}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M5 12h14" />
          <path d="m13 6 6 6-6 6" />
        </svg>
      </span>
    </button>
  );
}

/* ==========================================================================
 * ToneSlideToConfirm — Deliberate Irreversible Action Slide Bar
 * ========================================================================== */

export type ToneSlideConfirmState = "idle" | "pending" | "success" | "error";
export type ToneSlideConfirmSize = "sm" | "md" | "lg" | "hero";

export interface ToneSlideToConfirmProps {
  /** Instruction inside the track (e.g. "Slide to explore" / "滑动探索组件"). */
  label: string;
  /** Runs once the thumb crosses the threshold or reaches the end. */
  onConfirm: () => unknown | Promise<unknown>;
  pendingLabel?: string;
  successLabel?: string;
  errorLabel?: string;
  /** Completion threshold (0.6..0.98, default 0.85). */
  threshold?: number;
  /** Milliseconds after success before resetting to idle (0 = stay confirmed). */
  resetAfter?: number;
  /** Track scale (`"hero"` renders the sculptural 76px flagship centerpiece). */
  size?: ToneSlideConfirmSize;
  /** Subtle light sweep across the idle instruction label (default `true`). */
  shimmer?: boolean;
  /** Custom fill color CSS value (defaults to Apple sky-blue `#3291ff`). */
  fillColor?: string;
  disabled?: boolean;
  className?: string;
}

const SLIDE_SIZE_SPEC: Record<
  ToneSlideConfirmSize,
  {
    height: number;
    pad: number;
    maxWidth: string;
    fontSize: number;
    icon: number;
    labelPad: string;
    textShift: number;
  }
> = {
  sm: {
    height: 42,
    pad: 4,
    maxWidth: "max-w-[260px]",
    fontSize: 13,
    icon: 15,
    labelPad: "pl-11 pr-5",
    textShift: 12,
  },
  md: {
    height: 48,
    pad: 4,
    maxWidth: "max-w-[300px]",
    fontSize: 14,
    icon: 17,
    labelPad: "pl-12 pr-6",
    textShift: 12,
  },
  lg: {
    height: 56,
    pad: 4,
    maxWidth: "max-w-[340px]",
    fontSize: 15,
    icon: 20,
    labelPad: "pl-14 pr-6",
    textShift: 16,
  },
  hero: {
    height: 76,
    pad: 5,
    maxWidth: "max-w-[340px]",
    fontSize: 17,
    icon: 24,
    labelPad: "pl-[82px] pr-7",
    textShift: 27,
  },
};

/**
 * Deliberate sculptural slide-to-confirm track with a WebGL2 crystal droplet thumb.
 * At rest, the thumb sits as a pure crisp white glass pill; grabbing or sliding melts it
 * (`frost: 1 -> 0`) into a 0-frost magnifying liquid crystal lens with velocity squash/stretch
 * that physically bends the shimmering label and `#3291ff` fill behind it.
 */
export function ToneSlideToConfirm({
  label,
  onConfirm,
  pendingLabel = "Confirming…",
  successLabel = "Confirmed",
  errorLabel = "Failed — try again",
  threshold = 0.85,
  resetAfter = 2400,
  size = "md",
  shimmer = true,
  fillColor: customFillColor,
  disabled = false,
  className = "",
}: ToneSlideToConfirmProps) {
  const trackRef = React.useRef<HTMLDivElement | null>(null);
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const thumbDomRef = React.useRef<HTMLSpanElement | null>(null);
  const fillDomRef = React.useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = React.useState<ToneSlideConfirmState>("idle");
  const [progress, setProgress] = React.useState(0);
  const statusRef = React.useRef(status);
  statusRef.current = status;

  const progressRef = React.useRef(0);
  const draggingRef = React.useRef(false);
  const dragStartRef = React.useRef({ x: 0, startP: 0, lastX: 0, lastT: 0, vx: 0 });
  const resetTimerRef = React.useRef<number>(0);

  React.useEffect(() => () => window.clearTimeout(resetTimerRef.current), []);

  const spec = SLIDE_SIZE_SPEC[size];
  const heightPx = spec.height;
  const thumbPad = spec.pad;
  const thumbSize = heightPx - thumbPad * 2;

  const commitConfirm = React.useCallback(async () => {
    if (disabled || statusRef.current === "pending" || statusRef.current === "success") return;
    window.clearTimeout(resetTimerRef.current);
    progressRef.current = 1;
    setProgress(1);
    setStatus("pending");
    getToneLiquidEngine()?.wake();
    try {
      await onConfirm();
      setStatus("success");
      getToneLiquidEngine()?.wake();
      if (resetAfter > 0) {
        resetTimerRef.current = window.setTimeout(() => {
          progressRef.current = 0;
          setProgress(0);
          setStatus("idle");
          getToneLiquidEngine()?.wake();
        }, resetAfter);
      }
    } catch {
      setStatus("error");
      progressRef.current = 0;
      setProgress(0);
      getToneLiquidEngine()?.wake();
      resetTimerRef.current = window.setTimeout(() => {
        setStatus("idle");
        getToneLiquidEngine()?.wake();
      }, 2000);
    }
  }, [disabled, onConfirm, resetAfter]);

  // Unified singleton WebGL2 thumb renderer (white crystal pill at rest -> 0-frost magnifying lens on drag)
  React.useEffect(() => {
    const track = trackRef.current;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!track || !canvas || !ctx || disabled || isToneLiquidOpticsRestricted()) return;
    if (track.closest('[data-tone-surface="solid"], [data-tone-surface="crisp"]')) return;
    const engine = getToneLiquidEngine();
    if (!engine) return;

    const posSpring: ToneLiquidSpring = { x: progressRef.current, v: 0 };
    const liftSpring: ToneLiquidSpring = { x: 0, v: 0 };
    let ready = false;
    let w = 0;
    let h = heightPx;
    let surface: ToneLiquidRgb = [0.984, 0.984, 0.988];
    let trackBg = "rgba(0,0,0,0.06)";
    let textColor = "rgba(9,9,11,0.56)";
    let activeFillCss = customFillColor ?? "#3291ff";
    let fillRgb: ToneLiquidRgb = [0.196, 0.569, 1];
    let restThumbColor: ToneLiquidRgb = [1, 1, 1];
    let isDarkTheme = false;

    const readStyles = () => {
      const r = track.getBoundingClientRect();
      w = r.width;
      h = r.height || heightPx;
      const st = window.getComputedStyle(track);
      trackBg = st.backgroundColor;
      const s = engine.resolveColor(toneLiquidSurfaceColorOf(track.parentElement));
      surface = [s[0], s[1], s[2]];
      isDarkTheme = 0.2126 * surface[0] + 0.7152 * surface[1] + 0.0722 * surface[2] < 0.45;
      textColor = isDarkTheme ? "rgba(250,250,250,0.62)" : "rgba(9,9,11,0.52)";
      activeFillCss = customFillColor ?? "#3291ff";
      const fr = engine.resolveColor(activeFillCss);
      fillRgb = [fr[0], fr[1], fr[2]];
      restThumbColor = isDarkTheme ? [0.92, 0.93, 0.95] : [1, 1, 1];
    };

    const syncDom = (pVal: number) => {
      const travel = Math.max(1, (w || track.offsetWidth || 260) - thumbPad * 2 - thumbSize);
      const tx = toneLiquidClamp(pVal, -0.04, 1.04) * travel;
      if (thumbDomRef.current) {
        thumbDomRef.current.style.transform = `translate3d(${tx.toFixed(2)}px, -50%, 0)`;
      }
      if (fillDomRef.current) {
        const fillW = pVal > 0.005 ? Math.min(w || 340, thumbPad + thumbSize + tx) : 0;
        fillDomRef.current.style.width = `${fillW.toFixed(1)}px`;
        fillDomRef.current.style.opacity = pVal > 0.005 ? "1" : "0";
      }
    };

    const view: ToneLiquidView = {
      canvas,
      ctx,
      dirty: true,
      visible: true,
      step: (dt, still) => {
        const targetP = progressRef.current;
        const targetLift = draggingRef.current ? 1 : 0;
        if (still) {
          posSpring.x = targetP;
          liftSpring.x = targetLift;
          posSpring.v = liftSpring.v = 0;
          syncDom(posSpring.x);
          return false;
        }
        const a = stepToneSpring(
          posSpring,
          targetP,
          draggingRef.current ? TONE_LIQUID_SPRINGS.drag : TONE_LIQUID_SPRINGS.slide,
          dt,
        );
        const b = stepToneSpring(liftSpring, targetLift, TONE_LIQUID_SPRINGS.press, dt);
        syncDom(posSpring.x);
        return a || b;
      },
      lens: (refresh) => {
        if (refresh || w < 2) readStyles();
        if (w < 2) return null;
        const padX = Math.max(20, Math.round(thumbSize * 0.45));
        const padTop = Math.max(18, Math.round(thumbSize * 0.35));
        const padBottom = Math.max(24, Math.round(thumbSize * 0.72));
        const t = toneLiquidClamp(liftSpring.x);
        const p = toneLiquidClamp(posSpring.x);
        const isSuccess = statusRef.current === "success";
        const travel = Math.max(1, w - thumbPad * 2 - thumbSize);
        const cxLocal = thumbPad + thumbSize / 2 + p * travel;
        const speedStretch = toneLiquidClamp(Math.abs(posSpring.v) * 0.085, 0, 0.2) * t;
        const baseR = thumbSize / 2;
        const swellScale = 1 + 0.14 * t;
        const hx = baseR * (swellScale + speedStretch);
        const hy = baseR * (swellScale - speedStretch * 0.55);
        const unit = (thumbSize / 80) * ((80 * 1.35) / TONE_LIQUID_DESIGN_HEIGHT);
        const rect = track.getBoundingClientRect();
        const shownLabel =
          statusRef.current === "pending"
            ? pendingLabel
            : statusRef.current === "success"
              ? successLabel
              : statusRef.current === "error"
                ? errorLabel
                : label;

        return {
          left: -padX,
          top: -padTop,
          width: w + padX * 2,
          height: h + padTop + padBottom,
          unit,
          cx: padX + cxLocal,
          cy: padTop + h / 2,
          hx,
          hy,
          radius: hy,
          bodyX: 0,
          bevel: toneLiquidLerp(40, 62, t),
          shadow: 0.12 * toneLiquidLerp(0.75, 1, t),
          shadowSoftness: 32,
          shadowOffset: 18,
          strength: 1,
          color: isSuccess ? fillRgb : restThumbColor,
          surface,
          edgeClear: 0,
          rimShine: 0,
          cursorLight: true,
          pointerLight: true,
          refraction: {
            part: true,
            paint: (back) => {
              back.save();
              back.translate(padX, padTop);
              back.fillStyle = toneLiquidRgbCss(surface);
              back.fillRect(-padX, -padTop, w + padX * 2, h + padTop + padBottom);
              back.beginPath();
              back.roundRect(0, 0, w, h, h / 2);
              back.fillStyle = trackBg;
              back.fill();
              if (p > 0.008) {
                back.save();
                back.beginPath();
                back.roundRect(0, 0, w, h, h / 2);
                back.clip();
                back.fillStyle = activeFillCss;
                back.beginPath();
                back.roundRect(0, 0, Math.max(h, cxLocal + baseR * 0.4), h, h / 2);
                back.fill();
                back.restore();
              }
              back.font = `500 ${spec.fontSize}px -apple-system, BlinkMacSystemFont, "Geist Variable", "Geist", sans-serif`;
              back.fillStyle = p > 0.45 ? "#ffffff" : textColor;
              back.textAlign = "center";
              back.textBaseline = "middle";
              back.fillText(shownLabel, w / 2 + spec.textShift, h / 2 + 0.5);
              back.restore();
            },
            refract: toneLiquidLerp(0, 40, t),
            magnify: toneLiquidLerp(0, 0.18, t),
            dispersion: 0.12 * t,
            blurCenter: toneLiquidLerp(0.35, 0.25, t),
            blurEdge: 2.0,
            frost: isSuccess ? 0.92 : 1 - t,
          },
          screenX: rect.left + cxLocal,
          screenY: rect.top + h / 2,
        };
      },
      drawn: () => {
        if (ready) return;
        ready = true;
        track.dataset.toneSlideReady = "true";
      },
      lost: () => {
        ready = false;
        delete track.dataset.toneSlideReady;
      },
    };

    const wakeDirty = () => {
      view.dirty = true;
      engine.wake();
    };
    const ro = new ResizeObserver(wakeDirty);
    ro.observe(track);
    engine.add(view);

    return () => {
      engine.remove(view);
      ro.disconnect();
      delete track.dataset.toneSlideReady;
    };
  }, [
    disabled,
    heightPx,
    thumbPad,
    thumbSize,
    label,
    pendingLabel,
    successLabel,
    errorLabel,
    spec.fontSize,
    spec.textShift,
    customFillColor,
  ]);

  const maxTravel = () =>
    Math.max(1, (trackRef.current?.offsetWidth ?? 260) - thumbPad * 2 - thumbSize);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || status === "pending" || status === "success" || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    const now = performance.now();
    dragStartRef.current = {
      x: e.clientX,
      startP: progressRef.current,
      lastX: e.clientX,
      lastT: now,
      vx: 0,
    };
    getToneLiquidEngine()?.wake();
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const now = performance.now();
    const dt = Math.max(1, now - dragStartRef.current.lastT);
    dragStartRef.current.vx = (e.clientX - dragStartRef.current.lastX) / dt;
    dragStartRef.current.lastX = e.clientX;
    dragStartRef.current.lastT = now;
    const next = toneLiquidClamp(
      dragStartRef.current.startP + (e.clientX - dragStartRef.current.x) / maxTravel(),
    );
    progressRef.current = next;
    setProgress(next);
    getToneLiquidEngine()?.wake();
    if (next >= 0.99) {
      draggingRef.current = false;
      void commitConfirm();
    }
  };

  const onPointerEnd = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const flicked = dragStartRef.current.vx > 0.55 && progressRef.current > 0.48;
    if (progressRef.current >= threshold || flicked) {
      void commitConfirm();
    } else {
      progressRef.current = 0;
      setProgress(0);
      getToneLiquidEngine()?.wake();
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled || status === "pending" || status === "success") return;
    if (e.key === "End" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      void commitConfirm();
    } else if (e.key === "Home") {
      e.preventDefault();
      progressRef.current = 0;
      setProgress(0);
      getToneLiquidEngine()?.wake();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      const next = toneLiquidClamp(progressRef.current + 0.15);
      progressRef.current = next;
      setProgress(next);
      getToneLiquidEngine()?.wake();
      if (next >= threshold) void commitConfirm();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      const next = toneLiquidClamp(progressRef.current - 0.15);
      progressRef.current = next;
      setProgress(next);
      getToneLiquidEngine()?.wake();
    }
  };

  const displayText =
    status === "pending"
      ? pendingLabel
      : status === "success"
        ? successLabel
        : status === "error"
          ? errorLabel
          : label;

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(progress * 100)}
      aria-disabled={disabled}
      data-tone-slide-size={size}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onKeyDown={onKeyDown}
      style={{ height: heightPx }}
      className={toneCn(
        "tone-focus relative flex w-full touch-none items-center justify-center overflow-visible rounded-[var(--tone-radius-pill)] bg-black/[0.06] select-none dark:bg-white/[0.09]",
        spec.maxWidth,
        disabled ? "cursor-not-allowed opacity-50" : "cursor-grab active:cursor-grabbing",
        className,
      )}
    >
      {/* Trailing sky-blue fill clipped cleanly inside the pill track */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-[var(--tone-radius-pill)]">
        <div
          ref={fillDomRef}
          style={{
            backgroundColor: customFillColor ?? "var(--tone-control-accent, #3291ff)",
            width: 0,
            opacity: 0,
          }}
          className="h-full rounded-[var(--tone-radius-pill)] transition-opacity duration-150"
        />
      </div>
      <canvas
        ref={canvasRef}
        data-tone-glass-skip=""
        aria-hidden="true"
        style={{
          position: "absolute",
          zIndex: 12,
          maxWidth: "none",
          pointerEvents: "none",
          width: 0,
          height: 0,
        }}
      />
      <span
        style={{ fontSize: spec.fontSize }}
        className={toneCn(
          "pointer-events-none relative z-10 w-full text-center font-medium tracking-[-0.01em] transition-colors duration-150",
          spec.labelPad,
          progress > 0.45 || status === "success"
            ? "text-white"
            : shimmer && status === "idle" && !disabled
              ? "tone-shimmer-text"
              : "text-[var(--tone-ink-muted)]",
        )}
      >
        <ToneGlassSwap swapKey={status}>{displayText}</ToneGlassSwap>
      </span>
      <span
        ref={thumbDomRef}
        aria-hidden="true"
        style={{
          width: thumbSize,
          height: thumbSize,
          left: thumbPad,
          transform: "translate3d(0px, -50%, 0)",
        }}
        className={toneCn(
          "pointer-events-none absolute top-1/2 z-20 inline-flex items-center justify-center rounded-full bg-white shadow-[0_2px_10px_rgba(0,0,0,0.12)] transition-colors duration-150 dark:bg-[#eaecf0]",
          status === "success" ? "text-white" : "text-[#09090b]",
          "[[data-tone-slide-ready='true']_&]:bg-transparent [[data-tone-slide-ready='true']_&]:shadow-none",
        )}
      >
        {status === "pending" ? (
          <svg
            width={spec.icon}
            height={spec.icon}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            className="tone-spinner"
          >
            <path d="M21 12a9 9 0 1 1-6.219-8.56" />
          </svg>
        ) : status === "success" ? (
          <svg
            width={spec.icon}
            height={spec.icon}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M20 6 9 17l-5-5" />
          </svg>
        ) : (
          <svg
            width={spec.icon}
            height={spec.icon}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m9 18 6-6-6-6" />
          </svg>
        )}
      </span>
    </div>
  );
}

/* ==========================================================================
 * ToneLiquidSlider — Base UI Range Slider with Unified WebGL2 Expanding Lens
 * ========================================================================== */

export interface ToneLiquidSliderProps {
  value?: number;
  defaultValue?: number;
  onValueChange?: (val: number) => void;
  min?: number;
  max?: number;
  step?: number;
  label?: string;
  showValue?: boolean;
  tone?: "primary" | "accent";
  disabled?: boolean;
  className?: string;
}

/**
 * Range slider built on `@base-ui/react/slider` with Apple-calibrated `#c6c5c9`/`#34353b` + `#3291ff`
 * track. At rest, the thumb is a crisp pure-white pill (`frost = 1`); on hold/drag, it dramatically
 * swells (`1.55x`) and melts into a 0-frost magnifying WebGL2 crystal water droplet.
 */
export function ToneLiquidSlider({
  value: controlledValue,
  defaultValue = 50,
  onValueChange,
  min = 0,
  max = 100,
  step = 1,
  label,
  showValue = true,
  tone = "accent",
  disabled = false,
  className = "",
}: ToneLiquidSliderProps) {
  const [uncontrolled, setUncontrolled] = React.useState(defaultValue);
  const [dragging, setDragging] = React.useState(false);
  const val = controlledValue !== undefined ? controlledValue : uncontrolled;
  const pct = max > min ? toneLiquidClamp((val - min) / (max - min)) : 0;

  const trackWrapRef = React.useRef<HTMLDivElement | null>(null);
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const pctRef = React.useRef(pct);
  pctRef.current = pct;
  const dragRef = React.useRef(dragging);
  dragRef.current = dragging;

  React.useEffect(() => {
    if (!dragging) return;
    const stop = () => setDragging(false);
    window.addEventListener("pointerup", stop, { passive: true });
    window.addEventListener("pointercancel", stop, { passive: true });
    return () => {
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [dragging]);

  React.useEffect(() => {
    const wrap = trackWrapRef.current;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!wrap || !canvas || !ctx || disabled || isToneLiquidOpticsRestricted()) return;
    if (wrap.closest('[data-tone-surface="solid"], [data-tone-surface="crisp"]')) return;
    const engine = getToneLiquidEngine();
    if (!engine) return;

    const liftSpring: ToneLiquidSpring = { x: 0, v: 0 };
    const xSpring: ToneLiquidSpring = { x: pctRef.current, v: 0 };
    let ready = false;
    let surface: ToneLiquidRgb = [0.925, 0.925, 0.933];
    let fillCol = "#3291ff";
    let trackCol = "#c6c5c9";
    let restThumb: ToneLiquidRgb = [1, 1, 1];
    let isDarkTheme = false;
    let w = 0;

    const readLook = () => {
      w = wrap.offsetWidth;
      const s = engine.resolveColor(toneLiquidSurfaceColorOf(wrap.parentElement));
      surface = [s[0], s[1], s[2]];
      isDarkTheme = 0.2126 * surface[0] + 0.7152 * surface[1] + 0.0722 * surface[2] < 0.45;
      trackCol = isDarkTheme ? "#34353b" : "#c6c5c9";
      restThumb = isDarkTheme ? [0.915, 0.922, 0.937] : [1, 1, 1];
      fillCol = tone === "accent" ? "#3291ff" : isDarkTheme ? "#fafafa" : "#09090b";
    };

    const view: ToneLiquidView = {
      canvas,
      ctx,
      dirty: true,
      visible: true,
      step: (dt, still) => {
        const tp = pctRef.current;
        const tl = dragRef.current ? 1 : 0;
        if (still) {
          xSpring.x = tp;
          liftSpring.x = tl;
          xSpring.v = liftSpring.v = 0;
          return false;
        }
        const a = stepToneSpring(
          xSpring,
          tp,
          dragRef.current ? TONE_LIQUID_SPRINGS.drag : TONE_LIQUID_SPRINGS.slide,
          dt,
        );
        const b = stepToneSpring(liftSpring, tl, TONE_LIQUID_SPRINGS.press, dt);
        return a || b;
      },
      lens: (refresh) => {
        if (refresh || w < 2) readLook();
        if (w < 2) return null;
        const t = toneLiquidClamp(liftSpring.x);
        const padX = 34;
        const padY = 26;
        const h = 36;
        const restW = 38;
        const restH = 24;
        const speedStretch = toneLiquidClamp(Math.abs(xSpring.v) * 0.07, 0, 0.18) * t;
        const thumbW = toneLiquidLerp(restW, restW * 1.55, t) * (1 + speedStretch);
        const thumbH = toneLiquidLerp(restH, restH * 1.52, t) * (1 - speedStretch * 0.45);
        const cxLocal = restW / 2 + toneLiquidClamp(xSpring.x) * Math.max(1, w - restW);
        const rect = wrap.getBoundingClientRect();
        const unit = (thumbH / TONE_LIQUID_DESIGN_HEIGHT) * 1.35;

        return {
          left: -padX,
          top: -padY,
          width: w + padX * 2,
          height: h + padY * 2,
          unit,
          cx: padX + cxLocal,
          cy: padY + h / 2,
          hx: thumbW / 2,
          hy: thumbH / 2,
          radius: thumbH / 2,
          bodyX: 0,
          bevel: toneLiquidLerp(40, 62, t),
          shadow: 0.12 * toneLiquidLerp(0.7, 1, t),
          shadowSoftness: 32,
          shadowOffset: 16,
          strength: 1,
          color: restThumb,
          surface,
          edgeClear: 0,
          rimShine: 0,
          cursorLight: true,
          pointerLight: true,
          refraction: {
            part: true,
            paint: (back) => {
              back.save();
              back.translate(padX, padY);
              back.fillStyle = toneLiquidRgbCss(surface);
              back.fillRect(-padX, -padY, w + padX * 2, h + padY * 2);
              const th = 6;
              const ty = (h - th) / 2;
              back.beginPath();
              back.roundRect(0, ty, w, th, th / 2);
              back.fillStyle = trackCol;
              back.fill();
              back.beginPath();
              back.roundRect(0, ty, Math.max(th, cxLocal), th, th / 2);
              back.fillStyle = fillCol;
              back.fill();
              back.restore();
            },
            refract: toneLiquidLerp(0, 44, t),
            magnify: toneLiquidLerp(0, 0.22, t),
            dispersion: 0.12 * t,
            blurCenter: toneLiquidLerp(0.35, 0.2, t),
            blurEdge: 1.9,
            frost: 1 - t,
          },
          screenX: rect.left + cxLocal,
          screenY: rect.top + h / 2,
        };
      },
      drawn: () => {
        if (ready) return;
        ready = true;
        wrap.dataset.toneSliderReady = "true";
      },
      lost: () => {
        ready = false;
        delete wrap.dataset.toneSliderReady;
      },
    };

    const wakeDirty = () => {
      view.dirty = true;
      engine.wake();
    };
    const ro = new ResizeObserver(wakeDirty);
    ro.observe(wrap);
    engine.add(view);
    return () => {
      engine.remove(view);
      ro.disconnect();
      delete wrap.dataset.toneSliderReady;
    };
  }, [disabled, tone]);

  React.useEffect(() => {
    getToneLiquidEngine()?.wake();
  }, [pct, dragging]);

  return (
    <div className={toneCn("w-full min-w-0 space-y-1.5", className)}>
      {(label || showValue) && (
        <div className="flex items-center justify-between text-[length:var(--tone-text-sm)]">
          <span className="font-medium text-[var(--tone-ink)]">{label}</span>
          {showValue && (
            <span className="tone-tabular font-semibold text-[var(--tone-ink-muted)]">{val}</span>
          )}
        </div>
      )}
      <div ref={trackWrapRef} className="relative flex h-9 items-center overflow-visible">
        <canvas
          ref={canvasRef}
          data-tone-glass-skip=""
          aria-hidden="true"
          style={{
            position: "absolute",
            zIndex: 15,
            maxWidth: "none",
            pointerEvents: "none",
            width: 0,
            height: 0,
          }}
        />
        <BaseSlider.Root
          value={val}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          aria-label={label ?? "Slider"}
          onValueChange={(next) => {
            const num = Array.isArray(next) ? next[0] : next;
            if (controlledValue === undefined) setUncontrolled(num);
            onValueChange?.(num);
          }}
          onPointerDown={() => setDragging(true)}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
          className="relative flex w-full cursor-pointer items-center py-2.5 select-none"
        >
          <BaseSlider.Control className="relative flex w-full items-center">
            <BaseSlider.Track className="relative h-1.5 w-full overflow-hidden rounded-full bg-[var(--tone-switch-track)]">
              <BaseSlider.Indicator
                className={toneCn(
                  "h-full rounded-full",
                  tone === "accent"
                    ? "bg-[var(--tone-control-accent,#3291ff)]"
                    : "bg-[var(--tone-primary)]",
                )}
              />
            </BaseSlider.Track>
            <BaseSlider.Thumb
              className={toneCn(
                "tone-focus block h-6 w-[38px] rounded-full bg-white shadow-[0_2px_8px_rgba(0,0,0,0.14)] transition-opacity dark:bg-[#eaecf0]",
                "[[data-tone-slider-ready='true']_&]:opacity-0",
              )}
            />
          </BaseSlider.Control>
        </BaseSlider.Root>
      </div>
    </div>
  );
}

/* ==========================================================================
 * ToneLiquidSwitch — Base UI Switch with Unified WebGL2 Expanding Lens Knob
 * ========================================================================== */

export interface ToneLiquidSwitchProps {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  label?: string;
  tone?: "primary" | "accent";
  disabled?: boolean;
  className?: string;
}

/**
 * Toggle switch built on `@base-ui/react/switch` with Apple-calibrated `#c6c5c9`/`#34353b` + `#3291ff`
 * track. At rest, the thumb is a crisp pure-white pill (`frost = 1`); on press, it dramatically
 * expands (`1.5x`) and melts into a 0-frost crystal-clear magnifying WebGL2 lens.
 */
export function ToneLiquidSwitch({
  checked: controlledChecked,
  defaultChecked = false,
  onCheckedChange,
  label,
  tone = "accent",
  disabled = false,
  className = "",
}: ToneLiquidSwitchProps) {
  const [uncontrolled, setUncontrolled] = React.useState(defaultChecked);
  const [pressed, setPressed] = React.useState(false);
  const checked = controlledChecked !== undefined ? controlledChecked : uncontrolled;

  const wrapRef = React.useRef<HTMLSpanElement | null>(null);
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const checkedRef = React.useRef(checked);
  checkedRef.current = checked;
  const pressedRef = React.useRef(pressed);
  pressedRef.current = pressed;

  React.useEffect(() => {
    if (!pressed) return;
    const stop = () => setPressed(false);
    window.addEventListener("pointerup", stop, { passive: true });
    window.addEventListener("pointercancel", stop, { passive: true });
    return () => {
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [pressed]);

  React.useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!wrap || !canvas || !ctx || disabled || isToneLiquidOpticsRestricted()) return;
    if (wrap.closest('[data-tone-surface="solid"], [data-tone-surface="crisp"]')) return;
    const engine = getToneLiquidEngine();
    if (!engine) return;

    const posSpring: ToneLiquidSpring = { x: checkedRef.current ? 1 : 0, v: 0 };
    const liftSpring: ToneLiquidSpring = { x: 0, v: 0 };
    let ready = false;
    let surface: ToneLiquidRgb = [0.925, 0.925, 0.933];
    let onTrackRgb: ToneLiquidRgb = [0.196, 0.569, 1];
    let offTrackRgb: ToneLiquidRgb = [0.776, 0.773, 0.788];
    let restThumb: ToneLiquidRgb = [1, 1, 1];
    let isDarkTheme = false;
    const trackW = 56;
    const trackH = 28;
    const restKnobW = 32;
    const restKnobH = 22;

    const readLook = () => {
      const s = engine.resolveColor(toneLiquidSurfaceColorOf(wrap.parentElement));
      surface = [s[0], s[1], s[2]];
      isDarkTheme = 0.2126 * surface[0] + 0.7152 * surface[1] + 0.0722 * surface[2] < 0.45;
      const offC = engine.resolveColor(isDarkTheme ? "#34353b" : "#c6c5c9");
      offTrackRgb = [offC[0], offC[1], offC[2]];
      const onC = engine.resolveColor(
        tone === "accent" ? "#3291ff" : isDarkTheme ? "#fafafa" : "#09090b",
      );
      onTrackRgb = [onC[0], onC[1], onC[2]];
      restThumb = isDarkTheme ? [0.915, 0.922, 0.937] : [1, 1, 1];
    };

    const view: ToneLiquidView = {
      canvas,
      ctx,
      dirty: true,
      visible: true,
      step: (dt, still) => {
        const tx = checkedRef.current ? 1 : 0;
        const travelling = Math.abs(posSpring.x - tx) > 0.06;
        const tl = pressedRef.current || travelling ? 1 : 0;
        if (still) {
          posSpring.x = tx;
          liftSpring.x = pressedRef.current ? 1 : 0;
          posSpring.v = liftSpring.v = 0;
          return false;
        }
        const a = stepToneSpring(posSpring, tx, TONE_LIQUID_SPRINGS.slide, dt);
        const b = stepToneSpring(liftSpring, tl, TONE_LIQUID_SPRINGS.press, dt);
        return a || b;
      },
      lens: (refresh) => {
        if (refresh) readLook();
        const t = toneLiquidClamp(liftSpring.x);
        const p = toneLiquidClamp(posSpring.x);
        const padX = 24;
        const padY = 20;
        const speedStretch =
          toneLiquidClamp(Math.abs(posSpring.v) * 0.055, 0, 0.15) * Math.max(t, 0.35);
        const knobW = toneLiquidLerp(restKnobW, restKnobW * 1.5, t) * (1 + speedStretch);
        const knobH = toneLiquidLerp(restKnobH, restKnobH * 1.5, t) * (1 - speedStretch * 0.4);
        const cxLocal = toneLiquidLerp(3 + restKnobW / 2, trackW - 3 - restKnobW / 2, p);
        const rect = wrap.getBoundingClientRect();
        const unit = (knobH / TONE_LIQUID_DESIGN_HEIGHT) * 1.35;
        const darkOnPrimary = isDarkTheme && tone === "primary" && p > 0.5;
        const knobColor: ToneLiquidRgb = darkOnPrimary ? [0.09, 0.1, 0.12] : restThumb;

        return {
          left: -padX,
          top: -padY,
          width: trackW + padX * 2,
          height: trackH + padY * 2,
          unit,
          cx: padX + cxLocal,
          cy: padY + trackH / 2,
          hx: knobW / 2,
          hy: knobH / 2,
          radius: knobH / 2,
          bodyX: 0,
          bevel: toneLiquidLerp(40, 62, t),
          shadow: 0.12 * toneLiquidLerp(0.7, 1, t),
          shadowSoftness: 30,
          shadowOffset: 14,
          strength: 1,
          color: knobColor,
          surface,
          edgeClear: 0,
          rimShine: 0,
          cursorLight: true,
          pointerLight: true,
          refraction: {
            paint: (back) => {
              back.save();
              back.translate(padX, padY);
              back.fillStyle = toneLiquidRgbCss(surface);
              back.fillRect(-padX, -padY, trackW + padX * 2, trackH + padY * 2);
              back.beginPath();
              back.roundRect(0, 0, trackW, trackH, trackH / 2);
              back.fillStyle = toneLiquidRgbCss(toneLiquidMixRgb(offTrackRgb, onTrackRgb, p));
              back.fill();
              back.restore();
            },
            refract: toneLiquidLerp(0, 40, t),
            magnify: toneLiquidLerp(0, 0.18, t),
            dispersion: 0.12 * t,
            blurCenter: toneLiquidLerp(0.35, 0.2, t),
            blurEdge: 1.8,
            frost: 1 - t,
          },
          screenX: rect.left + cxLocal,
          screenY: rect.top + trackH / 2,
        };
      },
      drawn: () => {
        if (ready) return;
        ready = true;
        wrap.dataset.toneSwitchReady = "true";
      },
      lost: () => {
        ready = false;
        delete wrap.dataset.toneSwitchReady;
      },
    };

    engine.add(view);
    return () => {
      engine.remove(view);
      delete wrap.dataset.toneSwitchReady;
    };
  }, [disabled, tone]);

  React.useEffect(() => {
    getToneLiquidEngine()?.wake();
  }, [checked, pressed]);

  return (
    <label
      className={toneCn(
        "inline-flex cursor-pointer items-center gap-2.5 select-none",
        disabled && "cursor-not-allowed opacity-50",
        className,
      )}
    >
      <span
        ref={wrapRef}
        className="relative inline-flex h-[28px] w-[56px] shrink-0 items-center overflow-visible"
      >
        <canvas
          ref={canvasRef}
          data-tone-glass-skip=""
          aria-hidden="true"
          style={{
            position: "absolute",
            zIndex: 15,
            maxWidth: "none",
            pointerEvents: "none",
            width: 0,
            height: 0,
          }}
        />
        <BaseSwitch.Root
          checked={checked}
          disabled={disabled}
          aria-label={label ?? "Toggle"}
          onCheckedChange={(next) => {
            if (controlledChecked === undefined) setUncontrolled(next);
            onCheckedChange?.(next);
          }}
          onPointerDown={() => setPressed(true)}
          onPointerUp={() => setPressed(false)}
          onPointerCancel={() => setPressed(false)}
          className={toneCn(
            "tone-focus relative inline-flex h-[28px] w-[56px] cursor-pointer items-center rounded-full p-[3px] transition-colors duration-200",
            checked
              ? tone === "accent"
                ? "bg-[var(--tone-control-accent,#3291ff)]"
                : "bg-[var(--tone-primary)]"
              : "bg-[var(--tone-switch-track)]",
          )}
        >
          <BaseSwitch.Thumb
            className={toneCn(
              "block h-[22px] w-[32px] rounded-full bg-white shadow-[0_1.5px_4px_rgba(0,0,0,0.16)] transition-transform duration-200 dark:bg-[#eaecf0] [[data-tone-switch-ready='true']_&]:opacity-0",
              checked ? "translate-x-[18px]" : "translate-x-0",
            )}
          />
        </BaseSwitch.Root>
      </span>
      {label && (
        <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
          {label}
        </span>
      )}
    </label>
  );
}
