"use client";

import { useToneLocale } from "./portal";
import { ToneSegmentedControl } from "./segmented-control";
import type { ToneLocale } from "./utils";

export type ToneFontSizeStep = 13 | 14 | 15 | 16;

export interface ToneFontSizeControlProps {
  size: ToneFontSizeStep;
  onChange: (size: ToneFontSizeStep) => void;
  locale?: ToneLocale;
  className?: string;
}

export function ToneFontSizeControl({
  size,
  onChange,
  locale: localeProp,
  className = "",
}: ToneFontSizeControlProps) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  return (
    <ToneSegmentedControl
      ariaLabel={isZh ? "界面字号" : "UI font size"}
      size="sm"
      value={String(size)}
      onChange={(v) => onChange(Number(v) as ToneFontSizeStep)}
      className={className}
      options={([13, 14, 15, 16] as const).map((n) => ({
        value: String(n),
        label: <span className="tone-tabular">{n}px</span>,
      }))}
    />
  );
}

export const FontSizeControl = ToneFontSizeControl;
export type FontSizeControlProps = ToneFontSizeControlProps;
