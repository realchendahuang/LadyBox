import { useEffect, useMemo, useState } from "react";
import { useWindowVisibility } from "./window-visibility";

export interface EnvironmentClockProps {
  timezone?: string;
  clock12Hour?: boolean;
  active?: boolean;
}

/** Renders a live-updating status bar clock in the guest environment's timezone. */
export function EnvironmentClock({
  timezone,
  clock12Hour = false,
  active = true,
}: EnvironmentClockProps) {
  const windowVisible = useWindowVisibility();
  const effectiveActive = active && windowVisible;
  const [now, setNow] = useState<number>(Date.now);

  const formatter = useMemo(() => {
    if (!timezone) return null;
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        timeZone: timezone,
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: clock12Hour ? "h12" : "h23",
      });
    } catch {
      return null;
    }
  }, [timezone, clock12Hour]);

  useEffect(() => {
    if (!effectiveActive) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      if (timer !== undefined) clearTimeout(timer);
      const instant = Date.now();
      setNow(instant);
      timer = setTimeout(update, 60000 - (instant % 60000));
    };
    update();
    window.addEventListener("focus", update);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener("focus", update);
    };
  }, [effectiveActive]);

  const label = formatter ? `当地时间（${timezone}）` : "当地时间：时区不可用";
  return (
    <time
      className="status-clock tone-tabular dh-tabular shrink-0 px-1 font-sans text-[length:var(--tone-text-xs,var(--dh-text-xs))] whitespace-nowrap tabular-nums"
      dateTime={new Date(now).toISOString()}
      title={label}
    >
      {formatter
        ? formatter
            .formatToParts(now)
            .map(({ type, value }) => {
              if (type === "weekday") return `${value} `;
              if (type === "dayPeriod") return value.toUpperCase();
              return value;
            })
            .join("")
            .replace(/\s+/g, " ")
            .trim()
        : "--:--"}
    </time>
  );
}
