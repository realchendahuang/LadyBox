import { useEffect, useMemo, useState } from "react";

export interface EnvironmentClockProps {
  timezone?: string;
  clock12Hour?: boolean;
}

/** Renders a live-updating status bar clock in the guest environment's timezone. */
export function EnvironmentClock({ timezone, clock12Hour = false }: EnvironmentClockProps) {
  const [now, setNow] = useState<number>(Date.now);

  const formatter = useMemo(() => {
    if (!timezone) return null;
    try {
      return new Intl.DateTimeFormat("en-GB", {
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      if (timer !== undefined) clearTimeout(timer);
      const instant = Date.now();
      setNow(instant);
      timer = setTimeout(update, 60000 - (instant % 60000));
    };
    update();
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  const label = formatter ? `当地时间（${timezone}）` : "当地时间：时区不可用";
  return (
    <time
      className="status-clock shrink-0 font-mono text-2xs tabular-nums whitespace-nowrap px-1"
      dateTime={new Date(now).toISOString()}
      title={label}
    >
      {formatter
        ? formatter
            .formatToParts(now)
            .map(({ type, value }) => (type === "dayPeriod" ? value.toUpperCase() : value))
            .join("")
        : "--:--"}
    </time>
  );
}
