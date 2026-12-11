"use client";

import { ContextMenu as BaseContextMenu } from "@base-ui/react/context-menu";
import * as React from "react";
import { useNativeOverlayMask } from "../../stores/native-overlay";
import {
  renderToneBaseMenuItems,
  renderToneMobileMenuSheetItems,
  type ToneDropdownMenuItem,
} from "./dropdown-menu";
import { ToneGlassSurfaceContext } from "./glass";
import { triggerToneHaptic, useToneBasePortal, useToneIsMobile, useToneLocale } from "./portal";
import { ToneSheet } from "./sheet";
import { toneCn } from "./utils";

export interface ToneContextMenuProps {
  items: ReadonlyArray<ToneDropdownMenuItem>;
  children: React.ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  mobileSheet?: boolean;
  mobileTitle?: string;
  forceMobileSheet?: boolean;
  disableNativeOverlayMask?: boolean;
  locale?: "zh" | "en";
  className?: string;
}

export function ToneContextMenu({
  items,
  children,
  open: controlledOpen,
  onOpenChange,
  mobileSheet = true,
  mobileTitle,
  forceMobileSheet = false,
  disableNativeOverlayMask = false,
  locale: localeProp,
  className = "",
}: ToneContextMenuProps) {
  const portal = useToneBasePortal();
  const isMobile = useToneIsMobile();
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const useSheet = forceMobileSheet || (mobileSheet && isMobile);
  const isControlled = controlledOpen !== undefined;
  const [sheetOpen, setSheetOpen] = React.useState(false);
  const [desktopOpen, setDesktopOpen] = React.useState(false);
  const resolvedOpen = isControlled ? controlledOpen : useSheet ? sheetOpen : desktopOpen;

  useNativeOverlayMask(resolvedOpen && !useSheet && !disableNativeOverlayMask);

  const longPressTimerRef = React.useRef<number | null>(null);

  const clearLongPress = React.useCallback(() => {
    if (longPressTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  React.useEffect(() => clearLongPress, [clearLongPress]);

  if (useSheet) {
    const closeSheet = () => {
      if (!isControlled) setSheetOpen(false);
      onOpenChange?.(false);
    };
    const openSheet = () => {
      if (!isControlled) setSheetOpen(true);
      onOpenChange?.(true);
    };
    return (
      <>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: right-click and touch long-press context menu trigger wrapper */}
        <div
          onContextMenu={(e) => {
            e.preventDefault();
            triggerToneHaptic("impact-light");
            openSheet();
          }}
          onTouchStart={() => {
            clearLongPress();
            if (typeof window !== "undefined") {
              longPressTimerRef.current = window.setTimeout(() => {
                triggerToneHaptic("impact-medium");
                openSheet();
              }, 420);
            }
          }}
          onTouchMove={clearLongPress}
          onTouchEnd={clearLongPress}
          onTouchCancel={clearLongPress}
          className={toneCn("relative", className)}
        >
          {children}
        </div>
        <ToneSheet
          side="bottom"
          open={resolvedOpen}
          onClose={closeSheet}
          title={mobileTitle}
          disableNativeOverlayMask={disableNativeOverlayMask}
          locale={locale}
        >
          {renderToneMobileMenuSheetItems(items, closeSheet, isZh)}
        </ToneSheet>
      </>
    );
  }

  return (
    <BaseContextMenu.Root
      open={isControlled ? controlledOpen : undefined}
      onOpenChange={(next) => {
        if (!isControlled) setDesktopOpen(next);
        onOpenChange?.(next);
      }}
    >
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BaseContextMenu.Trigger className={toneCn("relative", className)}>
        {children}
      </BaseContextMenu.Trigger>
      <BaseContextMenu.Portal container={portal.container}>
        <div
          data-tone-portal-layer="true"
          {...portal.attrs}
          className={portal.className || undefined}
          style={{
            display: "contents",
            ...(portal.inlineVars as React.CSSProperties),
          }}
        >
          <BaseContextMenu.Positioner
            collisionPadding={8}
            style={{ zIndex: "var(--tone-z-popover, 60)" }}
          >
            <BaseContextMenu.Popup
              data-tone-glass-surface="true"
              style={{ fontFamily: "var(--tone-font-sans)" }}
              className="tone-glass-floating tone-popup-motion tone-focus relative max-w-[calc(100vw-16px)] min-w-[192px] overflow-visible rounded-[var(--tone-radius-lg)] border p-1.5 outline-none"
            >
              <div className="relative z-10">
                <ToneGlassSurfaceContext.Provider value={true}>
                  {renderToneBaseMenuItems(items, portal)}
                </ToneGlassSurfaceContext.Provider>
              </div>
            </BaseContextMenu.Popup>
          </BaseContextMenu.Positioner>
        </div>
      </BaseContextMenu.Portal>
    </BaseContextMenu.Root>
  );
}

export const ContextMenu = ToneContextMenu;
export type ContextMenuProps = ToneContextMenuProps;
