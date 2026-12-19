"use client";

import { ChevronDown, Pipette } from "lucide-react";
import { LayoutGroup, motion } from "motion/react";
import * as React from "react";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "../../motion";
import { useToneFieldContext, useToneFormError } from "./field";
import { TONE_ICON_STROKE, ToneIconCopy } from "./icon";
import { TonePopover } from "./popover";
import {
  isImeComposing,
  triggerToneHaptic,
  useToneIsMobile,
  useToneLocale,
  useToneMotionMode,
} from "./portal";
import { ToneCollapse } from "./presence";
import { ToneSheet } from "./sheet";
import { type ToneLocale, toneCn, triggerToneSound } from "./utils";

export type ToneColorFormat = "hex" | "rgb" | "oklch";

export interface ToneColorSwatch {
  value: string;
  label?: string;
}

export interface ToneColorPickerProps {
  /** Controlled color string (accepts HEX, RGB/RGBA, or OKLCH). */
  value?: string;
  /** Uncontrolled initial color value (default Accent Blue). */
  defaultValue?: string;
  /** Invoked whenever the user picks or commits a color, formatted in the active format. */
  onChange?: (color: string) => void;
  /** Controlled color format tab (`"hex" | "rgb" | "oklch"`). */
  format?: ToneColorFormat;
  defaultFormat?: ToneColorFormat;
  onFormatChange?: (format: ToneColorFormat) => void;
  /** Enable alpha/opacity rail & alpha output (default `true`). */
  showAlpha?: boolean;
  /** Preset swatch palette (pass `[]` to hide swatches). */
  swatches?: ReadonlyArray<string | ToneColorSwatch>;
  /** Show copy value button inside the picker (default `true`). */
  showCopy?: boolean;
  mobileSheet?: boolean;
  mobileTitle?: string;
  forceMobileSheet?: boolean;
  /** Skip LadyBox native overlay mask when the popover/sheet opens. */
  disableNativeOverlayMask?: boolean;
  locale?: ToneLocale;
  id?: string;
  name?: string;
  disabled?: boolean;
  required?: boolean;
  error?: string | boolean | null;
  "aria-label"?: string;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  "aria-required"?: React.AriaAttributes["aria-required"];
  className?: string;
}

interface ColorPickerHsva {
  h: number;
  s: number;
  v: number;
  a: number;
}

interface ColorPickerRgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

interface ColorPickerOklch {
  l: number;
  c: number;
  h: number;
  a: number;
}

interface ToneEyeDropperCtor {
  new (): { open: () => Promise<{ sRGBHex: string }> };
}

const DEFAULT_COLOR_PICKER_SWATCHES_EN: ReadonlyArray<ToneColorSwatch> = [
  { value: "oklch(0.145 0.005 285.8)", label: "Zinc 950" },
  { value: "oklch(0.442 0.017 285.8)", label: "Zinc 600" },
  { value: "oklch(0.705 0.015 286.1)", label: "Zinc 400" },
  { value: "oklch(0.606 0.214 256.4)", label: "Accent Blue" },
  { value: "oklch(0.546 0.215 262.9)", label: "Info Cobalt" },
  { value: "oklch(0.627 0.194 149.2)", label: "Emerald" },
  { value: "oklch(0.666 0.179 58.3)", label: "Amber" },
  { value: "oklch(0.577 0.245 27.3)", label: "Crimson" },
  { value: "oklch(0.541 0.247 293.0)", label: "AI Violet" },
  { value: "oklch(0.520 0.105 223.1)", label: "Cyan Slate" },
];

const DEFAULT_COLOR_PICKER_SWATCHES_ZH: ReadonlyArray<ToneColorSwatch> = [
  { value: "oklch(0.145 0.005 285.8)", label: "深灰 950" },
  { value: "oklch(0.442 0.017 285.8)", label: "深灰 600" },
  { value: "oklch(0.705 0.015 286.1)", label: "浅灰 400" },
  { value: "oklch(0.606 0.214 256.4)", label: "主题蓝" },
  { value: "oklch(0.546 0.215 262.9)", label: "信息钴蓝" },
  { value: "oklch(0.627 0.194 149.2)", label: "翠绿" },
  { value: "oklch(0.666 0.179 58.3)", label: "琥珀" },
  { value: "oklch(0.577 0.245 27.3)", label: "绯红" },
  { value: "oklch(0.541 0.247 293.0)", label: "AI 紫" },
  { value: "oklch(0.520 0.105 223.1)", label: "青灰" },
];

const COLOR_PICKER_CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundImage:
    "conic-gradient(var(--tone-bg-muted) 25%, var(--tone-bg-surface) 0 50%, var(--tone-bg-muted) 0 75%, var(--tone-bg-surface) 0)",
  backgroundSize: "10px 10px",
};

