import {
  Download,
  FileText,
  Globe2,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { type Dispatch, type FormEvent, type SetStateAction, useEffect, useRef } from "react";
import { InlineSelect } from "../../inline-select";
import {
  BTN_BASE,
  BTN_ICON,
  BTN_PRIMARY,
  INPUT_BASE,
  isImeComposing,
  TEXTAREA_BASE,
} from "../../panel-helpers";
import { ProxyYAMLInput } from "../../proxy-yaml-input";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "../../stores";
import { SettingsSegmented } from "../settings/SettingsPrimitives";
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
        <span className="tone-tabular dh-tabular mr-auto font-sans text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
          {proxy.sources.length} 个来源 · {nodeCount} 个节点
        </span>
        <label className="check-line proxy-host-refresh inline-flex items-center gap-[5px] text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))]">
          <input
            type="checkbox"
            checked={hostRefresh}
            onChange={(e) => onHostRefreshChange(e.target.checked)}
          />
          手动更新走主机网络
        </label>
        <button
          type="button"
          className={BTN_BASE}
          disabled={busy}
          onClick={() => {
            onFormChange(createEmptySourceForm(proxy.active));
            onModeChange("url");
          }}
        >
          <Plus size={13} strokeWidth={1.5} />
          添加来源
        </button>
      </div>

      {proxy.sources.map((src) => {
        const usage = usageLabel(src.usage);
        return (
          <div
            className="proxy-source flex items-center gap-2.5 border-b border-[var(--tone-border-subtle,var(--dh-border-subtle))] py-2.5"
            key={src.id}
          >
            <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <strong className="block text-sm font-medium text-[var(--tone-ink,var(--dh-ink))]">
                {src.name}
              </strong>
              <small className="tone-tabular dh-tabular mt-0.5 block font-sans text-xs text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
                {src.remote ? src.host : "本地导入"} · {src.nodes.length} 节点 ·{" "}
                {src.interval_hours && src.remote ? `每 ${src.interval_hours}h` : "手动"}
                {" · "}
                {new Date(src.updated_at).toLocaleString()}
                {usage && ` · ${usage}`}
              </small>
              {src.error && (
                <span className="proxy-source-error mt-1 block text-xs text-[var(--tone-danger-ink,var(--dh-danger-ink))]">
                  {src.error}
                </span>
              )}
              {src.skipped && src.skipped.length > 0 && (
                <details className="proxy-source-skipped mt-1 text-xs leading-[1.5]">
                  <summary className="tone-tabular dh-tabular cursor-[var(--control-cursor,default)] text-[var(--tone-ink-muted,var(--dh-ink-muted))] tabular-nums">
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
            <div className="proxy-source-actions flex gap-0.5">
              {src.remote && (
                <button
                  type="button"
                  className={BTN_ICON}
                  disabled={busy}
                  aria-label={`更新 ${src.name}`}
                  onClick={() =>
                    onMutate("refresh", {
                      id: src.id,
                      host_download: hostRefresh,
                    })
                  }
                >
                  <RefreshCw size={13} strokeWidth={1.5} />
                </button>
              )}
              <button
                type="button"
                className={BTN_ICON}
                disabled={busy}
                aria-label={`编辑 ${src.name}`}
                onClick={() => {
                  onFormChange({
                    ...EMPTY_FORM,
                    id: src.id,
                    name: src.name,
                    interval_hours: src.interval_hours ?? 24,
                    remote: src.remote,
                  });
                  onModeChange("url");
                }}
              >
                <Pencil size={13} strokeWidth={1.5} />
              </button>
              <button
                type="button"
                className={`${BTN_ICON} hover:enabled:bg-[var(--tone-danger-soft,var(--dh-danger-soft))] hover:enabled:text-[var(--tone-danger,var(--dh-danger))]`}
                disabled={busy}
                aria-label={`删除 ${src.name}`}
                onClick={async () => {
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
                }}
              >
                <Trash2 size={13} strokeWidth={1.5} />
              </button>
            </div>
          </div>
        );
      })}

      {proxy.sources.length === 0 && !form && (
        <div className="proxy-empty flex flex-col items-center justify-center gap-3 rounded-[var(--tone-radius-xl,12px)] border border-dashed border-[var(--tone-border,var(--dh-border))] bg-[var(--tone-bg-subtle,var(--dh-bg-subtle))] px-5 py-7 text-center">
          <Download size={20} strokeWidth={1.5} className="text-muted" aria-hidden="true" />
          <strong className="block text-sm font-medium text-strong">尚未添加代理来源</strong>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              className={BTN_PRIMARY}
              disabled={busy}
              onClick={() => {
                onFormChange(createEmptySourceForm(proxy.active));
                onModeChange("url");
              }}
            >
              <Globe2 size={14} strokeWidth={1.5} aria-hidden="true" />
              导入订阅链接
            </button>
            <button
              type="button"
              className={BTN_BASE}
              disabled={busy}
              onClick={() => {
                onFormChange(createEmptySourceForm(proxy.active));
                onModeChange("file");
              }}
            >
              <FileText size={14} strokeWidth={1.5} aria-hidden="true" />
              导入配置文件
            </button>
            <button
              type="button"
              className={BTN_BASE}
              disabled={busy}
              onClick={() => {
                onFormChange(createEmptySourceForm(proxy.active));
                onModeChange("manual");
              }}
            >
              <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
              手动添加节点
            </button>
          </div>
        </div>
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
          className="proxy-import tone-card dh-card mt-3 rounded-[var(--tone-radius-xl,12px)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-5 py-4 [&_.inline-select-trigger]:h-8 [&_.inline-select-trigger]:rounded-[var(--tone-radius-md,8px)] [&_.inline-select-trigger]:border [&_.inline-select-trigger]:border-[var(--tone-glass-nested-border)] [&_.inline-select-trigger]:bg-[var(--tone-glass-nested-bg)] [&_.inline-select-trigger]:px-2.5 [&_.inline-select-trigger]:py-1 [&_.inline-select-trigger]:text-sm [&_.inline-select-trigger]:font-normal [&_.inline-select-trigger]:text-[var(--tone-ink,var(--dh-ink))]"
        >
          <h4 className="mx-0 mt-0 mb-2 text-md">{form.id ? "编辑来源" : "添加节点来源"}</h4>
          {!form.id && (
            <div className="mb-3">
              <SettingsSegmented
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

          <label className={IMPORT_LABEL_CLASS}>
            来源名称
            <input
              ref={nameInputRef}
              value={form.name}
              maxLength={100}
              onChange={(e) => onFormChange({ ...form, name: e.target.value })}
              placeholder="例如：日常代理"
              className={`${INPUT_BASE} h-[30px] w-full px-2 py-1 text-sm font-normal`}
            />
          </label>

          {mode === "url" && (!form.id || form.remote) && (
            <>
              <div className="field-row grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
                <label className={IMPORT_LABEL_CLASS}>
                  {form.id ? "新订阅链接（留空保留）" : "订阅链接"}
                  <input
                    value={form.url}
                    type="url"
                    autoComplete="off"
                    onChange={(e) => onFormChange({ ...form, url: e.target.value })}
                    placeholder="https://…"
                    className={`${INPUT_BASE} h-[30px] w-full px-2 py-1 text-sm font-normal`}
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
                <label className={IMPORT_LABEL_CLASS}>
                  节点名称
                  <input
                    value={manual.name}
                    onChange={(e) => onManualChange({ ...manual, name: e.target.value })}
                    placeholder="例如：日本节点"
                    className={`${INPUT_BASE} h-[30px] w-full px-2 py-1 text-sm font-normal`}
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
                <label className={IMPORT_LABEL_CLASS}>
                  服务器
                  <input
                    value={manual.server}
                    onChange={(e) => onManualChange({ ...manual, server: e.target.value })}
                    placeholder="代理服务器域名或 IP"
                    className={`${INPUT_BASE} h-[30px] w-full px-2 py-1 text-sm font-normal`}
                  />
                </label>
                <label className={IMPORT_LABEL_CLASS}>
                  端口
                  <input
                    type="number"
                    min="1"
                    max="65535"
                    value={manual.port}
                    onChange={(e) => onManualChange({ ...manual, port: e.target.value })}
                    className={`${INPUT_BASE} tone-tabular h-[30px] w-full px-2 py-1 text-sm font-normal tabular-nums`}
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
                <label className={IMPORT_LABEL_CLASS}>
                  {manualSSH ? "用户名（必填）" : "用户名"}
                  <input
                    value={manual.username}
                    autoComplete="off"
                    onChange={(e) => onManualChange({ ...manual, username: e.target.value })}
                    className={`${INPUT_BASE} h-[30px] w-full px-2 py-1 text-sm font-normal`}
                  />
                </label>
                {(!manualSSH || manual.sshAuth === "password") && (
                  <label className={IMPORT_LABEL_CLASS}>
                    {manualSSH ? "密码（必填）" : "密码"}
                    <input
                      type="password"
                      value={manual.password}
                      autoComplete="new-password"
                      onChange={(e) => onManualChange({ ...manual, password: e.target.value })}
                      className={`${INPUT_BASE} h-[30px] w-full px-2 py-1 text-sm font-normal`}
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
                          className={`${TEXTAREA_BASE} w-full resize-y px-2.5 py-2 font-mono text-[11.5px] leading-[1.5]`}
                        />
                      </label>
                      <label className={IMPORT_LABEL_CLASS}>
                        私钥口令（可选）
                        <input
                          type="password"
                          value={manual.passphrase}
                          autoComplete="new-password"
                          onChange={(e) =>
                            onManualChange({
                              ...manual,
                              passphrase: e.target.value,
                            })
                          }
                          className={`${INPUT_BASE} h-[30px] w-full px-2 py-1 text-sm font-normal`}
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
                      className={`${TEXTAREA_BASE} w-full resize-y px-2.5 py-2 font-mono text-[11.5px] leading-[1.5]`}
                    />
                  </label>
                </>
              )}
            </>
          )}

          <div className="proxy-form-actions mt-2.5 flex justify-end gap-1.5">
            <button
              type="button"
              className={BTN_BASE}
              disabled={busy}
              onClick={() => {
                onFormChange(null);
                onManualChange(EMPTY_MANUAL);
              }}
            >
              取消
            </button>
            <button type="submit" className={BTN_PRIMARY} disabled={submitDisabled}>
              {busy && (
                <LoaderCircle
                  size={13}
                  strokeWidth={1.5}
                  className="spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              )}
              {busy ? (form.id ? "保存中…" : "导入验证中…") : form.id ? "保存来源" : "导入并验证"}
            </button>
          </div>
        </form>
      )}
    </>
  );
}
