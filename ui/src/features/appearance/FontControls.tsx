import { Minus, Plus } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { validateFontName } from "../../appearance-state";
import { ToneButton, ToneInput } from "../../components/tone";
import { InlineSelect } from "../../inline-select";
import { isImeComposing } from "../../panel-helpers";

export const UI_FONT_SUGGESTIONS = [
  "Inter",
  "MiSans VF",
  "Instrument Sans",
  "HarmonyOS Sans",
  "OPPO Sans 4.0",
  "PingFang SC",
  "SF Pro Text",
  "system-ui",
];

export const CLAUDE_FONT_SUGGESTIONS = [
  "Inter",
  "MiSans VF",
  "HarmonyOS Sans",
  "OPPO Sans 4.0",
  "PingFang SC",
  "SF Pro Text",
];

export const CODE_FONT_SUGGESTIONS = [
  "IBM Plex Mono",
  "SF Mono",
  "Menlo",
  "Maple Mono",
  "Fira Code",
  "Monaco",
];

/** Labelled two-column appearance setting row. */
export function SettingRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="appearance-row flex items-center justify-between gap-4 border-b border-[var(--tone-border-subtle)] py-3">
      <div className="min-w-0">
        <span className="text-base font-medium text-[var(--tone-ink)]">{label}</span>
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

/** Bounded integer pixel stepper input with inline px suffix and +/- controls. */
export function FontSizeInput({ label, value, min, max = 22, onChange }: FontSizeInputProps) {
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

  const stepBy = (delta: number) => {
    const next = Math.min(max, Math.max(min, value + delta));
    if (next !== value) {
      setText(String(next));
      onChange(next);
    }
  };

  return (
    <div className="font-size-control inline-flex items-center gap-1">
      <ToneButton
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`减小${label}`}
        disabled={value <= min}
        onClick={() => stepBy(-1)}
        className="h-7 min-h-7 w-7 rounded-[var(--tone-radius-md)] p-0 text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
      >
        <Minus size={12} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
      </ToneButton>
      <div className="relative w-[74px]">
        <ToneInput
          size="sm"
          aria-label={label}
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          wrapperClassName="w-full"
          className="tone-tabular h-7 w-full [appearance:textfield] pr-6 pl-2 text-right font-sans text-sm tabular-nums [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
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
            if (event.nativeEvent.isComposing || isImeComposing(event)) return;
            if (event.key === "Enter") {
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setText(String(value));
            }
          }}
        />
        <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-xs text-[var(--tone-ink-muted)]">
          px
        </span>
      </div>
      <ToneButton
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`增大${label}`}
        disabled={value >= max}
        onClick={() => stepBy(1)}
        className="h-7 min-h-7 w-7 rounded-[var(--tone-radius-md)] p-0 text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
      >
        <Plus size={12} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
      </ToneButton>
    </div>
  );
}

export interface FontFamilySelectProps {
  ariaLabel: string;
  value: string;
  placeholder: string;
  suggestions: readonly string[];
  className?: string;
  onChange: (font: string) => void;
}

/** Editable font-family selector with inline safety validation. */
export function FontFamilySelect({
  ariaLabel,
  value,
  placeholder,
  suggestions,
  className = "w-full @[640px]:w-[272px] text-sm",
  onChange,
}: FontFamilySelectProps) {
  const [text, setText] = useState(value);
  const [error, setError] = useState("");

  useEffect(() => {
    setText(value);
    setError("");
  }, [value]);

  const handleChange = (next: string) => {
    setText(next);
    const validationError = validateFontName(next);
    if (validationError) {
      setError(validationError);
      return;
    }
    setError("");
    if (next !== value) {
      onChange(next);
    }
  };

  return (
    <div className="flex max-w-full min-w-0 flex-col items-end gap-1">
      <InlineSelect
        editable
        aria-label={ariaLabel}
        aria-invalid={Boolean(error) || undefined}
        value={text}
        placeholder={placeholder}
        className={className}
        onValueChange={handleChange}
      >
        {suggestions.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </InlineSelect>
      {error && (
        <small
          role="alert"
          className="theme-font-error text-xs font-normal text-[var(--tone-danger-ink)]"
        >
          {error}
        </small>
      )}
    </div>
  );
}
