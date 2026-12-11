import { ArrowDown, ArrowUp, ShieldAlert, ShieldCheck, ShieldOff } from "lucide-react";
import {
  ToneBadge,
  type ToneBadgeTone,
  ToneEmptyState,
  ToneKpiCard,
  ToneRollingNumber,
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "../../components/tone";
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

function splitByteRate(bytes: number | undefined): {
  value: number;
  unit: string;
  decimals: number;
} {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return { value: Math.round(n), unit: "B/s", decimals: 0 };
  if (n < 1024 ** 2) return { value: n / 1024, unit: "KB/s", decimals: 1 };
  if (n < 1024 ** 3) return { value: n / 1024 ** 2, unit: "MB/s", decimals: 1 };
  return { value: n / 1024 ** 3, unit: "GB/s", decimals: 2 };
}

const CLUSTER_META: Record<
  DomainCluster,
  { label: string; badge: string; badgeTone: ToneBadgeTone }
> = {
  core: {
    label: "Claude 核心",
    badge: "核心",
    badgeTone: "success",
  },
  auth: {
    label: "认证 / KYC",
    badge: "认证",
    badgeTone: "accent",
  },
  telemetry: {
    label: "遥测 / 风控",
    badge: "遥测",
    badgeTone: "warning",
  },
  other: {
    label: "其他出口",
    badge: "其他",
    badgeTone: "neutral",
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
  const totalDenied = udpDenied + ipv6Denied + dnsDenied + tcpDenied;

  const upRate = splitByteRate(rates.up);
  const downRate = splitByteRate(rates.down);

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
      <div className="proxy-metrics mb-2.5 grid grid-cols-3 gap-2.5 max-[640px]:grid-cols-1">
        <ToneKpiCard
          label="上传速率"
          value={upRate.value}
          suffix={` ${upRate.unit}`}
          decimals={upRate.decimals}
          icon={<ArrowUp size={14} strokeWidth={1.5} aria-hidden="true" />}
          comparison={`累计 ${formatBytes(connections.uploadTotal)}`}
        />
        <ToneKpiCard
          label="下载速率"
          value={downRate.value}
          suffix={` ${downRate.unit}`}
          decimals={downRate.decimals}
          icon={<ArrowDown size={14} strokeWidth={1.5} aria-hidden="true" />}
          comparison={`累计 ${formatBytes(connections.downloadTotal)}`}
        />
        <ToneKpiCard
          label="EgressGate 拦截"
          value={totalDenied}
          suffix=" 次"
          decimals={0}
          icon={<ShieldOff size={14} strokeWidth={1.5} aria-hidden="true" />}
          status={
            <ToneBadge tone={gate?.mode === "open" ? "success" : "warning"} dot>
              {gate?.mode === "open" ? "已放行" : "已保护"}
            </ToneBadge>
          }
          comparison={totalDenied > 0 ? "已阻断直连泄露" : "零泄露记录"}
        />
      </div>

      {/* Real-Time Anti-Leak Network Radar */}
      <section
        aria-label="网络防泄露实时雷达"
        className="tone-card mb-2.5 flex flex-col gap-2.5 rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-4 py-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex flex-wrap items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
            {gate?.mode === "open" ? (
              <ShieldCheck size={14} strokeWidth={1.5} className="text-[var(--tone-success)]" />
            ) : (
              <ShieldAlert size={14} strokeWidth={1.5} className="text-[var(--tone-warning)]" />
            )}
            网络防泄露雷达
            {isTruncated && (
              <ToneBadge role="status" tone="warning">
                仅显示前 {enriched.length} / 共 {totalConnections} 条
              </ToneBadge>
            )}
          </span>
          <span className="tone-tabular inline-flex flex-wrap items-center gap-2 font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
            <span className="inline-flex items-center gap-1">
              <ShieldOff
                size={12}
                strokeWidth={1.5}
                className="text-[var(--tone-ink-muted)]"
                aria-hidden="true"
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
                className="tone-tabular flex flex-col gap-1 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2.5 py-2 font-sans tabular-nums"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="truncate text-xs text-[var(--tone-ink-muted)]">
                    {meta.label}
                  </span>
                  <ToneBadge tone={meta.badgeTone} dot>
                    <ToneRollingNumber value={stat.count} decimals={0} />
                  </ToneBadge>
                </div>
                <span className="text-xs font-medium text-[var(--tone-ink)]">
                  {stat.bytes > 0 ? formatBytes(stat.bytes) : "0 B"}
                </span>
              </div>
            );
          })}
        </div>
      </section>

      {enriched.length > 0 ? (
        <ToneTable
          density="compact"
          stickyHeader
          wrapperClassName="proxy-node-list max-h-[260px]"
          aria-label="活跃代理连接"
        >
          <ToneTableHeader>
            <ToneTableRow>
              <ToneTableHead className="w-[82px]">类型</ToneTableHead>
              <ToneTableHead>目标主机</ToneTableHead>
              <ToneTableHead className="w-[72px]">协议</ToneTableHead>
              <ToneTableHead className="text-right">流量</ToneTableHead>
            </ToneTableRow>
          </ToneTableHeader>
          <ToneTableBody>
            {enriched.map((conn) => {
              const meta = CLUSTER_META[conn.cluster];
              return (
                <ToneTableRow key={conn.id} className="proxy-connection">
                  <ToneTableCell>
                    <ToneBadge tone={meta.badgeTone} dot>
                      {meta.badge}
                    </ToneBadge>
                  </ToneTableCell>
                  <ToneTableCell className="max-w-[260px] truncate font-mono text-xs text-[var(--tone-ink)]">
                    {conn.host}:{conn.port}
                  </ToneTableCell>
                  <ToneTableCell className="text-xs text-[var(--tone-ink-muted)]">
                    {conn.network || "tcp"}
                  </ToneTableCell>
                  <ToneTableCell className="tone-tabular text-right font-sans text-xs whitespace-nowrap text-[var(--tone-ink-muted)] tabular-nums">
                    ↑ {formatBytes(conn.upload)} · ↓ {formatBytes(conn.download)}
                  </ToneTableCell>
                </ToneTableRow>
              );
            })}
          </ToneTableBody>
        </ToneTable>
      ) : (
        <ToneEmptyState
          compact
          title="暂无活动连接"
          className="proxy-empty border border-dashed border-[var(--tone-border)]"
        />
      )}
    </>
  );
}
