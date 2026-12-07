"use client";

import { Slider as BaseSlider } from "@base-ui/react/slider";
import * as React from "react";
import {
  getToneLiquidEngine,
  isToneLiquidOpticsRestricted,
  stepToneSpring,
  TONE_LIQUID_DESIGN_HEIGHT,
  TONE_LIQUID_SPRINGS,
  type ToneLiquidRgb,
  type ToneLiquidSpring,
  type ToneLiquidView,
  toneLiquidClamp,
  toneLiquidLerp,
  toneLiquidSurfaceColorOf,
} from "./glass";
import { toneCn } from "./utils";

export type ToneSliderValue = number | [number, number];

export interface ToneSliderProps<T extends ToneSliderValue = number> {
  /** Single scalar or `[min, max]` dual-thumb range value. */
  value?: T;
  defaultValue?: T;
  onValueChange?: (val: T) => void;
  min?: number;
  max?: number;
  step?: number;
  marks?: ReadonlyArray<number | { value: number; label?: string }>;
  /** Slider axis orientation (default `"horizontal"`). */
  orientation?: "horizontal" | "vertical";
  /** Visual housing: `"default"` bare track or `"capsule"` tactile floating pill instrument. */
  variant?: "default" | "capsule";
  /** Physical-quantity continuous spectrum gradient on track (`"kelvin"`, `"daylight"`, or CSS gradient). */
  trackGradient?: "none" | "kelvin" | "daylight" | (string & {});
  /** Icon rendered at the low (`min`) end of the capsule (left horizontally, bottom vertically). */
  startIcon?: React.ReactNode;
  /** Icon rendered at the high (`max`) end of the capsule (right horizontally, top vertically). */
  endIcon?: React.ReactNode;
  /** Track length in vertical orientation (px or CSS length, default `168`). */
  length?: number | string;
  tone?: "primary" | "accent";
  label?: string;
  formatValue?: (v: number) => string;
  showValue?: boolean;
  /** Show a floating value bubble above the active thumb(s) while dragging (default `true`). */
  showDragTooltip?: boolean;
  disabled?: boolean;
  id?: string;
  name?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  className?: string;
}

function resolveSliderGradient(
  trackGradient: ToneSliderProps["trackGradient"],
  isVertical: boolean,
): string | undefined {
  if (!trackGradient || trackGradient === "none") return undefined;
  const dir = isVertical ? "180deg" : "90deg";
  if (trackGradient === "kelvin") {
    return isVertical
      ? `linear-gradient(${dir}, var(--tone-spectrum-cool) 0%, var(--tone-spectrum-mid) 48%, var(--tone-spectrum-warm) 100%)`
      : `linear-gradient(${dir}, var(--tone-spectrum-warm) 0%, var(--tone-spectrum-mid) 50%, var(--tone-spectrum-cool) 100%)`;
  }
  if (trackGradient === "daylight") {
    return isVertical
      ? `linear-gradient(${dir}, var(--tone-spectrum-warm) 0%, var(--tone-spectrum-mid) 100%)`
      : `linear-gradient(${dir}, var(--tone-spectrum-mid) 0%, var(--tone-spectrum-warm) 100%)`;
  }
  return trackGradient;
}

function sliderRgbCss(c: ToneLiquidRgb): string {
  return `rgb(${Math.round(c[0] * 255)}, ${Math.round(c[1] * 255)}, ${Math.round(c[2] * 255)})`;
}