function clampColorNum(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(c: number): number {
  const clamped = clampColorNum(c, 0, 1);
  return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
}

function colorPickerHsvaToRgba(hsva: ColorPickerHsva): ColorPickerRgba {
  const h = ((hsva.h % 360) + 360) % 360;
  const s = clampColorNum(hsva.s, 0, 100) / 100;
  const v = clampColorNum(hsva.v, 0, 100) / 100;
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (h < 60) {
    r1 = c;
    g1 = x;
  } else if (h < 120) {
    r1 = x;
    g1 = c;
  } else if (h < 180) {
    g1 = c;
    b1 = x;
  } else if (h < 240) {
    g1 = x;
    b1 = c;
  } else if (h < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }
  return {
    r: Math.round(clampColorNum(r1 + m, 0, 1) * 255),
    g: Math.round(clampColorNum(g1 + m, 0, 1) * 255),
    b: Math.round(clampColorNum(b1 + m, 0, 1) * 255),
    a: clampColorNum(hsva.a, 0, 1),
  };
}

function colorPickerRgbaToHsva(rgba: ColorPickerRgba): ColorPickerHsva {
  const r = clampColorNum(rgba.r, 0, 255) / 255;
  const g = clampColorNum(rgba.g, 0, 255) / 255;
  const b = clampColorNum(rgba.b, 0, 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  const s = max <= 1e-6 ? 0 : d / max;
  return {
    h: Math.round(clampColorNum(h, 0, 360) * 10) / 10,
    s: Math.round(clampColorNum(s, 0, 1) * 1000) / 10,
    v: Math.round(clampColorNum(max, 0, 1) * 1000) / 10,
    a: Math.round(clampColorNum(rgba.a, 0, 1) * 100) / 100,
  };
}

function colorPickerRgbaToOklch(rgba: ColorPickerRgba): ColorPickerOklch {
  const r = srgbToLinear(clampColorNum(rgba.r, 0, 255) / 255);
  const g = srgbToLinear(clampColorNum(rgba.g, 0, 255) / 255);
  const b = srgbToLinear(clampColorNum(rgba.b, 0, 255) / 255);

  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);

  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const A = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const B = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;

  const C = Math.hypot(A, B);
  const H = C < 0.0005 ? 0 : ((((Math.atan2(B, A) * 180) / Math.PI) % 360) + 360) % 360;

  return {
    l: clampColorNum(L, 0, 1),
    c: Math.max(0, C),
    h: H,
    a: clampColorNum(rgba.a, 0, 1),
  };
}

function oklchToRgba(l: number, c: number, h: number, a: number): ColorPickerRgba {
  const rad = (h * Math.PI) / 180;
  const A = c * Math.cos(rad);
  const B = c * Math.sin(rad);

  const l_ = l + 0.3963377774 * A + 0.2158037573 * B;
  const m_ = l - 0.1055613458 * A - 0.0638541728 * B;
  const s_ = l - 0.0894841775 * A - 1.291485548 * B;

  const l3 = l_ * l_ * l_;
  const m3 = m_ * m_ * m_;
  const s3 = s_ * s_ * s_;

  const lr = +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
  const lg = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
  const lb = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3;

  return {
    r: Math.round(linearToSrgb(lr) * 255),
    g: Math.round(linearToSrgb(lg) * 255),
    b: Math.round(linearToSrgb(lb) * 255),
    a: clampColorNum(a, 0, 1),
  };
}

function parseAlphaToken(raw?: string): number {
  if (!raw) return 1;
  const trimmed = raw.trim();
  if (trimmed.endsWith("%")) {
    return clampColorNum(Number.parseFloat(trimmed.slice(0, -1)) / 100, 0, 1);
  }
  return clampColorNum(Number.parseFloat(trimmed), 0, 1);
}

function parseColorPickerString(raw?: string): ColorPickerHsva | null {
  if (!raw) return null;
  const str = raw.trim();
  if (!str) return null;

  const hexMatch = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(str);
  if (hexMatch?.[1]) {
    const hex = hexMatch[1];
    if (hex.length === 3 || hex.length === 4) {
      const h0 = hex.charAt(0);
      const h1 = hex.charAt(1);
      const h2 = hex.charAt(2);
      const h3 = hex.charAt(3);
      const r = Number.parseInt(h0 + h0, 16);
      const g = Number.parseInt(h1 + h1, 16);
      const b = Number.parseInt(h2 + h2, 16);
      const a = hex.length === 4 ? Number.parseInt(h3 + h3, 16) / 255 : 1;
      return colorPickerRgbaToHsva({ r, g, b, a });
    }
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return colorPickerRgbaToHsva({ r, g, b, a });
  }

  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(str);
  if (rgbMatch?.[1]) {
    const parts = rgbMatch[1]
      .replace("/", " ")
      .split(/[\s,]+/)
      .filter(Boolean);
    const [p0, p1, p2, p3] = parts;
    if (p0 !== undefined && p1 !== undefined && p2 !== undefined) {
      const parseChannel = (token: string) =>
        token.endsWith("%")
          ? Math.round((Number.parseFloat(token) / 100) * 255)
          : Math.round(Number.parseFloat(token));
      const r = parseChannel(p0);
      const g = parseChannel(p1);
      const b = parseChannel(p2);
      const a = p3 !== undefined ? parseAlphaToken(p3) : 1;
      if ([r, g, b].every((n) => Number.isFinite(n))) {
        return colorPickerRgbaToHsva({
          r: clampColorNum(r, 0, 255),
          g: clampColorNum(g, 0, 255),
          b: clampColorNum(b, 0, 255),
          a,
        });
      }
    }
  }

  const oklchMatch = /^oklch\(\s*([^)]+)\s*\)$/i.exec(str);
  if (oklchMatch?.[1]) {
    const parts = oklchMatch[1]
      .replace("/", " ")
      .split(/[\s,]+/)
      .filter(Boolean);
    const [lRaw, cRaw, hRaw, aRaw] = parts;
    if (lRaw !== undefined && cRaw !== undefined && hRaw !== undefined) {
      const l = lRaw.endsWith("%") ? Number.parseFloat(lRaw) / 100 : Number.parseFloat(lRaw);
      const c = Number.parseFloat(cRaw);
      const h = Number.parseFloat(hRaw);
      const a = aRaw !== undefined ? parseAlphaToken(aRaw) : 1;
      if ([l, c, h].every((n) => Number.isFinite(n))) {
        return colorPickerRgbaToHsva(oklchToRgba(l, c, h, a));
      }
    }
  }

  return null;
}

