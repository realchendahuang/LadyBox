import { focusManager } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import { ConnectionChangedError } from "../stores/client-context";
import { ApiError } from "./errors";
import {
  createAppQueryClient,
  installQueryFocusBridge,
  isAppWindowVisible,
  queryKeys,
  shouldRetryQuery,
} from "./query-client";

describe("query-client", () => {
  afterEach(() => {
    delete (window as { cageWindowVisible?: boolean }).cageWindowVisible;
    window.dispatchEvent(new Event("cage-window-visibility"));
  });

  it("builds hierarchical query keys", () => {
    expect(queryKeys.status()).toEqual(["ladybox", "status"]);
    expect(queryKeys.cliSessions.list("/workspace/app")).toEqual([
      "ladybox",
      "cli-sessions",
      "list",
      "/workspace/app",
    ]);
    expect(queryKeys.client.context()).toEqual(["ladybox", "client", "context"]);
  });

  it("skips retries for ConnectionChangedError and non-transient 4xx ApiErrors", () => {
    expect(shouldRetryQuery(0, new ConnectionChangedError())).toBe(false);
    expect(shouldRetryQuery(0, new ApiError("unauthorized", 401))).toBe(false);
    expect(shouldRetryQuery(0, new ApiError("not found", 404))).toBe(false);
    expect(shouldRetryQuery(0, new ApiError("rate limited", 429))).toBe(true);
    expect(shouldRetryQuery(0, new ApiError("server error", 502))).toBe(true);
    expect(shouldRetryQuery(2, new ApiError("server error", 502))).toBe(false);
  });

  it("creates a QueryClient with expected defaults", () => {
    const qc = createAppQueryClient();
    const defaults = qc.getDefaultOptions();
    expect(defaults.queries?.staleTime).toBe(2_000);
    expect(defaults.queries?.refetchOnWindowFocus).toBe(false);
    expect(defaults.mutations?.retry).toBe(false);
  });

  it("bridges native cage-window-visibility events into TanStack focusManager", () => {
    installQueryFocusBridge();
    expect(isAppWindowVisible()).toBe(true);
    expect(focusManager.isFocused()).toBe(true);

    (window as { cageWindowVisible?: boolean }).cageWindowVisible = false;
    window.dispatchEvent(new Event("cage-window-visibility"));
    expect(isAppWindowVisible()).toBe(false);
    expect(focusManager.isFocused()).toBe(false);

    (window as { cageWindowVisible?: boolean }).cageWindowVisible = true;
    window.dispatchEvent(new Event("cage-window-visibility"));
    expect(isAppWindowVisible()).toBe(true);
    expect(focusManager.isFocused()).toBe(true);
  });
});
