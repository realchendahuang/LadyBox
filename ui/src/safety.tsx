import { useMutation } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  CircleHelp,
  Copy,
  LoaderCircle,
  RotateCw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { apiClient, unwrapApi, writeClipboard } from "./api";
import { queryKeys } from "./api/query-client";
import { TONE_ICON_STROKE, ToneSegmentedControl } from "./components/tone";
import { DeviceChecks } from "./device-checks";
import { SafetyOverviewSection } from "./features/safety/ArmorCenterModal";
import type { SafetyNavigationTarget } from "./features/safety/safetyHelpers";
import { type ArmorReport, useArmorReport } from "./features/safety/useArmorReport";
import { Modal } from "./modal";
import {
  BTN_BASE,
  BTN_PRIMARY,
  BTN_TEXT,
  ERROR_BANNER,
  INLINE_INFO,
  STATUS_BADGE,
  useActiveQueryClient,
} from "./panel-helpers";
import {
  networkState,
  reportForSharing,
  type SafetyCheckItem,
  type SafetyReport,
  type SafetyStatusInput,
} from "./safety-state";
import type { ConfirmDialogOptions, ConfirmDialogResult, SafetyCenterTab } from "./stores";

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
  initialTab?: SafetyCenterTab;
  armorReport?: ArmorReport | null;
  onTabChange?: (tab: SafetyCenterTab) => void;
  onClose: () => void;
  onSettings: (section?: string, intent?: string) => void;
  onOpenProjectDialog?: (path?: string) => void;
  onOpenAccounts?: () => void;
  onStartEnvironment?: () => Promise<void>;
  onOpenPage: (url: string) => Promise<unknown> | unknown;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasValidArmorReport(report: ArmorReport | null | undefined): report is ArmorReport {
  return Boolean(
    report && Array.isArray(report.base_modules) && Array.isArray(report.upgrade_modules),
  );
}

/**
 * Unified Safety Center modal combining:
 * - Tab 1 ("防护总览"): calm status overview, interactive guardian, deduplicated alerts, expandable live defenses.
 * - Tab 2 ("实测清单"): 11 critical isolation checks, device/WebGL checks, redacted export, pause/restart/re-check.
 */
