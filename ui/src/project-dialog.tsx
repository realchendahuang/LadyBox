import { useMutation } from "@tanstack/react-query";
import {
  FolderMinus,
  FolderOpen,
  LoaderCircle,
  PencilLine,
  Plus,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import type { FormEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "./api";
import type { components } from "./api/schema";
import { Modal } from "./modal";
import { AnimatedDisclosure, AnimatedView } from "./motion";
import { BTN_BASE, BTN_ICON, BTN_PRIMARY, BTN_QUIET, ERROR_BANNER, INPUT_MD } from "./panel-ui";
import { isMac, isWindows } from "./platform";
import { ProjectRecovery } from "./project-recovery";
import { SafetyMessage } from "./safety-message";
import { useOverlayStore } from "./stores";
import { type ProjectGroup, projectGroups, projectName } from "./workspace-state";

type GitScanResponse = components["schemas"]["GitScanResponse"];

export interface ProjectDialogStatus {
  workspace?: string;
  ready?: boolean;
  job?: {
    running?: boolean;
    message?: string;
  };
  projects?: string[];
  project_groups?: ProjectGroup[];
  project_errors?: Array<{ path: string }>;
  [key: string]: unknown;
}

export interface ProjectDialogProps {
  status: ProjectDialogStatus;
  current?: unknown;
  initialPath?: string;
  activate?: boolean;
  onClose: () => void;
  onOpened: (workspace: string) => Promise<void> | void;
  onRemoved?: (removedPath: string, nextWorkspace?: string) => Promise<void> | void;
  onSettings?: (section?: string) => void;
}

function errorMessage(error: unknown, fallback = "操作失败"): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || fallback);
}