function toHexByte(n: number): string {
  return clampColorNum(Math.round(n), 0, 255).toString(16).padStart(2, "0");
}

function formatColorPickerOutput(
  hsva: ColorPickerHsva,
  format: ToneColorFormat,
  showAlpha: boolean,
): string {
  const rgba = colorPickerHsvaToRgba(hsva);
  const alpha = showAlpha ? Math.round(clampColorNum(rgba.a, 0, 1) * 100) / 100 : 1;

  if (format === "hex") {
    const base = `#${toHexByte(rgba.r)}${toHexByte(rgba.g)}${toHexByte(rgba.b)}`;
    const hex = showAlpha && alpha < 1 ? `${base}${toHexByte(alpha * 255)}` : base;
    return hex.toUpperCase();
  }

  if (format === "rgb") {
    if (showAlpha && alpha < 1) {
      return `rgb(${rgba.r} ${rgba.g} ${rgba.b} / ${Math.round(alpha * 100)}%)`;
    }
    return `rgb(${rgba.r}, ${rgba.g}, ${rgba.b})`;
  }

  const oklch = colorPickerRgbaToOklch({ ...rgba, a: alpha });
  const lStr = oklch.l.toFixed(3);
  const cStr = oklch.c.toFixed(3);
  const hStr = oklch.h.toFixed(1);
  if (showAlpha && alpha < 1) {
    return `oklch(${lStr} ${cStr} ${hStr} / ${Math.round(alpha * 100)}%)`;
  }
  return `oklch(${lStr} ${cStr} ${hStr})`;
}

function hsvaToCssColor(hsva: ColorPickerHsva): string {
  const rgba = colorPickerHsvaToRgba(hsva);
  const oklch = colorPickerRgbaToOklch(rgba);
  return `oklch(${oklch.l.toFixed(4)} ${oklch.c.toFixed(4)} ${oklch.h.toFixed(2)} / ${clampColorNum(hsva.a, 0, 1).toFixed(3)})`;
}

function hsvaToOpaqueCssColor(hsva: ColorPickerHsva): string {
  return hsvaToCssColor({ ...hsva, a: 1 });
}

const DEFAULT_COLOR_PICKER_HSVA: ColorPickerHsva = { h: 211.7, s: 95.7, v: 100, a: 1 };

/**
 * Wide-gamut color picker with a paper checkerboard chip & monospace HEX/OKLCH readout,
 * Overlay glass popover containing a 2D HSV canvas, hue & alpha rails, `HEX`/`RGB`/`OKLCH`
 * mode switching, progressive native `EyeDropper` support, and preset swatches.
 */
