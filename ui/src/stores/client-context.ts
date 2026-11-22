import { create } from "zustand";

export type ClientMode = "none" | "local";
export type KeyboardMode = "mac" | "native";

export interface ClientConnection {
  state?: string;
  error_code?: string;
  phase?: string;
  [key: string]: unknown;
}

export interface ClientCandidate {
  id: string;
  mode: ClientMode;
  connection?: ClientConnection | null;
  [key: string]: unknown;
}

export interface ClientContext {
  mode: ClientMode;
  connection_id: string;
  instance_id?: string;
  name?: string;
  client_platform?: string;
  desktop_gateway?: boolean;
  ide_port?: number;
  ide_origin?: string;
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
  setContext: (value: ClientContext) => void;
  reset: () => void;
}

const initialContext: ClientContext = Object.freeze({
  mode: "none",
  connection_id: "",
});

export const useClientContextStore = create<ClientContextStoreState>()((set) => ({
  context: initialContext,
  setContext: (value) => set({ context: Object.freeze({ ...value }) }),
  reset: () => set({ context: initialContext }),
}));

export function setClientContext(value: ClientContext): void {
  useClientContextStore.getState().setContext(value);
}

export function getClientContext(): ClientContext {
  return useClientContextStore.getState().context;
}

export function assertConnection(connectionID: string): void {
  if (getClientContext().connection_id !== connectionID) {
    throw new ConnectionChangedError();
  }
}

export function connectionHeaders(
  path: string,
  context: ClientContext = getClientContext(),
): Record<string, string> {
  if (path === "/session" || path.startsWith("/client/")) {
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

export function clientStorageKey(key: string): string {
  return key;
}
