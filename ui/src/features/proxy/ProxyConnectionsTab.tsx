import { ShieldAlert, ShieldCheck, ShieldOff } from "lucide-react";
import {
  formatBytes,
  type ProxyConnectionItem,
  type ProxyConnectionsView,
  type ProxySettingsStatus,
} from "./types";

export interface ProxyConnectionsTabProps {
  connections: ProxyConnectionsView;
  rates: { up: number; down: number };
  status?: ProxySettingsStatus;
}

type DomainCluster = "core" | "auth" | "telemetry" | "other";

function classifyHost(rawHost: string): DomainCluster {
  const host = rawHost.toLowerCase();
  if (
    host === "claude.ai" ||
    host.endsWith(".claude.ai") ||
    host === "claude.com" ||
    host.endsWith(".claude.com") ||
    host === "anthropic.com" ||
    host.endsWith(".anthropic.com") ||
    host === "clau.de" ||
    host.endsWith(".clau.de") ||
    host.includes("claudemcp")
  ) {
    if (host.includes("auth0")) return "auth";
    return "core";
  }
  if (
    host.includes("auth0.com") ||
    host.includes("withpersona.com") ||
    host.includes("frompersona.com") ||
    host.includes("maps.googleapis.com") ||
    host.includes("stripe.com") ||
    host.includes("hcaptcha.com") ||
    host.includes("challenges.cloudflare.com")
  ) {
    return "auth";
  }
  if (
    host.includes("sift.com") ||
    host.includes("siftscience.com") ||
    host.includes("datadoghq.com") ||
    host.includes("sentry.io") ||
    host.includes("statsigapi.net") ||
    host.includes("segment.io") ||
    host.includes("intercom.io")
  ) {
    return "telemetry";
  }
  return "other";
}

const CLUSTER_META: Record<DomainCluster, { label: string; badge: string; tone: string }> = {
  core: {
    label: "Claude 核心",
    badge: "核心",
    tone: "bg-success/12 text-success border-success/25",
  },
  auth: {
    label: "认证 / KYC",
    badge: "认证",
    tone: "bg-accent/12 text-accent border-accent/25",
  },
  telemetry: {
    label: "遥测 / 风控",
    badge: "遥测",
    tone: "bg-warning/15 text-warning border-warning/30",
  },
  other: {
    label: "其他出口",
    badge: "其他",
    tone: "bg-chrome-dark text-muted border-ds-card-border",
  },
};

