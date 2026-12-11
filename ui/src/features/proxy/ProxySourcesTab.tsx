import {
  Download,
  FileText,
  Globe2,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import {
  type Dispatch,
  type FormEvent,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  ToneAlert,
  ToneButton,
  ToneDropdownMenu,
  type ToneDropdownMenuItem,
  ToneEmptyState,
  ToneInput,
  ToneSegmentedControl,
} from "../../components/tone";
import { InlineSelect } from "../../inline-select";
import { isImeComposing, TEXTAREA_BASE } from "../../panel-helpers";
import { ProxyYAMLInput } from "../../proxy-yaml-input";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "../../stores";
import {
  createEmptySourceForm,
  EMPTY_FORM,
  EMPTY_MANUAL,
  IMPORT_LABEL_CLASS,
  isManualNodeValid,
  type ManualNodeFormState,
  type ProxyView,
  SOURCE_MODES,
  type SourceFormState,
  type SourceMode,
  usageLabel,
} from "./types";

export interface ProxySourcesTabProps {
  proxy: ProxyView;
  nodeCount: number;
  hostRefresh: boolean;
  form: SourceFormState | null;
  mode: SourceMode;
  manual: ManualNodeFormState;
  busy: boolean;
  readingFile: boolean;
  onHostRefreshChange: (checked: boolean) => void;
  onFormChange: Dispatch<SetStateAction<SourceFormState | null>>;
  onModeChange: (mode: SourceMode) => void;
  onManualChange: Dispatch<SetStateAction<ManualNodeFormState>>;
  onReadingFileChange: (reading: boolean) => void;
  onMutate: (action: string, input?: Record<string, unknown>) => void;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  onSubmit: () => void;
}

/** Manages proxy subscription sources, local YAML imports, and manual proxy/SSH node entry. */
export function ProxySourcesTab({
  proxy,
  nodeCount,
  hostRefresh,
  form,
  mode,
  manual,
  busy,
  readingFile,
  onHostRefreshChange,
  onFormChange,
  onModeChange,
  onManualChange,
  onReadingFileChange,
  onMutate,
  onConfirm,
  onSubmit,
}: ProxySourcesTabProps) {
  const manualSSH = manual.type === "ssh";
  const manualValid = isManualNodeValid(manual);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const formOpenKey = form ? (form.id ? `edit:${form.id}` : "new") : "";

  useEffect(() => {
    if (!formOpenKey) return;
    formRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    if (formOpenKey === "new") {
      nameInputRef.current?.focus();
    }
  }, [formOpenKey]);

  const submitDisabled =
    !form ||
    busy ||
    readingFile ||
    (!form.id &&
      (mode === "url"
        ? !form.url || !form.name
        : mode === "file"
          ? !form.content.trim() || !form.name
          : !manualValid));

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitDisabled) return;
    onSubmit();
  };

  return (
    <>
      <div className="proxy-toolbar my-2 flex flex-wrap items-center gap-1.5">
        <span className="tone-tabular mr-auto font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
          {proxy.sources.length} 个来源 · {nodeCount} 个节点
        </span>
        <ToneButton
          variant="soft"
          size="sm"
          disabled={busy}
          onClick={() => {
            onFormChange(createEmptySourceForm(proxy.active));
            onModeChange("url");
          }}
        >
          <Plus size={13} strokeWidth={1.5} aria-hidden="true" />
          添加来源
        </ToneButton>
      </div>

      {proxy.sources.length > 0 && (
        <div className="tone-card divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
          {proxy.sources.map((src) => {
            const usage = usageLabel(src.usage);
            const menuOpen = openMenuId === src.id;
            const menuItems: ToneDropdownMenuItem[] = [
              ...(src.remote
                ? [
                    {
                      id: "refresh",
                      label: "更新订阅",
                      icon: <RefreshCw size={13} strokeWidth={1.5} aria-hidden="true" />,
                      disabled: busy,
                      onSelect: () =>
                        onMutate("refresh", {
                          id: src.id,
                          host_download: hostRefresh,
                        }),
                    },
                    {
                      type: "checkbox" as const,
                      id: "host-refresh",
                      label: "手动更新走主机网络",
                      checked: hostRefresh,
                      disabled: busy,
                      onCheckedChange: onHostRefreshChange,
                    },
                    { type: "separator" as const, id: "sep-remote" },
                  ]
                : []),
              {
                id: "edit",
                label: "编辑",
                icon: <Pencil size={13} strokeWidth={1.5} aria-hidden="true" />,
                disabled: busy,
                onSelect: () => {
                  onFormChange({
                    ...EMPTY_FORM,
                    id: src.id,
                    name: src.name,
                    interval_hours: src.interval_hours ?? 24,
                    remote: src.remote,
                  });
                  onModeChange("url");
                },
              },
              { type: "separator", id: "sep-delete" },
              {
                id: "delete",
                label: "删除",
                icon: <Trash2 size={13} strokeWidth={1.5} aria-hidden="true" />,
                destructive: true,
                disabled: busy,
                onSelect: () => {
                  void (async () => {
                    if (
                      await onConfirm({
                        title: `删除来源「${src.name}」？`,
                        body: src.nodes.some((n) => n.id === proxy.selected)
                          ? "当前出口来自此来源，删除后将暂停联网。"
                          : "将移除此来源及其节点。",
                        confirm: "删除来源",
                        danger: true,
                      })
                    ) {
                      onMutate("delete", { id: src.id });
                    }
                  })();
                },
              },
            ];

            return (
              <div className="group proxy-source flex items-center gap-2.5 px-4 py-3" key={src.id}>
                <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <strong className="block text-sm font-medium text-[var(--tone-ink)]">
                    {src.name}
                  </strong>
                  <small className="tone-tabular mt-0.5 block font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
                    {src.remote ? src.host : "本地导入"} · {src.nodes.length} 节点 ·{" "}
                    {src.interval_hours && src.remote ? `每 ${src.interval_hours}h` : "手动"}
                    {" · "}
                    {new Date(src.updated_at).toLocaleString()}
                    {usage && ` · ${usage}`}
                  </small>
                  {src.error && (
                    <ToneAlert
                      tone="destructive"
                      className="proxy-source-error mt-1.5 py-1.5 text-xs"
                    >
                      {src.error}
                    </ToneAlert>
                  )}
                  {src.skipped && src.skipped.length > 0 && (
                    <details className="proxy-source-skipped mt-1 text-xs leading-[1.5]">
                      <summary className="tone-tabular cursor-[var(--control-cursor,default)] text-[var(--tone-ink-muted)] tabular-nums">
                        跳过 {src.skipped.length} 个 · 查看原因
                      </summary>
                      <ul className="mt-1 mb-0 pl-[18px]">
                        {src.skipped.map((issue) => (
                          <li key={issue.index}>
                            #{issue.index}
                            {issue.name && `「${issue.name}」`}
                            {issue.type && `（${issue.type}）`}：{issue.reason}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
                <ToneDropdownMenu
                  items={menuItems}
                  align="end"
                  side="bottom"
                  mobileSheet={false}
                  locale="zh"
                  open={menuOpen}
                  onOpenChange={(next) => setOpenMenuId(next ? src.id : null)}
                  trigger={
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      disabled={busy}
                      aria-label={`更多操作 ${src.name}`}
                      title="更多操作"
                      className={
                        menuOpen
                          ? "bg-[var(--tone-bg-hover)] text-[var(--tone-ink)] opacity-100"
                          : "text-[var(--tone-ink-muted)] opacity-60 transition-opacity duration-[var(--tone-dur-instant)] group-hover:opacity-100 focus-visible:opacity-100"
                      }
                    >
                      <MoreHorizontal size={14} strokeWidth={1.5} aria-hidden="true" />
                    </ToneButton>
                  }
                />
              </div>
            );
          })}
        </div>
      )}

      {proxy.sources.length === 0 && !form && (
        <ToneEmptyState
          className="proxy-empty rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-subtle)]/70"
          icon={<Download size={18} strokeWidth={1.5} aria-hidden="true" />}
          title="尚未添加代理来源"
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <ToneButton
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={() => {
                  onFormChange(createEmptySourceForm(proxy.active));
                  onModeChange("url");
                }}
              >
                <Globe2 size={14} strokeWidth={1.5} aria-hidden="true" />
                导入订阅链接
              </ToneButton>
              <ToneButton
                variant="soft"
                size="sm"
                disabled={busy}
                onClick={() => {
                  onFormChange(createEmptySourceForm(proxy.active));
                  onModeChange("file");
                }}
              >
                <FileText size={14} strokeWidth={1.5} aria-hidden="true" />
                导入配置文件
              </ToneButton>
              <ToneButton
                variant="soft"
                size="sm"
                disabled={busy}
                onClick={() => {
                  onFormChange(createEmptySourceForm(proxy.active));
                  onModeChange("manual");
                }}
              >
                <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
                手动添加节点
              </ToneButton>
            </div>
          }
        />
      )}

      {form && (
        <form
          ref={formRef}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.nativeEvent.isComposing || isImeComposing(event))) {
              event.preventDefault();
            }
          }}
          onSubmit={handleFormSubmit}
          className="proxy-import tone-card mt-3 rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-5 py-4 [&_.inline-select-trigger]:h-8 [&_.inline-select-trigger]:rounded-[var(--tone-radius-md)] [&_.inline-select-trigger]:border [&_.inline-select-trigger]:border-[var(--tone-border)] [&_.inline-select-trigger]:bg-[var(--tone-bg-input)] [&_.inline-select-trigger]:px-2.5 [&_.inline-select-trigger]:py-1 [&_.inline-select-trigger]:text-sm [&_.inline-select-trigger]:font-normal [&_.inline-select-trigger]:text-[var(--tone-ink)]"
        >
          <h4 className="mx-0 mt-0 mb-2 text-md">{form.id ? "编辑来源" : "添加节点来源"}</h4>
          {!form.id && (
            <div className="mb-3">
              <ToneSegmentedControl
                ariaLabel="导入方式"
                value={mode}
                options={SOURCE_MODES.map(([value, label]) => ({ value, label }))}
                onChange={(next) => {
                  onModeChange(next);
                  onFormChange((old) => (old ? { ...old, content: "", url: "" } : old));
                }}
              />
            </div>
          )}

          <label htmlFor="proxy-source-name" className={IMPORT_LABEL_CLASS}>
            来源名称
            <ToneInput
              id="proxy-source-name"
              ref={nameInputRef}
              size="sm"
              value={form.name}
              maxLength={100}
              onChange={(e) => onFormChange({ ...form, name: e.target.value })}
              placeholder="例如：日常代理"
            />
          </label>

          {mode === "url" && (!form.id || form.remote) && (
            <>
              <div className="field-row grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
                <label htmlFor="proxy-source-url" className={IMPORT_LABEL_CLASS}>
                  {form.id ? "新订阅链接（留空保留）" : "订阅链接"}
                  <ToneInput
                    id="proxy-source-url"
                    size="sm"
                    value={form.url}
                    type="url"
                    autoComplete="off"
                    onChange={(e) => onFormChange({ ...form, url: e.target.value })}
                    placeholder="https://…"
                  />
                </label>
                <div className={IMPORT_LABEL_CLASS}>
                  <span>自动更新间隔</span>
                  <InlineSelect
                    aria-label="自动更新间隔"
                    value={form.interval_hours}
                    onValueChange={(next) =>
                      onFormChange({ ...form, interval_hours: Number(next) })
                    }
                  >
                    {[
                      [0, "仅手动更新"],
                      [1, "每小时"],
                      [6, "每 6 小时"],
                      [24, "每天"],
                      [168, "每周"],
                    ].map(([v, label]) => (
                      <option value={v} key={v}>
                        {label}
                      </option>
                    ))}
                  </InlineSelect>
                </div>
              </div>
              {!form.id && (
                <label className="check-line inline-flex items-center gap-2 text-sm text-ink">
                  <input
                    type="checkbox"
                    checked={form.host_download}
                    onChange={(e) => onFormChange({ ...form, host_download: e.target.checked })}
                  />
                  通过主机网络下载
                </label>
              )}
            </>
          )}

          {mode === "file" && !form.id && (
            <ProxyYAMLInput
              content={form.content}
              disabled={busy}
              onReadingChange={onReadingFileChange}
              onContentChange={(content) =>
                onFormChange((old) => (old ? { ...old, content } : old))
              }
              onFileRead={(value, content) =>
                onFormChange((old) =>
                  old
                    ? {
                        ...old,
                        content,
                        name: old.name || value.name.replace(/\.[^.]+$/, "").slice(0, 100),
                        interval_hours: 0,
                      }
                    : old,
                )
              }
            />
          )}

          {mode === "manual" && !form.id && (
            <>
              <div className="field-row grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
                <label htmlFor="proxy-manual-name" className={IMPORT_LABEL_CLASS}>
                  节点名称
                  <ToneInput
                    id="proxy-manual-name"
                    size="sm"
                    value={manual.name}
                    onChange={(e) => onManualChange({ ...manual, name: e.target.value })}
                    placeholder="例如：日本节点"
                  />
                </label>
                <div className={IMPORT_LABEL_CLASS}>
                  <span>协议</span>
                  <InlineSelect
                    aria-label="协议"
                    value={manual.type}
                    onValueChange={(next) => {
                      const nextType = next as ManualNodeFormState["type"];
                      onManualChange({
                        ...manual,
                        type: nextType,
                        port:
                          manual.port === (manualSSH ? "22" : "1080")
                            ? nextType === "ssh"
                              ? "22"
                              : "1080"
                            : manual.port,
                      });
                    }}
                  >
                    <option value="socks5">SOCKS5</option>
                    <option value="http">HTTP CONNECT</option>
                    <option value="ssh">SSH</option>
                  </InlineSelect>
                </div>
              </div>

              <div className="field-row grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
                <label htmlFor="proxy-manual-server" className={IMPORT_LABEL_CLASS}>
                  服务器
                  <ToneInput
                    id="proxy-manual-server"
                    size="sm"
                    value={manual.server}
                    onChange={(e) => onManualChange({ ...manual, server: e.target.value })}
                    placeholder="代理服务器域名或 IP"
                  />
                </label>
                <label htmlFor="proxy-manual-port" className={IMPORT_LABEL_CLASS}>
                  端口
                  <ToneInput
                    id="proxy-manual-port"
                    size="sm"
                    type="number"
                    min="1"
                    max="65535"
                    value={manual.port}
                    onChange={(e) => onManualChange({ ...manual, port: e.target.value })}
                    className="tone-tabular tabular-nums"
                  />
                </label>
              </div>

              {manualSSH && (
                <div className={IMPORT_LABEL_CLASS}>
                  <span>认证方式</span>
                  <InlineSelect
                    aria-label="认证方式"
                    value={manual.sshAuth}
                    onValueChange={(next) => {
                      const nextAuth = next as ManualNodeFormState["sshAuth"];
                      onManualChange({
                        ...manual,
                        sshAuth: nextAuth,
                        ...(nextAuth !== manual.sshAuth
                          ? { password: "", privateKey: "", passphrase: "" }
                          : {}),
                      });
                    }}
                  >
                    <option value="password">密码</option>
                    <option value="private-key">私钥</option>
                  </InlineSelect>
                </div>
              )}

              <div className="field-row grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
                <label htmlFor="proxy-manual-username" className={IMPORT_LABEL_CLASS}>
                  {manualSSH ? "用户名（必填）" : "用户名"}
                  <ToneInput
                    id="proxy-manual-username"
                    size="sm"
                    value={manual.username}
                    autoComplete="off"
                    onChange={(e) => onManualChange({ ...manual, username: e.target.value })}
                  />
                </label>
                {(!manualSSH || manual.sshAuth === "password") && (
                  <label htmlFor="proxy-manual-password" className={IMPORT_LABEL_CLASS}>
                    {manualSSH ? "密码（必填）" : "密码"}
                    <ToneInput
                      id="proxy-manual-password"
                      size="sm"
                      type="password"
                      value={manual.password}
                      autoComplete="new-password"
                      onChange={(e) => onManualChange({ ...manual, password: e.target.value })}
                    />
                  </label>
                )}
              </div>

              {manualSSH && (
                <>
                  {manual.sshAuth === "private-key" && (
                    <>
                      <label className={IMPORT_LABEL_CLASS}>
                        私钥内容（必填）
                        <textarea
                          aria-label="私钥内容（必填）"
                          value={manual.privateKey}
                          rows={5}
                          spellCheck={false}
                          autoComplete="off"
                          autoCapitalize="none"
                          onChange={(e) =>
                            onManualChange({
                              ...manual,
                              privateKey: e.target.value,
                            })
                          }
                          placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                          className={`${TEXTAREA_BASE} w-full resize-y px-2.5 py-2 font-mono text-xs leading-[1.5]`}
                        />
                      </label>
                      <label htmlFor="proxy-manual-passphrase" className={IMPORT_LABEL_CLASS}>
                        私钥口令（可选）
                        <ToneInput
                          id="proxy-manual-passphrase"
                          size="sm"
                          type="password"
                          value={manual.passphrase}
                          autoComplete="new-password"
                          onChange={(e) =>
                            onManualChange({
                              ...manual,
                              passphrase: e.target.value,
                            })
                          }
                        />
                      </label>
                    </>
                  )}
                  <label className={IMPORT_LABEL_CLASS}>
                    服务器公钥（可选）
                    <textarea
                      aria-label="服务器公钥（可选）"
                      value={manual.hostKey}
                      rows={2}
                      spellCheck={false}
                      autoCapitalize="none"
                      onChange={(e) => onManualChange({ ...manual, hostKey: e.target.value })}
                      placeholder="ssh-ed25519 AAAA…"
                      className={`${TEXTAREA_BASE} w-full resize-y px-2.5 py-2 font-mono text-xs leading-[1.5]`}
                    />
                  </label>
                </>
              )}
            </>
          )}

          <div className="proxy-form-actions mt-2.5 flex justify-end gap-1.5">
            <ToneButton
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                onFormChange(null);
                onManualChange(EMPTY_MANUAL);
              }}
            >
              取消
            </ToneButton>
            <ToneButton
              type="submit"
              variant="primary"
              size="sm"
              loading={busy}
              disabled={submitDisabled}
            >
              {busy ? (form.id ? "保存中…" : "导入验证中…") : form.id ? "保存来源" : "导入并验证"}
            </ToneButton>
          </div>
        </form>
      )}
    </>
  );
}
