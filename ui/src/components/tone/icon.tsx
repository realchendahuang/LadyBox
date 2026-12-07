import type { LucideIcon, LucideProps } from "lucide-react";
import { forwardRef } from "react";
import { TONE_ICON_SIZES, TONE_ICON_STROKE } from "./utils";

export interface ToneIconProps extends Omit<LucideProps, "size"> {
  icon: LucideIcon;
  size?: keyof typeof TONE_ICON_SIZES | number;
}

/**
 * Unified Tone UI optical icon wrapper enforcing 1.5px strokeWeight + `absoluteStrokeWidth`
 * so every UI glyph shares identical visual weight across 12px–24px scales.
 */
export const ToneIcon = forwardRef<SVGSVGElement, ToneIconProps>(function ToneIcon(
  { icon: Icon, size = "md", strokeWidth = TONE_ICON_STROKE, absoluteStrokeWidth = true, ...rest },
  ref,
) {
  const resolvedSize = typeof size === "number" ? size : TONE_ICON_SIZES[size];
  return (
    <Icon
      ref={ref}
      size={resolvedSize}
      strokeWidth={strokeWidth}
      absoluteStrokeWidth={absoluteStrokeWidth}
      {...rest}
    />
  );
});
