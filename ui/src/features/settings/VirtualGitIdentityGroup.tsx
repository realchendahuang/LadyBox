import { useMutation, useQuery } from "@tanstack/react-query";
import { Check, LoaderCircle, Trash2, UserCheck } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { apiClient, unwrapApi } from "../../api";
import { queryKeys } from "../../api/query-client";
import {
  BTN_BASE,
  BTN_PRIMARY,
  ERROR_BANNER,
  INPUT_BASE,
  isImeComposing,
  useActiveQueryClient,
} from "../../panel-helpers";
import { SettingsGroup, SettingsRow } from "./SettingsPrimitives";

export interface VirtualGitIdentityGroupProps {
  ready: boolean;
  disabled?: boolean;
  onNotify?: (message: string) => void;
}

const GIT_OVERRIDE_QUERY_KEY = ["projects", "git-override"] as const;

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Displays and updates the guest-only virtual Git author identity persisted in the active profile. */
export function VirtualGitIdentityGroup({
  ready,
  disabled = false,
  onNotify,
}: VirtualGitIdentityGroupProps) {
  const queryClient = useActiveQueryClient();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [initialized, setInitialized] = useState(false);
  const [savedNotice, setSavedNotice] = useState("");
  const [error, setError] = useState("");

  const statusQuery = useQuery(
    {
      queryKey: GIT_OVERRIDE_QUERY_KEY,
      retry: false,
      queryFn: ({ signal }) =>
        unwrapApi(
          apiClient.GET("/api/projects/git-override", { signal }),
          "/projects/git-override",
          "GET",
        ),
    },
    queryClient,
  );

  useEffect(() => {
    const data = statusQuery.data;
    if (!data || initialized) return;
    if (data.configured) {
      setName(data.name || "");
      setEmail(data.email || "");
    }
    setInitialized(true);
  }, [statusQuery.data, initialized]);

  const saveMutation = useMutation(
    {
      mutationFn: (payload: { name: string; email: string }) =>
        unwrapApi(
          apiClient.POST("/api/projects/git-override", { body: payload }),
          "/projects/git-override",
          "POST",
        ),
      onSuccess: (res) => {
        setError("");
        setSavedNotice(`已生效：${res.name} <${res.email}>`);
        void queryClient.invalidateQueries({ queryKey: GIT_OVERRIDE_QUERY_KEY });
        void queryClient.invalidateQueries({ queryKey: queryKeys.safety.armor() });
        onNotify?.("已更新隔离环境虚拟 Git 身份");
      },
      onError: (err) => {
        setSavedNotice("");
        setError(getErrorMessage(err));
      },
    },
    queryClient,
  );

  const clearMutation = useMutation(
    {
      mutationFn: () =>
        unwrapApi(
          apiClient.DELETE("/api/projects/git-override"),
          "/projects/git-override",
          "DELETE",
        ),
      onSuccess: () => {
        setError("");
        setName("");
        setEmail("");
        setSavedNotice("已清除虚拟 Git 身份");
        void queryClient.invalidateQueries({ queryKey: GIT_OVERRIDE_QUERY_KEY });
        void queryClient.invalidateQueries({ queryKey: queryKeys.safety.armor() });
        onNotify?.("已清除隔离环境虚拟 Git 身份");
      },
      onError: (err) => {
        setSavedNotice("");
        setError(getErrorMessage(err));
      },
    },
    queryClient,
  );

  const mutating = saveMutation.isPending || clearMutation.isPending;
  const trimmedName = name.trim();
  const trimmedEmail = email.trim();
  const canSubmit =
    ready && !disabled && !mutating && Boolean(trimmedName) && trimmedEmail.includes("@");
  const canClear = ready && !disabled && !mutating;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    setError("");
    setSavedNotice("");
    saveMutation.mutate({ name: trimmedName, email: trimmedEmail });
  };

  const configured = Boolean(statusQuery.data?.configured);

  return (
    <form
      onSubmit={handleSubmit}
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.nativeEvent.isComposing || isImeComposing(event))) {
          event.preventDefault();
        }
      }}
    >
      <SettingsGroup
        title="隐私与身份隔离"
        ariaLabel="隔离环境虚拟 Git 身份"
        searchId="network.gitIdentity"
      >
        <SettingsRow
          label="隔离环境虚拟 Git 身份"
          meta={
            configured
              ? `当前生效：${statusQuery.data?.name} <${statusQuery.data?.email}>（仅写入隔离环境，不修改宿主机仓库）`
              : "为隔离环境内的 Git 提交设置独立虚拟姓名与邮箱，防止宿主机真实身份泄露"
          }
          responsiveStack
        >
          <span className="inline-flex items-center gap-1.5 text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
            <UserCheck size={13} strokeWidth={1.5} aria-hidden="true" />
            {configured ? "已配置" : "未配置"}
          </span>
        </SettingsRow>

        <div className="space-y-3 bg-[var(--tone-glass-nested-bg)] px-4 py-3.5">
          <div className="grid grid-cols-1 gap-3 @[600px]:grid-cols-2">
            <label className="grid gap-1 text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]">
              <span>虚拟姓名</span>
              <input
                type="text"
                aria-label="虚拟 Git 姓名"
                value={name}
                placeholder="例如 Developer"
                maxLength={80}
                disabled={disabled || mutating}
                onChange={(event) => {
                  setName(event.target.value);
                  setSavedNotice("");
                  setError("");
                }}
                className={`${INPUT_BASE} h-8 px-3 text-xs`}
              />
            </label>
            <label className="grid gap-1 text-xs font-medium text-[var(--tone-ink-secondary,var(--dh-ink-secondary))]">
              <span>虚拟邮箱</span>
              <input
                type="email"
                aria-label="虚拟 Git 邮箱"
                value={email}
                placeholder="例如 developer@users.noreply.github.com"
                maxLength={128}
                spellCheck={false}
                disabled={disabled || mutating}
                onChange={(event) => {
                  setEmail(event.target.value);
                  setSavedNotice("");
                  setError("");
                }}
                className={`${INPUT_BASE} h-8 px-3 font-mono text-xs`}
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
              {!ready
                ? "请先启动隔离环境后再写入或清除虚拟 Git 身份"
                : savedNotice || "写入后立即对隔离环境内新建的 Git 提交生效"}
            </span>
            <div className="flex items-center gap-2">
              {configured && (
                <button
                  type="button"
                  className={`${BTN_BASE} h-7 min-h-control-sm px-3 text-xs`}
                  disabled={!canClear}
                  onClick={() => {
                    setError("");
                    setSavedNotice("");
                    clearMutation.mutate();
                  }}
                >
                  {clearMutation.isPending ? (
                    <LoaderCircle size={12} strokeWidth={1.5} className="spin" aria-hidden="true" />
                  ) : (
                    <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                  )}
                  {clearMutation.isPending ? "清除中…" : "清除虚拟身份"}
                </button>
              )}
              <button
                type="submit"
                className={`${BTN_PRIMARY} h-7 min-h-control-sm px-3 text-xs`}
                disabled={!canSubmit}
              >
                {saveMutation.isPending ? (
                  <LoaderCircle size={12} strokeWidth={1.5} className="spin" aria-hidden="true" />
                ) : (
                  <Check size={12} strokeWidth={1.5} aria-hidden="true" />
                )}
                {saveMutation.isPending ? "写入中…" : "写入隔离环境"}
              </button>
            </div>
          </div>

          {error && (
            <p role="alert" className={`${ERROR_BANNER} m-0`}>
              {error}
            </p>
          )}
        </div>
      </SettingsGroup>
    </form>
  );
}
