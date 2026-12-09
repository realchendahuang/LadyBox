import { ShieldAlert, ShieldCheck, ShieldOff } from "lucide-react";
import { STATUS_BADGE } from "../../panel-helpers";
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

const CLUSTER_META: Record<
  DomainCluster,
  { label: string; badge: string; tone: string; dot: string }
> = {
  core: {
    label: "Claude 核心",
    badge: "核心",
    tone: "bg-[var(--tone-success-soft,var(--dh-success-soft))] text-[var(--tone-success-ink,var(--dh-success-ink))]",
    dot: "bg-[var(--tone-success,var(--dh-success))]",
  },
  auth: {
    label: "认证 / KYC",
    badge: "认证",
    tone: "bg-[var(--tone-accent-soft,var(--dh-accent-soft))] text-[var(--tone-accent-ink,var(--dh-accent-ink))]",
    dot: "bg-[var(--tone-accent,var(--dh-accent))]",
  },
  telemetry: {
    label: "遥测 / 风控",
    badge: "遥测",
    tone: "bg-[var(--tone-warning-soft,var(--dh-warning-soft))] text-[var(--tone-warning-ink,var(--dh-warning-ink))]",
    dot: "bg-[var(--tone-warning,var(--dh-warning))]",
  },
  other: {
    label: "其他出口",
    badge: "其他",
    tone: "bg-[var(--tone-bg-muted,var(--dh-bg-muted))] text-[var(--tone-ink-muted,var(--dh-ink-muted))]",
    dot: "bg-[var(--tone-ink-faint,var(--dh-ink-faint))]",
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
      <div className="proxy-metrics tone-card dh-card tone-tabular dh-tabular mb-2.5 grid grid-cols-2 gap-3 rounded-[var(--tone-radius-xl,12px)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-5 py-3.5 font-sans text-xs tabular-nums [&_small]:text-[var(--tone-ink-muted,var(--dh-ink-muted))] [&_strong]:mx-1 [&_strong]:text-md [&_strong]:font-semibold [&_strong]:tracking-[-0.015em] [&_strong]:text-[var(--tone-ink,var(--dh-ink))]">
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
        className="tone-card dh-card mb-2.5 flex flex-col gap-2.5 rounded-[var(--tone-radius-xl,12px)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-4 py-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex flex-wrap items-center gap-1.5 text-xs font-medium text-[var(--tone-ink,var(--dh-ink))]">
            {gate?.mode === "open" ? (
              <ShieldCheck
                size={14}
                strokeWidth={1.5}
                className="text-[var(--tone-success,var(--dh-success))]"
              />
            ) : (
              <ShieldAlert
                size={14}
                strokeWidth={1.5}
                className="text-[var(--tone-warning,var(--dh-warning))]"
              />
            )}
            网络防泄露雷达
            {isTruncated && (
              <span
                role="status"
                className="tone-tabular dh-tabular rounded-full bg-[var(--tone-warning-soft,var(--dh-warning-soft))] px-2 py-[1px] font-sans text-2xs font-medium text-[var(--tone-warning-ink,var(--dh-warning-ink))] tabular-nums"
              >
                仅显示前 {enriched.length} / 共 {totalConnections} 条
              </span>
            )}
          </span>
          <span className="tone-tabular dh-tabular inline-flex flex-wrap items-center gap-2 font-sans text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
            <span className="inline-flex items-center gap-1">
              <ShieldOff
                size={12}
                strokeWidth={1.5}
                className="text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
              />
              已拦截：UDP {udpDenied} · IPv6 {ipv6Denied} · DNS {dnsDenied} · TCP {tcpDenied}
            </span>
          </span>
        </div>

        <div className="grid grid-cols-4 gap-2 max-[640px]:grid-cols-2">
          {(["core", "auth", "telemetry", "other"] as const).map((cluster) => {
            const meta = CLUSTER_META[cluster];
            const stat = clusterCounts[cluster];
            return (
              <div
                key={cluster}
                className="tone-tabular dh-tabular flex flex-col gap-0.5 rounded-[var(--tone-radius-md,8px)] border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] px-2.5 py-1.5 font-sans tabular-nums"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="truncate text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
                    {meta.label}
                  </span>
                  <span
                    className={`${STATUS_BADGE} tone-tabular rounded-full px-1.5 py-[1px] font-sans text-2xs tabular-nums ${meta.tone}`}
                  >
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${meta.dot}`}
                      aria-hidden="true"
                    />
                    {stat.count}
                  </span>
                </div>
                <span className="text-xs font-medium text-[var(--tone-ink,var(--dh-ink))]">
                  {stat.bytes > 0 ? formatBytes(stat.bytes) : "0 B"}
                </span>
              </div>
            );
          })}
        </div>
      </section>

      {enriched.length > 0 ? (
        <div className="proxy-node-list tone-card dh-card tone-scrollbar max-h-[260px] overflow-x-hidden overflow-y-auto rounded-[var(--tone-radius-xl,12px)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
          {enriched.map((conn) => {
            const meta = CLUSTER_META[conn.cluster];
            return (
              <div
                className="proxy-connection flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle,var(--dh-border-subtle))] px-3 py-1.5 text-xs [overflow-wrap:anywhere] last:border-b-0 [&_small]:ml-1.5 [&_small]:text-[var(--tone-ink-muted,var(--dh-ink-muted))]"
                key={conn.id}
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <span
                    className={`${STATUS_BADGE} shrink-0 rounded-full px-1.5 py-[1px] ${meta.tone}`}
                  >
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${meta.dot}`}
                      aria-hidden="true"
                    />
                    {meta.badge}
                  </span>
                  <span className="truncate font-mono text-[11.5px]">
                    {conn.host}:{conn.port} <small className="font-sans">{conn.network}</small>
                  </span>
                </span>
                <small className="tone-tabular dh-tabular shrink-0 font-sans tabular-nums">
                  ↑ {formatBytes(conn.upload)} · ↓ {formatBytes(conn.download)}
                </small>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="proxy-empty m-0 flex flex-col items-center justify-center gap-1.5 rounded-[var(--tone-radius-xl,12px)] border !border-dashed border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-6 text-center text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
          暂无活动连接
        </p>
      )}
    </>
  );
}
