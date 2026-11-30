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
import { BTN_BASE, BTN_ICON, BTN_PRIMARY, INPUT_BASE, TEXTAREA_BASE } from "../../panel-helpers";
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
      <div className="proxy-toolbar flex items-center gap-1.5 my-2 flex-wrap">
        <span className="mr-auto text-muted text-xs tabular-nums">
          {proxy.sources.length} 个来源 · {nodeCount} 个节点
        </span>
        <label className="check-line proxy-host-refresh inline-flex items-center gap-[5px] text-xs text-muted">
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
          <Plus size={13} />
          添加来源
        </button>
      </div>

      {proxy.sources.map((src) => {
        const usage = usageLabel(src.usage);
        return (
          <div
            className="proxy-source flex items-center gap-2.5 py-2.5 border-b border-ds-hairline"
            key={src.id}
          >
            <div className="flex-1 min-w-0 [overflow-wrap:anywhere]">
              <strong className="block text-base text-strong">{src.name}</strong>
              <small className="block text-muted text-xs tabular-nums mt-0.5">
                {src.remote ? src.host : "本地导入"} · {src.nodes.length} 节点 ·{" "}
                {src.interval_hours && src.remote ? `每 ${src.interval_hours}h 更新` : "手动更新"}
                {" · "}更新于 {new Date(src.updated_at).toLocaleString()}
                {usage && ` · ${usage}`}
              </small>
              {src.error && (
                <span className="proxy-source-error text-xs text-danger block mt-1">
                  {src.error}
                </span>
              )}
              {src.skipped && src.skipped.length > 0 && (
                <details className="proxy-source-skipped mt-1 text-xs leading-[1.5]">
                  <summary className="cursor-[var(--control-cursor,default)] text-muted tabular-nums">
                    已导入 {src.nodes.length} 个节点，跳过 {src.skipped.length} 个 · 查看原因
                  </summary>
                  <ul className="mt-1 mb-0 pl-[18px]">
                    {src.skipped.map((issue) => (
                      <li key={issue.index}>
                        第 {issue.index} 个节点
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
                  <RefreshCw size={13} />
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
                <Pencil size={13} />
              </button>
              <button
                type="button"
                className={BTN_ICON}
                disabled={busy}
                aria-label={`删除 ${src.name}`}
                onClick={async () => {
                  if (
                    await onConfirm({
                      title: `删除来源「${src.name}」？`,
                      body: src.nodes.some((n) => n.id === proxy.selected)
                        ? "当前节点来自此来源。删除后 LadyBox 会保持离线，直到你选择其他节点。"
                        : "将移除此来源及其节点，本地项目文件不受影响。",
                      confirm: "删除来源",
                      danger: true,
                    })
                  ) {
                    onMutate("delete", { id: src.id });
                  }
                }}
              >
                <Trash2 size={13} />
              </button>
            </div>
          </div>
        );
      })}

      {proxy.sources.length === 0 && !form && (
        <div className="proxy-empty flex flex-col items-center justify-center py-7 px-5 gap-3 border border-dashed border-ds-card-border rounded-lg bg-[var(--claude-bg-elevated)]/60 text-center">
          <Download size={20} className="text-muted" aria-hidden="true" />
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
              <Globe2 size={14} aria-hidden="true" />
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
              <FileText size={14} aria-hidden="true" />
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
              <Plus size={14} aria-hidden="true" />
              手动添加节点
            </button>
          </div>
        </div>
      )}

      {form && (
        <form
          ref={formRef}
          onSubmit={handleFormSubmit}
          className="proxy-import mt-3 px-5 py-4 border border-ds-card-border rounded-lg bg-[var(--claude-bg-elevated)] shadow-xs [&_.inline-select-trigger]:h-8 [&_.inline-select-trigger]:border [&_.inline-select-trigger]:border-ds-card-border [&_.inline-select-trigger]:rounded-md [&_.inline-select-trigger]:bg-input [&_.inline-select-trigger]:text-ink [&_.inline-select-trigger]:px-2.5 [&_.inline-select-trigger]:py-1 [&_.inline-select-trigger]:text-sm [&_.inline-select-trigger]:font-normal"
        >
          <h4 className="mt-0 mx-0 mb-2 text-md">{form.id ? "编辑来源" : "添加节点来源"}</h4>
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
              className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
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
                    className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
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
                    className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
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
                    className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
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
                    className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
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
                    className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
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
                      className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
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
                          className={`${INPUT_BASE} w-full h-[30px] px-2 py-1 text-sm font-normal`}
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

          <div className="proxy-form-actions flex justify-end gap-1.5 mt-2.5">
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