/** Displays live anti-leak domain radar, EgressGate block counters, throughput rates, and active proxied connections. */
export function ProxyConnectionsTab({ connections, rates, status }: ProxyConnectionsTabProps) {
  const gate = (
    status as
      | {
          safety?: {
            gate?: {
              mode?: string;
              counters?: {
                udp_denied?: number;
                ipv6_denied?: number;
                dns_denied?: number;
                tcp_denied?: number;
              };
            } | null;
          };
        }
      | undefined
  )?.safety?.gate;
  const counters = gate?.counters;
  const udpDenied = counters?.udp_denied ?? 0;
  const ipv6Denied = counters?.ipv6_denied ?? 0;
  const dnsDenied = counters?.dns_denied ?? 0;
  const tcpDenied = counters?.tcp_denied ?? 0;

  const clusterCounts: Record<DomainCluster, { count: number; bytes: number }> = {
    core: { count: 0, bytes: 0 },
    auth: { count: 0, bytes: 0 },
    telemetry: { count: 0, bytes: 0 },
    other: { count: 0, bytes: 0 },
  };
  const enriched: Array<ProxyConnectionItem & { cluster: DomainCluster }> =
    connections.connections.map((conn) => {
      const cluster = classifyHost(conn.host || "");
      clusterCounts[cluster].count += 1;
      clusterCounts[cluster].bytes += (conn.upload || 0) + (conn.download || 0);
      return { ...conn, cluster };
    });
  const totalConnections =
    typeof connections.total === "number" && connections.total > enriched.length
      ? connections.total
      : enriched.length;
  const isTruncated = totalConnections > enriched.length;

  return (
    <>
      <div className="proxy-metrics grid grid-cols-2 gap-3 border border-ds-card-border bg-[var(--claude-bg-elevated)] shadow-xs px-5 py-3.5 mb-2.5 rounded-lg text-xs tabular-nums [&_strong]:font-serif [&_strong]:text-md [&_strong]:font-medium [&_strong]:text-strong [&_strong]:mx-1 [&_small]:text-muted">
        <span>
          上传 <strong>{formatBytes(rates.up)}/s</strong>{" "}
          <small>累计 {formatBytes(connections.uploadTotal)}</small>
        </span>
        <span>
          下载 <strong>{formatBytes(rates.down)}/s</strong>{" "}
          <small>累计 {formatBytes(connections.downloadTotal)}</small>
        </span>
      </div>

      {/* Real-Time Anti-Leak Network Radar */}
      <section
        aria-label="网络防泄露实时雷达"
        className="border border-ds-card-border bg-[var(--claude-bg-elevated)] rounded-lg px-4 py-3 mb-2.5 flex flex-col gap-2.5"
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-strong flex-wrap">
            {gate?.mode === "open" ? (
              <ShieldCheck size={14} className="text-success" />
            ) : (
              <ShieldAlert size={14} className="text-warning" />
            )}
            网络防泄露雷达
            {isTruncated && (
              <span
                role="status"
                className="px-1.5 py-[1px] rounded-full border border-warning/35 bg-warning/12 text-warning text-2xs font-medium tabular-nums"
                title={`当前共有 ${totalConnections} 条活动连接，下方分类统计与连接列表仅包含前 ${enriched.length} 条`}
              >
                仅显示前 {enriched.length} / 共 {totalConnections} 条
              </span>
            )}
          </span>
          <span className="inline-flex items-center gap-2 text-xs text-muted tabular-nums flex-wrap">
            <span className="inline-flex items-center gap-1">
              <ShieldOff size={12} className="text-muted" />
              已拦截：UDP {udpDenied} · IPv6 {ipv6Denied} · DNS {dnsDenied} · 直连 / TCP {tcpDenied}
            </span>
          </span>
        </div>

        <div className="grid grid-cols-4 max-[640px]:grid-cols-2 gap-2">
          {(["core", "auth", "telemetry", "other"] as const).map((cluster) => {
            const meta = CLUSTER_META[cluster];
            const stat = clusterCounts[cluster];
            return (
              <div
                key={cluster}
                className="rounded-md border border-ds-hairline bg-paper px-2.5 py-1.5 flex flex-col gap-0.5 tabular-nums"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-xs text-muted truncate">{meta.label}</span>
                  <span
                    className={`px-1.5 py-[1px] rounded-full border text-2xs font-mono ${meta.tone}`}
                  >
                    {stat.count}
                  </span>
                </div>
                <span className="text-xs text-strong font-medium">
                  {stat.bytes > 0 ? formatBytes(stat.bytes) : "0 B"}
                </span>
              </div>
            );
          })}
        </div>
      </section>

      {enriched.length > 0 ? (
        <div className="proxy-node-list max-h-[260px] overflow-y-auto border border-ds-card-border rounded-lg bg-paper">
          {enriched.map((conn) => {
            const meta = CLUSTER_META[conn.cluster];
            return (
              <div
                className="proxy-connection flex items-center justify-between py-1.5 px-2.5 border-b border-ds-hairline last:border-b-0 text-xs gap-2 [overflow-wrap:anywhere] [&_small]:text-muted [&_small]:ml-1.5"
                key={conn.id}
              >
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <span
                    className={`px-1.5 py-[1px] rounded-xs border text-xs shrink-0 ${meta.tone}`}
                  >
                    {meta.badge}
                  </span>
                  <span className="truncate">
                    {conn.host}:{conn.port} <small>{conn.network}</small>
                  </span>
                </span>
                <small className="shrink-0 tabular-nums">
                  ↑ {formatBytes(conn.upload)} · ↓ {formatBytes(conn.download)}
                </small>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="proxy-empty flex flex-col items-center justify-center py-6 px-3.5 gap-1.5 border border-dashed border-ds-card-border rounded-lg bg-[var(--claude-bg-elevated)]/60 text-center text-xs text-muted m-0">
          暂无活动连接
        </p>
      )}
    </>
  );
}