export const ToneColorPicker = React.forwardRef<HTMLButtonElement, ToneColorPickerProps>(
  function ToneColorPicker(
    {
      value: controlledValue,
      defaultValue,
      onChange,
      format: controlledFormat,
      defaultFormat = "hex",
      onFormatChange,
      showAlpha = true,
      swatches,
      showCopy = true,
      mobileSheet = true,
      mobileTitle,
      forceMobileSheet = false,
      disableNativeOverlayMask = false,
      locale: localeProp,
      id: idProp,
      name: nameProp,
      disabled: disabledProp = false,
      required: requiredProp,
      error: errorProp,
      "aria-label": ariaLabelProp,
      "aria-invalid": ariaInvalidProp,
      "aria-describedby": ariaDescribedbyProp,
      "aria-labelledby": ariaLabelledbyProp,
      "aria-required": ariaRequiredProp,
      className = "",
    },
    forwardedRef,
  ) {
    const locale = useToneLocale(localeProp);
    const motionMode = useToneMotionMode();
    const formatPillId = React.useId();
    const isZh = locale === "zh";
    const isMobile = useToneIsMobile();
    const useSheet = forceMobileSheet || (isMobile && mobileSheet);

    const field = useToneFieldContext();
    const name = nameProp ?? field?.name;
    const formError = useToneFormError(name);
    const id = idProp ?? field?.controlId;
    const disabled = disabledProp || Boolean(field?.disabled);
    const required = requiredProp ?? field?.required;
    const autoId = React.useId();
    const inlineErrorId = `${id ?? autoId}-err`;

    const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
    const errorMessage =
      typeof errorProp === "string" && errorProp.length > 0 ? errorProp : undefined;
    const showInlineError = Boolean(errorMessage && !field?.errorMessage);
    const lastErrorRef = React.useRef<string | undefined>(errorMessage);
    if (showInlineError && errorMessage) {
      lastErrorRef.current = errorMessage;
    }
    const renderedError = showInlineError ? errorMessage : lastErrorRef.current;
    const hasError =
      Boolean(errorProp) || Boolean(formError) || Boolean(field?.invalid) || isAriaInvalid;
    const describedBy =
      [field?.describedBy, ariaDescribedbyProp, errorMessage ? inlineErrorId : undefined]
        .filter(Boolean)
        .join(" ") || undefined;

    const isFormatControlled = controlledFormat !== undefined;
    const [uncontrolledFormat, setUncontrolledFormat] =
      React.useState<ToneColorFormat>(defaultFormat);
    const activeFormat = isFormatControlled ? controlledFormat : uncontrolledFormat;

    const isControlled = controlledValue !== undefined;
    const [uncontrolledHsva, setUncontrolledHsva] = React.useState<ColorPickerHsva>(() => {
      const initial = parseColorPickerString(controlledValue ?? defaultValue);
      return initial ?? DEFAULT_COLOR_PICKER_HSVA;
    });
    const lastEmittedRef = React.useRef<{ value: string; hsva: ColorPickerHsva } | null>(null);

    const hsva: ColorPickerHsva = React.useMemo(() => {
      if (!isControlled) return uncontrolledHsva;
      const trimmed = controlledValue.trim().toLowerCase();
      if (lastEmittedRef.current && lastEmittedRef.current.value.toLowerCase() === trimmed) {
        return lastEmittedRef.current.hsva;
      }
      return parseColorPickerString(controlledValue) ?? DEFAULT_COLOR_PICKER_HSVA;
    }, [isControlled, controlledValue, uncontrolledHsva]);

    const formattedValue = React.useMemo(
      () => formatColorPickerOutput(hsva, activeFormat, showAlpha),
      [hsva, activeFormat, showAlpha],
    );

    const [open, setOpen] = React.useState(false);
    const [draftInput, setDraftInput] = React.useState(formattedValue);
    const [copied, setCopied] = React.useState(false);
    const [hasEyeDropper, setHasEyeDropper] = React.useState(false);
    const [activeKnob, setActiveKnob] = React.useState<"sv" | "hue" | "alpha" | null>(null);

    const svCanvasRef = React.useRef<HTMLDivElement | null>(null);
    const hueTrackRef = React.useRef<HTMLDivElement | null>(null);
    const alphaTrackRef = React.useRef<HTMLDivElement | null>(null);
    const copyTimerRef = React.useRef<number | null>(null);

    React.useEffect(() => {
      setDraftInput(formattedValue);
    }, [formattedValue]);

    React.useEffect(() => {
      if (typeof window !== "undefined" && "EyeDropper" in window) {
        setHasEyeDropper(true);
      }
      return () => {
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      };
    }, []);

    const updateColor = React.useCallback(
      (next: ColorPickerHsva, fmt: ToneColorFormat = activeFormat) => {
        const sanitized: ColorPickerHsva = {
          h: ((next.h % 360) + 360) % 360,
          s: clampColorNum(next.s, 0, 100),
          v: clampColorNum(next.v, 0, 100),
          a: showAlpha ? clampColorNum(next.a, 0, 1) : 1,
        };
        const out = formatColorPickerOutput(sanitized, fmt, showAlpha);
        if (!isControlled) {
          setUncontrolledHsva(sanitized);
        } else {
          lastEmittedRef.current = { value: out, hsva: sanitized };
        }
        onChange?.(out);
      },
      [activeFormat, showAlpha, isControlled, onChange],
    );

    const switchFormat = (nextFmt: ToneColorFormat) => {
      if (nextFmt === activeFormat) return;
      triggerToneHaptic("selection");
      if (!isFormatControlled) setUncontrolledFormat(nextFmt);
      onFormatChange?.(nextFmt);
    };

    const handleSvPointer = (clientX: number, clientY: number) => {
      const el = svCanvasRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const s = clampColorNum(((clientX - rect.left) / rect.width) * 100, 0, 100);
      const v = clampColorNum((1 - (clientY - rect.top) / rect.height) * 100, 0, 100);
      updateColor({ ...hsva, s: Math.round(s * 10) / 10, v: Math.round(v * 10) / 10 });
    };

    const handleHuePointer = (clientX: number) => {
      const el = hueTrackRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const h = clampColorNum(((clientX - rect.left) / rect.width) * 360, 0, 360);
      updateColor({ ...hsva, h: Math.round(h * 10) / 10 });
    };

    const handleAlphaPointer = (clientX: number) => {
      const el = alphaTrackRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const a = clampColorNum((clientX - rect.left) / rect.width, 0, 1);
      updateColor({ ...hsva, a: Math.round(a * 100) / 100 });
    };

    const commitDraftInput = () => {
      const parsed = parseColorPickerString(draftInput);
      if (parsed) {
        triggerToneHaptic("selection");
        updateColor(parsed);
      } else {
        setDraftInput(formattedValue);
      }
    };

    const handleEyeDropper = async () => {
      if (typeof window === "undefined") return;
      const EyeDropperClass = (window as unknown as { EyeDropper?: ToneEyeDropperCtor }).EyeDropper;
      if (!EyeDropperClass) return;
      try {
        const dropper = new EyeDropperClass();
        const result = await dropper.open();
        const parsed = parseColorPickerString(result.sRGBHex);
        if (parsed) {
          triggerToneHaptic("selection");
          triggerToneSound("confirm");
          updateColor({ ...parsed, a: hsva.a });
        }
      } catch {
        // User aborted eye dropper
      }
    };

    const handleCopy = async () => {
      if (typeof navigator === "undefined" || !navigator.clipboard) return;
      try {
        await navigator.clipboard.writeText(formattedValue);
        triggerToneHaptic("selection");
        triggerToneSound("tick");
        setCopied(true);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopied(false), 1400);
      } catch {
        // Ignore clipboard denial
      }
    };

    const resolvedSwatches = React.useMemo<ToneColorSwatch[]>(() => {
      const src =
        swatches ?? (isZh ? DEFAULT_COLOR_PICKER_SWATCHES_ZH : DEFAULT_COLOR_PICKER_SWATCHES_EN);
      return src.map((s) => (typeof s === "string" ? { value: s } : s));
    }, [swatches, isZh]);

    const previewCss = hsvaToCssColor(hsva);
    const opaqueCss = hsvaToOpaqueCssColor(hsva);
    const sheetTitle = mobileTitle ?? (isZh ? "选择颜色" : "Pick color");
    const activePointerRef = React.useRef<{ kind: "sv" | "hue" | "alpha"; id: number } | null>(
      null,
    );

    const releaseColorPointer = (e: React.PointerEvent<HTMLDivElement>) => {
      if (activePointerRef.current?.id !== e.pointerId) return;
      activePointerRef.current = null;
      setActiveKnob(null);
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture?.(e.pointerId);
        }
      } catch {
        // Ignore synthetic pointer events
      }
    };

    const handleLostPointerCapture = () => {
      activePointerRef.current = null;
      setActiveKnob(null);
    };

    const formatRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
    const resolvedLabelledBy = ariaLabelledbyProp ?? (ariaLabelProp ? undefined : field?.labelId);

    const triggerButton = (
      <button
        ref={forwardedRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-label={
          ariaLabelProp ??
          (resolvedLabelledBy || field?.hasLabel
            ? undefined
            : isZh
              ? `选择颜色：${formattedValue}`
              : `Pick color: ${formattedValue}`)
        }
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-invalid={hasError ? true : ariaInvalidProp}
        aria-describedby={describedBy}
        aria-labelledby={resolvedLabelledBy}
        data-required={required || ariaRequiredProp ? "true" : undefined}
        onClick={
          useSheet
            ? () => {
                if (!disabled) setOpen((v) => !v);
              }
            : undefined
        }
        style={{ fontFamily: "var(--tone-font-sans)" }}
        data-slot="color-picker-trigger"
        className={toneCn(
          "tone-trigger tone-pressable tone-focus inline-flex h-[var(--tone-control-h-md)] w-full min-w-[168px] items-center justify-between gap-2.5 rounded-[var(--tone-radius-md)] border bg-[var(--tone-bg-surface)] px-3 text-left",
          hasError
            ? "border-[var(--tone-danger)]"
            : "border-[var(--tone-border-control)] hover:border-[var(--tone-border-hover)]",
          disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
          className,
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            style={COLOR_PICKER_CHECKERBOARD_STYLE}
            className="relative h-5 w-5 shrink-0 overflow-hidden rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-strong)]"
          >
            <span style={{ backgroundColor: previewCss }} className="absolute inset-0 block" />
          </span>
          <span
            style={{ fontFamily: "var(--tone-font-mono)" }}
            className="tone-tabular truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]"
          >
            {formattedValue}
          </span>
        </span>
        <ChevronDown
          size={13}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className={toneCn(
            "shrink-0 text-[var(--tone-ink-muted)] transition-transform duration-[var(--tone-dur-control)] ease-[var(--tone-ease-out)]",
            open && "rotate-180",
          )}
        />
      </button>
    );

    const pickerPanel = (
      <div className="space-y-3 select-none">
        <div
          ref={svCanvasRef}
          role="slider"
          tabIndex={0}
          aria-label={isZh ? "饱和度与明度色板" : "Saturation and brightness canvas"}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(hsva.s)}
          aria-valuetext={`S ${Math.round(hsva.s)}%, V ${Math.round(hsva.v)}%`}
          onPointerDown={(e) => {
            if (e.pointerType === "mouse" && e.button !== 0) return;
            e.preventDefault();
            activePointerRef.current = { kind: "sv", id: e.pointerId };
            setActiveKnob("sv");
            try {
              e.currentTarget.setPointerCapture?.(e.pointerId);
            } catch {
              // Ignore synthetic pointer events
            }
            handleSvPointer(e.clientX, e.clientY);
          }}
          onPointerMove={(e) => {
            if (
              activePointerRef.current?.kind !== "sv" ||
              activePointerRef.current.id !== e.pointerId
            ) {
              return;
            }
            handleSvPointer(e.clientX, e.clientY);
          }}
          onPointerUp={releaseColorPointer}
          onPointerCancel={releaseColorPointer}
          onLostPointerCapture={handleLostPointerCapture}
          onDragStart={(e) => e.preventDefault()}
          onKeyDown={(e) => {
            const delta = e.shiftKey ? 1 : 5;
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              updateColor({ ...hsva, s: hsva.s - delta });
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              updateColor({ ...hsva, s: hsva.s + delta });
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              updateColor({ ...hsva, v: hsva.v + delta });
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              updateColor({ ...hsva, v: hsva.v - delta });
            } else if (e.key === "Home") {
              e.preventDefault();
              updateColor({ ...hsva, s: 0 });
            } else if (e.key === "End") {
              e.preventDefault();
              updateColor({ ...hsva, s: 100 });
            } else if (e.key === "PageUp") {
              e.preventDefault();
              updateColor({ ...hsva, v: hsva.v + 15 });
            } else if (e.key === "PageDown") {
              e.preventDefault();
              updateColor({ ...hsva, v: hsva.v - 15 });
            }
          }}
          style={{ backgroundColor: `hsl(${hsva.h} 100% 50%)` }}
          className="tone-focus relative h-36 w-full cursor-crosshair touch-none overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)]"
        >
          <div
            aria-hidden="true"
            style={{
              backgroundImage: "linear-gradient(to right, hsl(0 0% 100%), transparent)",
            }}
            className="pointer-events-none absolute inset-0"
          />
          <div
            aria-hidden="true"
            style={{
              backgroundImage: "linear-gradient(to top, hsl(0 0% 0%), transparent)",
            }}
            className="pointer-events-none absolute inset-0"
          />
          <span
            aria-hidden="true"
            style={{
              left: `${hsva.s}%`,
              top: `${100 - hsva.v}%`,
              backgroundColor: opaqueCss,
              scale: activeKnob === "sv" && motionMode === "normal" ? "1.18" : "1",
            }}
            className="pointer-events-none absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-sm)] transition-[scale] duration-[var(--tone-dur-press-in)] ease-[var(--tone-ease-out)]"
          />
        </div>

        <div className="flex items-center gap-2.5">
          <div className="min-w-0 flex-1 space-y-2">
            <div
              ref={hueTrackRef}
              role="slider"
              tabIndex={0}
              aria-label={isZh ? "色相" : "Hue"}
              aria-valuemin={0}
              aria-valuemax={360}
              aria-valuenow={Math.round(hsva.h)}
              onPointerDown={(e) => {
                if (e.pointerType === "mouse" && e.button !== 0) return;
                e.preventDefault();
                activePointerRef.current = { kind: "hue", id: e.pointerId };
                setActiveKnob("hue");
                try {
                  e.currentTarget.setPointerCapture?.(e.pointerId);
                } catch {
                  // Ignore synthetic pointer events
                }
                handleHuePointer(e.clientX);
              }}
              onPointerMove={(e) => {
                if (
                  activePointerRef.current?.kind !== "hue" ||
                  activePointerRef.current.id !== e.pointerId
                ) {
                  return;
                }
                handleHuePointer(e.clientX);
              }}
              onPointerUp={releaseColorPointer}
              onPointerCancel={releaseColorPointer}
              onLostPointerCapture={handleLostPointerCapture}
              onDragStart={(e) => e.preventDefault()}
              onKeyDown={(e) => {
                const delta = e.shiftKey ? 1 : 10;
                if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
                  e.preventDefault();
                  updateColor({ ...hsva, h: hsva.h - delta });
                } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
                  e.preventDefault();
                  updateColor({ ...hsva, h: hsva.h + delta });
                } else if (e.key === "Home") {
                  e.preventDefault();
                  updateColor({ ...hsva, h: 0 });
                } else if (e.key === "End") {
                  e.preventDefault();
                  updateColor({ ...hsva, h: 360 });
                } else if (e.key === "PageUp") {
                  e.preventDefault();
                  updateColor({ ...hsva, h: hsva.h + 30 });
                } else if (e.key === "PageDown") {
                  e.preventDefault();
                  updateColor({ ...hsva, h: hsva.h - 30 });
                }
              }}
              style={{
                backgroundImage:
                  "linear-gradient(to right, hsl(0 100% 50%), hsl(60 100% 50%), hsl(120 100% 50%), hsl(180 100% 50%), hsl(240 100% 50%), hsl(300 100% 50%), hsl(360 100% 50%))",
              }}
              className="tone-focus relative h-3 w-full cursor-pointer touch-none rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)]"
            >
              <span
                aria-hidden="true"
                style={{
                  left: `${(hsva.h / 360) * 100}%`,
                  backgroundColor: `hsl(${hsva.h} 100% 50%)`,
                  scale: activeKnob === "hue" && motionMode === "normal" ? "1.18" : "1",
                }}
                className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-sm)] transition-[scale] duration-[var(--tone-dur-press-in)] ease-[var(--tone-ease-out)]"
              />
            </div>

            {showAlpha && (
              <div
                ref={alphaTrackRef}
                role="slider"
                tabIndex={0}
                aria-label={isZh ? "不透明度" : "Opacity"}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(hsva.a * 100)}
                aria-valuetext={`${Math.round(hsva.a * 100)}%`}
                onPointerDown={(e) => {
                  if (e.pointerType === "mouse" && e.button !== 0) return;
                  e.preventDefault();
                  activePointerRef.current = { kind: "alpha", id: e.pointerId };
                  setActiveKnob("alpha");
                  try {
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                  } catch {
                    // Ignore synthetic pointer events
                  }
                  handleAlphaPointer(e.clientX);
                }}
                onPointerMove={(e) => {
                  if (
                    activePointerRef.current?.kind !== "alpha" ||
                    activePointerRef.current.id !== e.pointerId
                  ) {
                    return;
                  }
                  handleAlphaPointer(e.clientX);
                }}
                onPointerUp={releaseColorPointer}
                onPointerCancel={releaseColorPointer}
                onLostPointerCapture={handleLostPointerCapture}
                onDragStart={(e) => e.preventDefault()}
                onKeyDown={(e) => {
                  const delta = e.shiftKey ? 0.01 : 0.05;
                  if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
                    e.preventDefault();
                    updateColor({ ...hsva, a: hsva.a - delta });
                  } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
                    e.preventDefault();
                    updateColor({ ...hsva, a: hsva.a + delta });
                  } else if (e.key === "Home") {
                    e.preventDefault();
                    updateColor({ ...hsva, a: 0 });
                  } else if (e.key === "End") {
                    e.preventDefault();
                    updateColor({ ...hsva, a: 1 });
                  } else if (e.key === "PageUp") {
                    e.preventDefault();
                    updateColor({ ...hsva, a: hsva.a + 0.1 });
                  } else if (e.key === "PageDown") {
                    e.preventDefault();
                    updateColor({ ...hsva, a: hsva.a - 0.1 });
                  }
                }}
                style={COLOR_PICKER_CHECKERBOARD_STYLE}
                className="tone-focus relative h-3 w-full cursor-pointer touch-none overflow-visible rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)]"
              >
                <div
                  aria-hidden="true"
                  style={{
                    backgroundImage: `linear-gradient(to right, transparent, ${opaqueCss})`,
                  }}
                  className="pointer-events-none absolute inset-0 rounded-[var(--tone-radius-pill)]"
                />
                <span
                  aria-hidden="true"
                  style={{
                    left: `${hsva.a * 100}%`,
                    backgroundColor: previewCss,
                    scale: activeKnob === "alpha" && motionMode === "normal" ? "1.18" : "1",
                  }}
                  className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-sm)] transition-[scale] duration-[var(--tone-dur-press-in)] ease-[var(--tone-ease-out)]"
                />
              </div>
            )}
          </div>

          {hasEyeDropper && (
            <button
              type="button"
              data-slot="color-picker-eyedropper"
              onClick={() => void handleEyeDropper()}
              aria-label={isZh ? "屏幕吸管取色" : "Pick color from screen"}
              className="tone-icon-btn tone-pressable tone-press-icon tone-focus inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              <Pipette size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </button>
          )}
        </div>

        <div className="space-y-1.5">
          <LayoutGroup id={formatPillId}>
            <div
              role="radiogroup"
              aria-label={isZh ? "颜色格式" : "Color format"}
              className="grid grid-cols-3 gap-0.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-1"
            >
              {(["hex", "rgb", "oklch"] as const).map((fmt, fmtIdx, fmtList) => {
                const active = activeFormat === fmt;
                return (
                  // biome-ignore lint/a11y/useSemanticElements: custom segmented format radio pill with spring indicator
                  <button
                    key={fmt}
                    ref={(el) => {
                      formatRefs.current[fmtIdx] = el;
                    }}
                    type="button"
                    role="radio"
                    tabIndex={active ? 0 : -1}
                    aria-checked={active}
                    onClick={() => switchFormat(fmt)}
                    onKeyDown={(e) => {
                      let nextIdx: number | null = null;
                      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                        nextIdx = (fmtIdx + 1) % fmtList.length;
                      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                        nextIdx = (fmtIdx - 1 + fmtList.length) % fmtList.length;
                      } else if (e.key === "Home") {
                        nextIdx = 0;
                      } else if (e.key === "End") {
                        nextIdx = fmtList.length - 1;
                      }
                      if (nextIdx !== null) {
                        const nextFmt = fmtList[nextIdx];
                        if (nextFmt) {
                          e.preventDefault();
                          switchFormat(nextFmt);
                          formatRefs.current[nextIdx]?.focus();
                        }
                      }
                    }}
                    style={{ fontFamily: "var(--tone-font-mono)" }}
                    className={toneCn(
                      "tone-focus relative h-7 cursor-pointer rounded-[var(--tone-radius-sm)] text-[length:var(--tone-text-sm)] font-medium transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                      active
                        ? "text-[var(--tone-ink)]"
                        : "text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]",
                    )}
                  >
                    {active && (
                      <motion.span
                        layoutId="tone-color-fmt-pill"
                        aria-hidden="true"
                        transition={resolveToneTransition(TONE_SPRING_SNAPPY, motionMode)}
                        className="pointer-events-none absolute inset-0 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-xs)]"
                      />
                    )}
                    <span className="relative z-10">{fmt.toUpperCase()}</span>
                  </button>
                );
              })}
            </div>
          </LayoutGroup>

          <div className="flex items-center gap-1.5">
            <input
              type="text"
              data-slot="color-picker-input"
              value={draftInput}
              aria-label={isZh ? "颜色值输入" : "Color value input"}
              onChange={(e) => setDraftInput(e.target.value)}
              onBlur={commitDraftInput}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitDraftInput();
                } else if (e.key === "Escape") {
                  setDraftInput(formattedValue);
                }
              }}
              style={{ fontFamily: "var(--tone-font-mono)" }}
              className="tone-input tone-tabular h-8 min-w-0 flex-1 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] px-3 text-[16px] text-[var(--tone-ink)] transition-[border-color,box-shadow] duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] outline-none focus:border-[var(--tone-accent)] focus:shadow-[var(--tone-shadow-focus)] sm:text-[length:var(--tone-text-sm)]"
            />
            {showCopy && (
              <button
                type="button"
                data-slot="color-picker-copy"
                onClick={() => void handleCopy()}
                aria-label={
                  copied ? (isZh ? "已复制" : "Copied") : isZh ? "复制色值" : "Copy color"
                }
                className="tone-icon-btn tone-pressable tone-press-icon tone-focus inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border-control)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
              >
                <ToneIconCopy size={13} active={copied} />
              </button>
            )}
          </div>
        </div>

        {resolvedSwatches.length > 0 && (
          <div className="space-y-1.5 border-t border-[var(--tone-border-subtle)] pt-2.5">
            <div className="grid grid-cols-10 gap-1.5">
              {(() => {
                const seen = new Map<string, number>();
                return resolvedSwatches.map((swatch) => {
                  const parsedSwatch = parseColorPickerString(swatch.value);
                  if (!parsedSwatch) return null;
                  const swatchCss = hsvaToCssColor(parsedSwatch);
                  const swatchHex = formatColorPickerOutput(parsedSwatch, "hex", false);
                  const currentHex = formatColorPickerOutput(hsva, "hex", false);
                  const active = swatchHex === currentHex;
                  const baseKey = `${swatch.value}::${swatch.label ?? ""}`;
                  const occurrence = seen.get(baseKey) ?? 0;
                  seen.set(baseKey, occurrence + 1);
                  const swatchKey = occurrence === 0 ? baseKey : `${baseKey}#${occurrence}`;
                  return (
                    <button
                      key={swatchKey}
                      type="button"
                      data-slot="color-picker-swatch"
                      title={swatch.label ?? swatchHex}
                      aria-label={swatch.label ?? swatchHex}
                      aria-pressed={active}
                      onClick={() => {
                        triggerToneHaptic("selection");
                        triggerToneSound("tick");
                        updateColor({ ...parsedSwatch, a: showAlpha ? parsedSwatch.a : 1 });
                      }}
                      style={COLOR_PICKER_CHECKERBOARD_STYLE}
                      className={toneCn(
                        "tone-focus relative h-5 w-5 cursor-pointer overflow-hidden rounded-[var(--tone-radius-sm)] border transition-transform duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] hover:scale-110 motion-reduce:hover:scale-100",
                        active
                          ? "border-[var(--tone-ink)] ring-1 ring-[var(--tone-ink)]"
                          : "border-[var(--tone-border-strong)]",
                      )}
                    >
                      <span
                        style={{ backgroundColor: swatchCss }}
                        className="absolute inset-0 block"
                      />
                    </button>
                  );
                });
              })()}
            </div>
          </div>
        )}
      </div>
    );

    return (
      <div className="min-w-0">
        {name && (
          <input
            type="hidden"
            name={name}
            value={formattedValue}
            disabled={disabled}
            required={required}
          />
        )}
        {useSheet ? (
          <>
            {triggerButton}
            <ToneSheet
              open={disabled ? false : open}
              onClose={() => setOpen(false)}
              side="bottom"
              title={sheetTitle}
              locale={locale}
              disableNativeOverlayMask={disableNativeOverlayMask}
            >
              {pickerPanel}
            </ToneSheet>
          </>
        ) : (
          <TonePopover
            open={disabled ? false : open}
            onOpenChange={(next) => {
              if (!disabled) setOpen(next);
            }}
            side="bottom"
            align="start"
            disableNativeOverlayMask={disableNativeOverlayMask}
            className="w-[min(264px,calc(100vw-16px))] p-3"
            trigger={triggerButton}
          >
            {pickerPanel}
          </TonePopover>
        )}
        <ToneCollapse open={showInlineError} unmountOnExit>
          {renderedError && (
            <p
              id={inlineErrorId}
              role="alert"
              className="pt-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-danger-ink)]"
            >
              {renderedError}
            </p>
          )}
        </ToneCollapse>
      </div>
    );
  },
);

ToneColorPicker.displayName = "ToneColorPicker";

export const ColorPicker = ToneColorPicker;
export type ColorFormat = ToneColorFormat;
export type ColorSwatch = ToneColorSwatch;
export type ColorPickerProps = ToneColorPickerProps;
