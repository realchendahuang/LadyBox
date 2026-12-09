import { EyeOff, Globe2, KeyRound, LoaderCircle, Terminal } from "lucide-react";
import { useEffect, useState } from "react";
import { TONE_ICON_STROKE } from "../../components/tone";
import { isGuestLocalURL } from "../../safety-state";
import type { WorkspaceTab } from "../../stores/workspace";

const SAFE_BITMAP_FAVICON_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|x-icon|vnd\.microsoft\.icon|avif);base64,[A-Za-z0-9+/=]+$/i;

/** Allows only bitmap data:image/* base64 favicons; rejects SVG, http(s), and relative URLs. */
export function isSafeFaviconUrl(raw?: string): boolean {
  if (!raw || typeof raw !== "string") return false;
  return SAFE_BITMAP_FAVICON_RE.test(raw.trim());
}

export interface BrowserTabFaviconProps {
  tab: Pick<WorkspaceTab, "favicon" | "loading" | "incognito" | "login" | "url">;
  size?: number;
  className?: string;
}

/** Renders a browser tab icon: live spinner, OAuth/incognito/local badge, real favicon with fallback. */
export function BrowserTabFavicon({ tab, size = 13, className = "" }: BrowserTabFaviconProps) {
  const favicon = isSafeFaviconUrl(tab.favicon) ? tab.favicon?.trim() : "";
  const [failedSrc, setFailedSrc] = useState("");

  useEffect(() => {
    if (failedSrc && failedSrc !== favicon) {
      setFailedSrc("");
    }
  }, [favicon, failedSrc]);

  if (tab.loading) {
    return (
      <LoaderCircle
        size={size}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        className={`spin shrink-0 text-[var(--tone-accent)] ${className}`.trim()}
        aria-hidden="true"
      />
    );
  }

  if (tab.login) {
    return (
      <KeyRound
        size={size}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        className={`shrink-0 text-[var(--tone-accent)] ${className}`.trim()}
        aria-hidden="true"
      />
    );
  }

  if (favicon && failedSrc !== favicon) {
    return (
      <img
        src={favicon}
        alt=""
        aria-hidden="true"
        draggable={false}
        referrerPolicy="no-referrer"
        width={size}
        height={size}
        onError={() => setFailedSrc(favicon)}
        className={`shrink-0 rounded-[3px] object-contain select-none ${className}`.trim()}
        style={{ width: size, height: size }}
      />
    );
  }

  if (tab.incognito) {
    return (
      <EyeOff
        size={size}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        className={`shrink-0 text-[var(--tone-ink-muted)] ${className}`.trim()}
        aria-hidden="true"
      />
    );
  }

  if (tab.url && isGuestLocalURL(tab.url)) {
    return (
      <Terminal
        size={size}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        className={`shrink-0 text-[var(--tone-ink-muted)] ${className}`.trim()}
        aria-hidden="true"
      />
    );
  }

  return (
    <Globe2
      size={size}
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
      className={`shrink-0 text-[var(--tone-ink-muted)] ${className}`.trim()}
      aria-hidden="true"
    />
  );
}
