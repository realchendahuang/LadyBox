"use client";

import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { Loader2, X } from "lucide-react";
import * as React from "react";
import { useNativeOverlayMask } from "../../stores/native-overlay";
import { ToneButton } from "./button";
import { ToneGlassSurfaceContext } from "./glass";
import {
  TonePortal,
  useCageCloseModal,
  useModalStack,
  useToneBasePortal,
  useToneIsMobile,
  useToneLocale,
} from "./portal";
import { ToneSheet } from "./sheet";
import { toneCn, triggerToneSound } from "./utils";
import { useToneVisualViewport } from "./visual-viewport";

export type ToneDialogMaxWidth = "sm" | "md" | "lg" | "xl" | "2xl" | "full";
export type ToneDialogSurface = "glass" | "solid";
export type ToneDialogActionTone = "default" | "primary" | "destructive";

export interface ToneDialogActionProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  tone?: ToneDialogActionTone;
  loading?: boolean;
}

export const ToneDialogAction = React.forwardRef<HTMLButtonElement, ToneDialogActionProps>(
  function ToneDialogAction(
    {
      tone = "default",
      loading = false,
      disabled = false,
      type = "button",
      className = "",
      style,
      onClick,
      children,
      ...rest
    },
    ref,
  ) {
    const isDisabled = disabled || loading;
    const toneClass: Record<ToneDialogActionTone, string> = {
      default:
        "border border-[var(--tone-border-control)] bg-[var(--tone-secondary)] text-[var(--tone-ink-on-secondary)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-secondary-hover)]",
      primary:
        "tone-bevel-cta border border-transparent bg-[var(--tone-accent-solid)] text-[var(--tone-ink-on-accent)] shadow-[var(--tone-bevel-primary,var(--tone-shadow-sm))] hover:bg-[var(--tone-accent-solid-hover)] active:bg-[var(--tone-accent-active,var(--tone-accent-hover))]",
      destructive:
        "border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)] hover:brightness-[0.97]",
    };

    return (
      <button
        ref={ref}
        type={type}
        disabled={isDisabled}
        aria-busy={loading || undefined}
        onClick={(e) => {
          if (isDisabled) {
            e.preventDefault();
            return;
          }
          if (tone === "primary") triggerToneSound("tick");
          else if (tone === "destructive") triggerToneSound("pop");
          onClick?.(e);
        }}
        style={{ fontFamily: "var(--tone-font-sans)", ...style }}
        className={toneCn(
          "tone-pressable tone-focus relative inline-flex h-10 min-w-[92px] flex-1 items-center justify-center gap-2 rounded-[var(--tone-radius-md)] px-4 text-[length:var(--tone-text-caption)] font-medium whitespace-nowrap select-none sm:flex-initial",
          toneClass[tone],
          isDisabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
          className,
        )}
        {...rest}
      >
        <span
          className={toneCn(
            "inline-flex items-center justify-center gap-2",
            loading && "invisible",
          )}
        >
          {children}
        </span>
        {loading && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex items-center justify-center"
          >
            <Loader2
              size={14}
              strokeWidth={1.5}
              absoluteStrokeWidth
              className="tone-spinner shrink-0"
            />
          </span>
        )}
      </button>
    );
  },
);

ToneDialogAction.displayName = "ToneDialogAction";

export interface ToneDialogProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  description?: string;
  children?: React.ReactNode;
  footer?: React.ReactNode;
  maxWidth?: ToneDialogMaxWidth;
  surface?: ToneDialogSurface;
  mobileSheet?: boolean;
  forceMobileSheet?: boolean;
  role?: "dialog" | "alertdialog";
  closeOnBackdropClick?: boolean;
  closeOnEscape?: boolean;
  closeDisabled?: boolean;
  disableNativeOverlayMask?: boolean;
  ariaDescribedby?: string;
  "aria-describedby"?: string;
  locale?: "zh" | "en";
  className?: string;
}

export function ToneDialogHeader({
  className = "",
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={toneCn("flex items-start justify-between gap-3 px-6 pt-6 pb-2", className)}
      {...rest}
    >
      {children}
    </div>
  );
}

