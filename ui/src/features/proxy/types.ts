import type { ConfirmDialogOptions, ConfirmDialogResult } from "../../stores";

export interface ProxyNode {
  id: string;
  name: string;
  type: string;
}

export interface ProxySkippedNode {
  index: number;
  name?: string;
  type?: string;
  reason: string;
}

export interface ProxySource {
  id: string;
  name: string;
  remote?: boolean;
  host?: string;
  interval_hours?: number;
  updated_at: string;
  usage?: string;
  error?: string;
  nodes: ProxyNode[];
  skipped?: ProxySkippedNode[];
}

export interface ProxyView {
  active?: boolean;
  running?: boolean;
  network_open?: boolean;
  state_label?: string;
  core_available?: boolean;
  port: number;
  selected?: string;
  route?: string[];
  route_error?: string;
  version?: string;
  sources: ProxySource[];
}

export interface ProxyConnectionItem {
  id: string;
  host: string;
  port: string | number;
  network?: string;
  upload?: number;
  download?: number;
}

export interface ProxyConnectionsView {
  connections: ProxyConnectionItem[];
  total?: number;
  uploadTotal?: number;
  downloadTotal?: number;
}

export interface ProxyLogsView {
  lines: string[];
}

export interface ProxySettingsStatus {
  vm_running?: boolean;
  location?: {
    ip?: string;
    country?: string;
  } | null;
  job?: {
    id?: string;
    running?: boolean;
    error?: string;
    message?: string;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

export interface ProxySettingsProps {
  status: ProxySettingsStatus;
  setupProxy?: boolean;
  environmentBusy?: boolean;
  onStartEnvironment?: () => void | Promise<void>;
  autoTimezone?: boolean;
  onApplied: () => unknown;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  onDirty?: (dirty: boolean) => void;
  initializing?: boolean;
  hideHeading?: boolean;
  autoOpenAddSource?: boolean;
  onAutoOpenHandled?: () => void;
}

export type ProxyTab = "nodes" | "sources" | "connections" | "diagnostics";
export type SourceMode = "url" | "file" | "manual";

export interface SourceFormState {
  id?: string;
  name: string;
  url: string;
  content: string;
  interval_hours: number;
  host_download: boolean;
  remote?: boolean;
}

export interface ManualNodeFormState {
  name: string;
  type: "socks5" | "http" | "ssh";
  server: string;
  port: string;
  username: string;
  password: string;
  sshAuth: "password" | "private-key";
  privateKey: string;
  passphrase: string;
  hostKey: string;
}

export interface ProxyMutationVars {
  action: string;
  input: Record<string, unknown>;
}

export interface ProxyMutationOutcome {
  action: string;
  input: Record<string, unknown>;
  updated: ProxyView | null;
  jobMessage?: string;
  aborted?: boolean;
}

export interface FlatProxyNode extends ProxyNode {
  source: string;
  sourceID: string;
}

export const EMPTY_FORM: SourceFormState = {
  name: "",
  url: "",
  content: "",
  interval_hours: 24,
  host_download: false,
};

/** Returns a fresh source import form, defaulting `host_download` on before any proxy is active. */
export function createEmptySourceForm(proxyActive = false): SourceFormState {
  return {
    ...EMPTY_FORM,
    host_download: !proxyActive,
  };
}

export const EMPTY_MANUAL: ManualNodeFormState = {
  name: "",
  type: "socks5",
  server: "",
  port: "1080",
  username: "",
  password: "",
  sshAuth: "password",
  privateKey: "",
  passphrase: "",
  hostKey: "",
};

export const TABS: ReadonlyArray<readonly [ProxyTab, string]> = [
  ["nodes", "节点"],
  ["sources", "订阅"],
  ["connections", "连接"],
  ["diagnostics", "诊断"],
];

export const SOURCE_MODES: ReadonlyArray<readonly [SourceMode, string]> = [
  ["url", "订阅链接"],
  ["file", "本地 YAML"],
  ["manual", "手动节点"],
];

export const IMPORT_LABEL_CLASS = "flex flex-col gap-[5px] text-sm font-medium mb-3 text-ink";

export const formatBytes = (value: number | undefined): string => {
  const n = Math.max(0, Number(value) || 0);
  if (n < 1024) return `${n.toFixed(0)} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
};

export function usageLabel(raw: string | undefined): string {
  const entries = (raw || "")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf("=");
      return idx === -1
        ? ([entry, ""] as const)
        : ([entry.slice(0, idx), entry.slice(idx + 1)] as const);
    });
  const values = Object.fromEntries(entries);
  const used = Number(values.upload || 0) + Number(values.download || 0);
  return [
    values.total ? `${formatBytes(used)} / ${formatBytes(Number(values.total))}` : "",
    Number(values.expire) > 0
      ? `到期 ${new Date(Number(values.expire) * 1000).toLocaleDateString()}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isManualNodeValid(manual: ManualNodeFormState): boolean {
  const manualSSH = manual.type === "ssh";
  const manualPortNum = Number(manual.port);
  return Boolean(
    manual.name.trim() &&
      manual.server.trim() &&
      Number.isInteger(manualPortNum) &&
      manualPortNum > 0 &&
      manualPortNum <= 65535 &&
      (!manualSSH ||
        (manual.username.trim() &&
          (manual.sshAuth === "password"
            ? manual.password
            : manual.privateKey.includes("PRIVATE KEY")))),
  );
}

export function buildManualImportPayload(
  form: SourceFormState,
  manual: ManualNodeFormState,
): Record<string, unknown> {
  const node: Record<string, unknown> = {
    name: manual.name.trim(),
    type: manual.type,
    server: manual.server.trim(),
    port: Number(manual.port),
    username: manual.username.trim(),
  };
  if (manual.type === "ssh" && manual.sshAuth === "private-key") {
    node["private-key"] = manual.privateKey;
    if (manual.passphrase) {
      node["private-key-passphrase"] = manual.passphrase;
    }
  } else {
    node.password = manual.password;
  }
  if (manual.type === "ssh" && manual.hostKey.trim()) {
    node["host-key"] = manual.hostKey
      .split(/\r?\n/)
      .map((key) => key.trim())
      .filter(Boolean);
  }
  return {
    ...form,
    name: form.name || (node.name as string),
    url: "",
    content: JSON.stringify({ proxies: [node] }),
    interval_hours: 0,
  };
}
