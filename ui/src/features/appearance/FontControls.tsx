import { type ReactNode, useEffect, useState } from "react";
import { INPUT_BASE } from "../../panel-helpers";

export const CODE_FONT_SUGGESTIONS = ["JetBrains Mono", "SF Mono", "Menlo", "Monaco"];
const LINUX_CODE_FONT_SUGGESTIONS = [
  "Sarasa Mono SC",
  "Noto Sans Mono CJK SC",
  "Noto Sans Mono",
  "JetBrains Mono",
  "Ubuntu Mono",
  "DejaVu Sans Mono",
];

/** Probes locally installed monospace fonts on Linux hosts via the CSS FontFace API. */
export async function installedLinuxCodeFonts(): Promise<string[]> {
  const results = await Promise.all(
    LINUX_CODE_FONT_SUGGESTIONS.map(async (name) => {
      try {
        await new FontFace(name, `local("${name}")`).load();
        return name;
      } catch {
        return null;
      }
    }),
  );
  return results.filter((name): name is string => Boolean(name));
}

/** Labelled two-column appearance setting row. */
export function SettingRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="appearance-row flex items-center justify-between gap-4 py-3 border-b border-ds-hairline">
      <div className="min-w-0">
        <span className="text-base font-medium text-strong">{label}</span>
      </div>
      <div className="appearance-control flex-none [&_.inline-select]:min-w-[112px] [&_.inline-select]:text-sm">
        {children}
      </div>
    </div>
  );
}

export interface FontSizeInputProps {
  label: string;
  value: number;
  min: number;
  max?: number;
  onChange: (value: number) => void;
}

/** Bounded integer pixel input with inline px suffix aligned to ZCode settings. */
export function FontSizeInput({ label, value, min, max = 20, onChange }: FontSizeInputProps) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);

  const commit = () => {
    const parsed = text.trim() === "" ? Number.NaN : Number(text);
    const clamped = Number.isFinite(parsed)
      ? Math.min(max, Math.max(min, Math.round(parsed)))
      : value;
    setText(String(clamped));
    if (clamped !== value) onChange(clamped);
  };

  return (
    <div className="font-size-control relative w-24">
      <input
        aria-label={label}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        className={`${INPUT_BASE} w-full h-8 pl-2.5 pr-7 text-right text-sm tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none`}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          const number = Number(event.target.value);
          if (Number.isInteger(number) && number >= min && number <= max) {
            onChange(number);
          }
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.currentTarget.blur();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setText(String(value));
          }
        }}
      />
      <span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-xs text-muted">
        px
      </span>
    </div>
  );
}
