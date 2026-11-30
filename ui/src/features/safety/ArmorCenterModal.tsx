import {
  AlertTriangle,
  ArrowRight,
  Check,
  LoaderCircle,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { useState } from "react";
import { Modal } from "../../modal";
import { BTN_SM_BASE, BTN_SM_PRIMARY, BTN_TEXT } from "../../panel-ui";
import { useOverlayStore } from "../../stores";
import {
  type ArmorAlert,
  type ArmorModule,
  type ArmorReport,
  useApplyArmorUpgrade,
} from "./useArmorReport";

export interface ArmorCenterModalProps {
  report: ArmorReport;
  refreshing?: boolean;
  onRefresh: () => void;
  onNavigate: (route: string) => void;
  onClose: () => void;
}

function tierDisplay(tier: string): { label: string; tone: string; bar: string } {
  switch (tier) {
    case "hardened":
      return {
        label: "高阶安全防护",
        tone: "text-success bg-success/12 border-success/30",
        bar: "bg-success",
      };
    case "solid":
      return {
        label: "进阶均衡",
        tone: "text-accent bg-accent/12 border-accent/30",
        bar: "bg-accent",
      };
    case "degraded":
      return {
        label: "基础项需修复",
        tone: "text-danger bg-danger/12 border-danger/30",
        bar: "bg-danger",
      };
    default:
      return {
        label: "基础防护就绪",
        tone: "text-strong bg-ds-card border-ds-card-border",
        bar: "bg-accent",
      };
  }
}

function resolveModuleRoute(mod: ArmorModule): string {
  const route = mod.action_route || "";
  if (route === "settings") {
    if (mod.id === "display_hardware" || mod.id === "browser_stealth") return "general";
    if (mod.id === "timezone_locale") return "region";
  }
  return route;
}

function resolveAlertRoute(alert: ArmorAlert): string {
  const route = alert.action_route || "";
  if (route === "settings") {
    if (alert.code === "mainland_timezone") return "region";
    return "general";
  }
  return route;
}

function routeLabel(route: string): string {
  switch (route) {
    case "proxy":
      return "前往节点体检";
    case "accounts":
      return "前往账号管理";
    case "general":
      return "前往通用与显示";
    case "region":
      return "前往语言与时区";
    case "settings":
      return "前往地区与显示";
    case "projects":
      return "前往项目授权";
    case "safety":
      return "查看安全详情";
    default:
      return "去配置";
  }
}

export function ArmorCenterModal({
  report,
  refreshing = false,
  onRefresh,
  onNavigate,
  onClose,
}: ArmorCenterModalProps) {
  const notify = useOverlayStore((s) => s.notify);
  const applyMutation = useApplyArmorUpgrade();
  const [applyingAction, setApplyingAction] = useState("");
  const tier = tierDisplay(report.tier);
  const baseModulesSum = report.base_modules.reduce(
    (sum, mod) => sum + (mod.not_applicable ? 0 : Math.max(0, mod.max_points)),
    0,
  );
  const baseMax =
    typeof report.base_max_score === "number" && report.base_max_score > 0
      ? report.base_max_score
      : baseModulesSum >= report.base_score && baseModulesSum > 0
        ? baseModulesSum
        : Math.min(60, report.max_achievable_score);
  const upgradeMax =
    typeof report.upgrade_max_score === "number" && report.upgrade_max_score >= 0
      ? report.upgrade_max_score
      : Math.max(0, report.max_achievable_score - baseMax);
  const pct = Math.max(
    0,
    Math.min(
      100,
      Math.round((report.total_score / Math.max(1, report.max_achievable_score)) * 100),
    ),
  );

  const runApply = async (action: string) => {
    setApplyingAction(action);
    try {
      const res = await applyMutation.mutateAsync({ action, enable: true });
      if (res.message) notify(res.message);
    } catch (error) {
      notify(error instanceof Error ? error.message : "应用防护配置失败");
    } finally {
      setApplyingAction("");
    }
  };

  const renderModuleCard = (mod: ArmorModule) => {
    const isNotApplicable = Boolean(mod.not_applicable || mod.status === "not_applicable");
    const remaining = isNotApplicable ? 0 : Math.max(0, mod.max_points - mod.earned_points);
    const full = !isNotApplicable && mod.max_points > 0 && remaining === 0;
    const isBusy = applyingAction === mod.apply_action && applyMutation.isPending;
    const targetRoute = resolveModuleRoute(mod);
    const hasDualActions = !isNotApplicable && !full && Boolean(mod.apply_action && targetRoute);
    const statusTone =
      mod.status === "fault"
        ? "border-danger/35 bg-danger/5"
        : mod.status === "warning"
          ? "border-warning/35 bg-warning/5"
          : isNotApplicable
            ? "border-dashed border-ds-card-border/80 bg-ds-card/40 opacity-75"
            : full
              ? "border-success/25 bg-paper"
              : "border-ds-card-border bg-paper";

    const actions = (
      <div
        className={`flex items-center gap-1.5 flex-wrap justify-end ${
          hasDualActions ? "w-full pt-1.5 border-t border-ds-hairline/70" : "shrink-0"
        }`}
      >
        {isNotApplicable ? (
          targetRoute ? (
            <button
              type="button"
              className={`${BTN_TEXT} text-xs text-muted hover:text-strong`}
              onClick={() => {
                onClose();
                onNavigate(targetRoute);
              }}
            >
              {routeLabel(targetRoute)}
              <ArrowRight size={12} strokeWidth={1.65} aria-hidden="true" />
            </button>
          ) : null
        ) : full ? (
          <span className="inline-flex items-center gap-1 text-xs text-success font-medium px-2 py-1 rounded-md bg-success/10">
            <Check size={13} strokeWidth={2} aria-hidden="true" />
            已达标
          </span>
        ) : (
          <>
            {mod.apply_action && (
              <button
                type="button"
                className={BTN_SM_PRIMARY}
                disabled={applyMutation.isPending}
                onClick={() => {
                  if (mod.apply_action) void runApply(mod.apply_action);
                }}
              >
                {isBusy && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
                {mod.apply_label || "立即开启"}
              </button>
            )}
            {targetRoute && (
              <button
                type="button"
                className={BTN_SM_BASE}
                onClick={() => {
                  onClose();
                  onNavigate(targetRoute);
                }}
              >
                {routeLabel(targetRoute)}
                <ArrowRight size={12} strokeWidth={1.65} aria-hidden="true" />
              </button>
            )}
          </>
        )}
      </div>
    );

    return (
      <div
        key={mod.id}
        className={`rounded-lg border p-3 flex flex-col gap-2 transition-colors ${statusTone}`}
      >
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="min-w-0 flex-1 basis-[240px]">
            <div className="flex items-center gap-1.5 flex-wrap">
              <strong
                className={`text-sm font-medium ${isNotApplicable ? "text-muted" : "text-strong"}`}
              >
                {mod.title}
              </strong>
              {isNotApplicable ? (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs bg-chrome-dark/70 text-muted">
                  当前模式不适用
                </span>
              ) : (
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-mono tabular-nums ${
                    mod.status === "fault"
                      ? "bg-danger/15 text-danger"
                      : full
                        ? "bg-success/15 text-success"
                        : "bg-chrome-dark/80 text-ink"
                  }`}
                >
                  {mod.earned_points} / {mod.max_points} 分
                </span>
              )}
              {!isNotApplicable && remaining > 0 && mod.layer === "upgrade" && (
                <span className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-xs bg-accent/12 text-accent font-medium tabular-nums">
                  <Sparkles size={10} strokeWidth={1.8} aria-hidden="true" />可 +{remaining} 分
                </span>
              )}
            </div>
            <p className="text-xs text-muted m-0 mt-1 leading-relaxed">{mod.evidence}</p>
          </div>
          {!hasDualActions && actions}
        </div>
        {hasDualActions && actions}
      </div>
    );
  };

  const renderAlert = (alert: ArmorAlert) => {
    const high = alert.severity === "high";
    const isBusy = applyingAction === alert.apply_action && applyMutation.isPending;
    const targetRoute = resolveAlertRoute(alert);
    return (
      <div
        key={`${alert.code}-${alert.title}`}
        className={`rounded-lg border px-3 py-2.5 flex flex-wrap items-start justify-between gap-2.5 ${
          high ? "border-danger/40 bg-danger/8" : "border-warning/40 bg-warning/8"
        }`}
      >
        <div className="flex items-start gap-2 min-w-0 flex-1 basis-[220px]">
          {high ? (
            <ShieldAlert size={15} className="text-danger shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <AlertTriangle size={15} className="text-warning shrink-0 mt-0.5" aria-hidden="true" />
          )}
          <div className="min-w-0">
            <p className="text-xs font-medium text-strong m-0">{alert.title}</p>
            {alert.detail && (
              <p className="text-xs text-muted m-0 mt-0.5 leading-normal">{alert.detail}</p>
            )}
          </div>
        </div>
        <div className="shrink-0 flex items-center gap-1.5 flex-wrap justify-end">
          {alert.apply_action && (
            <button
              type="button"
              className={BTN_SM_PRIMARY}
              disabled={applyMutation.isPending}
              onClick={() => {
                if (alert.apply_action) void runApply(alert.apply_action);
              }}
            >
              {isBusy && <LoaderCircle size={12} className="spin" aria-hidden="true" />}
              {alert.apply_label || "一键修复"}
            </button>
          )}
          {targetRoute && (
            <button
              type="button"
              className={BTN_SM_BASE}
              onClick={() => {
                onClose();
                onNavigate(targetRoute);
              }}
            >
              {routeLabel(targetRoute)}
              <ArrowRight size={12} strokeWidth={1.65} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <Modal title="安全评分与检查" onClose={onClose} wide>
      <div className="modal-body min-h-0 flex flex-col gap-4">
        {/* Hero Score Card */}
        <div className="rounded-lg border border-ds-card-border bg-ds-card/60 p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-lg bg-paper border border-ds-card-border flex items-center justify-center shadow-xs">
                {report.tier === "hardened" ? (
                  <ShieldCheck
                    size={24}
                    className="text-success"
                    strokeWidth={1.65}
                    aria-hidden="true"
                  />
                ) : report.tier === "degraded" ? (
                  <ShieldAlert
                    size={24}
                    className="text-danger"
                    strokeWidth={1.65}
                    aria-hidden="true"
                  />
                ) : (
                  <Shield size={24} className="text-accent" strokeWidth={1.65} aria-hidden="true" />
                )}
              </div>
              <div>
                <div className="flex items-baseline gap-2 flex-wrap">
                  <span className="text-2xl font-serif font-semibold text-strong tabular-nums">
                    {report.total_score}
                  </span>
                  <span className="text-xs text-muted tabular-nums">
                    / {report.max_achievable_score} 分
                  </span>
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border ${tier.tone}`}
                  >
                    {tier.label}
                  </span>
                  {report.mode_label && (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs border border-ds-card-border bg-paper text-muted">
                      {report.mode_label}
                    </span>
                  )}
                </div>
              </div>
            </div>
            <button
              type="button"
              className={`${BTN_TEXT} text-xs`}
              onClick={onRefresh}
              disabled={refreshing}
            >
              <RefreshCw size={13} className={refreshing ? "spin" : ""} aria-hidden="true" />
              重新计算
            </button>
          </div>
          <div
            className="h-2 rounded-full bg-chrome-dark/80 overflow-hidden"
            role="progressbar"
            aria-label="安全防护综合评分进度"
            aria-valuemin={0}
            aria-valuemax={Math.max(1, report.max_achievable_score)}
            aria-valuenow={report.total_score}
          >
            <div
              className={`h-full rounded-full transition-all duration-300 ${tier.bar}`}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>

        {/* Active Risk Alerts (only when real pitfalls exist) */}
        {report.active_alerts.length > 0 && (
          <section className="flex flex-col gap-2">
            <h4 className="m-0 text-sm font-medium text-strong tabular-nums">
              当前风险提示（{report.active_alerts.length}）
            </h4>
            <div className="flex flex-col gap-2">{report.active_alerts.map(renderAlert)}</div>
          </section>
        )}

        {/* Layer B: Upgradeable Protection Cards */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h4 className="m-0 text-sm font-medium text-strong">进阶防护</h4>
            <span className="text-xs text-muted tabular-nums">
              已获 +{report.upgrade_score} / {upgradeMax} 分
            </span>
          </div>
          <div className="flex flex-col gap-2">{report.upgrade_modules.map(renderModuleCard)}</div>
        </section>

        {/* Layer A: Automatic Base Protection */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h4 className="m-0 text-sm font-medium text-strong">基础安全防护</h4>
            <span className="text-xs text-muted tabular-nums">
              {report.base_score} / {baseMax} 分
            </span>
          </div>
          <div className="flex flex-col gap-2">{report.base_modules.map(renderModuleCard)}</div>
        </section>
      </div>
    </Modal>
  );
}
