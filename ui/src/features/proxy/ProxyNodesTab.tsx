import {
  Activity,
  ArrowRight,
  Check,
  Download,
  FileText,
  Globe2,
  LoaderCircle,
  Plus,
  RefreshCw,
  Route,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { Fragment } from "react";
import type { components } from "../../api/schema";
import { ToneGlassBar } from "../../components/tone";
import { InlineSelect } from "../../inline-select";
import {
  BTN_BASE,
  BTN_ICON,
  BTN_PRIMARY,
  BTN_TEXT,
  ERROR_BANNER,
  FIELD_HELP,
  isImeComposing,
  STATUS_BADGE,
} from "../../panel-helpers";
import { SafetyMessage } from "../../safety-message";
import { SettingsSegmented } from "../settings/SettingsPrimitives";
import type { FlatProxyNode, ProxyView, SourceMode } from "./types";

export type ProxyPurityReport = components["schemas"]["PurityReport"];
export type ProxyNodeSortMode = "default" | "delay" | "purity";

export interface ProxyNodesTabProps {
  proxy: ProxyView;
  allNodes: FlatProxyNode[];
  nodes: FlatProxyNode[];
  route: string[];
  savedRoute: string[];
  routeChanged: boolean;
  routeValid: boolean;
  routeDraft: string[] | null;
  search: string;
  source: string;
  delays: Record<string, string>;
  purities?: Record<string, ProxyPurityReport>;
  probingPurityId?: string;
  measuring?: boolean;
  measuringIds?: ReadonlySet<string>;
  measureProgress?: { done: number; total: number } | null;
  sortMode?: ProxyNodeSortMode;
  busy: boolean;
  pending: string;
  activeError: string;
  initializing?: boolean;
  onSearchChange: (value: string) => void;
  onSourceChange: (value: string) => void;
  onSortModeChange?: (mode: ProxyNodeSortMode) => void;
  onRouteDraftChange: (next: string[] | null) => void;
  onApplyRoute: (nodeIDs: string[]) => Promise<void>;
  onMeasure: (ids: string[]) => Promise<void>;
  onCancelMeasure?: () => void;
  onProbePurity?: (nodeId: string) => Promise<void>;
  onCancelProbePurity?: () => void;
  onOpenAddSource: (initialMode?: SourceMode) => void;
}

/** Proxy node selector, chain builder, search bar, and HTTP delay test panel. */
export function ProxyNodesTab({
  proxy,
  allNodes,
  nodes,
  route,
  savedRoute,
  routeChanged,
  routeValid,
  routeDraft,
  search,
  source,
  delays,
  purities = {},
  probingPurityId = "",
  measuring = false,
  measuringIds,
  measureProgress = null,
  sortMode = "default",
  busy,
  pending,
  activeError,
  initializing = false,
  onSearchChange,
  onSourceChange,
  onSortModeChange,
  onRouteDraftChange,
  onApplyRoute,
  onMeasure,
  onCancelMeasure,
  onProbePurity,
  onCancelProbePurity,
  onOpenAddSource,
}: ProxyNodesTabProps) {
  const exitHopId = route.at(-1) ?? "";
  const transitHopIds = route.slice(0, -1);
  const routeName = (id: string) => allNodes.find((n) => n.id === id)?.name || "待选择";
  const updateHop = (index: number, id: string) =>
    onRouteDraftChange(route.map((current, i) => (i === index ? id : current)));

  const showRouteCard = allNodes.length > 0 && (!initializing || route.length > 1);

  return (
    <>
      {showRouteCard && (
        <section
          className="proxy-route tone-card dh-card mb-3.5 rounded-[var(--tone-radius-xl,12px)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-5 py-4"
          aria-labelledby="proxy-route-title"
        >
          <div className="proxy-route-heading flex items-center justify-between gap-2 max-[640px]:flex-col max-[640px]:items-start">
            <h4
              id="proxy-route-title"
              className="m-0 text-sm font-medium text-[var(--tone-ink,var(--dh-ink))]"
            >
              连接链路
            </h4>
            <SettingsSegmented
              ariaLabel="连接方式"
              value={route.length > 1 ? "chain" : "single"}
              disabled={busy}
              className="proxy-route-mode shrink-0"
              options={[
                { value: "single", label: "单节点" },
                { value: "chain", label: "链式代理" },
              ]}
              onChange={(next) => {
                if (next === "single") {
                  onRouteDraftChange([exitHopId]);
                } else if (route.length === 1) {
                  onRouteDraftChange(["", route[0] ?? ""]);
                }
              }}
            />
          </div>

          <ol className="proxy-route-hops mx-0 my-2 list-none p-0">
            {route.map((id, index) => {
              const final = index === route.length - 1;
              const label = final
                ? "最终出口"
                : `中转节点${route.length > 2 ? ` ${index + 1}` : ""}`;
              const hopKey = final ? "exit" : `transit-${index + 1}`;
              return (
                <li
                  key={hopKey}
                  className={`proxy-route-hop relative flex items-end gap-2 pb-2 last:pb-0 ${
                    final ? "is-exit" : ""
                  }`}
                >
                  {route.length > 1 && (
                    <span
                      className={`proxy-hop-number tone-tabular dh-tabular mb-[5px] grid h-5 w-5 flex-none place-items-center rounded-full border text-xs tabular-nums ${
                        final
                          ? "border-[var(--tone-primary,var(--dh-primary))] bg-[var(--tone-primary,var(--dh-primary))] text-[var(--tone-ink-on-primary,var(--dh-ink-on-primary))]"
                          : "border-[var(--tone-border,var(--dh-border))] text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
                      }`}
                      aria-hidden="true"
                    >
                      {index + 1}
                    </span>
                  )}
                  <div className="proxy-hop-control min-w-0 flex-1 [&_.inline-select]:block [&_.inline-select]:w-full [&_.inline-select-trigger]:h-[32px] [&_.inline-select-trigger]:w-full [&_.inline-select-trigger]:rounded-[var(--tone-radius-md,8px)] [&_.inline-select-trigger]:border [&_.inline-select-trigger]:border-[var(--tone-border,var(--dh-border))] [&_.inline-select-trigger]:bg-[var(--tone-bg-input,var(--dh-bg-input))] [&_.inline-select-trigger]:px-2.5 [&_.inline-select-trigger]:py-1 [&_.inline-select-trigger]:text-left [&_.inline-select-trigger]:text-sm [&_.inline-select-trigger]:font-normal [&_.inline-select-trigger]:text-[var(--tone-ink,var(--dh-ink))]">
                    <label
                      htmlFor={`proxy-hop-${index}`}
                      className="mx-0 mt-0 mb-[3px] block text-xs font-medium text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
                    >
                      {label}
                    </label>
                    <InlineSelect
                      id={`proxy-hop-${index}`}
                      aria-label={label}
                      value={id}
                      disabled={busy}
                      onValueChange={(next) => updateHop(index, next)}
                    >
                      <option value="" disabled>
                        请选择{label}
                      </option>
                      {Boolean(id) && !allNodes.some((n) => n.id === id) && (
                        <option value={id} disabled>
                          节点已被移除，请重新选择
                        </option>
                      )}
                      {proxy.sources.map((src) => (
                        <optgroup key={src.id} label={src.name}>
                          {src.nodes.map((n) => (
                            <option
                              key={n.id}
                              value={n.id}
                              disabled={route.some((hop, i) => i !== index && hop === n.id)}
                            >
                              {n.name}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </InlineSelect>
                  </div>
                  {!final && (
                    <button
                      className={`${BTN_ICON} proxy-hop-remove mb-0.5 flex-none`}
                      type="button"
                      disabled={busy}
                      aria-label={`移除${label}`}
                      title={`移除${label}`}
                      onClick={() => onRouteDraftChange(route.filter((_, i) => i !== index))}
                    >
                      <X size={14} strokeWidth={1.5} />
                    </button>
                  )}
                </li>
              );
            })}
          </ol>

          {route.length > 1 && route.length < allNodes.length && (
            <button
              type="button"
              className={`${BTN_BASE} proxy-route-add mb-2 ml-7`}
              disabled={busy || route.length >= allNodes.length}
              onClick={() => onRouteDraftChange([...route.slice(0, -1), "", exitHopId])}
            >
              <Plus size={13} strokeWidth={1.5} />
              添加中转
            </button>
          )}

          {route.length > 1 && (
            <section
              className="proxy-route-preview flex flex-wrap items-center gap-[5px] border-t border-[var(--tone-border-subtle,var(--dh-border-subtle))] pt-2 text-xs [overflow-wrap:anywhere] text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
              aria-label="待应用链路"
            >
              <Route size={13} strokeWidth={1.5} aria-hidden="true" />
              <span>LadyBox</span>
              {(() => {
                const seen = new Map<string, number>();
                return route.map((id) => {
                  const base = id || "empty";
                  const occurrence = (seen.get(base) ?? 0) + 1;
                  seen.set(base, occurrence);
                  return (
                    <Fragment key={`preview-${base}#${occurrence}`}>
                      <ArrowRight size={11} strokeWidth={1.5} aria-hidden="true" />
                      <strong className="font-medium text-[var(--tone-ink,var(--dh-ink))]">
                        {routeName(id)}
                      </strong>
                    </Fragment>
                  );
                });
              })()}
              <ArrowRight size={11} strokeWidth={1.5} aria-hidden="true" />
              <span>目标网站</span>
            </section>
          )}
        </section>
      )}

      {allNodes.length > 0 && (
        <div className="proxy-toolbar my-2 flex flex-wrap items-center gap-1.5 [&_.inline-select]:max-w-[150px]">
          <label className="proxy-search m-0 flex h-control-md min-w-[140px] flex-1 flex-row items-center gap-1.5 rounded-[var(--tone-radius-md,8px)] border border-[var(--tone-border,var(--dh-border))] bg-[var(--tone-bg-input,var(--dh-bg-input))] px-2.5 text-[var(--tone-ink-muted,var(--dh-ink-muted))] transition-[border-color,box-shadow] duration-[var(--tone-dur-micro,110ms)] focus-within:border-[var(--tone-accent,var(--dh-accent))] focus-within:shadow-[var(--tone-shadow-focus,var(--dh-shadow-focus))] hover:border-[var(--tone-border-hover,var(--dh-border-hover))]">
            <Search size={13} strokeWidth={1.5} />
            <input
              aria-label="搜索节点"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.nativeEvent.isComposing || isImeComposing(e))) {
                  e.preventDefault();
                }
              }}
              placeholder="搜索节点、来源或协议"
              className="m-0 h-full min-w-0 flex-1 border-0 bg-transparent p-0 text-sm text-[var(--tone-ink,var(--dh-ink))] shadow-none outline-none placeholder:text-[var(--tone-ink-faint,var(--dh-ink-faint))]"
            />
          </label>
          {proxy.sources.length > 0 && (
            <InlineSelect
              aria-label="节点来源"
              value={source}
              onValueChange={(next) => onSourceChange(next)}
            >
              <option value="">全部来源</option>
              {proxy.sources.map((src) => (
                <option key={src.id} value={src.id}>
                  {src.name}
                </option>
              ))}
            </InlineSelect>
          )}
          {onSortModeChange && (
            <InlineSelect
              aria-label="节点排序"
              value={sortMode}
              onValueChange={(next) => onSortModeChange(next as ProxyNodeSortMode)}
            >
              <option value="default">默认排序</option>
              <option value="delay">延迟从低到高</option>
              <option value="purity">纯净度从高到低</option>
            </InlineSelect>
          )}
          {measuring && onCancelMeasure ? (
            <button
              type="button"
              className={`${BTN_BASE} tone-tabular dh-tabular tabular-nums`}
              onClick={onCancelMeasure}
            >
              <LoaderCircle
                size={13}
                strokeWidth={1.5}
                className="spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              {measureProgress && measureProgress.total > 1
                ? `取消测速（${measureProgress.done}/${measureProgress.total}）`
                : "取消测速"}
            </button>
          ) : (
            <button
              type="button"
              className={BTN_BASE}
              disabled={busy || !proxy.running || !nodes.length}
              title={
                busy
                  ? "当前有任务正在执行，请稍候"
                  : !proxy.running
                    ? "请先应用代理节点并启动代理核心后再测速"
                    : !nodes.length
                      ? "当前筛选结果为空，无法测速"
                      : "检测 HTTP 往返延迟"
              }
              onClick={() => void onMeasure(nodes.map((n) => n.id))}
            >
              <Activity size={13} strokeWidth={1.5} />
              测速
            </button>
          )}
          {probingPurityId && onCancelProbePurity ? (
            <button
              type="button"
              className={BTN_BASE}
              title="取消正在进行的纯净度体检"
              onClick={onCancelProbePurity}
            >
              <LoaderCircle
                size={13}
                strokeWidth={1.5}
                className="spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              取消体检
            </button>
          ) : (
            onProbePurity &&
            proxy.selected && (
              <button
                type="button"
                className={BTN_BASE}
                disabled={busy || !proxy.running || Boolean(probingPurityId)}
                title={
                  busy
                    ? "当前有任务正在执行，请稍候"
                    : !proxy.running
                      ? "请先应用代理节点并启动代理核心后再体检"
                      : probingPurityId
                        ? "正在体检其他节点，请稍候"
                        : "体检当前出口纯净度"
                }
                onClick={() => {
                  if (proxy.selected) void onProbePurity(proxy.selected);
                }}
              >
                {probingPurityId === proxy.selected ? (
                  <LoaderCircle
                    size={13}
                    strokeWidth={1.5}
                    className="spin motion-reduce:animate-none"
                  />
                ) : (
                  <ShieldCheck size={13} strokeWidth={1.5} />
                )}
                纯净度体检
              </button>
            )
          )}
          <button
            type="button"
            className={BTN_BASE}
            disabled={busy}
            onClick={() => onOpenAddSource("url")}
          >
            <Plus size={13} strokeWidth={1.5} />
            添加来源
          </button>
        </div>
      )}

      {(() => {
        const selectedPurity = proxy.selected ? purities[proxy.selected] : undefined;
        if (!selectedPurity) return null;
        const isFullPurity = Boolean(selectedPurity.active_node);
        const latencyParts = [
          selectedPurity.claude_latency_ms > 0
            ? `Claude ${selectedPurity.claude_latency_ms} ms`
            : "",
          selectedPurity.anthropic_latency_ms > 0
            ? `API ${selectedPurity.anthropic_latency_ms} ms`
            : "",
        ].filter(Boolean);
        return (
          <div className="tone-card dh-card mb-2 flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-lg,10px)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-2 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span
                className={`${STATUS_BADGE} tone-tabular rounded-full px-2 py-0.5 font-sans tabular-nums ${
                  selectedPurity.verdict === "recommended"
                    ? "bg-[var(--tone-success-soft,var(--dh-success-soft))] text-[var(--tone-success-ink,var(--dh-success-ink))]"
                    : selectedPurity.verdict === "blocked"
                      ? "bg-[var(--tone-danger-soft,var(--dh-danger-soft))] text-[var(--tone-danger-ink,var(--dh-danger-ink))]"
                      : "bg-[var(--tone-warning-soft,var(--dh-warning-soft))] text-[var(--tone-warning-ink,var(--dh-warning-ink))]"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    selectedPurity.verdict === "recommended"
                      ? "bg-[var(--tone-success,var(--dh-success))]"
                      : selectedPurity.verdict === "blocked"
                        ? "bg-[var(--tone-danger,var(--dh-danger))]"
                        : "bg-[var(--tone-warning,var(--dh-warning))]"
                  }`}
                  aria-hidden="true"
                />
                {isFullPurity
                  ? `完整体检 ${selectedPurity.purity_score}/100`
                  : `仅测连通 ${selectedPurity.purity_score}/60`}
              </span>
              {selectedPurity.country_code && (
                <span className="font-medium text-[var(--tone-ink,var(--dh-ink))]">
                  {selectedPurity.country_code}
                  {selectedPurity.exit_class === "residential"
                    ? " · 住宅 ISP"
                    : selectedPurity.exit_class === "clean"
                      ? " · 干净原生"
                      : selectedPurity.exit_class === "hosting"
                        ? ` · 机房${selectedPurity.hosting_provider ? `（${selectedPurity.hosting_provider}）` : ""}`
                        : ""}
                </span>
              )}
              <span className="truncate text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                {selectedPurity.summary}
              </span>
            </div>
            {latencyParts.length > 0 && (
              <span className="tone-tabular dh-tabular shrink-0 text-2xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
                {latencyParts.join(" · ")}
              </span>
            )}
          </div>
        );
      })()}

      {!allNodes.length ? (
        <div className="proxy-empty flex flex-col items-center justify-center gap-3 rounded-[var(--tone-radius-xl,12px)] border !border-dashed border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-5 py-7 text-center">
          <Download
            size={20}
            strokeWidth={1.5}
            className="text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
            aria-hidden="true"
          />
          <strong className="block text-sm font-medium text-[var(--tone-ink,var(--dh-ink))]">
            添加第一份代理来源
          </strong>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button type="button" className={BTN_PRIMARY} onClick={() => onOpenAddSource("url")}>
              <Globe2 size={14} strokeWidth={1.5} aria-hidden="true" />
              导入订阅链接
            </button>
            <button type="button" className={BTN_BASE} onClick={() => onOpenAddSource("file")}>
              <FileText size={14} strokeWidth={1.5} aria-hidden="true" />
              导入配置文件
            </button>
            <button type="button" className={BTN_BASE} onClick={() => onOpenAddSource("manual")}>
              <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
              手动添加节点
            </button>
          </div>
        </div>
      ) : (
        <div className="proxy-node-list tone-card dh-card tone-scrollbar max-h-[300px] overflow-x-hidden overflow-y-auto rounded-[var(--tone-radius-xl,12px)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
          {nodes.map((n) => {
            const isSelectedExit = n.id === exitHopId;
            const isTransit = transitHopIds.includes(n.id);
            return (
              <div
                className={`proxy-node flex items-center gap-1.5 border-b border-[var(--tone-border-subtle,var(--dh-border-subtle))] pr-3.5 transition-colors duration-[var(--tone-dur-instant,75ms)] last:border-b-0 ${
                  isSelectedExit
                    ? "selected bg-[var(--tone-bg-selected,var(--dh-bg-selected))]"
                    : ""
                }`}
                key={n.id}
              >
                <button
                  type="button"
                  className="proxy-node-choice flex min-h-[36px] min-w-0 flex-1 cursor-[var(--control-cursor,pointer)] items-center justify-start gap-2.5 rounded-none border-0 bg-transparent px-3 py-1.5 text-left text-inherit transition-colors duration-[var(--tone-dur-instant,75ms)] enabled:hover:bg-[var(--tone-bg-hover,var(--dh-bg-hover))] disabled:cursor-default"
                  disabled={busy || !proxy.core_available || isTransit}
                  title={isTransit ? "此节点已用作中转" : "选为最终出口"}
                  onClick={() => updateHop(route.length - 1, n.id)}
                  aria-pressed={isSelectedExit}
                  aria-label={`选择节点 ${n.name}`}
                >
                  <span
                    className={`proxy-radio grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border transition-[background-color,border-color] duration-[var(--tone-dur-instant,75ms)] ${
                      isSelectedExit
                        ? "border-[var(--tone-primary,var(--dh-primary))] bg-[var(--tone-primary,var(--dh-primary))] text-[var(--tone-ink-on-primary,var(--dh-ink-on-primary))]"
                        : "border-[var(--tone-border-strong,var(--dh-border-strong))]"
                    }`}
                  >
                    {isSelectedExit && <Check size={10} strokeWidth={1.5} absoluteStrokeWidth />}
                  </span>
                  <strong
                    className="proxy-node-name overflow-hidden text-sm font-medium text-ellipsis whitespace-nowrap text-[var(--tone-ink,var(--dh-ink))]"
                    title={n.name}
                  >
                    {n.name}
                  </strong>
                  <small
                    className="proxy-node-meta ml-auto max-w-[140px] truncate text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] max-[640px]:hidden"
                    title={`${n.source} · ${n.type.toUpperCase()}`}
                  >
                    {n.source} · {n.type.toUpperCase()}
                  </small>
                </button>
                {savedRoute.includes(n.id) && (
                  <span className="proxy-node-role rounded-full bg-[var(--tone-bg-muted,var(--dh-bg-muted))] px-1.5 py-px text-xs whitespace-nowrap text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                    {n.id === proxy.selected ? "出口" : "中转"}
                  </span>
                )}
                {(() => {
                  const nodePurity = purities[n.id];
                  if (!nodePurity) return null;
                  const isFull = Boolean(nodePurity.active_node);
                  const classPrefix = isFull
                    ? nodePurity.exit_class === "residential"
                      ? "住宅 "
                      : nodePurity.exit_class === "clean"
                        ? "原生 "
                        : nodePurity.exit_class === "hosting"
                          ? "机房 "
                          : "完整 "
                    : "仅测连通 ";
                  return (
                    <span
                      className={`${STATUS_BADGE} tone-tabular rounded-full px-2 py-px font-sans tabular-nums ${
                        nodePurity.verdict === "recommended"
                          ? "bg-[var(--tone-success-soft,var(--dh-success-soft))] text-[var(--tone-success-ink,var(--dh-success-ink))]"
                          : nodePurity.verdict === "blocked"
                            ? "bg-[var(--tone-danger-soft,var(--dh-danger-soft))] text-[var(--tone-danger-ink,var(--dh-danger-ink))]"
                            : "bg-[var(--tone-bg-muted,var(--dh-bg-muted))] text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
                      }`}
                      title={nodePurity.summary}
                    >
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          nodePurity.verdict === "recommended"
                            ? "bg-[var(--tone-success,var(--dh-success))]"
                            : nodePurity.verdict === "blocked"
                              ? "bg-[var(--tone-danger,var(--dh-danger))]"
                              : "bg-[var(--tone-ink-faint,var(--dh-ink-faint))]"
                        }`}
                        aria-hidden="true"
                      />
                      {classPrefix}
                      {nodePurity.purity_score}/{isFull ? 100 : 60}
                    </span>
                  );
                })()}
                {delays[n.id] && (
                  <span className="proxy-delay tone-tabular dh-tabular text-right font-sans text-xs whitespace-nowrap text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
                    {delays[n.id]}
                  </span>
                )}
                {onProbePurity &&
                  (probingPurityId === n.id && onCancelProbePurity ? (
                    <button
                      type="button"
                      className={`${BTN_ICON} h-6 w-6 flex-none`}
                      aria-label={`取消体检 ${n.name}`}
                      title="取消正在进行的纯净度体检"
                      onClick={onCancelProbePurity}
                    >
                      <LoaderCircle
                        size={12}
                        strokeWidth={1.5}
                        className="spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={`${BTN_ICON} h-6 w-6 flex-none`}
                      aria-label={`体检纯净度 ${n.name}`}
                      title={
                        busy
                          ? "当前有任务正在执行，请稍候"
                          : !proxy.running
                            ? "请先启动代理核心后再体检"
                            : probingPurityId
                              ? "正在体检中，请稍候"
                              : "体检纯净度"
                      }
                      disabled={busy || !proxy.running || Boolean(probingPurityId)}
                      onClick={() => void onProbePurity(n.id)}
                    >
                      {probingPurityId === n.id ? (
                        <LoaderCircle
                          size={12}
                          strokeWidth={1.5}
                          className="spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      ) : (
                        <ShieldCheck size={13} strokeWidth={1.5} aria-hidden="true" />
                      )}
                    </button>
                  ))}
                <button
                  type="button"
                  className={`${BTN_ICON} proxy-speed-btn h-6 w-6 flex-none`}
                  aria-label={`测速 ${n.name}`}
                  title={
                    busy
                      ? "当前有任务正在执行，请稍候"
                      : !proxy.running
                        ? "请先启动代理核心后再测速"
                        : measuring
                          ? "正在测速中，请稍候"
                          : "测速"
                  }
                  disabled={busy || !proxy.running || measuring}
                  onClick={() => void onMeasure([n.id])}
                >
                  {measuringIds?.has(n.id) ? (
                    <LoaderCircle
                      size={12}
                      strokeWidth={1.5}
                      className="spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  ) : (
                    <Activity size={13} strokeWidth={1.5} aria-hidden="true" />
                  )}
                </button>
              </div>
            );
          })}
          {!nodes.length && (
            <div className="proxy-no-match space-y-1.5 p-4 text-center">
              <p className={`${FIELD_HELP} m-0`}>没有符合搜索条件的节点。</p>
              {(search || source) && (
                <button
                  type="button"
                  className={BTN_TEXT}
                  onClick={() => {
                    onSearchChange("");
                    onSourceChange("");
                  }}
                >
                  清空筛选
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {allNodes.length > 0 && (
        <ToneGlassBar
          as="div"
          edge="floating"
          className={`proxy-apply-bar proxy-route-actions tone-floating-bar sticky bottom-2 z-[var(--tone-z-sticky,20)] mt-3 flex items-center justify-between gap-2.5 py-2 pr-2 pl-4 transition-[border-color,box-shadow,background-color] duration-[var(--tone-dur-control,160ms)] max-[640px]:flex-col max-[640px]:items-start max-[640px]:rounded-2xl max-[640px]:px-3.5 ${
            routeChanged || !proxy.active
              ? "border-[var(--tone-border-strong,var(--dh-border-strong))] shadow-[var(--tone-shadow-sm,var(--dh-shadow-sm))]"
              : "border-[var(--tone-glass-border,var(--dh-border))] shadow-[var(--tone-shadow-xs,var(--dh-shadow-xs))]"
          }`}
        >
          <span
            aria-live="polite"
            className="min-w-0 flex-1 truncate text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
          >
            {routeChanged
              ? `待应用：${route.map(routeName).join(" → ")}`
              : !proxy.active && exitHopId
                ? `已选：${routeName(exitHopId)}`
                : exitHopId
                  ? `当前：${routeName(exitHopId)}`
                  : "未选择节点"}
          </span>
          <div className="flex shrink-0 items-center gap-1.5 max-[640px]:w-full">
            {routeDraft !== null && (
              <button
                type="button"
                className={`${BTN_BASE} rounded-full`}
                disabled={busy}
                onClick={() => onRouteDraftChange(null)}
              >
                撤销修改
              </button>
            )}
            <button
              type="button"
              className={`${routeChanged || !proxy.active ? BTN_PRIMARY : BTN_BASE} rounded-full`}
              disabled={busy || !proxy.core_available || !routeValid}
              onClick={() => void onApplyRoute(route)}
            >
              {pending === "route" ? (
                <LoaderCircle size={13} strokeWidth={1.5} className="spin" />
              ) : !routeChanged && proxy.active ? (
                <RefreshCw size={13} strokeWidth={1.5} />
              ) : (
                <Check size={13} strokeWidth={1.5} />
              )}
              {routeChanged || !proxy.active ? "应用代理" : "重新应用"}
            </button>
          </div>
        </ToneGlassBar>
      )}

      {allNodes.length > 0 && proxy.route_error && (
        <p role="alert" className="proxy-source-error mt-2 block text-xs text-danger">
          <SafetyMessage message={proxy.route_error} />
        </p>
      )}
      {allNodes.length > 0 && activeError && (
        <div role="alert" className={ERROR_BANNER}>
          <SafetyMessage message={activeError} />
        </div>
      )}
    </>
  );
}
