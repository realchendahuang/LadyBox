import { useId } from "react";

export interface AgentIconProps {
  accountNumber?: number;
  size?: number;
  label?: string;
}

function AgentGlyph({ number }: { number: string }) {
  return (
    <>
      <path d="M12 2.5v2.5M2.5 11v4m19-4v4" />
      <rect x="4.5" y="5.5" width="15" height="15" rx="3.5" />
      {number ? (
        <text
          x="12"
          y="13.5"
          dominantBaseline="central"
          textAnchor="middle"
          fill="currentColor"
          stroke="none"
          fontFamily="var(--tone-font-sans, var(--ui-font-family, system-ui, sans-serif))"
          fontSize={number.length === 1 ? 11.5 : number.length === 2 ? 9.5 : 8}
          fontWeight="650"
          {...(number.length > 2 ? { textLength: 12, lengthAdjust: "spacingAndGlyphs" } : {})}
        >
          {number}
        </text>
      ) : (
        <path d="M9 11v2m6-2v2M9.5 16.5h5" />
      )}
    </>
  );
}

// Compact agent glyph with legible account badge in 28px sidebar rows.
export function AgentIcon({ accountNumber, size = 15, label }: AgentIconProps) {
  const titleId = useId();
  const number =
    typeof accountNumber === "number" && Number.isInteger(accountNumber) && accountNumber > 0
      ? String(accountNumber)
      : "";

  if (label) {
    return (
      <svg
        className="agent-icon shrink-0"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
        role="img"
        aria-label={label}
        aria-labelledby={titleId}
      >
        <title id={titleId}>{label}</title>
        <AgentGlyph number={number} />
      </svg>
    );
  }

  return (
    <svg
      className="agent-icon shrink-0"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <AgentGlyph number={number} />
    </svg>
  );
}
