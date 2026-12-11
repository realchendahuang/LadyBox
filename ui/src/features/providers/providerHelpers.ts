export type ProviderCategoryKey = "all" | "local" | "cn" | "global" | "custom";

export const PROVIDER_CATEGORY_TABS: ReadonlyArray<{
  value: ProviderCategoryKey;
  label: string;
}> = [
  { value: "all", label: "全部" },
  { value: "local", label: "本机网关" },
  { value: "cn", label: "国内模型" },
  { value: "global", label: "国际与中转" },
  { value: "custom", label: "自定义" },
];

export interface ParsedBaseUrl {
  valid: boolean;
  isLoopback: boolean;
  hostLabel: string;
  hostname: string;
  port: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]);

/** Parses a provider Base URL to detect host loopback targets and produce a clean compact summary. */
export function parseProviderBaseUrl(raw: string | undefined | null): ParsedBaseUrl {
  const value = (raw ?? "").trim();
  if (!value) {
    return { valid: false, isLoopback: false, hostLabel: "", hostname: "", port: "" };
  }
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    const isLoopback = LOOPBACK_HOSTS.has(hostname) || hostname.startsWith("127.");
    const path = url.pathname.replace(/\/+$/, "");
    const hostLabel = `${url.host}${path}`;
    return {
      valid: url.protocol === "http:" || url.protocol === "https:",
      isLoopback,
      hostLabel,
      hostname,
      port: url.port,
    };
  } catch {
    const stripped = value.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    const lower = stripped.toLowerCase();
    const isLoopback =
      lower.startsWith("127.") ||
      lower.startsWith("localhost") ||
      lower.startsWith("[::1]") ||
      lower.startsWith("::1");
    return {
      valid: false,
      isLoopback,
      hostLabel: stripped,
      hostname: "",
      port: "",
    };
  }
}

/** Human-readable outbound network routing badge for a provider card. */
export function formatNetworkModeLabel(
  networkMode: string | undefined,
  baseUrl?: string,
  targetKind?: string,
): { label: string; isLocal: boolean } {
  const parsed = parseProviderBaseUrl(baseUrl);
  if (parsed.isLoopback || targetKind === "host_loopback" || networkMode === "host_loopback") {
    return { label: "本机桥接", isLocal: true };
  }
  switch (networkMode) {
    case "direct":
      return { label: "直连该接口", isLocal: false };
    case "proxy":
      return { label: "经代理", isLocal: false };
    default:
      return { label: "自动出站", isLocal: false };
  }
}

/** Formats an effective probe route (`host_loopback` / `proxy` / `direct`) for feedback banners. */
export function formatEffectiveRouteLabel(route: string | undefined): string {
  switch (route) {
    case "host_loopback":
      return "本机桥接";
    case "proxy":
      return "经代理";
    case "direct":
      return "直连";
    default:
      return "";
  }
}

/** Formats latency ms into a compact badge string. */
export function formatLatencyMs(ms: number | undefined | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms >= 10_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms)} ms`;
}

/** Formats category tag label. */
export function formatCategoryLabel(category: string | undefined): string {
  switch (category) {
    case "local":
      return "本机网关";
    case "cn":
      return "国内模型";
    case "global":
      return "国际与中转";
    case "custom":
      return "自定义";
    default:
      return "其他";
  }
}

/** Formats auth mode label for compact display. */
export function formatAuthModeLabel(authMode: string | undefined): string {
  if (authMode === "api_key") return "Anthropic API Key";
  return "Bearer Auth Token";
}

/** Warns gently if the user pastes a trailing `/v1` or `/v1/messages` path for an Anthropic endpoint. */
export function getAnthropicBaseUrlHint(raw: string | undefined | null): string {
  const value = (raw ?? "").trim().replace(/\/+$/, "");
  if (!value) return "";
  try {
    const pathname = new URL(value).pathname.replace(/\/+$/, "").toLowerCase();
    if (pathname.endsWith("/v1/messages") || pathname.endsWith("/messages")) {
      return "填根地址即可，无需包含 /v1/messages，Claude Code 会自动补全请求路径。";
    }
    if (pathname === "/v1" || pathname.endsWith("/v1")) {
      return "提示：多数 Anthropic 兼容接口只需填写到根路径，无需末尾 /v1（如上游明确要求则可保留）。";
    }
  } catch {
    return "";
  }
  return "";
}

/** Counts how many tier-specific model overrides (Opus/Sonnet/Haiku/SmallFast) are configured. */
export function countModelOverrides(models?: {
  opus_model?: string;
  sonnet_model?: string;
  haiku_model?: string;
  small_fast_model?: string;
}): number {
  if (!models) return 0;
  let count = 0;
  if (models.opus_model?.trim()) count += 1;
  if (models.sonnet_model?.trim()) count += 1;
  if (models.haiku_model?.trim()) count += 1;
  if (models.small_fast_model?.trim()) count += 1;
  return count;
}

/** Reports whether a provider Base URL targets Anthropic's official API domain. */
export function isAnthropicOfficialUrl(raw: string | undefined | null): boolean {
  const parsed = parseProviderBaseUrl(raw);
  const host = parsed.hostname.toLowerCase();
  return host === "api.anthropic.com" || host.endsWith(".anthropic.com");
}

/**
 * Collects deduplicated candidate model IDs for quick model hot-switching on a provider:
 * current active model -> discovered `/v1/models` cache -> tier overrides -> preset suggestions.
 */
export function collectProviderModelCandidates(
  provider:
    | {
        preset_id?: string;
        default_model?: string;
        opus_model?: string;
        sonnet_model?: string;
        haiku_model?: string;
        small_fast_model?: string;
        cached_models?: readonly string[];
      }
    | null
    | undefined,
  presets: readonly {
    id: string;
    suggested_models?: readonly string[];
    default_models?: {
      default_model?: string;
      opus_model?: string;
      sonnet_model?: string;
      haiku_model?: string;
      small_fast_model?: string;
    };
  }[] = [],
  activeModel?: string,
): string[] {
  if (!provider) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw?: string) => {
    const clean = (raw ?? "").trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  push(activeModel);
  push(provider.default_model);
  for (const m of provider.cached_models ?? []) push(m);
  push(provider.opus_model);
  push(provider.sonnet_model);
  push(provider.haiku_model);
  push(provider.small_fast_model);
  if (provider.preset_id) {
    const preset = presets.find((item) => item.id === provider.preset_id);
    if (preset) {
      for (const m of preset.suggested_models ?? []) push(m);
      push(preset.default_models?.default_model);
      push(preset.default_models?.opus_model);
      push(preset.default_models?.sonnet_model);
      push(preset.default_models?.haiku_model);
      push(preset.default_models?.small_fast_model);
    }
  }
  return out;
}
