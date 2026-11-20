import { type ClientContext, ConnectionChangedError, clientStorageKey } from "./client-context";

export interface AgentPreferenceField {
  readonly key: string;
  readonly scoped: boolean;
  readonly remoteOnly?: boolean;
  readonly format: string;
  readonly description: string;
}

// External agents use the same native bridge as this window. No script or
// expression is accepted: native actions retain their existing platform checks.
export const agentClientPreferences: readonly AgentPreferenceField[] = Object.freeze([
  { key: "cage-active", scoped: true, format: "string", description: "当前标签 ID" },
  {
    key: "cage-sidebar-collapsed",
    scoped: true,
    format: "JSON boolean",
    description: "侧栏收起状态",
  },
  {
    key: "cage-browser-tab-layout",
    scoped: true,
    format: 'JSON "horizontal" | "vertical"',
    description: "浏览器标签排列",
  },
  {
    key: "cage-tab-layout",
    scoped: true,
    format: "JSON object",
    description: "按工作区保存的标签名称、固定与顺序",
  },
  {
    key: "cage-keyboard",
    scoped: true,
    remoteOnly: true,
    format: 'string "mac" | "native"',
    description: "远端环境在当前客户端的快捷键习惯；本机使用 settings.keyboard",
  },
  {
    key: "cage.audio",
    scoped: false,
    format: "JSON {muted:boolean, volume:number 0..1}",
    description: "当前客户端的声音偏好",
  },
  {
    key: "cage-desktop-zoom",
    scoped: false,
    format: "string number: 0.75, 0.9, 1, 1.1, 1.25, 1.5",
    description: "Claude Desktop 显示比例",
  },
  {
    key: "cage-recent-environment",
    scoped: false,
    format: "string",
    description: "最近选择的 local 或主机 ID",
  },
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validPreference(key: string, raw: unknown): boolean {
  if (raw === null) return true;
  if (typeof raw !== "string") return false;
  if (key === "cage-active" || key === "cage-recent-environment") return true;
  if (key === "cage-keyboard") return raw === "mac" || raw === "native";
  if (key === "cage-desktop-zoom") {
    return [0.75, 0.9, 1, 1.1, 1.25, 1.5].includes(Number(raw));
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return false;
  }
  if (key === "cage-sidebar-collapsed") return typeof value === "boolean";
  if (key === "cage-browser-tab-layout") {
    return value === "horizontal" || value === "vertical";
  }
  if (key === "cage.audio") {
    return (
      isPlainObject(value) &&
      typeof value.muted === "boolean" &&
      typeof value.volume === "number" &&
      Number.isFinite(value.volume) &&
      value.volume >= 0 &&
      value.volume <= 1 &&
      Object.keys(value).every((field) => field === "muted" || field === "volume")
    );
  }
  if (key === "cage-tab-layout") {
    if (!isPlainObject(value)) return false;
    return Object.values(value).every(
      (workspace) =>
        isPlainObject(workspace) &&
        Object.entries(workspace).every(([id, metadata]) => {
          if (id === "order") {
            return Array.isArray(metadata) && metadata.every((item) => typeof item === "string");
          }
          if (id === "sessionOrder") {
            return (
              isPlainObject(metadata) &&
              Object.values(metadata).every(
                (order) => Array.isArray(order) && order.every((item) => typeof item === "string"),
              )
            );
          }
          return (
            isPlainObject(metadata) &&
            Object.entries(metadata).every(([field, item]) =>
              field === "title"
                ? typeof item === "string"
                : field === "pinned" && typeof item === "boolean",
            )
          );
        }),
    );
  }
  return false;
}

function connectionChanged(): ConnectionChangedError {
  return new ConnectionChangedError("工作环境已切换；未在新环境重放原生操作，请核对原操作结果。");
}

export interface AgentNativeStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

export interface ClientPreferencesRequest {
  operation: "get" | "set" | (string & {});
  values?: Record<string, unknown>;
}

export interface ClientPreferencesResult {
  connection_id: string;
  values: Record<string, string | null>;
  storage_keys: Record<string, string>;
  fields: AgentPreferenceField[];
  reload_required: boolean;
}

export type AgentClientContextLike = Partial<ClientContext> & Pick<ClientContext, "mode">;

export function clientPreferences(
  request: ClientPreferencesRequest | Record<string, unknown>,
  context: AgentClientContextLike,
  storage: AgentNativeStorage,
): ClientPreferencesResult {
  const operation = request.operation;
  if (operation !== "get" && operation !== "set") {
    throw new Error("客户端偏好操作须为 get 或 set。");
  }
  const keys = new Map(agentClientPreferences.map((item) => [item.key, item]));
  const normalizedContext: ClientContext = {
    ...context,
    connection_id: context.connection_id ?? "",
  };
  const path = (key: string): string => {
    const descriptor = keys.get(key);
    return descriptor?.scoped ? clientStorageKey(key, normalizedContext) : key;
  };
  if (operation === "set") {
    const values = request.values;
    if (!isPlainObject(values) || !Object.keys(values).length) {
      throw new Error("请提供要修改的客户端偏好 values。");
    }
    // Validate the whole patch before changing any storage entry.
    for (const [key, raw] of Object.entries(values)) {
      const descriptor = keys.get(key);
      if (!descriptor) {
        throw new Error("客户端偏好包含不支持的键。外观请通过 appearance 接口修改。");
      }
      if (descriptor.remoteOnly && normalizedContext.mode !== "remote") {
        throw new Error("本机键盘习惯请通过 settings.keyboard 修改。");
      }
      if (!validPreference(key, raw)) {
        throw new Error("客户端偏好格式无效，请保留对应设置使用的原始字符串格式。");
      }
    }
    const previous = new Map<string, string | null>(
      Object.keys(values).map((key) => [path(key), storage.getItem(path(key))]),
    );
    try {
      for (const [key, raw] of Object.entries(values)) {
        if (raw === null) storage.removeItem(path(key));
        else if (typeof raw === "string") storage.setItem(path(key), raw);
      }
    } catch (error) {
      for (const [key, raw] of previous) {
        try {
          if (raw === null) storage.removeItem(key);
          else storage.setItem(key, raw);
        } catch {
          // Keep the original storage failure.
        }
      }
      throw error;
    }
  }
  const available = agentClientPreferences.filter(
    (item) => !item.remoteOnly || normalizedContext.mode === "remote",
  );
  return {
    connection_id: normalizedContext.connection_id,
    values: Object.fromEntries(
      available.map((item) => [item.key, storage.getItem(path(item.key))]),
    ),
    storage_keys: Object.fromEntries(available.map((item) => [item.key, path(item.key)])),
    fields: available,
    reload_required: operation === "set",
  };
}

export interface AgentNativeItem {
  id?: string;
  connection_id?: string;
  request?: Record<string, unknown>;
}

export interface ExecuteAgentNativeDependencies {
  native: <T = unknown>(action: string, extra?: Record<string, unknown>) => Promise<T>;
  getContext: () => ClientContext;
  storage: AgentNativeStorage;
}

export async function executeAgentNative(
  item: AgentNativeItem,
  { native, getContext, storage }: ExecuteAgentNativeDependencies,
): Promise<unknown> {
  const context = getContext();
  if (!item.connection_id || item.connection_id !== context.connection_id) {
    throw connectionChanged();
  }
  const request = item.request;
  if (!isPlainObject(request) || typeof request.action !== "string") {
    throw new Error("原生请求格式无效。");
  }
  let result: unknown;
  if (request.action === "clientPreferences") {
    result = clientPreferences(request, context, storage);
  } else {
    const { action, connection_id: ignoredConnection, ...extra } = request;
    void ignoredConnection;
    result = await native(String(action), extra);
    // Native session tickets belong to the transport. An agent can request a
    // refresh, but never receives the launch URL or its secret fragment.
    if (action === "refreshSession") result = { refreshed: true };
  }
  if (getContext().connection_id !== item.connection_id) throw connectionChanged();
  return result === undefined ? null : result;
}

export interface AgentNativeConsumerDependencies {
  api: <T = unknown>(
    path: string,
    body?: unknown,
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS",
    headers?: Record<string, string>,
  ) => Promise<T>;
  native: <T = unknown>(action: string, extra?: Record<string, unknown>) => Promise<T>;
  nativeAvailable: () => boolean;
  getContext: () => ClientContext;
  storage: AgentNativeStorage;
  reload: () => void;
  getOrigin?: () => string | undefined;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (timer: unknown) => void;
  interval?: number;
  onError?: (error: unknown) => void;
}

export interface AgentNativeConsumer {
  start: () => void;
  stop: () => void;
}

interface PendingCompletion {
  id: string;
  body: { result?: unknown; error?: string };
  reload?: boolean;
}

export function createAgentNativeConsumer({
  api,
  native,
  nativeAvailable,
  getContext,
  storage,
  reload,
  getOrigin = () => globalThis.location?.origin,
  schedule = (fn, ms) => globalThis.setTimeout(fn, ms),
  cancel = (timer) => globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>),
  interval = 750,
  onError = () => {},
}: AgentNativeConsumerDependencies): AgentNativeConsumer {
  let stopped = true;
  let timer: unknown;
  let running = false;
  let completion: PendingCompletion | undefined;
  let proof: string | undefined;

  const registerWindow = async (): Promise<void> => {
    const entry = await native<{ url?: string } | null | undefined>("refreshSession");
    let url: URL;
    try {
      url = new URL(entry?.url ?? "");
    } catch {
      throw new Error("无法验证原生窗口入口，请重新连接 Lady Box。");
    }
    if (url.origin !== getOrigin() || !url.hash.slice(1)) {
      throw new Error("原生窗口入口已改变；未把验证票据发送到其他地址，请重新连接 Lady Box。");
    }
    const value = await api<{ window_proof?: string } | null | undefined>("/agent/native/window", {
      ticket: url.hash.slice(1),
    });
    if (typeof value?.window_proof !== "string" || !value.window_proof) {
      throw new Error("原生窗口认证未完成，请重新连接 Lady Box。");
    }
    proof = value.window_proof;
  };

  const poll = async (): Promise<void> => {
    if (stopped || running) return;
    if (!nativeAvailable()) {
      timer = schedule(() => void poll(), interval);
      return;
    }
    running = true;
    try {
      if (!proof) await registerWindow();
      const activeProof = proof;
      if (!activeProof) return;
      if (!completion) {
        if (stopped) return;
        const item = await api<AgentNativeItem | null | undefined>(
          "/agent/native?consumer=window",
          undefined,
          undefined,
          { "X-Cage-Agent-Window": activeProof },
        );
        if (item?.id) {
          if (stopped) {
            completion = { id: item.id, body: { error: "桌面窗口已关闭，原生操作未执行。" } };
          } else {
            try {
              const result = await executeAgentNative(item, { native, getContext, storage });
              const reloadRequired = isPlainObject(result) && result.reload_required === true;
              completion = { id: item.id, body: { result }, reload: reloadRequired };
            } catch (error) {
              const message = error instanceof Error ? error.message : "";
              completion = {
                id: item.id,
                body: { error: message || "原生操作未完成，请核对当前窗口。" },
              };
            }
          }
        }
      }
      if (completion) {
        const pending = completion;
        await api(
          `/agent/native/${encodeURIComponent(pending.id)}/complete`,
          pending.body,
          undefined,
          { "X-Cage-Agent-Window": activeProof },
        );
        completion = undefined;
        if (pending.reload && !stopped) {
          stopped = true;
          reload();
        }
      }
    } catch (error) {
      // Only a completion receipt is retried. An accepted native action is
      // never re-executed after a lost connection or lost response.
      const status =
        isPlainObject(error) || error instanceof Error
          ? (error as { status?: unknown }).status
          : undefined;
      if (status === 401 || status === 403) proof = undefined;
      onError(error);
    } finally {
      running = false;
      if (!stopped) timer = schedule(() => void poll(), interval);
    }
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      void poll();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) cancel(timer);
    },
  };
}