function paintSliderCanvasTrack(
  back: CanvasRenderingContext2D,
  w: number,
  h: number,
  isVertical: boolean,
  p0: number,
  p1: number,
  isRange: boolean,
  trackCol: string,
  fillCol: string,
  trackGradient: ToneSliderProps["trackGradient"],
) {
  const th = 6;
  if (isVertical) {
    const tx = (w - th) / 2;
    back.beginPath();
    back.roundRect(tx, 0, th, h, th / 2);
    if (trackGradient === "kelvin" || trackGradient === "daylight") {
      const grad = back.createLinearGradient(0, 0, 0, h);
      if (trackGradient === "kelvin") {
        grad.addColorStop(0, "#7dd3fc");
        grad.addColorStop(0.5, "#f8fafc");
        grad.addColorStop(1, "#fbbf24");
      } else {
        grad.addColorStop(0, "#fbbf24");
        grad.addColorStop(1, "#f8fafc");
      }
      back.fillStyle = grad;
      back.fill();
      return;
    }
    back.fillStyle = trackCol;
    back.fill();
    const yBottom = h * (1 - (isRange ? p0 : 0));
    const yTop = h * (1 - (isRange ? p1 : p0));
    back.beginPath();
    back.roundRect(tx, yTop, th, Math.max(th, yBottom - yTop), th / 2);
    back.fillStyle = fillCol;
    back.fill();
    return;
  }

  const ty = (h - th) / 2;
  back.beginPath();
  back.roundRect(0, ty, w, th, th / 2);
  if (trackGradient === "kelvin" || trackGradient === "daylight") {
    const grad = back.createLinearGradient(0, 0, w, 0);
    if (trackGradient === "kelvin") {
      grad.addColorStop(0, "#fbbf24");
      grad.addColorStop(0.5, "#f8fafc");
      grad.addColorStop(1, "#7dd3fc");
    } else {
      grad.addColorStop(0, "#f8fafc");
      grad.addColorStop(1, "#fbbf24");
    }
    back.fillStyle = grad;
    back.fill();
    return;
  }
  back.fillStyle = trackCol;
  back.fill();
  const xStart = isRange ? p0 * w : 0;
  const xEnd = (isRange ? p1 : p0) * w;
  back.beginPath();
  back.roundRect(xStart, ty, Math.max(th, xEnd - xStart), th, th / 2);
  back.fillStyle = fillCol;
  back.fill();
}

