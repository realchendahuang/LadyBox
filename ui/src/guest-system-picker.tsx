import { useMutation, useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from "react";
import { ApiError, api, native } from "./api";
import { queryKeys } from "./api/query-client";
import { InlineSelect } from "./inline-select";
import { BTN_BASE, BTN_TEXT, INPUT_BASE, useActiveQueryClient } from "./panel-helpers";
import type { GuestSystemChoice } from "./stores";

const SYSTEM_NAMES: Record<string, string> = {
  "debian-12": "Debian 12",
  "debian-13": "Debian 13",
  "ubuntu-22.04": "Ubuntu 22.04",
  "ubuntu-24.04": "Ubuntu 24.04",
  macos: "macOS",
  "windows-11": "Windows 11",
};

const WINDOWS_EDITIONS: Record<string, string> = {
  Professional: "专业版",
  ProfessionalN: "专业版 N",
  Enterprise: "企业版",
  EnterpriseN: "企业版 N",
  Education: "教育版",
  EducationN: "教育版 N",
  Core: "家庭版",
  CoreSingleLanguage: "家庭单语言版",
};

const WINDOWS_LANGUAGES: Record<string, string> = {
  "zh-CN": "简体中文",
  "zh-TW": "繁体中文",
  "en-US": "英语（美国）",
};

export interface GuestSystemCloneResult {
  key: string;
  enough_space: boolean;
  free_gib: number;
  minimum_free_gib: number;
  download_bytes: number;
  installation_started?: boolean;
  plan: {
    path?: string;
    bytes: number;
    version?: string;
    build?: string;
    host: {
      system: string;
      version?: string;
      edition?: string;
      language?: string;
      build?: string;
    };
  };
}

export interface GuestSystemsView {
  fresh?: boolean;
  system: string;
  available: boolean;
  host_match_only?: boolean;
  activate?: boolean;
  linux_systems?: string[];
  reason?: string;
  reselect?: boolean;
  pending?: {
    id?: string;
    system: string;
    media?: string;
    sha256?: string;
    editor_terms?: boolean;
    source?: string;
    source_kind?: string;
  } | null;
}

export interface GuestSystemPickerChoice extends GuestSystemChoice {
  clone_ready?: boolean;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const cloneQueryKey = [...queryKeys.environment.guestSystems(), "clone"] as const;

export interface HostCloneSummaryProps {
  pending?: boolean;
  onChange: Dispatch<SetStateAction<GuestSystemPickerChoice | undefined>>;
}

/** Summarizes host OS image matching, local cache status, and free-space requirements. */
export function HostCloneSummary({ pending = false, onChange }: HostCloneSummaryProps) {
  const activeQueryClient = useActiveQueryClient();
  const [error, setError] = useState("");

  const cloneQuery = useQuery<GuestSystemCloneResult>(
    {
      queryKey: cloneQueryKey,
      queryFn: ({ signal }) =>
        api<GuestSystemCloneResult>(
          "/environment/guest-systems/clone",
          undefined,
          undefined,
          {},
          { signal },
        ),
    },
    activeQueryClient,
  );

  useEffect(() => {
    if (cloneQuery.data) {
      const next = cloneQuery.data;
      setError("");
      onChange((current) =>
        current?.clone
          ? { ...current, clone_key: next.key, clone_ready: next.enough_space }
          : current,
      );
    } else if (cloneQuery.error) {
      setError(getErrorMessage(cloneQuery.error));
    }
  }, [cloneQuery.data, cloneQuery.error, onChange]);

  if (error) {
    return (
      <div
        className="guest-install-fields host-clone-summary col-span-full grid gap-1.5 min-w-0 px-3.5 py-3 border border-ds-card-border rounded-md bg-ds-card"
        role="alert"
      >
        <small className="text-muted text-xs leading-[1.45] break-words">{error}</small>
        <button
          type="button"
          className={`${BTN_BASE} justify-self-start`}
          onClick={() => {
            setError("");
            void cloneQuery.refetch();
          }}
        >
          重新检测并匹配
        </button>
      </div>
    );
  }

  const result = cloneQuery.data;
  if (!result || cloneQuery.isFetching) {
    return (
      <small
        className="guest-install-fields host-clone-summary col-span-full grid gap-1.5 min-w-0 px-3.5 py-3 border border-ds-card-border rounded-md bg-ds-card text-muted text-xs leading-[1.45]"
        role="status"
      >
        正在检测本机系统版本并匹配官方镜像…
      </small>
    );
  }

  const plan = result.plan;
  const host = plan.host;
  const download =
    result.download_bytes > 0 ? `${(result.download_bytes / 1e9).toFixed(2)} GB` : "";
  const source =
    host.system === "macos" ? "Apple" : host.system === "windows-11" ? "微软" : "官方源";
  const cached = Boolean(plan.path || (result.download_bytes === 0 && plan.bytes > 0));
  const versionText =
    host.system === "windows-11"
      ? `${host.version || ""} · ${(host.edition && WINDOWS_EDITIONS[host.edition]) || host.edition || ""} · ${(host.language && WINDOWS_LANGUAGES[host.language]) || host.language || ""}`
      : host.system === "macos"
        ? plan.version || ""
        : "";
  const transferText = cached
    ? "本地镜像已缓存"
    : `${source}镜像${download ? ` · 需下载 ${download}` : ""}`;
  const spaceText = result.installation_started
    ? "沿用原虚拟磁盘"
    : `需 ${result.minimum_free_gib} GiB 空间`;

  return (
    <div
      className="guest-install-fields host-clone-summary col-span-full grid gap-1.5 min-w-0 px-3.5 py-3 border border-ds-card-border rounded-md bg-ds-card"
      aria-live="polite"
    >
      <div className="host-clone-header flex items-center flex-wrap gap-x-2 gap-y-1.5">
        <strong className="text-base font-semibold text-strong">
          将安装：{SYSTEM_NAMES[host.system] || host.system} {versionText}
        </strong>
        <span className="host-clone-badges inline-flex flex-wrap gap-1.5">
          <span className="px-2 py-0.5 border border-ds-card-border rounded-pill bg-paper text-muted text-xs">
            {transferText}
          </span>
          <span className="px-2 py-0.5 border border-ds-card-border rounded-pill bg-paper text-muted text-xs">
            {spaceText}
          </span>
        </span>
        {!pending && (
          <button
            type="button"
            className={`${BTN_TEXT} host-clone-recheck ml-auto text-xs`}
            onClick={() => {
              onChange((current) =>
                current?.clone ? { ...current, clone_key: "", clone_ready: false } : current,
              );
              void cloneQuery.refetch();
            }}
          >
            <RefreshCw size={12} />
            重新检测并匹配
          </button>
        )}
      </div>
      {host.build && (
        <small className="text-muted text-xs leading-[1.45] break-words">
          构建 {host.build} → {plan.build}
        </small>
      )}
      {!result.enough_space && (
        <small role="alert" className="host-clone-error text-danger text-xs leading-[1.45]">
          可用空间不足（当前 {result.free_gib} GiB）
        </small>
      )}
    </div>
  );
}

export interface GuestSystemPickerProps {
  system: GuestSystemPickerChoice | undefined;
  onChange: Dispatch<SetStateAction<GuestSystemPickerChoice | undefined>>;
  preserveOnUnmount?: boolean;
  deferMatch?: boolean;
}

/** Selects the guest OS distribution, host-matched installer, or local installation media. */
export function GuestSystemPicker({
  system,
  onChange,
  preserveOnUnmount = false,
  deferMatch = false,
}: GuestSystemPickerProps) {
  const activeQueryClient = useActiveQueryClient();
  const [actionError, setActionError] = useState("");
  const activated = useRef(false);

  const guestSystemsQuery = useQuery<GuestSystemsView | null>(
    {
      queryKey: queryKeys.environment.guestSystems(),
      queryFn: async ({ signal }) => {
        try {
          return await api<GuestSystemsView>(
            "/environment/guest-systems",
            undefined,
            undefined,
            {},
            { signal },
          );
        } catch (e) {
          if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
            return null;
          }
          throw e;
        }
      },
    },
    activeQueryClient,
  );

  useEffect(() => {
    if (!system?.activate || activated.current) return;
    activated.current = true;
    api("/environment/guest-systems/activate", {})
      .then(() => native("reconnect"))
      .catch((e: unknown) => setActionError(getErrorMessage(e)));
  }, [system?.activate]);

  useEffect(() => {
    if (guestSystemsQuery.data === undefined) return;
    const next = guestSystemsQuery.data;
    if (next && (next.fresh || next.pending)) {
      onChange((current) =>
        !next.pending &&
        current &&
        !current.pending &&
        (current.guest_system !== next.system || !next.host_match_only || current.clone)
          ? current
          : {
              guest_system:
                next.pending?.system || (next.host_match_only ? next.system : "debian-13"),
              media: next.pending?.media || "",
              sha256: next.pending?.sha256 || "",
              editor_terms: Boolean(next.pending?.editor_terms),
              clone: Boolean(
                (next.host_match_only && (!next.pending || next.pending.system === next.system)) ||
                  (next.pending?.source && !next.pending?.source_kind),
              ),
              clone_key: "",
              clone_ready: false,
              activate: next.activate,
              pending: Boolean(next.pending),
            },
      );
    } else {
      onChange(undefined);
    }
  }, [guestSystemsQuery.data, onChange]);

  useEffect(() => {
    return () => {
      if (!preserveOnUnmount) onChange(undefined);
    };
  }, [onChange, preserveOnUnmount]);

  const deleteMutation = useMutation<GuestSystemsView, Error, string | undefined>(
    {
      mutationFn: async (id) => {
        await api("/environment/guest-systems", { id }, "DELETE");
        return api<GuestSystemsView>("/environment/guest-systems");
      },
      onSuccess: (next) => {
        activeQueryClient.setQueryData(queryKeys.environment.guestSystems(), next);
        onChange({
          guest_system: next.host_match_only ? next.system : "debian-13",
          clone: Boolean(next.host_match_only),
          clone_key: "",
          clone_ready: false,
          media: "",
          sha256: "",
          editor_terms: false,
        });
      },
      onError: (failure) => setActionError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const view = guestSystemsQuery.data ?? null;
  const queryError = guestSystemsQuery.error ? getErrorMessage(guestSystemsQuery.error) : "";
  const error = actionError || queryError;

  if (!view || !system) {
    return error ? (
      <div className="guest-system-picker grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-2 items-center px-3 pb-2.5 text-ink text-base">
        <span role="alert" className="text-danger">
          {error}
        </span>
        <button
          type="button"
          className={BTN_BASE}
          onClick={() => {
            setActionError("");
            void guestSystemsQuery.refetch();
          }}
        >
          重新检查安装选项
        </button>
      </div>
    ) : null;
  }

  const os = system.guest_system;
  const change = (changes: Partial<GuestSystemPickerChoice>) =>
    onChange((current) => (current?.guest_system === os ? { ...current, ...changes } : current));

  async function choose() {
    try {
      const path = await native<string | undefined>("chooseGuestMedia");
      if (path) change({ media: path });
    } catch (e) {
      setActionError(getErrorMessage(e));
    }
  }

  async function reference(kind: string) {
    try {
      await native("guestInstallReference", { kind });
    } catch (e) {
      setActionError(getErrorMessage(e));
    }
  }

  return (
    <div className="guest-system-picker grid grid-cols-1 sm:grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-2 items-center px-3 pb-2.5 text-ink text-base">
      <span className="text-strong font-semibold text-base">客户机系统</span>
      <InlineSelect
        aria-label="客户机系统"
        value={system.clone ? "host" : os}
        disabled={system.pending}
        onValueChange={(value) =>
          onChange({
            guest_system: value === "host" ? view.system : value,
            clone: value === "host",
            clone_key: "",
            clone_ready: false,
            media: "",
            sha256: "",
            editor_terms: false,
          })
        }
      >
        {Boolean(view.system) && (
          <option value="host" disabled={!view.available}>
            自动匹配本机系统版本{view.available ? "" : "（暂不可用）"}
          </option>
        )}
        <option value="debian-13">Debian 13</option>
        <option value="ubuntu-22.04" disabled={!view.linux_systems?.includes("ubuntu-22.04")}>
          Ubuntu 22.04{view.linux_systems?.includes("ubuntu-22.04") ? "" : "（此构建暂不可用）"}
        </option>
        {!view.host_match_only && (
          <option value="macos" disabled={view.system !== "macos" || !view.available}>
            macOS
            {view.system === "macos"
              ? view.available
                ? ""
                : "（暂不可用）"
              : "（需要兼容的 Mac）"}
          </option>
        )}
        <option value="windows-11" disabled={view.system !== "windows-11" || !view.available}>
          Windows 11
          {view.system === "windows-11"
            ? view.available
              ? ""
              : "（暂不可用）"
            : "（需要 Windows 11 与 Hyper-V）"}
        </option>
      </InlineSelect>
      {system.clone && !system.activate && !deferMatch && (
        <HostCloneSummary pending={system.pending} onChange={onChange} />
      )}
      {!system.clone && os !== "debian-13" && !system.activate && (
        <div className="guest-install-fields col-span-full grid gap-1.5 min-w-0">
          {os === "ubuntu-22.04" ? (
            <small className="text-muted text-xs leading-[1.45] break-words">
              Ubuntu 22.04 LTS（需 ≥ 17 GiB 空间）
            </small>
          ) : os === "macos" ? (
            <>
              <small className="text-muted text-xs leading-[1.45] break-words">
                {system.media || "macOS 26.5.2（下载 19.77 GB，需 64 GiB 磁盘）"}
              </small>
              {!system.pending && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <button type="button" className={BTN_BASE} onClick={choose}>
                    选择本机 IPSW
                  </button>
                  {system.media && (
                    <button
                      type="button"
                      className={BTN_BASE}
                      onClick={() => change({ media: "" })}
                    >
                      改为下载
                    </button>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <small className="text-muted text-xs leading-[1.45] break-words">
                需 Hyper-V 与 ≥ 64 GiB 空间
              </small>
              {!system.pending && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    className={BTN_BASE}
                    onClick={() => reference("windows-media")}
                  >
                    从微软下载 ISO
                  </button>
                  <button type="button" className={BTN_BASE} onClick={choose}>
                    选择本机 ISO
                  </button>
                </div>
              )}
              {system.media && (
                <small className="text-muted text-xs leading-[1.45] break-words">
                  {system.media}
                </small>
              )}
              <label className="flex items-center flex-wrap gap-1.5 text-sm">
                ISO 的 SHA-256
                <input
                  className={`${INPUT_BASE} flex-1 min-w-[10rem]`}
                  value={system.sha256 || ""}
                  readOnly={system.pending}
                  spellCheck={false}
                  onChange={(e) => change({ sha256: e.target.value.trim() })}
                  placeholder="微软公布的 64 位十六进制摘要"
                />
              </label>
              <div className="guest-license-row flex flex-wrap items-center justify-between gap-1.5">
                <label className="flex items-center gap-1.5 text-sm">
                  <input
                    type="checkbox"
                    className="accent-accent"
                    checked={Boolean(system.editor_terms)}
                    disabled={system.pending}
                    onChange={(e) => change({ editor_terms: e.target.checked })}
                  />
                  我接受上述编辑器许可条款
                </label>
                <button
                  type="button"
                  className={BTN_TEXT}
                  onClick={() => reference("editor-license")}
                >
                  阅读 Microsoft VS Code Server 许可条款
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {system.clone && os === "windows-11" && (
        <div className="guest-install-fields col-span-full grid gap-1.5 min-w-0">
          <div className="guest-license-row flex flex-wrap items-center justify-between gap-1.5">
            <label className="flex items-center gap-1.5 text-sm">
              <input
                type="checkbox"
                className="accent-accent"
                checked={Boolean(system.editor_terms)}
                disabled={system.pending}
                onChange={(e) => change({ editor_terms: e.target.checked })}
              />
              我接受上述编辑器许可条款
            </label>
            <button type="button" className={BTN_TEXT} onClick={() => reference("editor-license")}>
              阅读 Microsoft VS Code Server 许可条款
            </button>
          </div>
        </div>
      )}
      {view.reason && !view.available && (
        <small className="guest-install-fields col-span-full text-muted text-xs leading-[1.45] break-words">
          {view.reason}
        </small>
      )}
      {view.reselect && (
        <button
          type="button"
          className={`${BTN_BASE} guest-install-fields col-span-full justify-self-start`}
          disabled={deleteMutation.isPending}
          onClick={() => deleteMutation.mutate(view.pending?.id)}
        >
          重新选择系统或镜像
        </button>
      )}
      {error && (
        <p role="alert" className="guest-install-fields col-span-full text-danger text-xs m-0">
          {error}
        </p>
      )}
    </div>
  );
}

/** Validates whether the selected guest OS installation choice is ready to proceed. */
export function validGuestChoice(value?: GuestSystemPickerChoice | null): boolean {
  if (value?.clone && !value.activate) {
    return Boolean(
      value.clone_key &&
        value.clone_ready &&
        (value.guest_system !== "windows-11" || value.editor_terms),
    );
  }
  if (
    !value ||
    value.activate ||
    value.guest_system === "debian-13" ||
    value.guest_system === "ubuntu-22.04"
  ) {
    return true;
  }
  if (value.guest_system === "macos") return true;
  return Boolean(
    value.media &&
      typeof value.sha256 === "string" &&
      /^[a-f\d]{64}$/i.test(value.sha256) &&
      value.editor_terms,
  );
}
