import { type ApiRequestOptions, api } from "../api";

export type SecureLoginPhase = "idle" | "installing" | "starting" | "ready" | "error";
export type SecureLoginEngine = "firefox" | "firefox-esr" | "";
export type SecureLoginSource = "manual" | "oauth" | "google_fallback";

export interface SecureLoginStatusResponse {
  active: boolean;
  phase: SecureLoginPhase;
  engine: SecureLoginEngine;
  account_id: string;
  url?: string;
  source?: SecureLoginSource;
  oauth_completed?: boolean;
  message?: string;
}

export interface SecureLoginOpenRequest {
  url?: string;
  account_id?: string;
  source?: SecureLoginSource;
}

export interface SecureLoginCloseRequest {
  stop_display?: boolean;
}

export interface SecureLoginResizeRequest {
  width: number;
  height: number;
  scale?: number;
}

export interface SecureLoginResizeResponse {
  ok: boolean;
  width: number;
  height: number;
}

export function getSecureLoginStatus(
  options?: ApiRequestOptions,
): Promise<SecureLoginStatusResponse> {
  return api<SecureLoginStatusResponse>("/browser/secure-login", undefined, "GET", {}, options);
}

export function openSecureLogin(
  body: SecureLoginOpenRequest = {},
  options?: ApiRequestOptions,
): Promise<SecureLoginStatusResponse> {
  return api<SecureLoginStatusResponse>("/browser/secure-login/open", body, "POST", {}, options);
}

export function closeSecureLogin(
  body: SecureLoginCloseRequest = { stop_display: true },
  options?: ApiRequestOptions,
): Promise<SecureLoginStatusResponse> {
  return api<SecureLoginStatusResponse>("/browser/secure-login/close", body, "POST", {}, options);
}

export function resizeSecureLogin(
  body: SecureLoginResizeRequest,
  options?: ApiRequestOptions,
): Promise<SecureLoginResizeResponse> {
  return api<SecureLoginResizeResponse>("/browser/secure-login/resize", body, "POST", {}, options);
}
