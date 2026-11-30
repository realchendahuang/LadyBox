import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity } from "lucide-react";
import { apiClient, unwrapApi } from "./api";
import { queryKeys } from "./api/query-client";
import type { components } from "./api/schema";
import { useWorkbenchStore } from "./stores";

type ProxyStatusResponse = Partial<components["schemas"]["ProxyStatusResponse"]> & {
  revision?: string | number;
};

type ProxyDelayResponse = components["schemas"]["DelayResponse"];

export interface LatencySample {
  label: string;
  detail: string;
  delayMs?: number;
}

export interface NetworkLatencyProps {
  enabled: boolean;
  revision?: string | number;
  selected?: string;
}

async function fetchNetworkLatency(
  client: QueryClient,
  signal?: AbortSignal,
): Promise<LatencySample | null> {
  try {
    const cachedProxy = client.getQueryData<ProxyStatusResponse | null>(queryKeys.proxy());
    const proxy =
      cachedProxy !== undefined
        ? cachedProxy
        : await unwrapApi<ProxyStatusResponse>(
            apiClient.GET("/api/proxy", { signal }),
            "/proxy",
            "GET",
          );
    if (!proxy?.active || !proxy.running || !proxy.selected) {
      return { label: "延迟 —", detail: "当前代理未连接" };
    }
    const result = await unwrapApi<ProxyDelayResponse>(
      apiClient.POST("/api/proxy/delay", { body: { node_id: proxy.selected }, signal }),
      "/proxy/delay",
      "POST",
    );
    if (signal?.aborted) return null;
    const latestProxy = client.getQueryData<ProxyStatusResponse | null>(queryKeys.proxy());
    if (
      latestProxy !== undefined &&
      (!latestProxy?.active ||
        !latestProxy.running ||
        latestProxy.selected !== proxy.selected ||
        latestProxy.revision !== proxy.revision)
    ) {
      return null;
    }
    if (typeof result.delay === "number" && Number.isFinite(result.delay) && result.delay > 0) {
      const delayMs = Math.round(result.delay);
      return {
        label: `${delayMs} ms`,
        delayMs,
        detail:
          "当前节点到 www.gstatic.com 的 HTTP 往返延迟（统一延迟口径），通常不含建连开销，不代表网页首开耗时。每 30 秒更新，点击重新检测；环境联网状态单独检查。",
      };
    }
    return {
      label: "延迟不可用",
      detail: "当前节点测速未成功，点击重试",
    };
  } catch {
    if (signal?.aborted) return null;
    return {
      label: "延迟不可用",
      detail: "无法测量当前节点延迟，点击重试",
    };
  }
}

/** Shares the active proxy latency query across the topbar summary pill and popover control. */
export function useNetworkLatency({ enabled, revision, selected }: NetworkLatencyProps) {
  const client = useQueryClient();
  const windowVisible = useWorkbenchStore((state) => state.windowVisible);
  const queryKey = [...queryKeys.proxy(), "delay", revision ?? "", selected ?? ""] as const;
  const active = Boolean(enabled && windowVisible);

  const { data: sample = null, isFetching } = useQuery({
    queryKey,
    enabled: active,
    queryFn: ({ signal }) => fetchNetworkLatency(client, signal),
    refetchInterval: active ? 30_000 : false,
    refetchIntervalInBackground: false,
    staleTime: 0,
    retry: false,
  });

  const displaySample = isFetching && !sample ? null : sample;
  const refresh = () => {
    void client.resetQueries({ queryKey });
  };

  return {
    sample,
    displaySample,
    delayMs: displaySample?.delayMs ?? null,
    isFetching,
    refresh,
  };
}

export function NetworkLatency({ enabled, revision, selected }: NetworkLatencyProps) {
  const { displaySample, refresh } = useNetworkLatency({ enabled, revision, selected });

  return (
    <button
      type="button"
      className="status-latency inline-flex items-center justify-center gap-1 shrink-0 font-mono tabular-nums whitespace-nowrap min-h-[22px] h-[22px] px-1.5 border-0 rounded-sm bg-transparent text-inherit text-xs cursor-[var(--control-cursor,pointer)] transition-colors duration-[60ms] hover:enabled:bg-hover hover:enabled:text-strong disabled:opacity-45"
      aria-label={`网络延迟：${enabled ? displaySample?.label || "检测中" : "未连接"}`}
      title={
        enabled
          ? displaySample?.detail || "正在检测当前节点的网络延迟"
          : "环境启动并连接代理后检测网络延迟"
      }
      disabled={!enabled}
      onClick={refresh}
    >
      <Activity size={12} strokeWidth={1.65} aria-hidden="true" />
      <span>{enabled ? displaySample?.label || "测延迟…" : "延迟 —"}</span>
    </button>
  );
}
