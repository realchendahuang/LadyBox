import { useMutation } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleHelp,
  Copy,
  LoaderCircle,
  Settings,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { useState } from "react";
import { apiClient, unwrapApi, writeClipboard } from "./api";
import { queryKeys } from "./api/query-client";
import { DeviceChecks } from "./device-checks";
import { Modal } from "./modal";
import {
  BTN_BASE,
  BTN_PRIMARY,
  BTN_TEXT,
  ERROR_BANNER,
  INLINE_INFO,
  useActiveQueryClient,
} from "./panel-helpers";
import {
  networkState,
  reportForSharing,
  type SafetyCheckItem,
  type SafetyReport,
  type SafetyStatusInput,
} from "./safety-state";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

const EXTERNAL_TOOLS = [
  { name: "IP 质量诊断（ip.net.coffee）", url: "https://ip.net.coffee/claude/" },
] as const;

export interface SafetyPanelStatus extends SafetyStatusInput {
  ready?: boolean;
  network_error?: string;
  job?: {
    running?: boolean;
    message?: string;
  };
  safety?: SafetyStatusInput["safety"] & {
    error?: string;
    report?: SafetyReport | null;
    gate?: {
      mode?: string;
      until?: string;
      reason?: string;
    } | null;
  };
}

export interface SafetyPanelProps {
  status: SafetyPanelStatus;
  onClose: () => void;
  onSettings: (section?: string) => void;
  onOpenPage: (url: string) => Promise<unknown> | unknown;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Modal panel displaying network gate status, critical isolation checks, and device diagnostics. */
export function SafetyPanel({
  status,
  onClose,
  onSettings,
  onOpenPage,
  onConfirm,
}: SafetyPanelProps) {
  const activeQueryClient = useActiveQueryClient();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [copying, setCopying] = useState(false);

  const network = networkState(status);
  const safety = status.safety || {};
  const report = safety.report ?? null;
  const busy = Boolean(status.job?.running);
  const online = network.mode === "open";

  const criticalChecks: SafetyCheckItem[] = (report?.checks || [])
    .filter((c) => c.critical)
    .slice()
    .sort((a, b) => Number(a.state === "passed") - Number(b.state === "passed"));
  const passed = criticalChecks.filter((c) => c.state === "passed").length;
  const total = criticalChecks.length;

  const runMutation = useMutation<unknown, Error, void>(
    {
      mutationFn: () =>
        status.ready && safety.gate
          ? unwrapApi(apiClient.POST("/api/safety/check"), "/safety/check", "POST")
          : unwrapApi(apiClient.POST("/api/start", { body: {} }), "/start", "POST"),
      onSuccess: () => {
        void activeQueryClient.invalidateQueries({ queryKey: queryKeys.safety.all() });
        void activeQueryClient.invalidateQueries({ queryKey: queryKeys.status() });
      },
      onError: (failure) => setError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const pauseMutation = useMutation<unknown, Error, void>(
    {
      mutationFn: () => unwrapApi(apiClient.POST("/api/safety/close"), "/safety/close", "POST"),
      onSuccess: () => {
        void activeQueryClient.invalidateQueries({ queryKey: queryKeys.safety.all() });
        void activeQueryClient.invalidateQueries({ queryKey: queryKeys.status() });
      },
      onError: (failure) => setError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const run = async () => {
    setError("");
    if (
      status.vm_running &&
      !safety.gate &&
      !(await onConfirm({
        title: "重启环境并加载检测组件？",
        body: "当前终端会话将结束。请先保存文件，浏览器登录与项目文件会保留。",
        confirm: "重启并检查",
      }))
    ) {
      return;
    }
    runMutation.mutate();
  };

  const pause = () => {
    setError("");
    pauseMutation.mutate();
  };

  const copy = async () => {
    if (!report || copying) return;
    setCopying(true);
    setError("");
    try {
      let sourceReport: SafetyReport = report;
      if (typeof apiClient.GET === "function") {
        try {
          const fetched = (await unwrapApi(
            apiClient.GET("/api/safety/report"),
            "/safety/report",
            "GET",
          )) as SafetyReport | undefined;
          if (fetched && typeof fetched === "object") {
            sourceReport = fetched;
          }
        } catch {
          // Fall back to client-side redaction of the in-memory report when backend export is unreachable.
        }
      }
      await writeClipboard(JSON.stringify(reportForSharing(sourceReport), null, 2));
      setNotice("已复制脱敏报告（不含凭据、IP 与本机路径）");
    } catch {
      setError("无法写入本机剪贴板，请检查剪贴板权限。");
    } finally {
      setCopying(false);
    }
  };

  const open = async (url: string) => {
    if (await onOpenPage(url)) onClose();
  };

  return (
    <Modal
      title="网络与隔离检查"
      wide
      onClose={onClose}
      footer={
        <>
          {busy && (
            <span className="save-note mr-auto text-sm text-muted">{status.job?.message}</span>
          )}
          {(online || network.mode === "checking") && (
            <button
              type="button"
              className={BTN_BASE}
              disabled={pauseMutation.isPending || runMutation.isPending}
              aria-busy={pauseMutation.isPending || undefined}
              onClick={pause}
            >
              {pauseMutation.isPending && (
                <LoaderCircle
                  size={14}
                  strokeWidth={1.65}
                  className="spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              )}
              {pauseMutation.isPending
                ? "正在关闭外网…"
                : network.mode === "checking"
                  ? "取消检测并关闭外网"
                  : "暂停外网"}
            </button>
          )}
          <button
            type="button"
            className={BTN_PRIMARY}
            disabled={busy || runMutation.isPending || pauseMutation.isPending}
            aria-busy={busy || runMutation.isPending || undefined}
            onClick={run}
          >
            {busy || runMutation.isPending ? (
              <LoaderCircle
                size={14}
                strokeWidth={1.65}
                className="spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <ShieldCheck size={14} strokeWidth={1.5} aria-hidden="true" />
            )}
            {busy
              ? "检查进行中"
              : runMutation.isPending
                ? "正在启动检查…"
                : online
                  ? "暂停外网并重检"
                  : status.ready && safety.gate
                    ? "重新检测"
                    : status.vm_running
                      ? "重启并检查"
                      : "启动并检查"}
          </button>
        </>
      }
    >
      <div className="modal-body tn-prose-cjk safety-body flex flex-col gap-3 [&>*]:shrink-0">
        <div
          className={`safety-summary ${network.mode} flex gap-3 items-start px-4 py-3.5 bg-ds-card border border-ds-card-border rounded-lg`}
        >
          {online ? (
            <ShieldCheck
              size={19}
              strokeWidth={1.5}
              className="shrink-0 text-success mt-0.5"
              aria-hidden="true"
            />
          ) : network.mode === "checking" ? (
            <LoaderCircle
              size={19}
              strokeWidth={1.65}
              className="shrink-0 text-accent spin mt-0.5"
              aria-hidden="true"
            />
          ) : (
            <ShieldAlert
              size={19}
              strokeWidth={1.5}
              className="shrink-0 text-accent mt-0.5"
              aria-hidden="true"
            />
          )}
          <div className="flex-1 min-w-0">
            <h3 className="font-serif text-strong text-[16px] font-medium m-0">{network.label}</h3>
            {(busy
              ? status.job?.message
              : status.network_error || (!online && (safety.error || safety.gate?.reason))) && (
              <p className="text-sm text-muted m-0 mt-1 leading-[1.45]">
                {busy
                  ? status.job?.message
                  : status.network_error || safety.error || safety.gate?.reason}
              </p>
            )}
          </div>
          <button type="button" className={BTN_TEXT} onClick={() => onSettings("network")}>
            <Settings size={14} strokeWidth={1.65} aria-hidden="true" />
            出口规则
          </button>
        </div>
        {(error || notice) && (
          <div
            role={error ? "alert" : "status"}
            className={error ? `${ERROR_BANNER} mt-0` : `${INLINE_INFO} mb-0`}
          >
            {error || notice}
          </div>
        )}
        <div className="safety-section-heading flex items-center gap-2">
          <h4 className="m-0 text-strong text-sm font-medium">关键检查</h4>
          <span className="text-xs text-muted flex-1 tabular-nums">
            {total ? `${passed} / ${total} 通过` : "尚无检测记录"}
          </span>
          {report && (
            <button type="button" className={BTN_TEXT} disabled={copying} onClick={copy}>
              <Copy size={13} strokeWidth={1.65} aria-hidden="true" />
              {copying ? "正在脱敏…" : "复制报告"}
            </button>
          )}
        </div>
        {report && (
          <>
            <p className="safety-timestamp text-xs text-muted -mt-1.5 mb-0 tabular-nums">
              {report.created_at
                ? `检测于 ${new Date(report.created_at).toLocaleString("zh-CN")} · `
                : ""}
              {online ? "当前运行实例" : "未放行"}
            </p>
            <div className="safety-checks border border-ds-card-border rounded-lg bg-paper overflow-hidden divide-y divide-ds-hairline">
              {criticalChecks.map((check) => {
                const Icon =
                  check.state === "passed" ? Check : check.state === "failed" ? X : CircleHelp;
                const iconColor =
                  check.state === "passed"
                    ? "text-success"
                    : check.state === "failed"
                      ? "text-danger"
                      : "text-accent";
                return (
                  <details
                    className={`safety-check group ${check.state}`}
                    key={check.id}
                    open={check.state === "failed"}
                  >
                    <summary className="grid grid-cols-[16px_1fr_auto_14px] items-center gap-2 px-3 py-2 cursor-[var(--control-cursor,default)] list-none hover:bg-hover transition-colors duration-[60ms] [&::-webkit-details-marker]:hidden">
                      <Icon size={14} strokeWidth={1.65} className={iconColor} aria-hidden="true" />
                      <strong className="text-strong text-sm font-medium">{check.title}</strong>
                      <span className="text-xs text-muted">
                        {check.state === "passed"
                          ? "通过"
                          : check.state === "failed"
                            ? "未通过"
                            : busy && check.checked_at === report.created_at
                              ? "待检查"
                              : "未知"}
                      </span>
                      <ChevronDown
                        size={13}
                        strokeWidth={1.65}
                        className="text-muted transition-transform group-open:rotate-180"
                        aria-hidden="true"
                      />
                    </summary>
                    <div className="px-8 pb-2.5">
                      <p className="text-xs text-muted leading-normal m-0 select-text">
                        {check.evidence}
                      </p>
                      {check.state !== "passed" && check.remedy && (
                        <p className="check-remedy mt-1 mb-0 text-xs text-strong leading-normal select-text">
                          {check.remedy}
                        </p>
                      )}
                    </div>
                  </details>
                );
              })}
            </div>
          </>
        )}
        {report?.checks?.some((check) => !check.critical) && (
          <div className="safety-advisories grid gap-1.5">
            {report.checks
              .filter((check) => !check.critical)
              .map((check) => (
                <p
                  key={check.id}
                  className="flex items-start gap-1.5 text-xs leading-normal m-0 text-ink"
                >
                  <CircleHelp
                    size={13}
                    className="shrink-0 mt-0.5 text-accent"
                    aria-hidden="true"
                  />
                  <span>
                    <strong className="text-strong">{check.title}：</strong>
                    {check.evidence}
                  </span>
                </p>
              ))}
          </div>
        )}
        <DeviceChecks disabled={busy || !status.vm_running} compact />
        <details className="safety-scope border-t border-line pt-2.5 text-xs">
          <summary className="cursor-[var(--control-cursor,default)] text-strong">
            外部站点自检
          </summary>
          <div className="safety-sources flex items-center gap-2 flex-wrap mt-2">
            {EXTERNAL_TOOLS.map((site) => (
              <button
                key={site.url}
                type="button"
                className={BTN_BASE}
                disabled={!online || busy}
                onClick={() => open(site.url)}
              >
                {site.name}
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            ))}
          </div>
        </details>
      </div>
    </Modal>
  );
}