export interface AgentNativeEnvironment {
  document?: Document;
  window?: Window;
  localStorage?: Storage;
  location?: Location;
}

let installedConsumer: AgentNativeConsumer | undefined;

export function installAgentNativeConsumer(
  dependencies: Pick<
    AgentNativeConsumerDependencies,
    "api" | "native" | "nativeAvailable" | "getContext"
  >,
  environment: AgentNativeEnvironment = globalThis,
): void {
  if (
    installedConsumer ||
    !environment.document ||
    !environment.window ||
    !environment.localStorage ||
    !environment.location
  ) {
    return;
  }
  const storage = environment.localStorage;
  const location = environment.location;
  const consumer = createAgentNativeConsumer({
    ...dependencies,
    storage: {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => storage.setItem(key, value),
      removeItem: (key) => storage.removeItem(key),
    },
    reload: () => location.reload(),
    getOrigin: () => location.origin,
  });
  installedConsumer = consumer;
  const start = () => {
    if (dependencies.nativeAvailable()) consumer.start();
  };
  environment.window.addEventListener("cage-session-ready", start);
  environment.window.addEventListener("pagehide", () => consumer.stop());
  environment.window.addEventListener("pageshow", start);
  // A fresh launch URL must first be exchanged by ClientRoot.
  // Existing windows without a fragment already hold their session cookie.
  if (!location.hash) start();
}

export function resetInstalledAgentNativeConsumerForTest(): void {
  installedConsumer?.stop();
  installedConsumer = undefined;
}
