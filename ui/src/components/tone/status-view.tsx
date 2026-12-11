"use client";

import { AlertTriangle, Clock, FileQuestion, Inbox, ShieldAlert, WifiOff } from "lucide-react";
import * as React from "react";
import { ToneButton } from "./button";
import { ToneEmptyIllustration, type ToneEmptyIllustrationVariant } from "./empty-state";
import { TONE_ICON_STROKE, ToneIconCopy } from "./icon";
import { useToneLocale } from "./portal";
import { type ToneLocale, toneCn } from "./utils";

export type ToneStatusKind = "empty" | "404" | "403" | "500" | "offline" | "rate-limited";

export interface ToneStatusViewProps {
  status: ToneStatusKind;
  title?: string;
  description?: string;
  code?: string;
  traceId?: string;
  /** Override the architectural SVG illustration, or pass `false` to show the compact icon glyph box. */
  illustration?: ToneEmptyIllustrationVariant | false;
  primaryAction?: { label: string; onClick: () => void; icon?: React.ReactNode };
  secondaryAction?: { label: string; onClick: () => void };
  compact?: boolean;
  locale?: ToneLocale;
  className?: string;
}

const STATUS_META: Record<
  ToneStatusKind,
  {
    code: string;
    illustration: ToneEmptyIllustrationVariant;
    titleZh: string;
    titleEn: string;
    descZh: string;
    descEn: string;
    icon: React.ComponentType<{
      size?: number;
      strokeWidth?: number;
      absoluteStrokeWidth?: boolean;
    }>;
  }
> = {
  empty: {
    code: "EMPTY",
    illustration: "empty",
    titleZh: "暂无记录",
    titleEn: "No records yet",
    descZh: "创建第一条条目或调整筛选条件以查看内容。",
    descEn: "Create your first item or adjust filters to see results.",
    icon: Inbox,
  },
  "404": {
    code: "404",
    illustration: "not-found",
    titleZh: "页面不存在或已被移除",
    titleEn: "Resource not found",
    descZh: "请核对访问路径，或返回工作区首页继续。",
    descEn: "Verify the path or return to your workspace overview.",
    icon: FileQuestion,
  },
  "403": {
    code: "403",
    illustration: "forbidden",
    titleZh: "无权访问该资源",
    titleEn: "Access restricted",
    descZh: "当前账号缺少所需工作区权限，请联系管理员授权。",
    descEn: "Your role does not include access to this resource.",
    icon: ShieldAlert,
  },
  "500": {
    code: "500",
    illustration: "error",
    titleZh: "服务响应异常",
    titleEn: "Internal service error",
    descZh: "请求未能正常完成，可携带 Trace ID 重试或排查日志。",
    descEn: "Something went wrong on our side. Retry or share the Trace ID.",
    icon: AlertTriangle,
  },
  offline: {
    code: "OFFLINE",
    illustration: "offline",
    titleZh: "网络连接已断开",
    titleEn: "You are offline",
    descZh: "检查本地网络或代理配置，连接恢复后将自动同步。",
    descEn: "Check your connection. Local edits will sync once back online.",
    icon: WifiOff,
  },
  "rate-limited": {
    code: "429",
    illustration: "rate-limited",
    titleZh: "请求频率已达上限",
    titleEn: "Rate limit exceeded",
    descZh: "请稍候数秒后重试，或升级工作区并发配额。",
    descEn: "Wait a moment before retrying or review your workspace quota.",
    icon: Clock,
  },
};

export function ToneStatusView({
  status,
  title,
  description,
  code,
  traceId,
  illustration,
  primaryAction,
  secondaryAction,
  compact = false,
  locale: localeProp,
  className = "",
}: ToneStatusViewProps) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const [copiedTrace, setCopiedTrace] = React.useState(false);
  const meta = STATUS_META[status];
  const IconComp = meta.icon;
  const resolvedIllustration: ToneEmptyIllustrationVariant | null =
    illustration === false ? null : (illustration ?? (compact ? null : meta.illustration));

  const displayTitle = title ?? (isZh ? meta.titleZh : meta.titleEn);
  const displayDesc = description ?? (isZh ? meta.descZh : meta.descEn);
  const displayCode = code ?? (status === "empty" ? undefined : meta.code);

  const copyTrace = () => {
    if (!traceId) return;
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(traceId).catch(() => {});
    }
    setCopiedTrace(true);
    window.setTimeout(() => setCopiedTrace(false), 1500);
  };

  return (
    <div
      role="status"
      className={toneCn(
        "flex flex-col items-center justify-center rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-center",
        compact ? "px-5 py-7" : "px-6 py-12",
        className,
      )}
    >
      {resolvedIllustration ? (
        <ToneEmptyIllustration variant={resolvedIllustration} />
      ) : (
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]">
          <IconComp size={19} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </div>
      )}

      {displayCode && (
        <span
          style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
          className="tone-tabular mt-3 font-medium text-[var(--tone-ink-faint)]"
        >
          {displayCode}
        </span>
      )}

      <h3
        style={{ fontSize: "var(--tone-text-lg)" }}
        className="tone-display-heading mt-2 text-[var(--tone-ink)]"
      >
        {displayTitle}
      </h3>

      {displayDesc && (
        <p
          style={{ fontSize: "var(--tone-text-caption)" }}
          className="tone-wrap-phrase mt-1.5 max-w-sm leading-relaxed text-[var(--tone-ink-muted)]"
        >
          {displayDesc}
        </p>
      )}

      {traceId && (
        <button
          type="button"
          onClick={copyTrace}
          className="tone-focus tone-pressable mt-3 inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-1 text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border-hover)] hover:text-[var(--tone-ink)]"
          style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
          title={isZh ? "点击复制 Trace ID" : "Click to copy Trace ID"}
        >
          <span className="text-[var(--tone-ink-faint)]">trace:</span>
          <span className="tone-tabular">{traceId}</span>
          <ToneIconCopy
            size={12}
            active={copiedTrace}
            className={copiedTrace ? undefined : "text-[var(--tone-ink-faint)]"}
          />
        </button>
      )}

      {(primaryAction || secondaryAction) && (
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          {primaryAction && (
            <ToneButton variant="primary" size="sm" onClick={primaryAction.onClick}>
              {primaryAction.icon}
              <span>{primaryAction.label}</span>
            </ToneButton>
          )}
          {secondaryAction && (
            <ToneButton variant="outline" size="sm" onClick={secondaryAction.onClick}>
              {secondaryAction.label}
            </ToneButton>
          )}
        </div>
      )}
    </div>
  );
}

export const StatusView = ToneStatusView;
export type StatusKind = ToneStatusKind;
export type StatusViewProps = ToneStatusViewProps;
