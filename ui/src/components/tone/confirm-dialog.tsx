"use client";

import * as React from "react";
import { ToneButton } from "./button";
import { ToneDialog } from "./dialog";
import { useToneLocale } from "./portal";
import type { ToneLocale } from "./utils";

export interface ToneConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  loading?: boolean;
  role?: "dialog" | "alertdialog";
  disableNativeOverlayMask?: boolean;
  locale?: ToneLocale;
}

export function ToneConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel,
  cancelLabel,
  destructive = false,
  loading = false,
  role = "alertdialog",
  disableNativeOverlayMask = false,
  locale: localeProp,
}: ToneConfirmDialogProps) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const messageId = React.useId();

  return (
    <ToneDialog
      open={open}
      onClose={onClose}
      title={title}
      role={role}
      ariaDescribedby={message ? messageId : undefined}
      closeOnBackdropClick={!loading}
      closeOnEscape={!loading}
      closeDisabled={loading}
      disableNativeOverlayMask={disableNativeOverlayMask}
      locale={locale}
      maxWidth="sm"
      footer={
        <>
          <ToneButton variant="secondary" size="sm" disabled={loading} onClick={onClose}>
            {cancelLabel ?? (isZh ? "取消" : "Cancel")}
          </ToneButton>
          <ToneButton
            variant={destructive ? "destructive" : "primary"}
            size="sm"
            loading={loading}
            onClick={onConfirm}
          >
            {confirmLabel ?? (isZh ? "确认" : "Confirm")}
          </ToneButton>
        </>
      }
    >
      {message && (
        <p
          id={messageId}
          className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]"
        >
          {message}
        </p>
      )}
    </ToneDialog>
  );
}

export const ConfirmDialog = ToneConfirmDialog;
export type ConfirmDialogProps = ToneConfirmDialogProps;