export function SafetyPanel({
  status,
  initialTab = "overview",
  armorReport: armorReportProp,
  onTabChange,
  onClose,
  onSettings,
  onOpenProjectDialog,
  onOpenAccounts,
  onStartEnvironment,
  onOpenPage,
  onConfirm,
}: SafetyPanelProps) {
  const activeQueryClient = useActiveQueryClient();
  const [tab, setTab] = useState<SafetyCenterTab>(initialTab);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [copying, setCopying] = useState(false);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const armorQuery = useArmorReport(armorReportProp === undefined, { poll: false });
  const resolvedArmor = armorReportProp !== undefined ? armorReportProp : (armorQuery.data ?? null);
  const hasOverview = hasValidArmorReport(resolvedArmor);
  const activeTab: SafetyCenterTab = hasOverview ? tab : "checks";

  const selectTab = (next: SafetyCenterTab) => {
    setTab(next);
    onTabChange?.(next);
  };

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
  const failedCount = criticalChecks.filter((c) => c.state === "failed").length;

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

  const restartMutation = useMutation<unknown, Error, void>(
    {
      mutationFn: () => unwrapApi(apiClient.POST("/api/restart"), "/restart", "POST"),
      onSuccess: () => {
        void activeQueryClient.invalidateQueries({ queryKey: queryKeys.safety.all() });
        void activeQueryClient.invalidateQueries({ queryKey: queryKeys.status() });
      },
      onError: (failure) => setError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const actionBusy =
    busy || runMutation.isPending || pauseMutation.isPending || restartMutation.isPending;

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
    try {
      await runMutation.mutateAsync();
    } catch {
      // Handled by runMutation.onError
    }
  };

  const restart = async () => {
    setError("");
    if (
      !(await onConfirm({
        title: "重启隔离环境以同步配置？",
        body: "当前终端会话将结束。请先保存文件，浏览器登录与项目文件会保留。",
        confirm: "重启环境",
      }))
    ) {
      return;
    }
    restartMutation.mutate();
  };

  const pause = () => {
    setError("");
    pauseMutation.mutate();
  };

  const checkQuickAction = (
    check: SafetyCheckItem,
  ): { label: string; onClick: () => void } | null => {
    if (check.state === "passed") return null;
    switch (check.id) {
      case "guest_settings":
      case "browser_settings":
        return {
          label: "前往语言与时区",
          onClick: () => onSettings("region", "region.autoTimezone"),
        };
      case "proxy_transport":
      case "exit_consistency":
      case "third_party_reputation": {
        const isHostingBlock = /数据中心|云厂商|机房|拦截机房/.test(
          `${check.evidence ?? ""} ${check.remedy ?? ""}`,
        );
        return {
          label: "切换节点 / 出口规则",
          onClick: () =>
            onSettings("network", isHostingBlock ? "network.blockHostingAsn" : "network.proxy"),
        };
      }
      case "filesystem_boundary":
        return {
          label: "检查存储与项目",
          onClick: () => onSettings("resources", "resources.storage"),
        };
      case "dns_transport":
      case "egress_policy":
      case "udp_policy":
      case "ipv6_policy":
      case "management_boundary":
      case "fail_closed":
        return status.vm_running
          ? { label: "重启环境并重检", onClick: () => void restart() }
          : null;
      default:
        return null;
    }
  };

  const handleNavigateTarget = (target: SafetyNavigationTarget) => {
    if (target.kind === "checks") {
      selectTab("checks");
      return;
    }
    onClose();
    if (target.kind === "projects") {
      if (onOpenProjectDialog) {
        onOpenProjectDialog("");
      } else {
        onSettings("network", "network.gitIdentity");
      }
      return;
    }
    if (target.kind === "accounts") {
      if (onOpenAccounts) {
        onOpenAccounts();
      } else {
        onSettings("claude-accounts");
      }
      return;
    }
    onSettings(target.section || "general", target.searchId || "");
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

  const headerTabs = hasOverview ? (
    <ToneSegmentedControl
      ariaLabel="安全中心视图"
      size="sm"
      surface="glass"
      value={activeTab}
      onChange={selectTab}
      options={[
        { value: "overview", label: "防护总览" },
        {
          value: "checks",
          label: (
            <span className="inline-flex items-center gap-1.5">
              <span>实测清单</span>
              {total > 0 && (
                <span
                  className={`text-[11px] font-sans tone-tabular tabular-nums ${
                    failedCount > 0
                      ? "text-[var(--tone-danger-ink)] font-semibold"
                      : "text-[var(--tone-ink-muted)]"
                  }`}
                >
                  {passed}/{total}
                </span>
              )}
            </span>
          ),
        },
      ]}
    />
  ) : undefined;

  const checksFooter =
    activeTab === "checks" ? (
      <>
        {busy && (
          <span className="save-note mr-auto text-sm text-muted">{status.job?.message}</span>
        )}
        {(online || network.mode === "checking") && (
          <button
            type="button"
            className={BTN_BASE}
            disabled={pauseMutation.isPending || runMutation.isPending || restartMutation.isPending}
            aria-busy={pauseMutation.isPending || undefined}
            onClick={pause}
          >
            {pauseMutation.isPending && (
              <LoaderCircle
                size={14}
                strokeWidth={1.5}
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
        {!online &&
          network.mode !== "checking" &&
          status.vm_running &&
          status.ready &&
          safety.gate && (
            <button
              type="button"
              className={BTN_BASE}
              disabled={actionBusy}
              aria-busy={restartMutation.isPending || undefined}
              onClick={() => void restart()}
            >
              {restartMutation.isPending ? (
                <LoaderCircle
                  size={14}
                  strokeWidth={1.5}
                  className="spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <RotateCw size={14} strokeWidth={1.5} aria-hidden="true" />
              )}
              {restartMutation.isPending ? "正在重启环境…" : "重启环境"}
            </button>
          )}
        <button
          type="button"
          className={BTN_PRIMARY}
          disabled={actionBusy}
          aria-busy={busy || runMutation.isPending || undefined}
          onClick={() => void run()}
        >
          {busy || runMutation.isPending ? (
            <LoaderCircle
              size={14}
              strokeWidth={1.5}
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
    ) : undefined;

  return (
    <Modal
      title="安全中心"
      size="lg"
      headerExtra={headerTabs}
      onClose={onClose}
      footer={checksFooter}
    >
      {activeTab === "overview" && hasOverview ? (
        <SafetyOverviewSection
          report={resolvedArmor}
          refreshing={armorQuery.isFetching || busy || runMutation.isPending}
          running={Boolean(status.vm_running)}
          ready={Boolean(status.ready)}
          networkLabel={network.label}
          networkMode={network.mode}
          onStartEnvironment={
            onStartEnvironment
              ? async () => {
                  onClose();
                  await onStartEnvironment();
                }
              : undefined
          }
          onLiveCheck={run}
          onRefresh={() => void armorQuery.refetch()}
          onNavigateTarget={handleNavigateTarget}
        />
      ) : (
        <div className="modal-body tn-prose-cjk safety-body flex flex-col gap-4 [&>*]:shrink-0">
          <div
            className={`safety-summary ${network.mode} rounded-[20px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] flex gap-3.5 items-center px-5 py-3.5`}
          >
            {online ? (
              <ShieldCheck
                size={18}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className="shrink-0 text-[var(--tone-success)]"
                aria-hidden="true"
              />
            ) : network.mode === "checking" ? (
              <LoaderCircle
                size={18}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className="shrink-0 text-[var(--tone-accent)] spin"
                aria-hidden="true"
              />
            ) : (
              <ShieldAlert
                size={18}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                className="shrink-0 text-[var(--tone-warning)]"
                aria-hidden="true"
              />
            )}
            <div className="flex-1 min-w-0">
              <h3 className="text-[var(--tone-ink)] text-[15px] font-semibold tracking-[-0.015em] m-0">
                {network.label}
              </h3>
              {(busy
                ? status.job?.message
                : status.network_error || (!online && (safety.error || safety.gate?.reason))) && (
                <p className="dh-wrap-phrase text-xs text-[var(--tone-ink-muted)] m-0 mt-0.5 leading-normal">
                  {busy
                    ? status.job?.message
                    : status.network_error || safety.error || safety.gate?.reason}
                </p>
              )}
            </div>
            <button
              type="button"
              className={`${BTN_BASE} h-8 px-3.5 text-xs shrink-0`}
              onClick={() => onSettings("network", "network.exitProbe")}
            >
              <Settings
                size={13}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
              />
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
          <div className="flex flex-col gap-2">
            <div className="safety-section-heading flex items-center gap-2 px-1">
              <h4 className="m-0 text-xs font-medium text-[var(--tone-ink-muted)]">关键检查</h4>
              <span className="text-xs text-[var(--tone-ink-faint)] flex-1 font-sans tone-tabular tabular-nums">
                {total ? `${passed} / ${total} 通过` : "暂无记录"}
                {report?.created_at
                  ? ` · ${new Date(report.created_at).toLocaleTimeString("zh-CN")}`
                  : ""}
              </span>
              {report && (
                <button type="button" className={BTN_TEXT} disabled={copying} onClick={copy}>
                  <Copy
                    size={13}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                  {copying ? "正在脱敏…" : "复制报告"}
                </button>
              )}
            </div>
            {report && (
              <div className="safety-checks rounded-[20px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] overflow-hidden divide-y divide-[var(--tone-border-subtle)]">
                {criticalChecks.map((check) => {
                  const Icon =
                    check.state === "passed" ? Check : check.state === "failed" ? X : CircleHelp;
                  const iconColor =
                    check.state === "passed"
                      ? "text-[var(--tone-success)]"
                      : check.state === "failed"
                        ? "text-[var(--tone-danger)]"
                        : "text-[var(--tone-accent)]";
                  const dotColor =
                    check.state === "passed"
                      ? "bg-[var(--tone-success)]"
                      : check.state === "failed"
                        ? "bg-[var(--tone-danger)]"
                        : "bg-[var(--tone-ink-faint)]";
                  const statusInk =
                    check.state === "passed"
                      ? "text-[var(--tone-success-ink)]"
                      : check.state === "failed"
                        ? "text-[var(--tone-danger-ink)]"
                        : "text-muted";
                  const quickAction = checkQuickAction(check);
                  return (
                    <details
                      className={`safety-check group ${check.state}`}
                      key={check.id}
                      open={check.state === "failed"}
                    >
                      <summary className="grid grid-cols-[16px_1fr_auto_14px] items-center gap-2.5 px-5 py-2.5 cursor-[var(--control-cursor,pointer)] list-none hover:bg-[var(--tone-bg-hover)] transition-colors duration-[60ms] [&::-webkit-details-marker]:hidden">
                        <Icon
                          size={14}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className={iconColor}
                          aria-hidden="true"
                        />
                        <strong className="text-[var(--tone-ink)] text-[13px] font-medium">
                          {check.title}
                        </strong>
                        <span className={`${STATUS_BADGE} ${statusInk}`}>
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${dotColor}`}
                            aria-hidden="true"
                          />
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
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="text-[var(--tone-ink-faint)] transition-transform group-open:rotate-180"
                          aria-hidden="true"
                        />
                      </summary>
                      <div className="px-5 pl-[46px] pb-3 pt-0.5">
                        <p className="dh-wrap-phrase text-xs text-[var(--tone-ink-muted)] leading-normal m-0 select-text">
                          {check.evidence}
                        </p>
                        {check.state !== "passed" && (check.remedy || quickAction) && (
                          <div className="check-remedy mt-1.5 flex flex-wrap items-center justify-between gap-2 text-xs leading-normal">
                            {check.remedy && (
                              <p className="dh-wrap-phrase m-0 text-[var(--tone-ink)] select-text flex-1 min-w-[180px]">
                                {check.remedy}
                              </p>
                            )}
                            {quickAction && (
                              <button
                                type="button"
                                className={`${BTN_TEXT} shrink-0`}
                                disabled={actionBusy}
                                onClick={quickAction.onClick}
                              >
                                {quickAction.label}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </details>
                  );
                })}
              </div>
            )}
          </div>
          {report?.checks?.some((check) => !check.critical) && (
            <div className="safety-advisories rounded-[20px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-5 py-3.5 grid gap-2.5">
              {report.checks
                .filter((check) => !check.critical)
                .map((check) => {
                  const advisoryAction = checkQuickAction(check);
                  const AdvisoryIcon = check.state === "failed" ? ShieldAlert : CircleHelp;
                  const advisoryIconClass =
                    check.state === "failed"
                      ? "shrink-0 mt-0.5 text-[var(--tone-warning)]"
                      : "shrink-0 mt-0.5 text-[var(--tone-accent)]";
                  return (
                    <div
                      key={check.id}
                      className="dh-wrap-phrase flex items-start gap-2 text-xs leading-normal text-ink"
                    >
                      <AdvisoryIcon
                        size={14}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className={advisoryIconClass}
                        aria-hidden="true"
                      />
                      <div className="flex-1 min-w-0">
                        <p className="m-0 select-text text-[var(--tone-ink-secondary)]">
                          <strong className="text-[var(--tone-ink)] font-medium">
                            {check.title}：
                          </strong>
                          {check.evidence}
                        </p>
                        {(check.remedy || advisoryAction) && (
                          <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                            {check.remedy && (
                              <p className="m-0 text-[var(--tone-ink)] select-text flex-1 min-w-[180px]">
                                {check.remedy}
                              </p>
                            )}
                            {advisoryAction && (
                              <button
                                type="button"
                                className={`${BTN_TEXT} shrink-0`}
                                disabled={actionBusy}
                                onClick={advisoryAction.onClick}
                              >
                                {advisoryAction.label}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
            </div>
          )}
          <DeviceChecks disabled={busy || !status.vm_running} compact />
          <details className="safety-scope px-1 pt-1 text-xs">
            <summary className="cursor-[var(--control-cursor,pointer)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]">
              外部站点自检
            </summary>
            <div className="safety-sources flex items-center gap-2 flex-wrap mt-2">
              {EXTERNAL_TOOLS.map((site) => (
                <button
                  key={site.url}
                  type="button"
                  className={`${BTN_BASE} h-8 px-3.5 text-xs`}
                  disabled={!online || busy}
                  onClick={() => open(site.url)}
                >
                  {site.name}
                  <ArrowUpRight
                    size={12}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                  />
                </button>
              ))}
            </div>
          </details>
        </div>
      )}
    </Modal>
  );
}
