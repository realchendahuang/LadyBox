import {
  Activity,
  ArrowRight,
  Check,
  Download,
  LoaderCircle,
  Plus,
  RefreshCw,
  Route,
  Search,
  X,
} from "lucide-react";
import { Fragment } from "react";
import { InlineSelect } from "../../inline-select";
import { BTN_BASE, BTN_ICON, BTN_PRIMARY, ERROR_BANNER, FIELD_HELP } from "../../panel-helpers";
import { SafetyMessage } from "../../safety-message";
import type { FlatProxyNode, ProxyView } from "./types";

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
  busy: boolean;
  pending: string;
  activeError: string;
  initializing?: boolean;
  onSearchChange: (value: string) => void;
  onSourceChange: (value: string) => void;
  onRouteDraftChange: (next: string[] | null) => void;
  onApplyRoute: (nodeIDs: string[]) => Promise<void>;
  onMeasure: (ids: string[]) => Promise<void>;
  onOpenAddSource: () => void;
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
  busy,
  pending,
  activeError,
  initializing = false,
  onSearchChange,
  onSourceChange,
  onRouteDraftChange,
  onApplyRoute,
  onMeasure,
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
          className="proxy-route border border-ds-card-border rounded-xl px-4 py-3.5 mb-3 bg-ds-card"
          aria-labelledby="proxy-route-title"
        >
          <div className="proxy-route-heading flex justify-between items-center gap-2 max-[640px]:items-start max-[640px]:flex-col">
            <h4 id="proxy-route-title" className="m-0 text-base font-semibold text-strong">
              连接链路
            </h4>
            <fieldset
              className="proxy-route-mode inline-flex min-w-0 m-0 shrink-0 gap-0.5 p-0.5 bg-ds-control-bg border border-ds-card-border rounded-md"
              aria-label="连接方式"
            >
              <button
                type="button"
                className="min-h-[24px] border-0 rounded-sm px-2.5 py-0.5 text-xs cursor-pointer disabled:cursor-default aria-pressed:bg-paper aria-pressed:text-strong aria-pressed:font-medium aria-pressed:shadow-xs not-aria-pressed:bg-transparent not-aria-pressed:text-muted"
                aria-pressed={route.length === 1}
                disabled={busy}
                onClick={() => onRouteDraftChange([exitHopId])}
              >
                单节点
              </button>
              <button
                type="button"
                className="min-h-[24px] border-0 rounded-sm px-2.5 py-0.5 text-xs cursor-pointer disabled:cursor-default aria-pressed:bg-paper aria-pressed:text-strong aria-pressed:font-medium aria-pressed:shadow-xs not-aria-pressed:bg-transparent not-aria-pressed:text-muted"
                aria-pressed={route.length > 1}
                disabled={busy}
                onClick={() => {
                  if (route.length === 1) {
                    onRouteDraftChange(["", route[0] ?? ""]);
                  }
                }}
              >
                链式代理
              </button>
            </fieldset>
          </div>

          <ol className="proxy-route-hops list-none p-0 my-2 mx-0">
            {route.map((id, index) => {
              const final = index === route.length - 1;
              const label = final
                ? "最终出口"
                : `中转节点${route.length > 2 ? ` ${index + 1}` : ""}`;
              const hopKey = final ? "exit" : `transit-${index + 1}`;
              return (
                <li
                  key={hopKey}
                  className={`proxy-route-hop flex items-end gap-2 relative pb-2 last:pb-0 ${
                    final ? "is-exit" : ""
                  }`}
                >
                  {route.length > 1 && (
                    <span
                      className={`proxy-hop-number grid place-items-center w-5 h-5 mb-[5px] flex-none border rounded-full text-xs ${
                        final ? "bg-button border-button text-button-ink" : "border-line text-muted"
                      }`}
                      aria-hidden="true"
                    >
                      {index + 1}
                    </span>
                  )}
                  <div className="proxy-hop-control flex-1 min-w-0 [&_.inline-select]:block [&_.inline-select]:w-full [&_.inline-select-trigger]:w-full [&_.inline-select-trigger]:text-left [&_.inline-select-trigger]:h-[30px] [&_.inline-select-trigger]:border [&_.inline-select-trigger]:border-ds-card-border [&_.inline-select-trigger]:rounded-md [&_.inline-select-trigger]:bg-input [&_.inline-select-trigger]:text-ink [&_.inline-select-trigger]:px-2.5 [&_.inline-select-trigger]:py-1 [&_.inline-select-trigger]:text-sm [&_.inline-select-trigger]:font-normal">
                    <label
                      htmlFor={`proxy-hop-${index}`}
                      className="block mt-0 mx-0 mb-[3px] text-xs font-medium text-muted"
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
                      className={`${BTN_ICON} proxy-hop-remove flex-none mb-0.5`}
                      type="button"
                      disabled={busy}
                      aria-label={`移除${label}`}
                      title={`移除${label}`}
                      onClick={() => onRouteDraftChange(route.filter((_, i) => i !== index))}
                    >
                      <X size={14} />
                    </button>
                  )}
                </li>
              );
            })}
          </ol>

          {route.length > 1 && route.length < allNodes.length && (
            <button
              type="button"
              className={`${BTN_BASE} proxy-route-add ml-7 mb-2`}
              disabled={busy || route.length >= allNodes.length}
              onClick={() => onRouteDraftChange([...route.slice(0, -1), "", exitHopId])}
            >
              <Plus size={13} />
              添加中转
            </button>
          )}

          {route.length > 1 && (
            <section
              className="proxy-route-preview flex items-center flex-wrap gap-[5px] border-t border-line pt-2 mb-2 text-xs text-muted [overflow-wrap:anywhere]"
              aria-label="待应用链路"
            >
              <Route size={13} aria-hidden="true" />
              <span>Lady Box</span>
              {(() => {
                const seen = new Map<string, number>();
                return route.map((id) => {
                  const base = id || "empty";
                  const occurrence = (seen.get(base) ?? 0) + 1;
                  seen.set(base, occurrence);
                  return (
                    <Fragment key={`preview-${base}#${occurrence}`}>
                      <ArrowRight size={11} aria-hidden="true" />
                      <strong className="text-strong font-medium">{routeName(id)}</strong>
                    </Fragment>
                  );
                });
              })()}
              <ArrowRight size={11} aria-hidden="true" />
              <span>目标网站</span>
            </section>
          )}

          <div className="proxy-route-actions flex justify-between items-center gap-2 pt-2 border-t border-line max-[640px]:items-start max-[640px]:flex-col">
            <span aria-live="polite" className="text-muted text-xs">
              {routeChanged ? "有未应用的代理修改" : ""}
            </span>
            <div className="flex gap-1.5 shrink-0 max-[640px]:w-full">
              {routeDraft !== null && (
                <button
                  type="button"
                  className={BTN_BASE}
                  disabled={busy}
                  onClick={() => onRouteDraftChange(null)}
                >
                  撤销修改
                </button>
              )}
              <button
                type="button"
                className={routeChanged || !proxy.active ? BTN_PRIMARY : BTN_BASE}
                disabled={busy || !proxy.core_available || !routeValid}
                onClick={() => void onApplyRoute(route)}
              >
                {pending === "route" ? (
                  <LoaderCircle size={13} className="spin" />
                ) : !routeChanged && proxy.active ? (
                  <RefreshCw size={13} />
                ) : (
                  <Check size={13} />
                )}
                {routeChanged || !proxy.active ? "应用代理" : "重新应用"}
              </button>
            </div>
          </div>

          {proxy.route_error && (
            <p role="alert" className="proxy-source-error text-xs text-danger block mt-1">
              <SafetyMessage message={proxy.route_error} />
            </p>
          )}
          {activeError && (
            <div role="alert" className={ERROR_BANNER}>
              <SafetyMessage message={activeError} />
            </div>
          )}
        </section>
      )}

      {allNodes.length > 0 && (
        <div className="proxy-toolbar flex items-center gap-1.5 my-2 flex-wrap [&_.inline-select]:max-w-[150px]">
          <label className="proxy-search flex flex-row flex-1 min-w-[140px] items-center gap-1.5 m-0 px-2.5 h-control-md border border-ds-card-border rounded-md bg-input text-muted focus-within:border-strong/35">
            <Search size={13} />
            <input
              aria-label="搜索节点"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="搜索节点、来源或协议"
              className="flex-1 min-w-0 h-full border-0 p-0 m-0 bg-transparent shadow-none text-sm text-ink outline-none placeholder:text-subtle"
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
          <button
            type="button"
            className={BTN_BASE}
            disabled={busy || !proxy.running || !nodes.length}
            title="检测 HTTP 往返延迟"
            onClick={() => void onMeasure(nodes.map((n) => n.id))}
          >
            <Activity size={13} />
            测速
          </button>
          <button type="button" className={BTN_BASE} disabled={busy} onClick={onOpenAddSource}>
            <Plus size={13} />
            添加来源
          </button>
        </div>
      )}

      {!allNodes.length ? (
        <div className="proxy-empty flex flex-col items-center justify-center py-5 px-3.5 gap-1.5 border border-dashed border-ds-card-border rounded-xl text-center [&_p]:text-xs [&_p]:text-muted [&_p]:m-0">
          <Download size={20} />
          <strong>添加第一份节点来源</strong>
          <button type="button" className={BTN_PRIMARY} onClick={onOpenAddSource}>
            <Plus size={14} />
            添加来源
          </button>
        </div>
      ) : (
        <div className="proxy-node-list max-h-[280px] overflow-y-auto border border-ds-card-border rounded-xl bg-ds-card">
          {nodes.map((n) => {
            const isSelectedExit = n.id === exitHopId;
            const isTransit = transitHopIds.includes(n.id);
            return (
              <div
                className={`proxy-node flex items-center border-b border-ds-hairline last:border-b-0 pr-4 gap-1.5 ${
                  isSelectedExit ? "selected bg-selected" : ""
                }`}
                key={n.id}
              >
                <button
                  type="button"
                  className="proxy-node-choice flex justify-start items-center gap-2 flex-1 min-w-0 min-h-[32px] py-1 px-2.5 border-0 rounded-none bg-transparent text-left text-inherit cursor-pointer enabled:hover:bg-hover disabled:cursor-default"
                  disabled={busy || !proxy.core_available || isTransit}
                  title={isTransit ? "此节点已用作中转" : "选为最终出口，点击应用代理后生效"}
                  onClick={() => updateHop(route.length - 1, n.id)}
                  aria-pressed={isSelectedExit}
                  aria-label={`选择节点 ${n.name}`}
                >
                  <span
                    className={`proxy-radio w-3.5 h-3.5 border rounded-full shrink-0 grid place-items-center ${
                      isSelectedExit
                        ? "bg-button border-button text-button-ink"
                        : "border-[color-mix(in_srgb,currentColor_32%,transparent)]"
                    }`}
                  >
                    {isSelectedExit && <Check size={10} />}
                  </span>
                  <strong className="proxy-node-name text-sm font-medium text-strong overflow-hidden text-ellipsis whitespace-nowrap">
                    {n.name}
                  </strong>
                  <small className="proxy-node-meta ml-auto text-muted text-xs whitespace-nowrap max-[640px]:hidden">
                    {n.source} · {n.type.toUpperCase()}
                  </small>
                </button>
                {savedRoute.includes(n.id) && (
                  <span className="proxy-node-role py-px px-1.5 rounded-md bg-chrome-dark text-muted text-2xs whitespace-nowrap">
                    {n.id === proxy.selected ? "出口" : "中转"}
                  </span>
                )}
                <span className="proxy-delay text-xs text-muted tabular-nums whitespace-nowrap min-w-[38px] text-right">
                  {delays[n.id] || "—"}
                </span>
                <button
                  type="button"
                  className={`${BTN_ICON} proxy-speed-btn w-6 h-6 flex-none`}
                  aria-label={`测速 ${n.name}`}
                  title="检测此节点的 HTTP 往返延迟"
                  disabled={busy || !proxy.running}
                  onClick={() => void onMeasure([n.id])}
                >
                  <Activity size={13} />
                </button>
              </div>
            );
          })}
          {!nodes.length && (
            <p className={`${FIELD_HELP} proxy-no-match p-3 m-0 text-center`}>
              没有符合搜索条件的节点。
            </p>
          )}
        </div>
      )}

      {!showRouteCard && allNodes.length > 0 && (
        <div className="flex items-center justify-between gap-2 mt-3">
          <div className="min-w-0 flex-1">
            {(proxy.route_error || activeError) && (
              <p role="alert" className="text-xs text-danger m-0">
                <SafetyMessage message={activeError || proxy.route_error} />
              </p>
            )}
          </div>
          <button
            type="button"
            className={routeChanged || !proxy.active ? BTN_PRIMARY : BTN_BASE}
            disabled={busy || !proxy.core_available || !routeValid}
            onClick={() => void onApplyRoute(route)}
          >
            {pending === "route" ? (
              <LoaderCircle size={13} className="spin" />
            ) : !routeChanged && proxy.active ? (
              <RefreshCw size={13} />
            ) : (
              <Check size={13} />
            )}
            {routeChanged || !proxy.active ? "应用代理" : "重新应用"}
          </button>
        </div>
      )}
    </>
  );
}
