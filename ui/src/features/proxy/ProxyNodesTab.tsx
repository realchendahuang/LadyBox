import {
  Activity,
  ArrowRight,
  Check,
  Download,
  FileText,
  Globe2,
  LoaderCircle,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Route,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { Fragment, memo, useState } from "react";
import type { components } from "../../api/schema";
import {
  ToneAlert,
  ToneBadge,
  ToneButton,
  ToneConfirmDialog,
  ToneDropdownMenu,
  type ToneDropdownMenuItem,
  ToneEmptyState,
  ToneGlass,
  ToneInput,
  ToneSegmentedControl,
  ToneSelect,
} from "../../components/tone";
import { isImeComposing } from "../../panel-helpers";
import { SafetyMessage } from "../../safety-message";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "../../stores";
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
  onConfirm?: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  onOpenAddSource: (initialMode?: SourceMode) => void;
}

/** Proxy node selector, chain builder, search bar, and HTTP delay test panel with progressive disclosure. */
export const ProxyNodesTab = memo(function ProxyNodesTab({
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
  onConfirm,
  onOpenAddSource,
}: ProxyNodesTabProps) {
  const [openRowMenuId, setOpenRowMenuId] = useState<string | null>(null);
  const [toolbarMenuOpen, setToolbarMenuOpen] = useState(false);
  const [pendingBlockedApply, setPendingBlockedApply] = useState<{
    route: string[];
    nodeName: string;
    summary: string;
  } | null>(null);

  const exitHopId = route.at(-1) ?? "";
  const transitHopIds = route.slice(0, -1);
  const routeName = (id: string) => allNodes.find((n) => n.id === id)?.name || "待选择";
  const updateHop = (index: number, id: string) =>
    onRouteDraftChange(route.map((current, i) => (i === index ? id : current)));

  const showRouteControls = allNodes.length > 0 && (!initializing || route.length > 1);
  const isChainMode = route.length > 1;

  const toolbarMenuItems: ToneDropdownMenuItem[] = [
    ...(onProbePurity && proxy.selected
      ? [
          {
            id: "probe-purity",
            label: "纯净度体检",
            icon: <ShieldCheck size={13} strokeWidth={1.5} aria-hidden="true" />,
            disabled: busy || !proxy.running || Boolean(probingPurityId),
            onSelect: () => {
              if (proxy.selected) void onProbePurity(proxy.selected);
            },
          },
          { type: "separator" as const, id: "sep-add" },
        ]
      : []),
    {
      id: "add-url",
      label: "导入订阅链接",
      icon: <Globe2 size={13} strokeWidth={1.5} aria-hidden="true" />,
      disabled: busy,
      onSelect: () => onOpenAddSource("url"),
    },
    {
      id: "add-file",
      label: "导入配置文件",
      icon: <FileText size={13} strokeWidth={1.5} aria-hidden="true" />,
      disabled: busy,
      onSelect: () => onOpenAddSource("file"),
    },
    {
      id: "add-manual",
      label: "手动添加节点",
      icon: <Plus size={13} strokeWidth={1.5} aria-hidden="true" />,
      disabled: busy,
      onSelect: () => onOpenAddSource("manual"),
    },
  ];

  const routeModeToggle = (
    <ToneSegmentedControl
      ariaLabel="连接方式"
      value={isChainMode ? "chain" : "single"}
      className="proxy-route-mode shrink-0"
      options={[
        { value: "single", label: "单节点", disabled: busy },
        { value: "chain", label: "链式代理", disabled: busy },
      ]}
      onChange={(next) => {
        if (next === "single") {
          onRouteDraftChange([exitHopId]);
        } else if (route.length === 1) {
          onRouteDraftChange(["", route[0] ?? ""]);
        }
      }}
    />
  );

  return (
    <>
      {showRouteControls && !isChainMode && (
        <div className="proxy-route-bar mb-2 flex items-center justify-between gap-2 px-0.5">
          <h4
            id="proxy-route-title"
            className="m-0 text-xs font-medium text-[var(--tone-ink-muted)]"
          >
            连接链路
          </h4>
          {routeModeToggle}
        </div>
      )}

      {showRouteControls && isChainMode && (
        <section
          className="proxy-route tone-card mb-3.5 rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-5 py-4"
          aria-labelledby="proxy-route-title"
        >
          <div className="proxy-route-heading flex items-center justify-between gap-2 max-[640px]:flex-col max-[640px]:items-start">
            <h4 id="proxy-route-title" className="m-0 text-sm font-medium text-[var(--tone-ink)]">
              连接链路
            </h4>
            {routeModeToggle}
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
                  <span
                    className={`proxy-hop-number tone-tabular mb-[5px] grid h-5 w-5 flex-none place-items-center rounded-full text-xs font-medium tabular-nums ${
                      final
                        ? "bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)]"
                        : "bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-muted)]"
                    }`}
                    aria-hidden="true"
                  >
                    {index + 1}
                  </span>
                  <div className="proxy-hop-control min-w-0 flex-1">
                    <label
                      htmlFor={`proxy-hop-${index}`}
                      className="mx-0 mt-0 mb-[3px] block text-xs font-medium text-[var(--tone-ink-muted)]"
                    >
                      {label}
                    </label>
                    <ToneSelect
                      id={`proxy-hop-${index}`}
                      size="sm"
                      mobileSheet={false}
                      ariaLabel={label}
                      value={id}
                      placeholder={`请选择${label}`}
                      disabled={busy}
                      className="block w-full"
                      triggerClassName="w-full text-left text-sm"
                      options={[
                        ...(id && !allNodes.some((n) => n.id === id)
                          ? [{ value: id, label: "节点已被移除，请重新选择", disabled: true }]
                          : []),
                        ...proxy.sources.flatMap((src) =>
                          src.nodes.map((n) => ({
                            value: n.id,
                            label: n.name,
                            group: src.name,
                            disabled: route.some((hop, i) => i !== index && hop === n.id),
                          })),
                        ),
                      ]}
                      onValueChange={(next) => updateHop(index, next)}
                    />
                  </div>
                  {!final && (
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      className="proxy-hop-remove mb-0.5 flex-none"
                      disabled={busy}
                      aria-label={`移除${label}`}
                      title={`移除${label}`}
                      onClick={() => onRouteDraftChange(route.filter((_, i) => i !== index))}
                    >
                      <X size={14} strokeWidth={1.5} />
                    </ToneButton>
                  )}
                </li>
              );
            })}
          </ol>

          {route.length < allNodes.length && (
            <ToneButton
              variant="ghost"
              size="xs"
              className="proxy-route-add mb-2 ml-7"
              disabled={busy || route.length >= allNodes.length}
              onClick={() => onRouteDraftChange([...route.slice(0, -1), "", exitHopId])}
            >
              <Plus size={13} strokeWidth={1.5} />
              添加中转
            </ToneButton>
          )}

          <section
            className="proxy-route-preview flex flex-wrap items-center gap-[5px] border-t border-[var(--tone-border-subtle)] pt-2 text-xs [overflow-wrap:anywhere] text-[var(--tone-ink-muted)]"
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
                    <strong className="font-medium text-[var(--tone-ink)]">{routeName(id)}</strong>
                  </Fragment>
                );
              });
            })()}
            <ArrowRight size={11} strokeWidth={1.5} aria-hidden="true" />
            <span>目标网站</span>
          </section>
        </section>
      )}

      {allNodes.length > 0 && (
        <div className="proxy-toolbar my-2 flex flex-wrap items-center gap-1.5">
          <ToneInput
            size="sm"
            aria-label="搜索节点"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.nativeEvent.isComposing || isImeComposing(e))) {
                e.preventDefault();
              }
            }}
            placeholder="搜索节点、来源或协议"
            leadingIcon={<Search size={13} strokeWidth={1.5} aria-hidden="true" />}
            wrapperClassName="proxy-search min-w-[140px] flex-1"
          />
          {proxy.sources.length > 1 && (
            <ToneSelect
              size="sm"
              mobileSheet={false}
              className="max-w-[150px]"
              ariaLabel="节点来源"
              value={source}
              options={[
                { value: "", label: "全部来源" },
                ...proxy.sources.map((src) => ({ value: src.id, label: src.name })),
              ]}
              onValueChange={(next) => onSourceChange(next)}
            />
          )}
          {onSortModeChange && (
            <ToneSelect
              size="sm"
              mobileSheet={false}
              className="max-w-[150px]"
              ariaLabel="节点排序"
              value={sortMode}
              options={[
                { value: "default", label: "默认排序" },
                { value: "delay", label: "延迟从低到高" },
                { value: "purity", label: "纯净度从高到低" },
              ]}
              onValueChange={(next) => onSortModeChange(next as ProxyNodeSortMode)}
            />
          )}
          {measuring && onCancelMeasure ? (
            <ToneButton
              variant="secondary"
              size="sm"
              className="tone-tabular tabular-nums"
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
            </ToneButton>
          ) : (
            <ToneButton
              variant="ghost"
              size="sm"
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
              <Activity size={13} strokeWidth={1.5} aria-hidden="true" />
              测速
            </ToneButton>
          )}
          {probingPurityId && onCancelProbePurity && (
            <ToneButton
              variant="secondary"
              size="sm"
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
            </ToneButton>
          )}
          <ToneDropdownMenu
            items={toolbarMenuItems}
            align="end"
            side="bottom"
            mobileSheet={false}
            locale="zh"
            open={toolbarMenuOpen}
            onOpenChange={setToolbarMenuOpen}
            trigger={
              <ToneButton
                variant="ghost"
                size="icon-sm"
                aria-label="更多节点操作"
                title="更多操作"
                className={
                  toolbarMenuOpen
                    ? "bg-[var(--tone-bg-hover)] text-[var(--tone-ink)]"
                    : "text-[var(--tone-ink-muted)]"
                }
              >
                <MoreHorizontal size={14} strokeWidth={1.5} aria-hidden="true" />
              </ToneButton>
            }
          />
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
        const purityTone =
          selectedPurity.verdict === "recommended"
            ? "success"
            : selectedPurity.verdict === "blocked"
              ? "destructive"
              : "warning";
        return (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)] px-3.5 py-2 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <ToneBadge tone={purityTone}>
                {isFullPurity
                  ? `完整体检 ${selectedPurity.purity_score}/100`
                  : `仅测连通 ${selectedPurity.purity_score}/60`}
              </ToneBadge>
              {selectedPurity.country_code && (
                <span className="font-medium text-[var(--tone-ink)]">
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
              <span className="truncate text-[var(--tone-ink-muted)]">
                {selectedPurity.summary}
              </span>
            </div>
            {latencyParts.length > 0 && (
              <span className="tone-tabular shrink-0 text-xs text-[var(--tone-ink-muted)] tabular-nums">
                {latencyParts.join(" · ")}
              </span>
            )}
          </div>
        );
      })()}

      {!allNodes.length ? (
        <ToneEmptyState
          className="proxy-empty rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-subtle)]/70"
          icon={<Download size={18} strokeWidth={1.5} aria-hidden="true" />}
          title="添加第一份代理来源"
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <ToneButton variant="primary" size="sm" onClick={() => onOpenAddSource("url")}>
                <Globe2 size={14} strokeWidth={1.5} aria-hidden="true" />
                导入订阅链接
              </ToneButton>
              <ToneButton variant="secondary" size="sm" onClick={() => onOpenAddSource("file")}>
                <FileText size={14} strokeWidth={1.5} aria-hidden="true" />
                导入配置文件
              </ToneButton>
              <ToneButton variant="secondary" size="sm" onClick={() => onOpenAddSource("manual")}>
                <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
                手动添加节点
              </ToneButton>
            </div>
          }
        />
      ) : (
        <div className="proxy-node-list tone-card tone-scrollbar max-h-[300px] divide-y divide-[var(--tone-border-subtle)] overflow-x-hidden overflow-y-auto rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
          {nodes.map((n) => {
            const isSelectedExit = n.id === exitHopId;
            const isTransit = transitHopIds.includes(n.id);
            const isMeasuringRow = Boolean(measuringIds?.has(n.id));
            const isProbingRow = probingPurityId === n.id;
            const rowMenuOpen = openRowMenuId === n.id;

            const rowMenuItems: ToneDropdownMenuItem[] = [
              {
                id: "measure",
                label: "测速",
                icon: <Activity size={13} strokeWidth={1.5} aria-hidden="true" />,
                disabled: busy || !proxy.running || measuring,
                onSelect: () => {
                  void onMeasure([n.id]);
                },
              },
              ...(onProbePurity
                ? [
                    {
                      id: "purity",
                      label: "体检纯净度",
                      icon: <ShieldCheck size={13} strokeWidth={1.5} aria-hidden="true" />,
                      disabled: busy || !proxy.running || Boolean(probingPurityId),
                      onSelect: () => {
                        void onProbePurity(n.id);
                      },
                    },
                  ]
                : []),
            ];

            return (
              <div
                className={`group proxy-node flex items-center gap-1.5 pr-2.5 transition-colors duration-[var(--tone-dur-instant)] ${
                  isSelectedExit ? "selected bg-[var(--tone-bg-selected)]" : ""
                }`}
                key={n.id}
              >
                <ToneButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="proxy-node-choice min-h-[36px] min-w-0 flex-1 justify-start gap-2.5 rounded-none border-0 bg-transparent px-3 py-1.5 text-left font-normal text-inherit hover:enabled:bg-[var(--tone-bg-hover)]"
                  disabled={busy || !proxy.core_available || isTransit}
                  title={isTransit ? "此节点已用作中转" : "选为最终出口"}
                  onClick={() => updateHop(route.length - 1, n.id)}
                  aria-pressed={isSelectedExit}
                  aria-label={`选择节点 ${n.name}`}
                >
                  <span
                    className={`proxy-radio grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full transition-[background-color,box-shadow] duration-[var(--tone-dur-instant)] ${
                      isSelectedExit
                        ? "bg-[var(--tone-accent)] text-[var(--tone-ink-on-accent)]"
                        : "bg-[var(--tone-bg-subtle)] ring-1 ring-[var(--tone-border-strong)] ring-inset"
                    }`}
                  >
                    {isSelectedExit && <Check size={10} strokeWidth={1.5} absoluteStrokeWidth />}
                  </span>
                  <strong
                    className="proxy-node-name overflow-hidden text-sm font-medium text-ellipsis whitespace-nowrap text-[var(--tone-ink)]"
                    title={n.name}
                  >
                    {n.name}
                  </strong>
                  <small
                    className="proxy-node-meta ml-auto max-w-[140px] truncate text-xs text-[var(--tone-ink-muted)] max-[640px]:hidden"
                    title={`${n.source} · ${n.type.toUpperCase()}`}
                  >
                    {n.source} · {n.type.toUpperCase()}
                  </small>
                </ToneButton>
                {savedRoute.includes(n.id) && (
                  <ToneBadge tone="neutral" className="proxy-node-role">
                    {n.id === proxy.selected ? "出口" : "中转"}
                  </ToneBadge>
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
                  const nodeTone =
                    nodePurity.verdict === "recommended"
                      ? "success"
                      : nodePurity.verdict === "blocked"
                        ? "destructive"
                        : "neutral";
                  return (
                    <ToneBadge tone={nodeTone} title={nodePurity.summary}>
                      {classPrefix}
                      {nodePurity.purity_score}/{isFull ? 100 : 60}
                    </ToneBadge>
                  );
                })()}
                {delays[n.id] && (
                  <span className="proxy-delay tone-tabular text-right font-sans text-xs whitespace-nowrap text-[var(--tone-ink-muted)] tabular-nums">
                    {delays[n.id]}
                  </span>
                )}
                {isProbingRow && onCancelProbePurity ? (
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    className="h-6 w-6 flex-none"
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
                  </ToneButton>
                ) : isMeasuringRow ? (
                  <span
                    role="status"
                    className="inline-flex h-6 w-6 flex-none items-center justify-center text-[var(--tone-ink-muted)]"
                    aria-label={`正在测速 ${n.name}`}
                  >
                    <LoaderCircle
                      size={12}
                      strokeWidth={1.5}
                      className="spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  </span>
                ) : (
                  <ToneDropdownMenu
                    items={rowMenuItems}
                    align="end"
                    side="bottom"
                    mobileSheet={false}
                    locale="zh"
                    open={rowMenuOpen}
                    onOpenChange={(next) => setOpenRowMenuId(next ? n.id : null)}
                    trigger={
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`更多操作 ${n.name}`}
                        title="更多操作"
                        className={`h-6 w-6 flex-none transition-opacity duration-[var(--tone-dur-instant)] ${
                          rowMenuOpen
                            ? "bg-[var(--tone-bg-hover)] text-[var(--tone-ink)] opacity-100"
                            : "text-[var(--tone-ink-muted)] opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
                        }`}
                      >
                        <MoreHorizontal size={13} strokeWidth={1.5} aria-hidden="true" />
                      </ToneButton>
                    }
                  />
                )}
              </div>
            );
          })}
          {!nodes.length && (
            <ToneEmptyState
              compact
              illustration="search"
              title="没有符合搜索条件的节点。"
              className="proxy-no-match rounded-none bg-transparent"
              action={
                (search || source) && (
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      onSearchChange("");
                      onSourceChange("");
                    }}
                  >
                    清空筛选
                  </ToneButton>
                )
              }
            />
          )}
        </div>
      )}

      {allNodes.length > 0 && (
        <ToneGlass
          as="div"
          tier="floating"
          rounded="pill"
          className={`proxy-apply-bar proxy-route-actions tone-floating-bar sticky bottom-2 z-[var(--tone-z-sticky)] mt-3 flex items-center justify-between gap-2.5 py-2 pr-2 pl-4 transition-[border-color,box-shadow,background-color] duration-[var(--tone-dur-control)] max-[640px]:flex-col max-[640px]:items-start max-[640px]:rounded-[var(--tone-radius-xl)] max-[640px]:px-3.5 ${
            routeChanged || !proxy.active
              ? "border-[var(--tone-border-strong)] shadow-[var(--tone-shadow-sm)]"
              : "border-[var(--tone-border)] shadow-[var(--tone-shadow-xs)]"
          }`}
        >
          <span
            aria-live="polite"
            className="min-w-0 flex-1 truncate text-xs text-[var(--tone-ink-muted)]"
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
              <ToneButton
                variant="ghost"
                size="sm"
                className="rounded-full"
                disabled={busy}
                onClick={() => onRouteDraftChange(null)}
              >
                撤销修改
              </ToneButton>
            )}
            <ToneButton
              variant={routeChanged || !proxy.active ? "primary" : "secondary"}
              size="sm"
              className="rounded-full"
              loading={pending === "route"}
              disabled={busy || !proxy.core_available || !routeValid}
              onClick={() => {
                const exitPurity = purities[exitHopId];
                if (exitPurity?.verdict === "blocked") {
                  const nodeName = routeName(exitHopId);
                  const summary =
                    exitPurity.summary ||
                    "该出口已被判定高风险或受限地区，应用后可能触发拦截或封号风险。";
                  if (onConfirm) {
                    void onConfirm({
                      title: `确认应用高风险出口「${nodeName}」？`,
                      body: summary,
                      confirm: "仍要应用",
                      danger: true,
                    }).then((ok) => {
                      if (ok === true) void onApplyRoute(route);
                    });
                    return;
                  }
                  setPendingBlockedApply({ route: [...route], nodeName, summary });
                  return;
                }
                void onApplyRoute(route);
              }}
            >
              {pending !== "route" &&
                (!routeChanged && proxy.active ? (
                  <RefreshCw size={13} strokeWidth={1.5} aria-hidden="true" />
                ) : (
                  <Check size={13} strokeWidth={1.5} aria-hidden="true" />
                ))}
              {routeChanged || !proxy.active ? "应用代理" : "重新应用"}
            </ToneButton>
          </div>
        </ToneGlass>
      )}

      {allNodes.length > 0 && proxy.route_error && (
        <ToneAlert tone="destructive" className="proxy-source-error mt-2">
          <SafetyMessage message={proxy.route_error} />
        </ToneAlert>
      )}
      {allNodes.length > 0 && activeError && (
        <ToneAlert tone="destructive" className="mt-2">
          <SafetyMessage message={activeError} />
        </ToneAlert>
      )}
      <ToneConfirmDialog
        open={Boolean(pendingBlockedApply)}
        title={
          pendingBlockedApply
            ? `确认应用高风险出口「${pendingBlockedApply.nodeName}」？`
            : "确认应用高风险出口？"
        }
        message={pendingBlockedApply?.summary}
        confirmLabel="仍要应用"
        destructive
        onClose={() => setPendingBlockedApply(null)}
        onConfirm={() => {
          const target = pendingBlockedApply?.route;
          setPendingBlockedApply(null);
          if (target) void onApplyRoute(target);
        }}
      />
    </>
  );
});
