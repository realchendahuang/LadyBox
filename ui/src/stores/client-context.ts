import { create } from "zustand";

export type ClientMode = "none" | "local" | "remote";
export type KeyboardMode = "mac" | "native";

export interface ClientConnection {
  state?: string;
  host_id?: string;
  error_code?: string;
  phase?: string;
  host_key?: string;
  [key: string]: unknown;
}

export interface ClientCandidate {
  id: string;
  mode: ClientMode;
  host_id?: string;
  connection?: ClientConnection | null;
  [key: string]: unknown;
}

export interface ClientContext {
  mode: ClientMode;
  connection_id: string;
  instance_id?: string;
  host_id?: string;
  name?: string;
  client_platform?: string;
  desktop_gateway?: boolean;
  client_only?: boolean;
  connection?: ClientConnection | null;
  candidate?: ClientCandidate | null;
}

export class ConnectionChangedError extends Error {
  readonly code = "connection_changed" as const;

  constructor(message = "工作环境已切换，请在当前环境重新操作。") {
    super(message);
    this.name = "ConnectionChangedError";
  }
}

export interface ClientContextStoreState {
  context: ClientContext;
  keyboardRevision: number;
  setContext: (value: ClientContext) => void;
  bumpKeyboardRevision: () => void;
  reset: () => void;
}

const initialContext: ClientContext = Object.freeze({
  mode: "none",
  connection_id: "",
});

export const useClientContextStore = create<ClientContextStoreState>()((set) => ({
  context: initialContext,
  keyboardRevision: 0,
  setContext: (value) => set({ context: Object.freeze({ ...value }) }),
  bumpKeyboardRevision: () => set((state) => ({ keyboardRevision: state.keyboardRevision + 1 })),
  reset: () => set({ context: initialContext, keyboardRevision: 0 }),
}));

export function setClientContext(value: ClientContext): void {
  useClientContextStore.getState().setContext(value);
}

export function getClientContext(): ClientContext {
  return useClientContextStore.getState().context;
}

export function isRemoteClient(context: ClientContext = getClientContext()): boolean {
  return context.mode === "remote";
}

export function assertConnection(connectionID: string): void {
  if (getClientContext().connection_id !== connectionID) {
    throw new ConnectionChangedError();
  }
}

export function isProjectSharesPath(path: string): boolean {
  return path === "/client/project-shares" || path.startsWith("/client/project-shares/");
}

export function connectionHeaders(
  path: string,
  context: ClientContext = getClientContext(),
): Record<string, string> {
  if (path === "/session" || (path.startsWith("/client/") && !isProjectSharesPath(path))) {
    return {};
  }
  return { "X-Cage-Connection": context.connection_id || "disconnected" };
}

export function runtimeURL(path: string, context: ClientContext = getClientContext()): string {
  const origin = globalThis.location?.origin || "http://localhost";
  const url = new URL(`/api${path}`, origin);
  url.searchParams.set("connection", context.connection_id || "disconnected");
  return url.pathname + url.search;
}

export function runtimeSocketURL(
  path: string,
  context: ClientContext = getClientContext(),
): string {
  const loc = globalThis.location;
  const protocol = loc?.protocol === "https:" ? "wss" : "ws";
  const host = loc?.host || "localhost";
  return `${protocol}://${host}${runtimeURL(path, context)}`;
}

export function clientStorageKey(key: string, context: ClientContext = getClientContext()): string {
  return context.mode === "remote"
    ? `${key}:remote:${context.instance_id || context.host_id || "disconnected"}`
    : key;
}

export function clientKeyboard(
  serverKeyboard: KeyboardMode,
  context: ClientContext = getClientContext(),
): KeyboardMode {
  if (context.mode !== "remote") return serverKeyboard;
  try {
    const saved = globalThis.localStorage?.getItem(clientStorageKey("cage-keyboard", context));
    if (saved === "mac" || saved === "native") return saved;
  } catch {
    // The client platform remains a usable default without storage.
  }
  return context.client_platform === "darwin" ? "mac" : "native";
}

export function saveClientKeyboard(value: KeyboardMode): void {
  if (value !== "mac" && value !== "native") {
    throw new Error("键盘习惯无效");
  }
  globalThis.localStorage?.setItem(clientStorageKey("cage-keyboard"), value);
  useClientContextStore.getState().bumpKeyboardRevision();
  if (typeof globalThis.window !== "undefined") {
    globalThis.window.dispatchEvent(new Event("cage-client-preferences"));
  }
}
