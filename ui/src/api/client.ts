import createClient, { type Client, type Middleware } from "openapi-fetch";
import {
  assertConnection,
  ConnectionChangedError,
  connectionHeaders,
  getClientContext,
} from "../stores/client-context";
import { reportDiagnostic } from "./diagnostics";
import {
  ApiError,
  connectionErrorMessage,
  extractStructuredApiError,
  httpErrorMessage,
  nativeFailureMessage,
  operationName,
  WorkbenchUnreachable,
} from "./errors";
import type { NativeBridgeAction, NativeBridgePayloadMap } from "./native-bridge.gen";
import type { paths } from "./schema";

export type { NativeBridgeAction, NativeBridgePayloadMap, paths };
export { ApiError, assertConnection, connectionHeaders, reportDiagnostic, WorkbenchUnreachable };

export interface NativeBridge {
  postMessage: (payload: Record<string, unknown>) => Promise<unknown>;
}

declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        cage?: NativeBridge;
      };
    };
  }
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";

export interface ApiRequestOptions {
  signal?: AbortSignal;
}

export interface UploadFileOptions {
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
}

let sessionRenewal: Promise<void> | null = null;

function nativeBridge(): NativeBridge | undefined {
  if (typeof globalThis.window === "undefined") return undefined;
  return globalThis.window.webkit?.messageHandlers?.cage;
}

export function nativeAvailable(): boolean {
  return Boolean(nativeBridge());
}

export async function native<T = unknown, A extends NativeBridgeAction = NativeBridgeAction>(
  action: A,
  extra: Partial<NativeBridgePayloadMap[A]> & Record<string, unknown> = {},
): Promise<T> {
  const bridge = nativeBridge();
  if (!bridge) {
    throw new Error(nativeFailureMessage(action, "原生桥接不可用"));
  }
  const connection = getClientContext().connection_id;
  const payload: Record<string, unknown> = {
    ...(extra && typeof extra === "object" ? extra : {}),
    action,
    connection_id: connection,
  };
  assertConnection(connection);
  try {
    const result = await bridge.postMessage(payload);
    assertConnection(connection);
    return result as T;
  } catch (error) {
    if (error instanceof ConnectionChangedError) {
      throw error;
    }
    assertConnection(connection);
    reportDiagnostic("frontend", error);
    const original = error instanceof Error ? error.message : String(error);
    const message = nativeFailureMessage(action, original);
    if (message === original) throw error;
    throw new Error(message, { cause: error });
  }
}

async function responseError(
  response: Response,
  path: string,
  method = "GET",
  bodyText?: string,
): Promise<ApiError> {
  const text = bodyText ?? (await response.text());
  const contentType = response.headers.get("Content-Type") || "";
  const structured = extractStructuredApiError(text, contentType);
  const recovery = response.headers.get("X-Cage-Recovery") || structured.recovery || "";
  return new ApiError(
    httpErrorMessage(path, response.status, text, contentType, method),
    response.status,
    recovery,
    undefined,
    structured.code || "",
  );
}

export async function renewSession(): Promise<void> {
  if (!sessionRenewal) {
    sessionRenewal = (async () => {
      const { url } = await native<{ url: string }>("refreshSession");
      const entry = new URL(url);
      if (entry.origin !== globalThis.location?.origin) {
        await native("reconnect");
        throw new Error("工作台地址已更新，连接恢复后请重试刚才的操作。");
      }
      const response = await globalThis.fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: entry.hash.slice(1) }),
      });
      if (!response.ok) {
        throw await responseError(response, "/session", "POST");
      }
    })().finally(() => {
      sessionRenewal = null;
    });
  }
  return sessionRenewal;
}

function normalizeApiPath(schemaOrUrl: string): string {
  try {
    const url = new URL(schemaOrUrl, "http://localhost");
    const pathname = url.pathname;
    return pathname.startsWith("/api") ? pathname.slice(4) || "/" : pathname;
  } catch {
    return schemaOrUrl.startsWith("/api") ? schemaOrUrl.slice(4) || "/" : schemaOrUrl;
  }
}

function shouldAssertConnection(path: string): boolean {
  return path !== "/session" && !path.startsWith("/client/");
}

function assertConnectionIfRequired(path: string, connectionId: string): void {
  if (shouldAssertConnection(path)) {
    assertConnection(connectionId);
  }
}

