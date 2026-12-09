import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Folder,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  LoaderCircle,
  PencilLine,
  Plus,
  Power,
  Shield,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import type { FormEvent, KeyboardEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient, native, nativeAvailable, unwrapApi } from "./api";
import { queryKeys } from "./api/query-client";
import type { components } from "./api/schema";
import { Modal } from "./modal";
import { AnimatedDisclosure, AnimatedView } from "./motion";
import {
  BTN_BASE,
  BTN_DANGER,
  BTN_ICON,
  BTN_PRIMARY,
  BTN_QUIET,
  BTN_SM_BASE,
  ERROR_BANNER,
  INPUT_MD,
  isImeComposing,
} from "./panel-helpers";
import { ProjectRecovery } from "./project-recovery";
import { SafetyMessage } from "./safety-message";
import { useOverlayStore } from "./stores";
import { type ProjectGroup, projectGroups, projectName } from "./workspace-state";

type GitScanResponse = components["schemas"]["GitScanResponse"];

export interface ProjectDialogStatus {
  workspace?: string;
  ready?: boolean;
  vm_running?: boolean;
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
  setupProxy?: boolean;
  initialPath?: string;
  initialAction?: "create" | "edit" | "remove";
  activate?: boolean;
  onClose: () => void;
  onOpened: (workspace: string) => Promise<void> | void;
  onRemoved?: (removedPath: string, nextWorkspace?: string) => Promise<void> | void;
  onConfigureProxy?: () => void;
  onStartEnvironment?: () => void | Promise<void>;
  onSettings?: (section?: string) => void;
}

function errorMessage(error: unknown, fallback = "操作失败"): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || fallback);
}

