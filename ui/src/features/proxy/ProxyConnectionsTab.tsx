import { formatBytes, type ProxyConnectionsView } from "./types";

export interface ProxyConnectionsTabProps {
  connections: ProxyConnectionsView;
  rates: { up: number; down: number };
}

/** Displays live proxy throughput rates and active proxied connections. */
export function ProxyConnectionsTab({ connections, rates }: ProxyConnectionsTabProps) {
  return (
    <>
      <div className="proxy-metrics grid grid-cols-2 gap-2.5 border border-ds-card-border bg-ds-card px-3.5 py-3 mb-2.5 rounded-lg text-xs tabular-nums [&_strong]:text-md [&_strong]:font-semibold [&_strong]:text-strong [&_strong]:mx-1 [&_small]:text-muted">
        <span>
          上传 <strong>{formatBytes(rates.up)}/s</strong>{" "}
          <small>累计 {formatBytes(connections.uploadTotal)}</small>
        </span>
        <span>
          下载 <strong>{formatBytes(rates.down)}/s</strong>{" "}
          <small>累计 {formatBytes(connections.downloadTotal)}</small>
        </span>
      </div>
      <div className="proxy-node-list max-h-[280px] overflow-y-auto border border-ds-card-border rounded-lg bg-paper">
        {connections.connections.map((conn) => (
          <div
            className="proxy-connection flex items-center justify-between py-1.5 px-2.5 border-b border-ds-hairline last:border-b-0 text-xs gap-2 [overflow-wrap:anywhere] [&_small]:text-muted [&_small]:ml-1.5"
            key={conn.id}
          >
            <span>
              {conn.host}:{conn.port} <small>{conn.network}</small>
            </span>
            <small>
              ↑ {formatBytes(conn.upload)} · ↓ {formatBytes(conn.download)}
            </small>
          </div>
        ))}
        {!connections.connections.length && (
          <p className="proxy-empty flex flex-col items-center justify-center py-5 px-3.5 gap-1.5 border border-dashed border-ds-card-border rounded-lg text-center text-xs text-muted m-0">
            暂无活动连接
          </p>
        )}
      </div>
    </>
  );
}