async function retryAfterSessionRenewal(
  response: Response,
  path: string,
  retry: () => Promise<Response>,
): Promise<Response> {
  // Authentication fails before a handler runs, so retrying this rejected
  // request once does not repeat an accepted mutation.
  if (response.status === 401 && path !== "/session" && nativeAvailable()) {
    await renewSession();
    return retry();
  }
  return response;
}

function mapTransportFailure(
  error: unknown,
  path: string,
  method: string,
  signal?: AbortSignal | null,
): unknown {
  if (signal?.aborted) {
    return signal.reason;
  }
  reportDiagnostic("frontend", error);
  const message = connectionErrorMessage(path, method);
  if (error instanceof TypeError) {
    return new WorkbenchUnreachable(message, { cause: error });
  }
  return new Error(message, { cause: error });
}

function invalidResponseFormatError(path: string, method: string, error: unknown): Error {
  reportDiagnostic("frontend", error);
  return new Error(
    `${operationName(path, method)}失败：后台返回的结果格式无效。请重新连接；仍出现时在设置中导出诊断包。`,
    { cause: error },
  );
}

interface PendingRequestContext {
  path: string;
  connectionId: string;
  retryRequest: Request;
}

export function createCageMiddleware(): Middleware {
  const pending = new Map<string, PendingRequestContext>();

  return {
    onRequest({ request, id }) {
      const path = normalizeApiPath(request.url);
      const connectionId = getClientContext().connection_id;
      for (const [name, value] of Object.entries(connectionHeaders(path))) {
        if (!request.headers.has(name)) {
          request.headers.set(name, value);
        }
      }
      // Clone before fetch consumes the request body so a single 401 retry is safe.
      pending.set(id, {
        path,
        connectionId,
        retryRequest: request.clone(),
      });
      return request;
    },

    async onResponse({ request, response, id, options }) {
      const ctx = pending.get(id);
      pending.delete(id);
      const path = ctx?.path ?? normalizeApiPath(request.url);

      const activeResponse = await retryAfterSessionRenewal(response, path, () =>
        options.fetch(ctx?.retryRequest ?? request),
      );

      if (activeResponse.ok && ctx) {
        assertConnectionIfRequired(path, ctx.connectionId);
      }

      return activeResponse;
    },

    onError({ request, error, id }) {
      const ctx = pending.get(id);
      pending.delete(id);
      const path = ctx?.path ?? normalizeApiPath(request.url);
      const mapped = mapTransportFailure(error, path, request.method, request.signal);
      if (request.signal?.aborted) {
        throw mapped;
      }
      return mapped instanceof Error ? mapped : new Error(String(mapped), { cause: error });
    },
  };
}

class RelativeSafeRequest extends globalThis.Request {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    const resolved =
      typeof input === "string" && input.startsWith("/")
        ? new URL(input, globalThis.location?.origin || "http://localhost").href
        : input;
    super(resolved, init);
  }
}

export function createLadyBoxClient(baseUrl = ""): Client<paths> {
  const client = createClient<paths>({
    baseUrl,
    Request: RelativeSafeRequest,
    // Delegate to globalThis.fetch dynamically so runtime and test stubs always resolve.
    fetch: (input) => globalThis.fetch(input),
  });
  client.use(createCageMiddleware());
  return client;
}

export const apiClient: Client<paths> = createLadyBoxClient();

function extractErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error === undefined || error === null) return "";
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export async function api<T = unknown>(
  path: string,
  body?: unknown,
  method?: HttpMethod,
  headers: Record<string, string> = {},
  { signal }: ApiRequestOptions = {},
): Promise<T> {
  const resolvedMethod: HttpMethod = method || (body === undefined ? "GET" : "POST");
  const connection = getClientContext().connection_id;
  const mergedHeaders: Record<string, string> = {
    ...connectionHeaders(path),
    ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    ...headers,
  };

  const fetchInit: RequestInit = {
    method: resolvedMethod,
    headers: mergedHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  };

  const send = async (): Promise<Response> => {
    try {
      return await globalThis.fetch(`/api${path}`, fetchInit);
    } catch (error) {
      throw mapTransportFailure(error, path, resolvedMethod, signal);
    }
  };

  const response = await retryAfterSessionRenewal(await send(), path, send);
  if (!response.ok) {
    throw await responseError(response, path, resolvedMethod);
  }

  let value: T;
  try {
    value = (await response.json()) as T;
  } catch (error) {
    throw invalidResponseFormatError(path, resolvedMethod, error);
  }

  assertConnectionIfRequired(path, connection);
  return value;
}