export function ProjectDialog({
  status,
  setupProxy: _setupProxy = false,
  initialPath = "",
  initialAction,
  activate = true,
  onClose,
  onOpened,
  onRemoved,
  onConfigureProxy: _onConfigureProxy,
  onStartEnvironment,
  onSettings,
}: ProjectDialogProps) {
  const queryClient = useQueryClient();
  const groups = projectGroups(status);
  const projects = groups.map((group) => group.workspace);
  const initialGroup = groups.find((group) => group.folders.includes(initialPath));

  const initialEditGroup = initialAction === "edit" ? initialGroup : undefined;
  const initialRemoveWorkspace =
    initialAction === "remove" && initialGroup ? initialGroup.workspace : "";
  const initialDroppedPath = initialPath && !initialGroup ? initialPath.trim() : "";

  const [adding, setAdding] = useState(
    initialAction === "create" ||
      Boolean(initialEditGroup) ||
      Boolean(initialDroppedPath) ||
      projects.length === 0,
  );
  const [path, setPath] = useState(
    initialEditGroup || initialAction === "create" || initialDroppedPath
      ? ""
      : initialGroup?.workspace ||
          (status.workspace
            ? groups.find((group) => group.folders.includes(status.workspace || ""))?.workspace
            : undefined) ||
          projects[0] ||
          "",
  );
  const [editing, setEditing] = useState(initialEditGroup?.workspace || "");
  const [name, setName] = useState(
    initialEditGroup?.name || (initialDroppedPath ? projectName(initialDroppedPath) : ""),
  );
  const [folders, setFolders] = useState<string[]>(
    initialEditGroup?.folders || (initialDroppedPath ? [initialDroppedPath] : []),
  );
  const [manualPathOpen, setManualPathOpen] = useState(false);
  const [error, setError] = useState("");
  const [recovery, setRecovery] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [removeTarget, setRemoveTarget] = useState(initialRemoveWorkspace);
  const [removed, setRemoved] = useState<string[]>([]);
  const notify = useOverlayStore((s) => s.notify);
  const [browsing, setBrowsing] = useState(false);
  const [gitScans, setGitScans] = useState<Record<string, GitScanResponse>>({});
  const [scanningCount, setScanningCount] = useState(0);
  const scanningGit = scanningCount > 0;
  const [applyingGitOverride, setApplyingGitOverride] = useState(false);
  const applyingGitOverrideRef = useRef(false);
  const [virtualGitName, setVirtualGitName] = useState("Developer");
  const [virtualGitEmail, setVirtualGitEmail] = useState("developer@users.noreply.github.com");
  const [gitOverrideDone, setGitOverrideDone] = useState("");
  const nameInputRef = useRef<HTMLInputElement>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (typeof apiClient?.GET !== "function") return;
    let active = true;
    void unwrapApi(apiClient.GET("/api/projects/git-override"), "/projects/git-override", "GET")
      .then((res) => {
        if (!active || !res?.configured) return;
        if (res.name) setVirtualGitName(res.name);
        if (res.email) setVirtualGitEmail(res.email);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const runGitScan = useCallback(async (folderPath: string) => {
    const trimmed = folderPath.trim();
    if (!trimmed) return;
    setScanningCount((count) => count + 1);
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
      setScanningCount((count) => Math.max(0, count - 1));
    }
  }, []);

  const initialEditFoldersKey = initialEditGroup ? initialEditGroup.folders.join("\0") : "";
  useEffect(() => {
    if (initialEditFoldersKey) {
      for (const folder of initialEditFoldersKey.split("\0")) {
        if (folder) void runGitScan(folder);
      }
    } else if (initialDroppedPath) {
      void runGitScan(initialDroppedPath);
    }
  }, [initialEditFoldersKey, initialDroppedPath, runGitScan]);

  const applyGitOverride = async () => {
    if (applyingGitOverrideRef.current) return;
    const trimmedName = virtualGitName.trim();
    const trimmedEmail = virtualGitEmail.trim();
    if (!trimmedName || !trimmedEmail) return;
    applyingGitOverrideRef.current = true;
    setApplyingGitOverride(true);
    setError("");
    try {
      const res = await unwrapApi(
        apiClient.POST("/api/projects/git-override", {
          body: { name: trimmedName, email: trimmedEmail },
        }),
        "/projects/git-override",
        "POST",
      );
      setGitOverrideDone(`已写入隔离环境虚拟 Git 身份：${res.name} <${res.email}>`);
      void queryClient.invalidateQueries({ queryKey: queryKeys.safety.armor() });
      notify("已写入隔离环境虚拟 Git 身份（可在「设置 → 网络与代理」随时修改或清除）");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      applyingGitOverrideRef.current = false;
      setApplyingGitOverride(false);
    }
  };

  useEffect(() => {
    if (adding) {
      nameInputRef.current?.focus();
    }
  }, [adding]);

  useEffect(() => {
    if (manualPathOpen) {
      pathInputRef.current?.focus();
    }
  }, [manualPathOpen]);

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
    setManualPathOpen(false);
    setAdding(true);
    setError("");
    setRecovery("");
    setGitOverrideDone("");
    for (const folder of selectedGroup.folders) {
      if (!gitScans[folder]) void runGitScan(folder);
    }
  };

  const busy = submitting || Boolean(status.job?.running);

  const remove = async () => {
    if (busy || !removeTarget) return;
    setSubmitting(true);
    setError("");
    try {
      const result = await removeMutation.mutateAsync(removeTarget);
      const removedFolders = groups.find((group) => group.workspace === removeTarget)?.folders || [
        removeTarget,
      ];
      const hasNewlyPendingRevoke = Array.isArray(result.pending_revoke)
        ? result.pending_revoke.some((dir) => removedFolders.includes(dir))
        : Boolean(result.pending_restart_revoke);
      if (hasNewlyPendingRevoke) {
        notify("已在隔离环境卸载该项目；重启环境后将彻底释放目录共享权限（当前网络不受影响）");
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
      setManualPathOpen(true);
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
    setManualPathOpen(false);
    setError("");
    setRecovery("");
    setGitOverrideDone("");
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

  const modalTitle = removeTarget
    ? "移除项目"
    : adding
      ? editing
        ? "编辑项目"
        : "创建项目"
      : activate
        ? "打开项目"
        : "选择工作项目";

  const isNative = nativeAvailable();
  const canReturnToExisting = adding && projectList.length > 0 && initialAction !== "edit";
  const showManualPathInput = !isNative || manualPathOpen;
  const guardImeEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && isImeComposing(event)) {
      event.preventDefault();
    }
  };
  const ghostActionClasses =
    "dh-press inline-flex items-center justify-center gap-1.5 h-9 px-3.5 rounded-[var(--tone-radius-lg)] border-0 bg-transparent text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-muted)] leading-[1.25] whitespace-nowrap transition-colors duration-[var(--tone-dur-micro)] cursor-[var(--control-cursor,pointer)] hover:enabled:text-[var(--tone-ink)] hover:enabled:bg-[var(--tone-bg-hover)] disabled:opacity-45 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";
  const primaryActionClasses =
    "primary dh-press inline-flex items-center justify-center gap-1.5 h-9 px-4 rounded-[var(--tone-radius-lg)] border border-transparent bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)] text-[length:var(--tone-text-caption)] font-medium leading-[1.25] whitespace-nowrap shadow-[var(--tone-shadow-xs)] transition-[background-color,opacity,transform] duration-[var(--tone-dur-micro)] cursor-[var(--control-cursor,pointer)] hover:enabled:bg-[var(--tone-primary-hover)] disabled:opacity-35 disabled:cursor-default focus-visible:outline-none focus-visible:shadow-[var(--tone-shadow-focus)]";

  return (
    <Modal
      wide
      seamless
      title={modalTitle}
      onClose={busy ? undefined : onClose}
      footer={
        <>
          {busy ? (
            <span className="save-note max-w-[58%] flex-1 text-xs text-muted">
              {submitting
                ? removeTarget
                  ? "正在移除项目…"
                  : "正在连接项目…"
                : status.job?.message}
            </span>
          ) : (
            !removeTarget &&
            canReturnToExisting && (
              <button
                type="button"
                className={`${ghostActionClasses} mr-auto -ml-2 px-2 text-[13px]`}
                disabled={busy}
                onClick={() => {
                  setAdding(false);
                  setEditing("");
                  setFolders([]);
                  setManualPathOpen(false);
                  setPath(
                    (status.workspace
                      ? groups.find(
                          (group) =>
                            !removed.includes(group.workspace) &&
                            group.folders.includes(status.workspace || ""),
                        )?.workspace
                      : undefined) ||
                      projectList[0] ||
                      "",
                  );
                  setError("");
                  setRecovery("");
                  setGitOverrideDone("");
                }}
              >
                <ArrowLeft size={14} strokeWidth={1.5} aria-hidden="true" />
                返回已有项目
              </button>
            )
          )}
          {removeTarget ? (
            <>
              <button
                type="button"
                className={ghostActionClasses}
                disabled={busy}
                onClick={() => {
                  if (initialAction === "remove") {
                    onClose();
                    return;
                  }
                  setRemoveTarget("");
                  setError("");
                }}
              >
                取消移除
              </button>
              <button
                type="button"
                className={`${BTN_DANGER} h-9 rounded-[var(--tone-radius-lg)]`}
                disabled={busy}
                onClick={remove}
              >
                {submitting && (
                  <LoaderCircle className="spin" size={14} strokeWidth={1.5} aria-hidden="true" />
                )}
                确认移除项目
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className={ghostActionClasses}
                disabled={busy}
                onClick={onClose}
              >
                取消
              </button>
              <button
                className={primaryActionClasses}
                form="open-project"
                type="submit"
                disabled={!(adding ? draftFolders.length : path.trim()) || busy || !status.ready}
              >
                {busy && (
                  <LoaderCircle className="spin" size={15} strokeWidth={1.5} aria-hidden="true" />
                )}
                {adding
                  ? editing
                    ? "保存项目"
                    : "创建项目"
                  : activate
                    ? "打开项目"
                    : "使用此项目"}
              </button>
            </>
          )}
        </>
      }
    >
      <form
        id="open-project"
        className="modal-body project-form flex flex-col gap-3.5"
        onSubmit={open}
      >
        {!status.ready && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5 text-xs"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2 leading-[1.55] text-[var(--tone-ink)]">
              {busy ? (
                <LoaderCircle
                  size={14}
                  strokeWidth={1.5}
                  className="spin shrink-0 text-[var(--tone-accent)]"
                  aria-hidden="true"
                />
              ) : (
                <Power
                  size={14}
                  strokeWidth={1.5}
                  className="shrink-0 text-[var(--tone-accent)]"
                  aria-hidden="true"
                />
              )}
              <span>{busy ? "环境启动中" : !status.vm_running ? "环境未启动" : "环境未就绪"}</span>
            </div>
            {!busy && !status.vm_running && onStartEnvironment && (
              <button
                type="button"
                className={`${BTN_PRIMARY} h-7 min-h-control-sm shrink-0 rounded-[var(--tone-radius-md)] px-3 text-xs`}
                onClick={() => void onStartEnvironment()}
              >
                <Power size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>立即启动环境</span>
              </button>
            )}
          </div>
        )}
        <AnimatedView
          viewKey={adding ? "add" : initialAction === "remove" && removeTarget ? "remove" : "list"}
          direction={adding ? 1 : -1}
          variant="slide"
          className="project-dialog-stage flex flex-col gap-3.5"
        >
          {!adding ? (
            initialAction === "remove" && removeTarget ? (
              <>
                <div className="flex items-center gap-2.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-card)] px-3 py-2.5">
                  <FolderOpen
                    size={18}
                    strokeWidth={1.5}
                    className="flex-none text-[var(--tone-accent)]"
                    aria-hidden="true"
                  />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <strong className="text-sm font-medium [overflow-wrap:anywhere] text-[var(--tone-ink)]">
                      {displayName(removeTarget)}
                    </strong>
                    <small className="text-xs leading-[1.4] [overflow-wrap:anywhere] text-[var(--tone-ink-muted)]">
                      {groups
                        .find((group) => group.workspace === removeTarget)
                        ?.folders.join(" · ") || removeTarget}
                    </small>
                  </span>
                </div>
                <section
                  className="project-picker-list flex flex-col gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] p-3 text-xs text-[var(--tone-ink)]"
                  aria-label="确认移除项目"
                >
                  <p className="m-0 leading-relaxed">
                    确认移除「
                    <strong className="font-medium text-[var(--tone-ink)]">
                      {displayName(removeTarget)}
                    </strong>
                    」？
                  </p>
                </section>
              </>
            ) : (
              <>
                <fieldset
                  className="project-picker-list m-0 flex max-h-[260px] min-w-0 flex-col gap-1 overflow-y-auto border-0 p-0 [&>legend]:mb-1.5 [&>legend]:text-xs [&>legend]:text-[var(--tone-ink-muted)]"
                  disabled={busy || Boolean(removeTarget)}
                >
                  <legend>项目</legend>
                  {projectList.map((project) => (
                    <div
                      className={`project-picker-row flex items-center rounded-[var(--tone-radius-md)] border pr-1.5 transition-colors duration-[var(--tone-dur-instant)] hover:bg-[var(--tone-bg-hover)] ${
                        path === project
                          ? "selected border-[var(--tone-accent-border)] bg-[var(--tone-accent-soft)]"
                          : "border-transparent"
                      }`}
                      key={project}
                    >
                      <label className="project-picker-item flex min-w-0 flex-1 cursor-[var(--control-cursor,default)] items-center gap-2 px-2.5 py-2">
                        <input
                          className="flex-none accent-[var(--tone-accent)]"
                          type="radio"
                          name="project"
                          value={project}
                          checked={path === project}
                          onChange={() => {
                            setPath(project);
                            setError("");
                            setRecovery("");
                          }}
                        />
                        <FolderOpen
                          size={18}
                          strokeWidth={1.5}
                          className={`flex-none ${path === project ? "text-[var(--tone-accent)]" : "text-[var(--tone-ink-muted)]"}`}
                          aria-hidden="true"
                        />
                        <span className="flex min-w-0 flex-col gap-0.5">
                          <strong className="text-sm font-medium [overflow-wrap:anywhere] text-[var(--tone-ink)]">
                            {displayName(project)}
                          </strong>
                          <small className="text-xs leading-[1.4] [overflow-wrap:anywhere] text-[var(--tone-ink-muted)]">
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
                            <small className="text-xs leading-[1.4] [overflow-wrap:anywhere] text-[var(--tone-warning-ink)]">
                              需要重新连接，选择后重试
                            </small>
                          )}
                        </span>
                      </label>
                      {path === project && !removeTarget && (
                        <div className="project-picker-actions flex flex-none gap-0.5 text-[var(--tone-ink-muted)]">
                          {selectedGroup && (
                            <button
                              type="button"
                              className={BTN_ICON}
                              aria-label="编辑名称与文件夹…"
                              title="编辑名称与文件夹"
                              disabled={busy || !status.ready}
                              onClick={edit}
                            >
                              <PencilLine size={16} strokeWidth={1.5} aria-hidden="true" />
                            </button>
                          )}
                          {activate && (
                            <button
                              type="button"
                              className={`${BTN_ICON} project-picker-remove hover:not-disabled:bg-[var(--tone-danger-soft)] hover:not-disabled:text-[var(--tone-danger-ink)]`}
                              aria-label="从 LadyBox 移除此项目"
                              title="从 LadyBox 移除此项目"
                              disabled={busy}
                              onClick={() => {
                                setRemoveTarget(path);
                                setError("");
                                setRecovery("");
                              }}
                            >
                              <FolderMinus size={16} strokeWidth={1.5} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </fieldset>
                <AnimatedDisclosure open={Boolean(removeTarget)}>
                  <section
                    className="project-picker-list flex flex-col gap-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] p-3 text-xs text-[var(--tone-ink)]"
                    aria-label="确认移除项目"
                  >
                    <p className="m-0 leading-relaxed">
                      确认移除「
                      <strong className="font-medium text-[var(--tone-ink)]">
                        {displayName(removeTarget)}
                      </strong>
                      」？
                    </p>
                  </section>
                </AnimatedDisclosure>
                <button
                  type="button"
                  className={`${BTN_QUIET} project-picker-add self-start`}
                  onClick={add}
                  disabled={busy || Boolean(removeTarget) || !status.ready}
                >
                  <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
                  添加本机项目…
                </button>
              </>
            )
          ) : (
            <div className="flex flex-col gap-4">
              {/* Integrated icon + project name input bar */}
              <div>
                <label className="sr-only" htmlFor="project-name">
                  项目名称
                </label>
                <div className="group flex h-11 items-center rounded-[var(--tone-radius-lg)] border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] transition-[border-color,box-shadow] duration-[var(--tone-dur-micro)] focus-within:border-[var(--tone-accent)] focus-within:shadow-[var(--tone-shadow-focus)] hover:border-[var(--tone-border-hover)]">
                  <span
                    className="flex h-full w-11 flex-none items-center justify-center border-r border-[var(--tone-border)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] group-focus-within:text-[var(--tone-ink)]"
                    aria-hidden="true"
                  >
                    <Folder size={16} strokeWidth={1.5} />
                  </span>
                  <input
                    ref={nameInputRef}
                    id="project-name"
                    className="h-full min-w-0 flex-1 border-0 bg-transparent px-3.5 text-[length:var(--tone-text-base)] text-[var(--tone-ink)] placeholder:text-[var(--tone-ink-faint)] focus:outline-none disabled:opacity-55"
                    value={name}
                    maxLength={100}
                    onKeyDown={guardImeEnter}
                    onChange={(event) => setName(event.target.value)}
                    placeholder="项目名称"
                    disabled={busy}
                  />
                </div>
              </div>

              {/* Source folders canvas */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-muted)]">
                    源文件夹
                  </span>
                  {isNative && (
                    <button
                      type="button"
                      className="-mr-2 inline-flex h-6 cursor-[var(--control-cursor,pointer)] items-center gap-1 rounded-[var(--tone-radius-sm)] border-0 bg-transparent px-2 text-xs font-medium text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:enabled:bg-[var(--tone-bg-hover)] hover:enabled:text-[var(--tone-ink)] disabled:opacity-45"
                      disabled={busy}
                      onClick={() => setManualPathOpen((openState) => !openState)}
                    >
                      {manualPathOpen ? "收起手动输入" : "手动输入路径"}
                    </button>
                  )}
                </div>

                <div className="overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] transition-colors duration-[var(--tone-dur-micro)]">
                  {folders.length > 0 && (
                    <ul
                      className="project-folder-list m-0 flex list-none flex-col gap-1 p-1.5"
                      aria-label="已绑定文件夹"
                    >
                      {folders.map((folder, index) => (
                        <li
                          key={folder}
                          className="flex items-center gap-2.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-fill)] px-3 py-2"
                        >
                          <Folder
                            size={15}
                            strokeWidth={1.5}
                            className="flex-none text-[var(--tone-ink-muted)]"
                            aria-hidden="true"
                          />
                          <span className="grid min-w-0 flex-1 gap-0.5">
                            <strong className="truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                              {projectName(folder)}
                            </strong>
                            <small className="text-[length:var(--tone-text-xs)] leading-[1.35] [overflow-wrap:anywhere] text-[var(--tone-ink-muted)]">
                              {folder}
                            </small>
                          </span>
                          {index === 0 && (
                            <small className="project-folder-default flex-none rounded-[var(--tone-radius-xs)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                              默认
                            </small>
                          )}
                          <button
                            type="button"
                            className={`${BTN_ICON} h-6 min-h-6 w-6 hover:not-disabled:text-[var(--tone-danger-ink)]`}
                            disabled={busy || folder === editing}
                            aria-label={`移除文件夹 ${projectName(folder)}`}
                            title={folder === editing ? "默认文件夹需保留" : "解除文件夹绑定"}
                            onClick={() => {
                              setFolders((previous) =>
                                previous.filter((value) => value !== folder),
                              );
                              setError("");
                              setRecovery("");
                              setGitOverrideDone("");
                            }}
                          >
                            <X size={13.5} strokeWidth={1.5} aria-hidden="true" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}

                  {isNative && !showManualPathInput && folders.length === 0 && (
                    <button
                      type="button"
                      disabled={busy || browsing}
                      onClick={choose}
                      className="flex min-h-[132px] w-full cursor-[var(--control-cursor,pointer)] flex-col items-center justify-center gap-2 border-0 bg-transparent px-4 py-6 text-center transition-colors duration-[var(--tone-dur-micro)] focus-visible:shadow-[inset_0_0_0_2px_var(--tone-ring)] focus-visible:outline-none hover:enabled:bg-[var(--tone-bg-hover)] disabled:opacity-50"
                    >
                      <span className="inline-flex items-center gap-2 text-[length:var(--tone-text-base)] text-[var(--tone-ink-muted)]">
                        {browsing ? (
                          <LoaderCircle
                            size={15}
                            strokeWidth={1.5}
                            className="spin text-[var(--tone-ink)]"
                            aria-hidden="true"
                          />
                        ) : (
                          <FolderPlus
                            size={16}
                            strokeWidth={1.5}
                            className="text-[var(--tone-ink-muted)]"
                            aria-hidden="true"
                          />
                        )}
                        <span>
                          {browsing ? (
                            "正在打开文件夹选择器…"
                          ) : (
                            <>
                              在
                              <strong className="mx-0.5 font-medium text-[var(--tone-ink)]">
                                此电脑
                              </strong>
                              上添加文件夹
                            </>
                          )}
                        </span>
                      </span>
                    </button>
                  )}

                  {isNative && !showManualPathInput && folders.length > 0 && (
                    <button
                      type="button"
                      disabled={busy || browsing}
                      onClick={choose}
                      className="flex h-10 w-full cursor-[var(--control-cursor,pointer)] items-center justify-center gap-1.5 border-0 border-t border-[var(--tone-border)] bg-transparent px-3.5 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:enabled:bg-[var(--tone-bg-hover)] hover:enabled:text-[var(--tone-ink)] disabled:opacity-45"
                    >
                      {browsing ? (
                        <LoaderCircle
                          size={14}
                          strokeWidth={1.5}
                          className="spin text-[var(--tone-ink)]"
                          aria-hidden="true"
                        />
                      ) : (
                        <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
                      )}
                      <span>{browsing ? "正在打开文件夹选择器…" : "继续添加文件夹"}</span>
                    </button>
                  )}

                  {showManualPathInput && (
                    <div
                      className={
                        folders.length > 0
                          ? "border-t border-[var(--tone-border)] p-2"
                          : "flex min-h-[116px] flex-col justify-center gap-2.5 px-4 py-4"
                      }
                    >
                      <label className="sr-only" htmlFor="project-path">
                        添加文件夹
                      </label>
                      <div className="folder-input flex items-center gap-1.5">
                        <input
                          ref={pathInputRef}
                          id="project-path"
                          className="h-9 min-w-0 flex-1 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-input)] px-3 text-[length:var(--tone-text-caption)] text-[var(--tone-ink)] transition-[border-color,box-shadow] duration-[var(--tone-dur-micro)] placeholder:text-[var(--tone-ink-faint)] focus:border-[var(--tone-accent)] focus:shadow-[var(--tone-shadow-focus)] focus:outline-none hover:enabled:border-[var(--tone-border-hover)] disabled:opacity-55"
                          value={path}
                          onKeyDown={guardImeEnter}
                          onChange={(event) => {
                            setPath(event.target.value);
                            setError("");
                          }}
                          onBlur={() => {
                            const trimmed = path.trim();
                            if (trimmed && !gitScans[trimmed]) {
                              void runGitScan(trimmed);
                            }
                          }}
                          placeholder="/Users/你的名字/Projects/my-project"
                          disabled={busy}
                          spellCheck={false}
                          autoComplete="off"
                        />
                        {path.trim() && (
                          <button
                            type="button"
                            className={`${BTN_BASE} h-9 min-h-9 flex-none rounded-[var(--tone-radius-md)]`}
                            disabled={busy}
                            onClick={() => appendFolder(path)}
                          >
                            添加
                          </button>
                        )}
                        {isNative && (
                          <button
                            type="button"
                            className={`${BTN_BASE} h-9 min-h-9 flex-none rounded-[var(--tone-radius-md)]`}
                            onClick={choose}
                            disabled={busy || browsing}
                          >
                            {browsing ? "正在读取…" : "选择文件夹…"}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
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
                  return (
                    <div className="flex flex-col gap-2 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-medium text-[var(--tone-ink)]">
                          {allLeaks.length > 0 ? (
                            <ShieldAlert
                              size={14}
                              strokeWidth={1.5}
                              className="text-[var(--tone-warning)]"
                              aria-hidden="true"
                            />
                          ) : scanned.length > 0 ? (
                            <ShieldCheck
                              size={14}
                              strokeWidth={1.5}
                              className="text-[var(--tone-success)]"
                              aria-hidden="true"
                            />
                          ) : (
                            <Shield
                              size={14}
                              strokeWidth={1.5}
                              className="text-[var(--tone-ink-muted)]"
                              aria-hidden="true"
                            />
                          )}
                          Git 身份与密钥检查
                        </span>
                        <button
                          type="button"
                          className={BTN_QUIET}
                          disabled={scanningGit}
                          onClick={() => {
                            for (const f of draftFolders) void runGitScan(f);
                          }}
                        >
                          {scanningGit ? "扫描中…" : scanned.length > 0 ? "重新扫描" : "立即扫描"}
                        </button>
                      </div>
                      {allLeaks.length === 0 ? (
                        scanned.length > 0 && (
                          <p className="m-0 leading-normal text-[var(--tone-ink-muted)]">
                            未发现泄露风险
                          </p>
                        )
                      ) : (
                        <>
                          <ul className="m-0 flex flex-col gap-1 pl-4 text-[var(--tone-warning-ink)]">
                            {allLeaks.slice(0, 6).map((leak) => (
                              <li key={`${leak.folder}-${leak.key}-${leak.kind}`}>
                                <span className="font-mono">{leak.key}</span>：{leak.detail}
                              </li>
                            ))}
                          </ul>
                          {allLeaks.length > 6 && (
                            <p className="tone-tabular m-0 font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
                              另有 {allLeaks.length - 6} 项
                            </p>
                          )}
                          <div className="flex flex-col gap-1.5 border-t border-[var(--tone-border)] pt-1.5">
                            <span className="text-[var(--tone-ink-muted)]">
                              隔离环境虚拟 Git 身份
                            </span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <input
                                type="text"
                                aria-label="虚拟 Git 姓名"
                                className={`${INPUT_MD} h-7 w-[120px] flex-none basis-[120px] text-xs`}
                                value={virtualGitName}
                                onKeyDown={guardImeEnter}
                                onChange={(e) => setVirtualGitName(e.target.value)}
                                placeholder="提交者姓名"
                              />
                              <input
                                type="email"
                                aria-label="虚拟 Git 邮箱"
                                className={`${INPUT_MD} h-7 w-auto min-w-[210px] flex-1 text-xs`}
                                value={virtualGitEmail}
                                onKeyDown={guardImeEnter}
                                onChange={(e) => setVirtualGitEmail(e.target.value)}
                                placeholder="developer@users.noreply.github.com"
                              />
                              <button
                                type="button"
                                className={BTN_SM_BASE}
                                disabled={
                                  !status.ready ||
                                  applyingGitOverride ||
                                  !virtualGitName.trim() ||
                                  !virtualGitEmail.trim()
                                }
                                onClick={() => void applyGitOverride()}
                              >
                                {applyingGitOverride ? "写入中…" : "写入虚拟 Git 身份"}
                              </button>
                            </div>
                            {gitOverrideDone && (
                              <p className="m-0 text-xs text-[var(--tone-success-ink)]">
                                {gitOverrideDone}
                              </p>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  );
                })()}
            </div>
          )}
        </AnimatedView>

        {error && (
          <div className={ERROR_BANNER} role="alert">
            <SafetyMessage message={error} />
            {recovery && (
              <ProjectRecovery
                recovery={recovery}
                disabled={busy}
                onRetry={() => void open()}
                onSettings={onSettings ? (section) => onSettings(section) : undefined}
              />
            )}
          </div>
        )}
      </form>
    </Modal>
  );
}