export function ToneDialogBody({
  className = "",
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-tone-dialog-body=""
      className={toneCn(
        "tone-scrollbar max-h-[min(calc(75dvh-var(--tone-keyboard-inset,0px)),640px)] overflow-y-auto px-6 py-3",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export function ToneDialogFooter({
  className = "",
  children,
  ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={toneCn(
        "flex flex-wrap items-center justify-end gap-2.5 px-6 pt-3 pb-6",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export function ToneDialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  maxWidth = "md",
  surface = "glass",
  mobileSheet = false,
  forceMobileSheet = false,
  role = "dialog",
  closeOnBackdropClick: closeOnBackdropClickProp,
  closeOnEscape = true,
  closeDisabled = false,
  disableNativeOverlayMask = false,
  ariaDescribedby,
  "aria-describedby": ariaDescribedbyKebab,
  locale: localeProp,
  className = "",
}: ToneDialogProps) {
  const closeOnBackdropClick = closeOnBackdropClickProp ?? role !== "alertdialog";
  const hasBody =
    children !== null &&
    children !== undefined &&
    children !== false &&
    (!Array.isArray(children) ||
      children.some((c) => c !== null && c !== undefined && c !== false));
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const isMobile = useToneIsMobile();
  const useSheet = role !== "alertdialog" && (forceMobileSheet || (mobileSheet && isMobile));

  useNativeOverlayMask(open && !useSheet && !disableNativeOverlayMask);
  useToneVisualViewport({ enabled: open && !useSheet });

  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const portal = useToneBasePortal();
  const dialogId = React.useId();
  const titleId = title ? `${dialogId}-title` : undefined;
  const descriptionId = description ? `${dialogId}-desc` : undefined;
  const resolvedDescribedBy =
    [ariaDescribedbyKebab, ariaDescribedby, descriptionId].filter(Boolean).join(" ") || undefined;
  const handleStackEscape = React.useCallback(() => {
    if (closeOnEscape && !closeDisabled) onClose();
  }, [closeOnEscape, closeDisabled, onClose]);
  const { isTop, zIndex } = useModalStack(open && !useSheet, handleStackEscape, "modal");

  useCageCloseModal(open && !useSheet && closeOnEscape && !closeDisabled, isTop, onClose);

  const widthClass: Record<ToneDialogMaxWidth, string> = {
    sm: "max-w-sm",
    md: "max-w-md",
    lg: "max-w-lg",
    xl: "max-w-xl",
    "2xl": "max-w-2xl",
    full: "max-w-[calc(100vw-2rem)]",
  };

  const isSolid = surface === "solid";
  const panelSurfaceClass = isSolid
    ? "border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] shadow-[var(--tone-shadow-lg)]"
    : "tone-glass-floating border";

  const handleOpenChange = React.useCallback(
    (nextOpen: boolean, details: { reason: string; cancel: () => void }) => {
      if (nextOpen) return;
      if (closeDisabled) {
        details.cancel();
        return;
      }
      if (!isTop && (details.reason === "escape-key" || details.reason === "outside-press")) {
        details.cancel();
        return;
      }
      if (details.reason === "escape-key" && !closeOnEscape) {
        details.cancel();
        return;
      }
      if (details.reason === "outside-press" && !closeOnBackdropClick) {
        details.cancel();
        return;
      }
      onClose();
    },
    [closeDisabled, isTop, closeOnEscape, closeOnBackdropClick, onClose],
  );

  React.useEffect(() => {
    if (!open || useSheet || !isTop || !closeOnEscape || closeDisabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey && e.key === ".") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, useSheet, isTop, closeOnEscape, closeDisabled, onClose]);

  const resolveInitialFocus = React.useCallback((): HTMLElement | null => {
    const panel = panelRef.current;
    if (!panel) return null;
    const target = panel.querySelector<HTMLElement>(
      "[autofocus], [data-tone-dialog-body] input:not([disabled]), [data-tone-dialog-body] textarea:not([disabled]), [data-tone-dialog-body] select:not([disabled])",
    );
    return target ?? panel;
  }, []);

  if (useSheet) {
    return (
      <ToneSheet
        side="bottom"
        open={open}
        onClose={closeDisabled ? () => {} : onClose}
        title={title}
        subtitle={description}
        footer={footer}
        role={role}
        closeOnBackdropClick={closeOnBackdropClick && !closeDisabled}
        closeOnEscape={closeOnEscape && !closeDisabled}
        closeDisabled={closeDisabled}
        disableNativeOverlayMask={disableNativeOverlayMask}
        ariaDescribedby={ariaDescribedbyKebab ?? ariaDescribedby}
        locale={locale}
        className={className}
      >
        {children}
      </ToneSheet>
    );
  }

  const panelBody = (
    <div className="relative z-10 overflow-hidden rounded-[inherit]">
      <ToneGlassSurfaceContext.Provider value={!isSolid}>
        {title && (
          <div className="flex items-start justify-between gap-3 px-6 pt-6 pb-2">
            <div className="min-w-0 space-y-1">
              {portal.isInline ? (
                <h2
                  id={titleId}
                  className="truncate text-[length:var(--tone-text-base)] font-semibold tracking-[-0.015em]"
                >
                  {title}
                </h2>
              ) : role === "alertdialog" ? (
                <AlertDialog.Title
                  id={titleId}
                  className="truncate text-[length:var(--tone-text-base)] font-semibold tracking-[-0.015em]"
                >
                  {title}
                </AlertDialog.Title>
              ) : (
                <BaseDialog.Title
                  id={titleId}
                  className="truncate text-[length:var(--tone-text-base)] font-semibold tracking-[-0.015em]"
                >
                  {title}
                </BaseDialog.Title>
              )}
              {description &&
                (portal.isInline ? (
                  <p
                    id={descriptionId}
                    className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]"
                  >
                    {description}
                  </p>
                ) : role === "alertdialog" ? (
                  <AlertDialog.Description
                    id={descriptionId}
                    className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]"
                  >
                    {description}
                  </AlertDialog.Description>
                ) : (
                  <BaseDialog.Description
                    id={descriptionId}
                    className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]"
                  >
                    {description}
                  </BaseDialog.Description>
                ))}
            </div>
            {portal.isInline ? (
              <ToneButton
                variant="ghost"
                size="icon-sm"
                disabled={closeDisabled}
                onClick={onClose}
                aria-label={isZh ? "关闭对话框" : "Close dialog"}
              >
                <X size={15} strokeWidth={1.5} absoluteStrokeWidth />
              </ToneButton>
            ) : role === "alertdialog" ? (
              <AlertDialog.Close
                disabled={closeDisabled}
                render={
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    disabled={closeDisabled}
                    aria-label={isZh ? "关闭对话框" : "Close dialog"}
                  />
                }
              >
                <X size={15} strokeWidth={1.5} absoluteStrokeWidth />
              </AlertDialog.Close>
            ) : (
              <BaseDialog.Close
                disabled={closeDisabled}
                render={
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    disabled={closeDisabled}
                    aria-label={isZh ? "关闭对话框" : "Close dialog"}
                  />
                }
              >
                <X size={15} strokeWidth={1.5} absoluteStrokeWidth />
              </BaseDialog.Close>
            )}
          </div>
        )}
        {hasBody &&
          (title ? (
            <div
              data-tone-dialog-body=""
              className="tone-scrollbar max-h-[min(calc(75dvh-var(--tone-keyboard-inset,0px)),640px)] overflow-y-auto px-6 py-3"
            >
              {children}
            </div>
          ) : (
            <div data-tone-dialog-body="">{children}</div>
          ))}
        {footer && (
          <div
            className={toneCn(
              "flex flex-wrap items-center justify-end gap-2.5 px-6 pt-3 pb-6",
              isSolid && "border-t border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]",
            )}
          >
            {footer}
          </div>
        )}
      </ToneGlassSurfaceContext.Provider>
    </div>
  );

  if (portal.isInline) {
    return (
      <TonePortal>
        {open && (
          // biome-ignore lint/a11y/useAriaPropsSupportedByRole: dynamic role is always dialog or alertdialog, both supporting aria-modal
          // biome-ignore lint/a11y/noStaticElementInteractions: backdrop dismisses modal on click; Escape handled by useDialogA11y
          // biome-ignore lint/a11y/useKeyWithClickEvents: Escape dismissal is handled globally via useDialogA11y
          <div
            role={role}
            aria-modal="true"
            data-tone-modal-stack="true"
            aria-labelledby={titleId}
            aria-describedby={resolvedDescribedBy}
            onClick={closeOnBackdropClick && !closeDisabled ? onClose : undefined}
            style={{
              backgroundColor: "var(--tone-scrim)",
              fontFamily: "var(--tone-font-sans)",
              zIndex,
            }}
            className="tone-modal-scrim fixed inset-0 flex items-center justify-center p-4 pb-[max(1rem,calc(1rem+var(--tone-keyboard-inset,0px)))] antialiased"
          >
            {/* biome-ignore lint/a11y/noStaticElementInteractions: prevents clicks inside modal panel from reaching backdrop */}
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: panel only stops click propagation */}
            <div
              ref={panelRef}
              tabIndex={-1}
              data-tone-surface={isSolid ? "solid" : undefined}
              data-tone-glass-surface={!isSolid ? "true" : undefined}
              onClick={(e) => e.stopPropagation()}
              style={
                {
                  "--tone-parent-radius": "38px",
                  "--tone-parent-pad": "12px",
                  "--tone-radius-concentric": "26px",
                } as React.CSSProperties
              }
              className={toneCn(
                "tone-focus relative w-full overflow-visible rounded-[var(--tone-radius-xl)] border text-[var(--tone-ink)] outline-none",
                panelSurfaceClass,
                widthClass[maxWidth],
                className,
              )}
            >
              {panelBody}
            </div>
          </div>
        )}
      </TonePortal>
    );
  }

  if (role === "alertdialog") {
    return (
      <>
        <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
        <AlertDialog.Root open={open} onOpenChange={handleOpenChange}>
          <AlertDialog.Portal container={portal.container}>
            <div
              data-tone-portal-layer="true"
              {...portal.attrs}
              className={portal.className || undefined}
              style={{
                display: "contents",
                ...(portal.inlineVars as React.CSSProperties),
              }}
            >
              <AlertDialog.Backdrop
                onClick={closeOnBackdropClick && !closeDisabled ? onClose : undefined}
                style={{
                  backgroundColor: "var(--tone-scrim)",
                  zIndex,
                }}
                className="tone-modal-scrim tone-scrim-motion fixed inset-0"
              />
              <AlertDialog.Viewport
                style={{
                  fontFamily: "var(--tone-font-sans)",
                  zIndex,
                }}
                className="pointer-events-none fixed inset-0 flex items-center justify-center p-4 pb-[max(1rem,calc(1rem+var(--tone-keyboard-inset,0px)))] antialiased"
              >
                <AlertDialog.Popup
                  ref={panelRef}
                  initialFocus={resolveInitialFocus}
                  aria-labelledby={titleId}
                  aria-describedby={resolvedDescribedBy}
                  data-tone-modal-stack="true"
                  data-tone-surface={isSolid ? "solid" : undefined}
                  data-tone-glass-surface={!isSolid ? "true" : undefined}
                  style={
                    {
                      "--tone-parent-radius": "38px",
                      "--tone-parent-pad": "12px",
                      "--tone-radius-concentric": "26px",
                    } as React.CSSProperties
                  }
                  className={toneCn(
                    "tone-dialog-motion tone-focus pointer-events-auto relative w-full overflow-visible rounded-[var(--tone-radius-xl)] border text-[var(--tone-ink)] outline-none",
                    panelSurfaceClass,
                    widthClass[maxWidth],
                    className,
                  )}
                >
                  {panelBody}
                </AlertDialog.Popup>
              </AlertDialog.Viewport>
            </div>
          </AlertDialog.Portal>
        </AlertDialog.Root>
      </>
    );
  }

  return (
    <>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BaseDialog.Root
        open={open}
        modal={isTop}
        disablePointerDismissal={!closeOnBackdropClick || closeDisabled || !isTop}
        onOpenChange={handleOpenChange}
      >
        <BaseDialog.Portal container={portal.container}>
          <div
            data-tone-portal-layer="true"
            {...portal.attrs}
            className={portal.className || undefined}
            style={{
              display: "contents",
              ...(portal.inlineVars as React.CSSProperties),
            }}
          >
            <BaseDialog.Backdrop
              style={{
                backgroundColor: "var(--tone-scrim)",
                zIndex,
              }}
              className="tone-modal-scrim tone-scrim-motion fixed inset-0"
            />
            <BaseDialog.Viewport
              style={{
                fontFamily: "var(--tone-font-sans)",
                zIndex,
              }}
              className="pointer-events-none fixed inset-0 flex items-center justify-center p-4 antialiased"
            >
              <BaseDialog.Popup
                ref={panelRef}
                initialFocus={resolveInitialFocus}
                aria-labelledby={titleId}
                aria-describedby={resolvedDescribedBy}
                data-tone-modal-stack="true"
                data-tone-surface={isSolid ? "solid" : undefined}
                data-tone-glass-surface={!isSolid ? "true" : undefined}
                style={
                  {
                    "--tone-parent-radius": "38px",
                    "--tone-parent-pad": "12px",
                    "--tone-radius-concentric": "26px",
                  } as React.CSSProperties
                }
                className={toneCn(
                  "tone-dialog-motion tone-focus pointer-events-auto relative w-full overflow-visible rounded-[var(--tone-radius-xl)] border text-[var(--tone-ink)] outline-none",
                  panelSurfaceClass,
                  widthClass[maxWidth],
                  className,
                )}
              >
                {panelBody}
              </BaseDialog.Popup>
            </BaseDialog.Viewport>
          </div>
        </BaseDialog.Portal>
      </BaseDialog.Root>
    </>
  );
}

export const Dialog = ToneDialog;
export const DialogHeader = ToneDialogHeader;
export const DialogBody = ToneDialogBody;
export const DialogFooter = ToneDialogFooter;
export const DialogAction = ToneDialogAction;
export type DialogProps = ToneDialogProps;
export type DialogMaxWidth = ToneDialogMaxWidth;
export type DialogSurface = ToneDialogSurface;
export type DialogActionProps = ToneDialogActionProps;
export type DialogActionTone = ToneDialogActionTone;
