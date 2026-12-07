"use client";

import { Switch as BaseSwitch } from "@base-ui/react/switch";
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
import { toneCn, triggerToneHaptic, triggerToneSound } from "./utils";

export interface ToneSwitchProps {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  label?: string;
  description?: string;
  tone?: "primary" | "accent";
  disabled?: boolean;
  haptic?: boolean;
  sound?: boolean;
  ariaLabel?: string;
  "aria-label"?: string;
  id?: string;
  name?: string;
  value?: string;
  required?: boolean;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "aria-describedby"?: string;
  "aria-labelledby"?: string;
  className?: string;
}

function switchRgbCss(c: ToneLiquidRgb): string {
  return `rgb(${Math.round(c[0] * 255)}, ${Math.round(c[1] * 255)}, ${Math.round(c[2] * 255)})`;
}

function switchMixRgb(a: ToneLiquidRgb, b: ToneLiquidRgb, t: number): ToneLiquidRgb {
  return [
    toneLiquidLerp(a[0], b[0], t),
    toneLiquidLerp(a[1], b[1], t),
    toneLiquidLerp(a[2], b[2], t),
  ];
}

export const ToneSwitch = React.forwardRef<HTMLButtonElement, ToneSwitchProps>(function ToneSwitch(
  {
    checked: controlledChecked,
    defaultChecked = false,
    onCheckedChange,
    label,
    description,
    tone = "accent",
    disabled: disabledProp,
    haptic = true,
    sound = true,
    ariaLabel,
    "aria-label": ariaLabelProp,
    id: idProp,
    name,
    value,
    required: requiredProp,
    "aria-invalid": ariaInvalidProp,
    "aria-describedby": ariaDescribedbyProp,
    "aria-labelledby": ariaLabelledbyProp,
    className = "",
  },
  forwardedRef,
) {
  const resolvedName = name;
  const autoId = React.useId();
  const switchId = idProp ?? autoId;
  const effectiveDisabled = Boolean(disabledProp);
  const effectiveRequired = Boolean(requiredProp);
  const isAriaInvalid = ariaInvalidProp === true || ariaInvalidProp === "true";
  const hasError = isAriaInvalid;
  const describedBy = ariaDescribedbyProp || undefined;
  const resolvedAriaLabel = ariaLabel ?? ariaLabelProp;

  const [uncontrolledChecked, setUncontrolledChecked] = React.useState<boolean>(defaultChecked);
  const [pressed, setPressed] = React.useState(false);
  const isControlled = controlledChecked !== undefined;
  const checked = isControlled ? controlledChecked : uncontrolledChecked;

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
    if (!wrap || !canvas || !ctx || effectiveDisabled || isToneLiquidOpticsRestricted()) return;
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
    let trackW = 40;
    let trackH = 22;

    const readLook = () => {
      const btn = wrap.querySelector<HTMLElement>('[role="switch"]');
      if (btn && btn.offsetWidth >= 24 && btn.offsetHeight >= 14) {
        trackW = btn.offsetWidth;
        trackH = btn.offsetHeight;
      }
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
        const padX = 22;
        const padY = 18;
        const restKnobH = Math.max(16, trackH - 4);
        const restKnobW = Math.min(trackW - 14, Math.max(restKnobH, Math.round(restKnobH * 1.28)));
        const speedStretch =
          toneLiquidClamp(Math.abs(posSpring.v) * 0.055, 0, 0.15) * Math.max(t, 0.35);
        const knobW = toneLiquidLerp(restKnobW, restKnobW * 1.5, t) * (1 + speedStretch);
        const knobH = toneLiquidLerp(restKnobH, restKnobH * 1.5, t) * (1 - speedStretch * 0.4);
        const inset = Math.max(2, (trackH - restKnobH) / 2);
        const cxLocal = toneLiquidLerp(inset + restKnobW / 2, trackW - inset - restKnobW / 2, p);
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
              back.fillStyle = switchRgbCss(surface);
              back.fillRect(-padX, -padY, trackW + padX * 2, trackH + padY * 2);
              back.beginPath();
              back.roundRect(0, 0, trackW, trackH, trackH / 2);
              back.fillStyle = switchRgbCss(switchMixRgb(offTrackRgb, onTrackRgb, p));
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
      delete wrap.dataset.toneSwitchReady;
    };
  }, [effectiveDisabled, tone]);

  React.useEffect(() => {
    void checked;
    void pressed;
    getToneLiquidEngine()?.wake();
  }, [checked, pressed]);

  const toggleButton = (
    <span
      ref={wrapRef}
      className={toneCn(
        "relative inline-flex shrink-0 items-center overflow-visible",
        !label && className,
      )}
    >
      <canvas
        ref={canvasRef}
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
      <BaseSwitch.Root
        ref={forwardedRef as React.Ref<HTMLElement>}
        render={<button type="button" />}
        nativeButton={true}
        id={switchId}
        data-tone={tone}
        checked={checked}
        disabled={effectiveDisabled}
        required={effectiveRequired}
        aria-label={
          ariaLabelledbyProp && !resolvedAriaLabel
            ? undefined
            : (resolvedAriaLabel ?? label ?? "Toggle")
        }
        aria-labelledby={ariaLabelledbyProp}
        aria-describedby={describedBy}
        aria-invalid={hasError ? true : ariaInvalidProp}
        onPointerDown={() => {
          if (!effectiveDisabled) setPressed(true);
        }}
        onPointerUp={() => setPressed(false)}
        onPointerCancel={() => setPressed(false)}
        onPointerLeave={() => setPressed(false)}
        onKeyDown={(e) => {
          if (!effectiveDisabled && (e.key === " " || e.key === "Enter")) setPressed(true);
        }}
        onKeyUp={(e) => {
          if (e.key === " " || e.key === "Enter") setPressed(false);
        }}
        onBlur={() => setPressed(false)}
        onCheckedChange={(next) => {
          if (effectiveDisabled) return;
          if (haptic) triggerToneHaptic("selection");
          if (sound) triggerToneSound(next ? "toggle-on" : "toggle-off");
          if (!isControlled) setUncontrolledChecked(next);
          onCheckedChange?.(next);
        }}
        className={toneCn(
          "tone-switch tone-focus tone-touch-target shrink-0 border transition-colors duration-200",
          checked
            ? tone === "accent"
              ? "border-transparent bg-[var(--tone-control-accent,#3291ff)]"
              : "border-transparent bg-[var(--tone-primary)]"
            : hasError
              ? "border-[var(--tone-danger)] bg-[var(--tone-switch-track)]"
              : "border-transparent bg-[var(--tone-switch-track)]",
          effectiveDisabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
        )}
      >
        <BaseSwitch.Thumb
          aria-hidden="true"
          className="tone-switch-thumb [[data-tone-switch-ready='true']_&]:opacity-0"
        />
      </BaseSwitch.Root>
    </span>
  );

  const hiddenInput =
    resolvedName && checked ? (
      <input type="hidden" name={resolvedName} value={value ?? "on"} disabled={effectiveDisabled} />
    ) : null;

  if (!label) {
    if (!hiddenInput) return toggleButton;
    return (
      <>
        {hiddenInput}
        {toggleButton}
      </>
    );
  }

  return (
    <div
      className={toneCn(
        "inline-flex min-w-0 gap-2.5",
        description ? "items-start" : "items-center",
        className,
      )}
    >
      {hiddenInput}
      <span className={description ? "mt-0.5 inline-flex" : "inline-flex"}>{toggleButton}</span>
      <label
        htmlFor={switchId}
        style={{ fontFamily: "var(--tone-font-sans)" }}
        className={toneCn(
          "min-w-0 select-none",
          effectiveDisabled
            ? "cursor-not-allowed text-[var(--tone-ink-faint)]"
            : "cursor-pointer text-[var(--tone-ink)]",
        )}
      >
        <span className="block truncate text-[length:var(--tone-text-caption)] font-medium">
          {label}
        </span>
        {description && (
          <span className="block text-[length:var(--tone-text-xs)] leading-relaxed text-[var(--tone-ink-muted)]">
            {description}
          </span>
        )}
      </label>
    </div>
  );
});

export const Switch = ToneSwitch;
export type SwitchProps = ToneSwitchProps;
