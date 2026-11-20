import { connectionErrorMessage, httpErrorMessage } from "../api/errors";

export interface MobileRequestError extends Error {
  status?: number;
}

export interface MobileRequestOptions {
  body?: unknown;
  signal?: AbortSignal;
  keepalive?: boolean;
}

export type MobileRequester = <T = unknown>(
  path: string,
  options?: MobileRequestOptions,
) => Promise<T>;

function getDesktopConnection(): string | null {
  if (
    typeof globalThis.location === "undefined" ||
    globalThis.location.pathname !== "/mobile.html"
  ) {
    return null;
  }
  try {
    return globalThis.sessionStorage?.getItem("cage-cli-local-connection") ?? null;
  } catch {
    return null;
  }
}

async function requestAPI<T = unknown>(
  path: string,
  { body, signal, keepalive }: MobileRequestOptions = {},
): Promise<T> {
  const desktopConnection = getDesktopConnection();
  let response: Response;
  try {
    response = await globalThis.fetch(path, {
      keepalive,
      method: body === undefined ? "GET" : "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        ...(desktopConnection ? { "X-Cage-Connection": desktopConnection } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(connectionErrorMessage(path), { cause: error });
  }

  if (!response.ok) {
    let message: string | undefined;
    if (response.status === 401) {
      message = "连接授权已失效，请从 Lady Box 重新打开此页面。";
    } else if ((response.headers.get("Content-Type") || "").startsWith("text/plain")) {
      message = (await response.text()).trim().slice(0, 1200);
    }
    const error: MobileRequestError = new Error(message || httpErrorMessage(path, response.status));
    error.status = response.status;
    throw error;
  }

  if (response.status === 204) return null as T;

  try {
    return (await response.json()) as T;
  } catch (error) {
    throw new Error(
      "读取会话或画面结果失败：Lady Box 返回的数据格式无效。请重新读取；持续出现时从电脑上的 Lady Box 导出诊断包。",
      { cause: error },
    );
  }
}

export const request: MobileRequester = (path, options) =>
  requestAPI(`/api/mobile/cli${path}`, options);

export const browserRequest: MobileRequester = (path, options) =>
  requestAPI(`/api/mobile/browser${path}`, options);

export const desktopRequest: MobileRequester = (path, options) =>
  requestAPI(`/api/mobile/desktop${path}`, options);

export const sessionPath = (id: string): string => `/sessions/${encodeURIComponent(id)}`;

export const accessDenied = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "status" in error &&
  (error as { status?: unknown }).status === 401;