export function ProjectDialog({
  status,
  initialPath = "",
  activate = true,
  onClose,
  onOpened,
  onRemoved,
  onSettings,
}: ProjectDialogProps) {
  const groups = projectGroups(status);
  const projects = groups.map((group) => group.workspace);
  const initialGroup = groups.find((group) => group.folders.includes(initialPath));

  const [adding, setAdding] = useState(
    Boolean(initialPath && !initialGroup) || projects.length === 0,
  );
  const [path, setPath] = useState(
    initialGroup?.workspace ||
      initialPath ||
      (status.workspace
        ? groups.find((group) => group.folders.includes(status.workspace || ""))?.workspace
        : undefined) ||
      projects[0] ||
      "",
  );
  const [editing, setEditing] = useState("");
  const [name, setName] = useState("");
  const [folders, setFolders] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [recovery, setRecovery] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [removeTarget, setRemoveTarget] = useState("");
  const [removed, setRemoved] = useState<string[]>([]);
  const notify = useOverlayStore((s) => s.notify);
  const [browsing, setBrowsing] = useState(false);
  const [gitScans, setGitScans] = useState<Record<string, GitScanResponse>>({});
  const [scanningGit, setScanningGit] = useState(false);
  const [virtualGitName, setVirtualGitName] = useState("Developer");
  const [virtualGitEmail, setVirtualGitEmail] = useState("developer@users.noreply.github.com");
  const [gitOverrideDone, setGitOverrideDone] = useState("");
  const nameInputRef = useRef<HTMLInputElement>(null);

  const runGitScan = async (folderPath: string) => {
    const trimmed = folderPath.trim();
    if (!trimmed) return;
    setScanningGit(true);
    try {
      const res = await unwrapApi(
        apiClient.POST("/api/projects/git-scan", { body: { path: trimmed } }),
        "/projects/git-scan",
        "POST",
      );
      setGitScans((prev) => ({ ...prev, [trimmed]: res }));
    } catch {
      // Non-blocking scan: validation errors surface on submit
    } finally {
      setScanningGit(false);
    }
  };

  const applyGitOverride = async () => {
    try {
      const res = await unwrapApi(
        apiClient.POST("/api/projects/git-override", {
          body: { name: virtualGitName.trim(), email: virtualGitEmail.trim() },
        }),
        "/projects/git-override",
        "POST",
      );
      setGitOverrideDone(
        `已在盒内写入虚拟 Git 身份：${res.name} <${res.email}>（不修改宿主机仓库）`,
      );
      notify("已写入盒内虚拟 Git 身份");
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  useEffect(() => {
    if (adding) {
      nameInputRef.current?.focus();
    }
  }, [adding]);

  const removeMutation = useMutation({
    mutationFn: (workspace: string) =>
      unwrapApi(
        apiClient.POST("/api/projects/remove", { body: { workspace } }),
        "/projects/remove",
        "POST",
      ),
  });

  const saveMutation = useMutation({
    mutationFn: (payload: { workspace: string; name: string; folders: string[] }) =>
      unwrapApi(apiClient.POST("/api/projects/save", { body: payload }), "/projects/save", "POST"),
  });

  const openMutation = useMutation({
    mutationFn: (payload: { workspace: string; add: boolean; activate: boolean }) =>
      unwrapApi(apiClient.POST("/api/projects/open", { body: payload }), "/projects/open", "POST"),
  });

  const projectList = projects.filter((project) => !removed.includes(project));

  const displayName = (value: string) => projectName(value, groups);
  const selectedGroup = groups.find((group) => group.workspace === path);
  const draftFolders = [...new Set([...folders, ...(path.trim() ? [path.trim()] : [])])];

  const appendFolder = (value: string) => {
    const folder = value.trim();
    if (!folder) return;
    setFolders((previous) => [...new Set([...previous, folder])]);
    setName((previous) => previous || projectName(folder));
    setPath("");
    setError("");
    void runGitScan(folder);
  };

  const edit = () => {
    if (!selectedGroup) return;
    setEditing(selectedGroup.workspace);
    setName(selectedGroup.name);
    setFolders(selectedGroup.folders);
    setPath("");
    setAdding(true);
    setError("");
  };

  const busy = submitting || Boolean(status.job?.running);

  const remove = async () => {
    if (busy || !removeTarget) return;
    setSubmitting(true);
    setError("");
    try {
      const result = await removeMutation.mutateAsync(removeTarget);
      if (result.pending_revoke) {
        notify("已在客机卸载该项目；重启环境后将彻底释放 Hypervisor 共享授权（当前网络不受影响）");
      }
      setRemoved((previous) => [...previous, removeTarget]);
      setPath(result.workspace || "");
      if (!result.workspace) setAdding(true);
      setRemoveTarget("");
      await onRemoved?.(removeTarget, result.workspace);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  };

  const choose = async () => {
    setBrowsing(true);
    try {
      const selected = await native<string>("chooseFolder");
      if (selected) {
        appendFolder(selected);
      }
    } catch {
      setError("未能选择文件夹，请直接填写路径。");
    } finally {
      setBrowsing(false);
    }
  };

  const add = () => {
    setAdding(true);
    setEditing("");
    setName("");
    setFolders([]);
    setPath("");
    setError("");
    if (nativeAvailable()) void choose();
  };

  const performOpen = async () => {
    let workspace = path.trim();
    if (adding) {
      const saved = await saveMutation.mutateAsync({
        workspace: editing,
        name: name.trim() || projectName(draftFolders[0]),
        folders: draftFolders,
      });
      workspace = saved.workspace;
      setEditing(saved.workspace);
    }
    const result = await openMutation.mutateAsync({ workspace, add: false, activate });
    await onOpened(result.workspace);
  };

  const open = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (busy || removeTarget || !status.ready || !(adding ? draftFolders.length : path.trim())) {
      return;
    }
    setSubmitting(true);
    setError("");
    setRecovery("");
    try {
      await performOpen();
    } catch (caught) {
      setError(errorMessage(caught));
      if (caught && typeof caught === "object" && "recovery" in caught) {
        setRecovery(String((caught as { recovery?: unknown }).recovery || ""));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title={adding ? (editing ? "编辑项目" : "创建项目") : activate ? "打开项目" : "选择工作项目"}
      onClose={busy ? undefined : onClose}
      footer={
        <>
          {busy && (
            <span className="save-note text-xs text-muted flex-1 max-w-[58%]">
              {submitting
                ? removeTarget
                  ? "正在移除项目…"
                  : "正在连接项目…"
                : status.job?.message}
            </span>
          )}
          <button type="button" className={BTN_BASE} disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            className={BTN_PRIMARY}
            form="open-project"
            type="submit"
            disabled={
              !(adding ? draftFolders.length : path.trim()) ||
              busy ||
              Boolean(removeTarget) ||
              !status.ready
            }
          >
            {busy ? (
              <LoaderCircle className="spin" size={15} aria-hidden="true" />
            ) : (
              <FolderOpen size={15} aria-hidden="true" />
            )}
            {adding ? (editing ? "保存项目" : "创建项目") : activate ? "打开项目" : "使用此项目"}
          </button>
        </>
      }
    >
      <form
        id="open-project"
        className="modal-body project-form flex flex-col gap-2.5"
        onSubmit={open}
      >
        <AnimatedView
          viewKey={adding ? "add" : "list"}
          direction={adding ? 1 : -1}
          variant="slide"
          className="project-dialog-stage flex flex-col gap-2.5"
        >
          {!adding ? (
            <>
              <fieldset
                className="project-picker-list flex flex-col gap-1 p-0 m-0 border-0 min-w-0 max-h-[260px] overflow-y-auto [&>legend]:text-xs [&>legend]:text-muted [&>legend]:mb-1.5"
                disabled={busy || Boolean(removeTarget)}
              >
                <legend>项目</legend>
                {projectList.map((project) => (
                  <div
                    className={`project-picker-row flex items-center border rounded-md pr-1.5 hover:bg-chrome ${
                      path === project
                        ? "selected border-[color-mix(in_srgb,var(--focus,var(--accent))_45%,var(--paper))] bg-[color-mix(in_srgb,var(--focus,var(--accent))_8%,var(--paper))]"
                        : "border-transparent"
                    }`}
                    key={project}
                  >
                    <label className="project-picker-item flex items-center gap-2 px-2.5 py-2 flex-1 min-w-0 cursor-pointer">
                      <input
                        className="flex-none accent-accent"
                        type="radio"
                        name="project"
                        value={project}
                        checked={path === project}
                        onChange={() => {
                          setPath(project);
                          setError("");
                        }}
                      />
                      <FolderOpen
                        size={18}
                        className={`flex-none ${path === project ? "text-accent" : "text-muted"}`}
                        aria-hidden="true"
                      />
                      <span className="flex flex-col min-w-0 gap-0.5">
                        <strong className="text-sm font-medium [overflow-wrap:anywhere]">
                          {displayName(project)}
                        </strong>
                        <small className="text-muted text-xs [overflow-wrap:anywhere] leading-[1.4]">
                          {groups
                            .find((group) => group.workspace === project)
                            ?.folders.join(" · ") || project}
                        </small>
                        {status.project_errors?.some((item) =>
                          (
                            groups.find((group) => group.workspace === project)?.folders || [
                              project,
                            ]
                          ).includes(item.path),
                        ) && (
                          <small className="text-muted text-xs [overflow-wrap:anywhere] leading-[1.4]">
                            需要重新连接，选择后重试
                          </small>
                        )}
                      </span>
                    </label>
                    {path === project && !removeTarget && (
                      <div className="project-picker-actions flex flex-none gap-0.5 text-muted">
                        {selectedGroup && (
                          <button
                            type="button"
                            className={BTN_ICON}
                            aria-label="编辑名称与文件夹…"
                            disabled={busy || !status.ready}
                            onClick={edit}
                          >
                            <PencilLine size={16} aria-hidden="true" />
                          </button>
                        )}
                        {activate && (
                          <button
                            type="button"
                            className={`${BTN_ICON} project-picker-remove hover:not-disabled:text-danger hover:not-disabled:bg-[color-mix(in_srgb,var(--danger)_8%,var(--paper))]`}
                            aria-label="从 Lady Box 移除此项目"
                            disabled={busy}
                            onClick={() => {
                              setRemoveTarget(path);
                              setError("");
                              setRecovery("");
                            }}
                          >
                            <FolderMinus size={16} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </fieldset>
              <AnimatedDisclosure open={Boolean(removeTarget)}>
                <section
                  className="project-picker-list flex flex-col gap-2 p-2.5 border border-line rounded-md bg-surface text-xs text-ink"
                  aria-label="确认移除项目"
                >
                  <p className="m-0 leading-relaxed">
                    移除“{displayName(removeTarget)}”将解除文件夹共享，原文件与会话历史保留。
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className={BTN_BASE}
                      disabled={busy}
                      onClick={() => {
                        setRemoveTarget("");
                        setError("");
                      }}
                    >
                      取消移除
                    </button>
                    <button type="button" className={BTN_BASE} disabled={busy} onClick={remove}>
                      确认移除项目
                    </button>
                  </div>
                </section>
              </AnimatedDisclosure>
              <button
                type="button"
                className={`${BTN_QUIET} project-picker-add self-start`}
                onClick={add}
                disabled={busy || Boolean(removeTarget) || !status.ready}
              >
                <Plus size={16} aria-hidden="true" />
                添加本机项目…
              </button>
            </>
          ) : (
            <>
              {projects.length > 0 && (
                <button
                  type="button"
                  className={`${BTN_QUIET} project-picker-add self-start`}
                  disabled={busy}
                  onClick={() => {
                    setAdding(false);
                    setEditing("");
                    setFolders([]);
                    setPath(
                      (status.workspace
                        ? groups.find((group) => group.folders.includes(status.workspace || ""))
                            ?.workspace
                        : undefined) ||
                        projects[0] ||
                        "",
                    );
                    setError("");
                  }}
                >
                  返回已有项目
                </button>
              )}
              <label className="text-sm font-medium text-strong" htmlFor="project-name">
                项目名称
              </label>
              <input
                ref={nameInputRef}
                id="project-name"
                className={INPUT_MD}
                value={name}
                maxLength={100}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：课程系统"
                disabled={busy}
              />
              <div className="text-sm font-medium text-strong">源文件夹</div>
              {folders.length > 0 && (
                <ul
                  className="project-folder-list m-0 p-0 list-none grid gap-1.5"
                  aria-label="已绑定文件夹"
                >
                  {folders.map((folder, index) => (
                    <li
                      key={folder}
                      className="flex items-center gap-2 px-2.5 py-2 border border-ds-card-border rounded-md bg-surface"
                    >
                      <FolderOpen size={16} className="flex-none text-muted" aria-hidden="true" />
                      <span className="flex-1 min-w-0 grid gap-0.5">
                        <strong className="text-sm font-medium">{projectName(folder)}</strong>
                        <small className="text-muted text-xs [overflow-wrap:anywhere]">
                          {folder}
                        </small>
                      </span>
                      {index === 0 && (
                        <small className="project-folder-default flex-none text-muted text-xs">
                          默认
                        </small>
                      )}
                      <button
                        type="button"
                        className={BTN_BASE}
                        disabled={busy || folder === editing}
                        aria-label={`移除文件夹 ${projectName(folder)}`}
                        title={
                          folder === editing
                            ? "默认文件夹用于关联会话历史，需保留"
                            : "解除文件夹绑定"
                        }
                        onClick={() =>
                          setFolders((previous) => previous.filter((value) => value !== folder))
                        }
                      >
                        移除
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <label className="text-sm font-medium text-strong" htmlFor="project-path">
                添加文件夹
              </label>
              <div className="folder-input flex gap-1.5">
                <input
                  id="project-path"
                  className={`${INPUT_MD} flex-1 min-w-0`}
                  value={path}
                  onChange={(event) => {
                    setPath(event.target.value);
                    setError("");
                  }}
                  placeholder={
                    isWindows
                      ? "C:/Users/你的名字/Projects/my-project"
                      : isMac
                        ? "/Users/你的名字/Projects/my-project"
                        : "/home/你的名字/Projects/my-project"
                  }
                  disabled={busy}
                  spellCheck={false}
                  autoComplete="off"
                />
                {path.trim() && (
                  <button
                    type="button"
                    className={`${BTN_BASE} flex-none`}
                    disabled={busy}
                    onClick={() => appendFolder(path)}
                  >
                    添加
                  </button>
                )}
                {nativeAvailable() && (
                  <button
                    type="button"
                    className={`${BTN_BASE} flex-none`}
                    onClick={choose}
                    disabled={busy || browsing}
                  >
                    {browsing ? "正在读取…" : "选择文件夹…"}
                  </button>
                )}
              </div>

              {/* Pre-Authorization Git Guard Identity & Secret Scan */}
              {draftFolders.length > 0 &&
                (() => {
                  const scanned = draftFolders
                    .map((f) => gitScans[f])
                    .filter((s): s is GitScanResponse => Boolean(s));
                  const allLeaks = scanned.flatMap((s) =>
                    (s.leaks || []).map((l) => ({ folder: s.path, ...l })),
                  );
                  const hasGit = scanned.some((s) => s.has_git_dir);
                  return (
                    <div className="rounded-[10px] border border-ds-card-border bg-paper p-2.5 flex flex-col gap-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-medium text-strong">
                          {allLeaks.length > 0 ? (
                            <ShieldAlert size={14} className="text-warning" />
                          ) : (
                            <ShieldCheck size={14} className="text-success" />
                          )}
                          Git 身份与密钥防穿透体检
                        </span>
                        <button
                          type="button"
                          className={BTN_QUIET}
                          disabled={scanningGit}
                          onClick={() => {
                            for (const f of draftFolders) void runGitScan(f);
                          }}
                        >
                          {scanningGit ? "扫描中…" : "重新扫描"}
                        </button>
                      </div>
                      {allLeaks.length === 0 ? (
                        <p className="m-0 text-muted leading-normal">
                          {scanned.length === 0
                            ? "点击「重新扫描」可检查宿主机 .git/config 邮箱与 .env 密钥泄露风险。"
                            : hasGit
                              ? "未发现宿主机邮箱或 .env 敏感密钥泄露；挂载后客机将自动对 .git/hooks 与 .git/config 启用只读保护。"
                              : "未发现敏感凭据泄露风险。"}
                        </p>
                      ) : (
                        <>
                          <ul className="m-0 pl-4 text-warning flex flex-col gap-1">
                            {allLeaks.slice(0, 6).map((leak) => (
                              <li key={`${leak.folder}-${leak.key}-${leak.kind}`}>
                                <span className="font-mono">{leak.key}</span>：{leak.detail}
                              </li>
                            ))}
                          </ul>
                          <div className="pt-1.5 border-t border-ds-hairline flex flex-col gap-1.5">
                            <span className="text-muted">
                              一键在盒内覆写虚拟 Git 提交身份（绝不修改宿主机仓库文件）：
                            </span>
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <input
                                type="text"
                                aria-label="盒内虚拟 Git 姓名"
                                className={`${INPUT_MD} h-7 text-xs flex-1 min-w-[110px]`}
                                value={virtualGitName}
                                onChange={(e) => setVirtualGitName(e.target.value)}
                                placeholder="虚拟姓名"
                              />
                              <input
                                type="email"
                                aria-label="盒内虚拟 Git 邮箱"
                                className={`${INPUT_MD} h-7 text-xs flex-1 min-w-[160px]`}
                                value={virtualGitEmail}
                                onChange={(e) => setVirtualGitEmail(e.target.value)}
                                placeholder="developer@users.noreply.github.com"
                              />
                              <button
                                type="button"
                                className={`${BTN_BASE} h-7 px-2.5 text-xs`}
                                disabled={!status.ready}
                                onClick={() => void applyGitOverride()}
                              >
                                写入盒内虚拟身份
                              </button>
                            </div>
                            {gitOverrideDone && (
                              <p className="m-0 text-success text-[11px]">{gitOverrideDone}</p>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  );
                })()}
            </>
          )}
        </AnimatedView>

        {!status.ready && (
          <p className="field-help text-muted text-xs m-0">环境就绪后可添加或打开项目</p>
        )}
        {error && (
          <div className={ERROR_BANNER} role="alert">
            <SafetyMessage message={error} />
            {recovery && (
              <ProjectRecovery
                recovery={recovery}
                disabled={busy}
                onRetry={() => void open()}
                onSettings={onSettings ? () => onSettings() : undefined}
              />
            )}
          </div>
        )}
      </form>
    </Modal>
  );
}