/**
 * Unwraps an `openapi-fetch` `{ data, error, response }` call into a resolved
 * payload or a localized `ApiError`.
 */
export async function unwrapApi<T>(
  promise: Promise<{ data?: T; error?: unknown; response: Response }>,
  path: string,
  method: HttpMethod = "GET",
): Promise<T> {
  let result: { data?: T; error?: unknown; response: Response };
  try {
    result = await promise;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw invalidResponseFormatError(path, method, error);
    }
    throw error;
  }

  if (!result.response.ok) {
    throw await responseError(result.response, path, method, extractErrorText(result.error));
  }

  return result.data as T;
}

export async function uploadFile<T = unknown>(
  path: string,
  file: Blob,
  { signal, onProgress }: UploadFileOptions = {},
): Promise<T> {
  const headers = connectionHeaders(path);
  const connection = getClientContext().connection_id;

  const send = () =>
    new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("上传已取消", "AbortError"));
        return;
      }
      const request = new XMLHttpRequest();
      const abort = () => request.abort();
      const cleanup = () => signal?.removeEventListener("abort", abort);
      request.open("POST", `/api${path}`);
      request.setRequestHeader("Content-Type", "application/octet-stream");
      for (const [name, value] of Object.entries(headers)) {
        request.setRequestHeader(name, value);
      }
      request.upload.onprogress = (event) => {
        onProgress?.(event.loaded, event.total || file.size);
      };
      request.onerror = () => {
        cleanup();
        reject(
          new Error(
            "上传文件失败：与 LadyBox 后台的连接中断。请恢复连接后核对目标是否已收到文件，再重新选择文件。",
          ),
        );
      };
      request.onabort = () => {
        cleanup();
        reject(new DOMException("上传已取消", "AbortError"));
      };
      request.onload = () => {
        cleanup();
        if (request.status !== 200) {
          const message = httpErrorMessage(
            path,
            request.status,
            request.responseText,
            request.getResponseHeader("Content-Type") || "",
            "POST",
          );
          reject(
            new ApiError(
              message,
              request.status,
              request.getResponseHeader("X-Cage-Recovery") || "",
            ),
          );
          return;
        }
        try {
          assertConnection(connection);
        } catch (error) {
          reject(error);
          return;
        }
        try {
          resolve(JSON.parse(request.responseText) as T);
        } catch {
          reject(
            new Error(
              "上传文件后未收到有效确认。请先核对目标是否已收到文件，避免重复上传；仍失败时导出诊断包。",
            ),
          );
        }
      };
      signal?.addEventListener("abort", abort, { once: true });
      request.send(file);
    });

  try {
    return await send();
  } catch (error) {
    if (
      !(error instanceof ApiError) ||
      error.status !== 401 ||
      !nativeAvailable() ||
      signal?.aborted
    ) {
      throw error;
    }
    await renewSession();
    return send();
  }
}

export function readClipboard(): Promise<string> {
  return nativeAvailable()
    ? native<string>("clipboardRead")
    : globalThis.navigator.clipboard.readText();
}

export function writeClipboard(text: string): Promise<unknown> {
  return nativeAvailable()
    ? native("clipboardWrite", { text })
    : globalThis.navigator.clipboard.writeText(text);
}

const LOCALHOST_HOST_RE = /^localhost(?::\d+)?(?:[/?#]|$)/i;
const LOCALHOST_OR_LOOPBACK_RE =
  /^(?:localhost(?::\d+)?(?:[/?#]|$)|127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)(?::\d+)?(?:[/?#]|$))/i;

export function normalizeURL(text: string): string {
  const value = text.trim();
  if (!value || value === "about:blank") return "about:blank";
  if (/^https?:\/\//i.test(value)) return new URL(value).href;
  if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^localhost:\d+(?:[/?#]|$)/i.test(value)) {
    throw new Error("地址仅支持 http 或 https");
  }
  if (!/\s/.test(value) && (value.includes(".") || LOCALHOST_HOST_RE.test(value))) {
    return new URL((LOCALHOST_OR_LOOPBACK_RE.test(value) ? "http://" : "https://") + value).href;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(value)}`;
}