function ToneSliderInner<T extends ToneSliderValue = number>(
  {
    value: controlledValue,
    defaultValue,
    onValueChange,
    min = 0,
    max = 100,
    step = 1,
    marks,
    orientation = "horizontal",
    variant = "default",
    trackGradient = "none",
    startIcon,
    endIcon,
    length = 168,
    tone = "accent",
    label,
    formatValue,
    showValue = true,
    showDragTooltip = true,
    disabled: disabledProp,
    id: idProp,
    name,
    "aria-label": ariaLabelProp,
    "aria-describedby": ariaDescribedbyProp,
    "aria-labelledby": ariaLabelledbyProp,
    className = "",
  }: ToneSliderProps<T>,
  forwardedRef: React.ForwardedRef<HTMLInputElement>,
) {
  const resolvedName = name;
  const autoId = React.useId();
  const id = idProp ?? autoId;
  const effectiveDisabled = Boolean(disabledProp);
  const labelId = `${id}-label`;
  const describedBy = ariaDescribedbyProp || undefined;
  const hasError = false;

  const [dragging, setDragging] = React.useState(false);
  const [activeThumbIdx, setActiveThumbIdx] = React.useState<number | null>(null);
  const [uncontrolledValue, setUncontrolledValue] = React.useState<ToneSliderValue>(() =>
    defaultValue !== undefined ? defaultValue : min,
  );
  const isControlled = controlledValue !== undefined;
  const currentValue: ToneSliderValue = isControlled ? controlledValue : uncontrolledValue;
  const isRange = Array.isArray(currentValue);
  const rangePair: [number, number] = isRange
    ? [currentValue[0], currentValue[1]]
    : [min, currentValue];

  const span = max > min ? max - min : 100;
  const toPct = (v: number) => Math.min(100, Math.max(0, ((v - min) / span) * 100));
  const fmt = (v: number) => (formatValue ? formatValue(v) : String(v));

  const normalizedMarks = React.useMemo(() => {
    if (!marks || marks.length === 0 || max <= min) return [];
    return marks
      .map((m) => (typeof m === "number" ? { value: m, label: undefined } : m))
      .filter((m) => Number.isFinite(m.value) && m.value >= min && m.value <= max)
      .map((m) => ({
        ...m,
        pct: ((m.value - min) / (max - min)) * 100,
      }));
  }, [marks, min, max]);

  const hasMarkLabels = normalizedMarks.some((m) => m.label !== undefined);
  const p0 = isRange ? toPct(rangePair[0]) : toPct(currentValue as number);
  const p1 = isRange ? toPct(rangePair[1]) : p0;
  const mergeRangeBubbles = isRange && Math.abs(p1 - p0) < 16;
  const isVertical = orientation === "vertical";
  const isCapsule = variant === "capsule";
  const resolvedGradient = resolveSliderGradient(trackGradient, isVertical);
  const trackLengthStyle = typeof length === "number" ? `${length}px` : length;

  // Unified singleton WebGL2 expanding crystal lens thumb (supports single & dual-thumb, horizontal & vertical)
  const controlWrapRef = React.useRef<HTMLDivElement | null>(null);
  const canvas0Ref = React.useRef<HTMLCanvasElement | null>(null);
  const canvas1Ref = React.useRef<HTMLCanvasElement | null>(null);
  const stateRef = React.useRef({
    p0: p0 / 100,
    p1: p1 / 100,
    dragging,
    activeThumbIdx,
    isRange,
    isVertical,
    isCapsule,
    tone,
    trackGradient,
  });
  stateRef.current = {
    p0: p0 / 100,
    p1: p1 / 100,
    dragging,
    activeThumbIdx,
    isRange,
    isVertical,
    isCapsule,
    tone,
    trackGradient,
  };

  React.useEffect(() => {
    if (!dragging) return;
    const stop = () => {
      setDragging(false);
      setActiveThumbIdx(null);
    };
    window.addEventListener("pointerup", stop, { passive: true });
    window.addEventListener("pointercancel", stop, { passive: true });
    return () => {
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [dragging]);

  React.useEffect(() => {
    const wrap = controlWrapRef.current;
    const c0 = canvas0Ref.current;
    const ctx0 = c0?.getContext("2d");
    if (!wrap || !c0 || !ctx0 || effectiveDisabled || isToneLiquidOpticsRestricted()) return;
    if (wrap.closest('[data-tone-surface="solid"], [data-tone-surface="crisp"]')) return;
    const engine = getToneLiquidEngine();
    if (!engine) return;

    const createThumbView = (
      thumbIndex: 0 | 1,
      canvas: HTMLCanvasElement,
      ctx: CanvasRenderingContext2D,
    ) => {
      const initP = thumbIndex === 0 ? stateRef.current.p0 : stateRef.current.p1;
      const posSpring: ToneLiquidSpring = { x: initP, v: 0 };
      const liftSpring: ToneLiquidSpring = { x: 0, v: 0 };
      let ready = false;
      let surface: ToneLiquidRgb = [0.925, 0.925, 0.933];
      let fillCol = "#3291ff";
      let trackCol = "#c6c5c9";
      let restThumb: ToneLiquidRgb = [1, 1, 1];
      let isDarkTheme = false;
      let w = 0;
      let h = 0;

      const readLook = () => {
        w = wrap.offsetWidth;
        h = wrap.offsetHeight;
        const s = engine.resolveColor(toneLiquidSurfaceColorOf(wrap.parentElement));
        surface = [s[0], s[1], s[2]];
        isDarkTheme = 0.2126 * surface[0] + 0.7152 * surface[1] + 0.0722 * surface[2] < 0.45;
        trackCol = isDarkTheme ? "#34353b" : "#c6c5c9";
        restThumb = isDarkTheme ? [0.915, 0.922, 0.937] : [1, 1, 1];
        fillCol =
          stateRef.current.tone === "accent" ? "#3291ff" : isDarkTheme ? "#fafafa" : "#09090b";
      };

      const view: ToneLiquidView = {
        canvas,
        ctx,
        dirty: true,
        visible: true,
        step: (dt, still) => {
          const st = stateRef.current;
          const tp = thumbIndex === 0 ? st.p0 : st.p1;
          const isThisDragging =
            st.dragging &&
            (!st.isRange || st.activeThumbIdx === thumbIndex || st.activeThumbIdx === null);
          const tl = isThisDragging ? 1 : 0;
          if (still) {
            posSpring.x = tp;
            liftSpring.x = tl;
            posSpring.v = liftSpring.v = 0;
            return false;
          }
          const a = stepToneSpring(
            posSpring,
            tp,
            isThisDragging ? TONE_LIQUID_SPRINGS.drag : TONE_LIQUID_SPRINGS.slide,
            dt,
          );
          const b = stepToneSpring(liftSpring, tl, TONE_LIQUID_SPRINGS.press, dt);
          return a || b;
        },
        lens: (refresh) => {
          if (refresh || w < 2 || h < 2) readLook();
          if (w < 2 || h < 2) return null;
          const st = stateRef.current;
          const t = toneLiquidClamp(liftSpring.x);
          const p = toneLiquidClamp(posSpring.x);
          const padX = 34;
          const padY = 26;
          const rect = wrap.getBoundingClientRect();
          const speedStretch = toneLiquidClamp(Math.abs(posSpring.v) * 0.07, 0, 0.18) * t;

          let thumbW: number;
          let thumbH: number;
          let cxLocal: number;
          let cyLocal: number;
          if (st.isVertical) {
            const restW = st.isCapsule ? 18 : 20;
            const restH = st.isCapsule ? 26 : 28;
            thumbW = toneLiquidLerp(restW, restW * 1.5, t) * (1 - speedStretch * 0.45);
            thumbH = toneLiquidLerp(restH, restH * 1.5, t) * (1 + speedStretch);
            cxLocal = w / 2;
            cyLocal = h - (restH / 2 + p * Math.max(1, h - restH));
          } else {
            const restW = 34;
            const restH = 22;
            thumbW = toneLiquidLerp(restW, restW * 1.55, t) * (1 + speedStretch);
            thumbH = toneLiquidLerp(restH, restH * 1.52, t) * (1 - speedStretch * 0.45);
            cxLocal = restW / 2 + p * Math.max(1, w - restW);
            cyLocal = h / 2;
          }
          const unit = (Math.min(thumbW, thumbH) / TONE_LIQUID_DESIGN_HEIGHT) * 1.35;

          return {
            left: -padX,
            top: -padY,
            width: w + padX * 2,
            height: h + padY * 2,
            unit,
            cx: padX + cxLocal,
            cy: padY + cyLocal,
            hx: thumbW / 2,
            hy: thumbH / 2,
            radius: Math.min(thumbW, thumbH) / 2,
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
                back.fillStyle = sliderRgbCss(surface);
                back.fillRect(-padX, -padY, w + padX * 2, h + padY * 2);
                paintSliderCanvasTrack(
                  back,
                  w,
                  h,
                  st.isVertical,
                  st.p0,
                  st.p1,
                  st.isRange,
                  trackCol,
                  fillCol,
                  st.trackGradient,
                );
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
            screenY: rect.top + cyLocal,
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
      return view;
    };

    const views: ToneLiquidView[] = [createThumbView(0, c0, ctx0)];
    if (isRange) {
      const c1 = canvas1Ref.current;
      const ctx1 = c1?.getContext("2d");
      if (c1 && ctx1) {
        views.push(createThumbView(1, c1, ctx1));
      }
    }

    const wakeDirty = () => {
      for (const v of views) v.dirty = true;
      engine.wake();
    };
    const ro = new ResizeObserver(wakeDirty);
    ro.observe(wrap);
    // Re-bind views when geometry/tone/gradient configuration changes.
    void isVertical;
    void isCapsule;
    void tone;
    void trackGradient;
    for (const v of views) engine.add(v);
    return () => {
      for (const v of views) engine.remove(v);
      ro.disconnect();
      delete wrap.dataset.toneSliderReady;
    };
  }, [effectiveDisabled, isRange, isVertical, isCapsule, tone, trackGradient]);

  React.useEffect(() => {
    void p0;
    void p1;
    void dragging;
    void activeThumbIdx;
    getToneLiquidEngine()?.wake();
  }, [p0, p1, dragging, activeThumbIdx]);

  const dragBubbleCls =
    "tone-glass-floating tone-tabular absolute rounded-[var(--tone-radius-pill)] border px-2 py-0.5 text-[length:var(--tone-text-xs)] font-semibold whitespace-nowrap text-[var(--tone-ink)]";

  const sliderRoot = (
    <div
      ref={controlWrapRef}
      style={isVertical ? { height: trackLengthStyle } : undefined}
      className={toneCn(
        "relative flex items-center justify-center overflow-visible",
        isVertical ? "w-8" : "h-8 w-full",
      )}
    >
      <canvas
        ref={canvas0Ref}
        data-tone-glass-skip=""
        tabIndex={-1}
        style={{
          position: "absolute",
          zIndex: 15,
          maxWidth: "none",
          pointerEvents: "none",
          width: 0,
          height: 0,
        }}
      />
      {isRange && (
        <canvas
          ref={canvas1Ref}
          data-tone-glass-skip=""
          tabIndex={-1}
          style={{
            position: "absolute",
            zIndex: 16,
            maxWidth: "none",
            pointerEvents: "none",
            width: 0,
            height: 0,
          }}
        />
      )}
      <BaseSlider.Root
        orientation={orientation}
        value={isRange ? rangePair : (currentValue as number)}
        min={min}
        max={max}
        step={step}
        disabled={effectiveDisabled}
        name={resolvedName}
        onValueChange={(next) => {
          if (isRange) {
            const arr = Array.isArray(next) ? next : [rangePair[0], next];
            const a = typeof arr[0] === "number" && Number.isFinite(arr[0]) ? arr[0] : rangePair[0];
            const b = typeof arr[1] === "number" && Number.isFinite(arr[1]) ? arr[1] : rangePair[1];
            const pair: [number, number] = a <= b ? [a, b] : [b, a];
            if (!isControlled) setUncontrolledValue(pair);
            onValueChange?.(pair as T);
          } else {
            const v = Array.isArray(next) ? next[0] : next;
            if (typeof v === "number" && Number.isFinite(v)) {
              if (!isControlled) setUncontrolledValue(v);
              onValueChange?.(v as T);
            }
          }
        }}
        className={isVertical ? "flex h-full flex-col items-center" : "w-full"}
      >
        <BaseSlider.Control
          onPointerDown={() => {
            if (!effectiveDisabled) setDragging(true);
          }}
          onPointerUp={() => {
            setDragging(false);
            setActiveThumbIdx(null);
          }}
          onPointerCancel={() => {
            setDragging(false);
            setActiveThumbIdx(null);
          }}
          style={isVertical ? { height: "100%" } : undefined}
          className={toneCn(
            "tone-slider-input relative flex touch-none items-center justify-center select-none",
            isVertical ? "w-6 flex-col py-1" : "h-6 w-full",
            effectiveDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
          )}
        >
          {showDragTooltip && dragging && !effectiveDisabled && (
            <div
              aria-hidden="true"
              className={toneCn(
                "pointer-events-none absolute z-20",
                isVertical ? "inset-y-0 -left-3" : "inset-x-0 -top-8",
              )}
            >
              {isRange ? (
                mergeRangeBubbles ? (
                  <span
                    style={
                      isVertical ? { bottom: `${(p0 + p1) / 2}%` } : { left: `${(p0 + p1) / 2}%` }
                    }
                    className={toneCn(
                      dragBubbleCls,
                      isVertical ? "right-0 translate-y-1/2" : "-translate-x-1/2",
                    )}
                  >
                    {fmt(rangePair[0])} – {fmt(rangePair[1])}
                  </span>
                ) : (
                  <>
                    <span
                      style={isVertical ? { bottom: `${p0}%` } : { left: `${p0}%` }}
                      className={toneCn(
                        dragBubbleCls,
                        isVertical ? "right-0 translate-y-1/2" : "-translate-x-1/2",
                      )}
                    >
                      {fmt(rangePair[0])}
                    </span>
                    <span
                      style={isVertical ? { bottom: `${p1}%` } : { left: `${p1}%` }}
                      className={toneCn(
                        dragBubbleCls,
                        isVertical ? "right-0 translate-y-1/2" : "-translate-x-1/2",
                      )}
                    >
                      {fmt(rangePair[1])}
                    </span>
                  </>
                )
              ) : (
                <span
                  style={isVertical ? { bottom: `${p0}%` } : { left: `${p0}%` }}
                  className={toneCn(
                    dragBubbleCls,
                    isVertical ? "right-0 translate-y-1/2" : "-translate-x-1/2",
                  )}
                >
                  {fmt(currentValue as number)}
                </span>
              )}
            </div>
          )}

          <BaseSlider.Track
            style={resolvedGradient ? { backgroundImage: resolvedGradient } : undefined}
            className={toneCn(
              "relative overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-switch-track)]",
              isVertical ? "h-full w-1.5" : "h-1.5 w-full",
              hasError && "ring-1 ring-[var(--tone-danger)]",
            )}
          >
            {!resolvedGradient && (
              <BaseSlider.Indicator
                className={toneCn(
                  "rounded-[var(--tone-radius-pill)]",
                  isVertical ? "w-full" : "h-full",
                  tone === "accent"
                    ? "bg-[var(--tone-control-accent,#3291ff)]"
                    : "bg-[var(--tone-primary)]",
                )}
              />
            )}
          </BaseSlider.Track>

          {isRange ? (
            <>
              <BaseSlider.Thumb
                index={0}
                id={id}
                inputRef={forwardedRef}
                aria-label={ariaLabelProp ? `${ariaLabelProp} min` : undefined}
                aria-describedby={describedBy}
                aria-labelledby={ariaLabelledbyProp ?? (label ? labelId : undefined)}
                data-dragging={
                  dragging && (activeThumbIdx === 0 || activeThumbIdx === null) ? "true" : undefined
                }
                data-orientation={orientation}
                data-tone={tone}
                onPointerDown={() => setActiveThumbIdx(0)}
                onBlur={() => {
                  setDragging(false);
                  setActiveThumbIdx(null);
                }}
                className={toneCn(
                  "tone-slider-thumb tone-focus origin-center rounded-full outline-none [[data-tone-slider-ready='true']_&]:opacity-0",
                  isVertical && isCapsule ? "h-5 w-4" : "h-[18px] w-[18px]",
                )}
              />
              <BaseSlider.Thumb
                index={1}
                aria-label={ariaLabelProp ? `${ariaLabelProp} max` : undefined}
                aria-describedby={describedBy}
                aria-labelledby={ariaLabelledbyProp ?? (label ? labelId : undefined)}
                data-dragging={
                  dragging && (activeThumbIdx === 1 || activeThumbIdx === null) ? "true" : undefined
                }
                data-orientation={orientation}
                data-tone={tone}
                onPointerDown={() => setActiveThumbIdx(1)}
                onBlur={() => {
                  setDragging(false);
                  setActiveThumbIdx(null);
                }}
                className={toneCn(
                  "tone-slider-thumb tone-focus origin-center rounded-full outline-none [[data-tone-slider-ready='true']_&]:opacity-0",
                  isVertical && isCapsule ? "h-5 w-4" : "h-[18px] w-[18px]",
                )}
              />
            </>
          ) : (
            <BaseSlider.Thumb
              id={id}
              inputRef={forwardedRef}
              aria-label={ariaLabelProp}
              aria-describedby={describedBy}
              aria-labelledby={ariaLabelledbyProp ?? (label ? labelId : undefined)}
              data-dragging={dragging ? "true" : undefined}
              data-orientation={orientation}
              data-tone={tone}
              onBlur={() => setDragging(false)}
              className={toneCn(
                "tone-slider-thumb tone-focus origin-center rounded-full outline-none [[data-tone-slider-ready='true']_&]:opacity-0",
                isVertical && isCapsule ? "h-5 w-4" : "h-[18px] w-[18px]",
              )}
            />
          )}
        </BaseSlider.Control>
      </BaseSlider.Root>
    </div>
  );

  if (isCapsule) {
    return (
      <div
        className={toneCn(
          isVertical ? "inline-flex flex-col items-center gap-2" : "w-full min-w-0 space-y-2",
          className,
        )}
      >
        {(label || (showValue && !isVertical)) && (
          <div
            className={toneCn(
              "flex items-center gap-2 text-[length:var(--tone-text-sm)]",
              isVertical ? "justify-center" : "justify-between",
            )}
          >
            {label ? (
              <label id={labelId} htmlFor={id} className="font-medium text-[var(--tone-ink)]">
                {label}
              </label>
            ) : (
              <span />
            )}
            {showValue && !isVertical && (
              <span className="tone-tabular font-semibold text-[var(--tone-ink)]">
                {isRange
                  ? `${fmt(rangePair[0])} – ${fmt(rangePair[1])}`
                  : fmt(currentValue as number)}
              </span>
            )}
          </div>
        )}
        <div
          className={toneCn(
            "inline-flex items-center justify-center overflow-visible rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-black/[0.045] dark:bg-white/[0.06]",
            isVertical ? "flex-col gap-2.5 px-2.5 py-3" : "w-full gap-3 px-3.5 py-2",
          )}
        >
          {isVertical ? (
            <>
              {endIcon && (
                <span aria-hidden="true" className="shrink-0 text-[var(--tone-ink-muted)]">
                  {endIcon}
                </span>
              )}
              {sliderRoot}
              {startIcon && (
                <span aria-hidden="true" className="shrink-0 text-[var(--tone-ink-muted)]">
                  {startIcon}
                </span>
              )}
            </>
          ) : (
            <>
              {startIcon && (
                <span aria-hidden="true" className="shrink-0 text-[var(--tone-ink-muted)]">
                  {startIcon}
                </span>
              )}
              <div className="min-w-0 flex-1">{sliderRoot}</div>
              {endIcon && (
                <span aria-hidden="true" className="shrink-0 text-[var(--tone-ink-muted)]">
                  {endIcon}
                </span>
              )}
            </>
          )}
        </div>
        {showValue && isVertical && (
          <span className="tone-tabular text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
            {isRange ? `${fmt(rangePair[0])} – ${fmt(rangePair[1])}` : fmt(currentValue as number)}
          </span>
        )}
      </div>
    );
  }

  return (
    <div
      className={toneCn(
        isVertical ? "inline-flex flex-col items-center gap-2" : "w-full min-w-0 space-y-2",
        className,
      )}
    >
      {(label || showValue) && (
        <div
          className={toneCn(
            "flex items-center gap-2 text-[length:var(--tone-text-sm)]",
            isVertical ? "justify-center" : "justify-between",
          )}
        >
          {label ? (
            <label id={labelId} htmlFor={id} className="font-medium text-[var(--tone-ink)]">
              {label}
            </label>
          ) : (
            <span />
          )}
          {showValue && (
            <span className="tone-tabular font-semibold text-[var(--tone-ink)]">
              {isRange
                ? `${fmt(rangePair[0])} – ${fmt(rangePair[1])}`
                : fmt(currentValue as number)}
            </span>
          )}
        </div>
      )}
      {sliderRoot}
      {!isVertical && normalizedMarks.length > 0 && (
        <div
          aria-hidden="true"
          className={toneCn("relative w-full select-none", hasMarkLabels ? "h-5" : "h-2")}
        >
          {normalizedMarks.map((mark) => {
            const passed = isRange
              ? mark.value >= rangePair[0] && mark.value <= rangePair[1]
              : (currentValue as number) >= mark.value;
            return (
              <div
                key={mark.value}
                style={{ left: `${mark.pct}%` }}
                className="absolute top-0 flex -translate-x-1/2 flex-col items-center gap-0.5"
              >
                <span
                  className={toneCn(
                    "block h-1.5 w-px transition-colors duration-[var(--tone-dur-micro)]",
                    passed ? "bg-[var(--tone-ink)]" : "bg-[var(--tone-border-strong)]",
                  )}
                />
                {mark.label !== undefined && (
                  <span
                    style={{ fontFamily: "var(--tone-font-mono)" }}
                    className={toneCn(
                      "tone-tabular text-[length:var(--tone-text-2xs)] leading-none whitespace-nowrap",
                      passed
                        ? "font-medium text-[var(--tone-ink)]"
                        : "text-[var(--tone-ink-faint)]",
                    )}
                  >
                    {mark.label}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export const ToneSlider = React.forwardRef(ToneSliderInner) as <T extends ToneSliderValue = number>(
  props: ToneSliderProps<T> & { ref?: React.Ref<HTMLInputElement> },
) => React.ReactElement;

export const Slider = ToneSlider;
export type SliderProps<T extends ToneSliderValue = number> = ToneSliderProps<T>;
export type SliderValue = ToneSliderValue;
