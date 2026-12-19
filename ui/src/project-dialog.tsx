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
import { ToneAlert, ToneButton, ToneDialog, ToneInput, ToneRadioGroup } from "./components/tone";
import { AnimatedDisclosure, AnimatedView } from "./motion";
import { isImeComposing } from "./panel-helpers";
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

  return (
    <ToneDialog
      open
      maxWidth="xl"
      seamless
      title={modalTitle}
      closeDisabled={busy}
      hideCloseButton={busy}
      onClose={onClose}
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
              <ToneButton
                type="button"
                variant="ghost"
                size="sm"
                className="mr-auto -ml-2"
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
              </ToneButton>
            )
          )}
          {removeTarget ? (
            <>
              <ToneButton
                type="button"
                variant="ghost"
                size="md"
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
              </ToneButton>
              <ToneButton
                type="button"
                size="md"
                variant="destructive"
                loading={submitting}
                className="danger rounded-[var(--tone-radius-lg)]"
                disabled={busy}
                onClick={remove}
              >
                确认移除项目
              </ToneButton>
            </>
          ) : (
            <>
              <ToneButton type="button" variant="ghost" size="md" disabled={busy} onClick={onClose}>
                取消
              </ToneButton>
              <ToneButton
                variant="primary"
                size="md"
                className="primary rounded-[var(--tone-radius-lg)]"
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
              </ToneButton>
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
            className="flex flex-wrap items-center justify-between gap-2.5 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5 text-xs"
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
              <ToneButton
                type="button"
                size="xs"
                variant="primary"
                className="shrink-0"
                onClick={() => void onStartEnvironment()}
              >
                <Power size={13} strokeWidth={1.5} aria-hidden="true" />
                <span>立即启动环境</span>
              </ToneButton>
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
                <div className="flex items-center gap-2.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2.5">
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
                  className="project-picker-list flex flex-col gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-danger-soft)] p-3 text-sm text-[var(--tone-ink)]"
                  aria-label="确认移除项目"
                >
                  <p className="m-0 text-sm leading-relaxed">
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
                <ToneRadioGroup
                  ariaLabel="项目"
                  name="project"
                  variant="list"
                  value={path}
                  disabled={busy || Boolean(removeTarget)}
                  className="project-picker-list tone-scrollbar max-h-[260px] min-w-0 gap-2.5 overflow-y-auto py-1"
                  onValueChange={(next) => {
                    setPath(next);
                    setError("");
                    setRecovery("");
                  }}
                  options={projectList.map((project) => {
                    const isSelected = path === project;
                    const projectFolders = groups.find((group) => group.workspace === project)
                      ?.folders || [project];
                    const hasProjectError = status.project_errors?.some((item) =>
                      projectFolders.includes(item.path),
                    );
                    return {
                      value: project,
                      label: (
                        <span className="flex min-w-0 items-center gap-2">
                          <FolderOpen
                            size={16}
                            strokeWidth={1.5}
                            className={`flex-none ${isSelected ? "text-[var(--tone-accent)]" : "text-[var(--tone-ink-muted)]"}`}
                            aria-hidden="true"
                          />
                          <strong className="text-sm font-medium [overflow-wrap:anywhere] text-[var(--tone-ink)]">
                            {displayName(project)}
                          </strong>
                        </span>
                      ),
                      description: (
                        <span className="flex flex-col gap-0.5 pl-6">
                          <span className="text-xs leading-[1.4] [overflow-wrap:anywhere] text-[var(--tone-ink-muted)]">
                            {projectFolders.join(" · ")}
                          </span>
                          {hasProjectError && (
                            <span className="text-xs leading-[1.4] [overflow-wrap:anywhere] text-[var(--tone-warning-ink)]">
                              需要重新连接，选择后重试
                            </span>
                          )}
                        </span>
                      ),
                      trailing:
                        isSelected && !removeTarget ? (
                          <div className="project-picker-actions flex flex-none gap-0.5 text-[var(--tone-ink-muted)]">
                            {selectedGroup && (
                              <ToneButton
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                className="rounded-full"
                                aria-label="编辑名称与文件夹…"
                                title="编辑名称与文件夹"
                                disabled={busy || !status.ready}
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  edit();
                                }}
                              >
                                <PencilLine size={16} strokeWidth={1.5} aria-hidden="true" />
                              </ToneButton>
                            )}
                            {activate && (
                              <ToneButton
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                className="project-picker-remove rounded-full hover:enabled:bg-[var(--tone-danger-soft)] hover:enabled:text-[var(--tone-danger-ink)]"
                                aria-label="从 LadyBox 移除此项目"
                                title="从 LadyBox 移除此项目"
                                disabled={busy}
                                onClick={(event) => {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  setRemoveTarget(path);
                                  setError("");
                                  setRecovery("");
                                }}
                              >
                                <FolderMinus size={16} strokeWidth={1.5} aria-hidden="true" />
                              </ToneButton>
                            )}
                          </div>
                        ) : undefined,
                    };
                  })}
                />
                <AnimatedDisclosure open={Boolean(removeTarget)}>
                  <section
                    className="project-picker-list flex flex-col gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-danger-soft)] p-3 text-sm text-[var(--tone-ink)]"
                    aria-label="确认移除项目"
                  >
                    <p className="m-0 text-sm leading-relaxed">
                      确认移除「
                      <strong className="font-medium text-[var(--tone-ink)]">
                        {displayName(removeTarget)}
                      </strong>
                      」？
                    </p>
                  </section>
                </AnimatedDisclosure>
                <ToneButton
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="project-picker-add -ml-2 self-start"
                  onClick={add}
                  disabled={busy || Boolean(removeTarget) || !status.ready}
                >
                  <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
                  添加本机项目…
                </ToneButton>
              </>
            )
          ) : (
            <div className="flex flex-col gap-4">
              {/* Integrated icon + project name input bar */}
              <div>
                <label className="sr-only" htmlFor="project-name">
                  项目名称
                </label>
                <ToneInput
                  ref={nameInputRef}
                  id="project-name"
                  size="lg"
                  leadingIcon={<Folder size={16} strokeWidth={1.5} aria-hidden="true" />}
                  value={name}
                  maxLength={100}
                  onKeyDown={guardImeEnter}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="项目名称"
                  disabled={busy}
                />
              </div>

              {/* Source folders canvas */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-muted)]">
                    源文件夹
                  </span>
                  {isNative && (
                    <ToneButton
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="-mr-2 h-6"
                      disabled={busy}
                      onClick={() => setManualPathOpen((openState) => !openState)}
                    >
                      {manualPathOpen ? "收起手动输入" : "手动输入路径"}
                    </ToneButton>
                  )}
                </div>

                <div className="overflow-hidden rounded-[var(--tone-radius-xl)] bg-[var(--tone-bg-subtle)] transition-colors duration-[var(--tone-dur-micro)]">
                  {folders.length > 0 && (
                    <ul
                      className="project-folder-list m-0 flex list-none flex-col gap-1 p-1.5"
                      aria-label="已绑定文件夹"
                    >
                      {folders.map((folder, index) => (
                        <li
                          key={folder}
                          className="group flex items-center gap-2.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] px-3 py-2 shadow-[var(--tone-shadow-xs)]"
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
                            <small className="project-folder-default flex-none rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                              默认
                            </small>
                          )}
                          <ToneButton
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            className="h-6 min-h-6 w-6 rounded-full hover:enabled:text-[var(--tone-danger-ink)]"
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
                          </ToneButton>
                        </li>
                      ))}
                    </ul>
                  )}

                  {isNative && !showManualPathInput && folders.length === 0 && (
                    <ToneButton
                      type="button"
                      variant="ghost"
                      size="md"
                      disabled={busy || browsing}
                      onClick={choose}
                      className="min-h-[132px] w-full flex-col justify-center gap-2 rounded-none px-4 py-6 text-center font-normal"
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
                    </ToneButton>
                  )}

                  {isNative && !showManualPathInput && folders.length > 0 && (
                    <ToneButton
                      type="button"
                      variant="ghost"
                      size="md"
                      disabled={busy || browsing}
                      onClick={choose}
                      className="h-10 w-full rounded-none border-0 border-t border-[var(--tone-border)] text-[var(--tone-ink-muted)] hover:enabled:text-[var(--tone-ink)]"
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
                    </ToneButton>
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
                        <ToneInput
                          ref={pathInputRef}
                          id="project-path"
                          size="sm"
                          wrapperClassName="min-w-0 flex-1"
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
                          <ToneButton
                            type="button"
                            size="sm"
                            variant="secondary"
                            className="flex-none"
                            disabled={busy}
                            onClick={() => appendFolder(path)}
                          >
                            添加
                          </ToneButton>
                        )}
                        {isNative && (
                          <ToneButton
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="flex-none"
                            onClick={choose}
                            disabled={busy || browsing}
                          >
                            {browsing ? "正在读取…" : "选择文件夹…"}
                          </ToneButton>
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
                    <div className="flex flex-col gap-2 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)] p-3 text-xs">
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
                        <ToneButton
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={scanningGit}
                          onClick={() => {
                            for (const f of draftFolders) void runGitScan(f);
                          }}
                        >
                          {scanningGit ? "扫描中…" : scanned.length > 0 ? "重新扫描" : "立即扫描"}
                        </ToneButton>
                      </div>
                      {allLeaks.length === 0 ? (
                        scanned.length > 0 && (
                          <p className="m-0 text-sm leading-normal text-[var(--tone-ink-muted)]">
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
                            <p className="tone-tabular m-0 font-sans text-sm text-[var(--tone-ink-muted)] tabular-nums">
                              另有 {allLeaks.length - 6} 项
                            </p>
                          )}
                          <div className="flex flex-col gap-1.5 border-t border-[var(--tone-border)] pt-1.5">
                            <span className="text-[var(--tone-ink-muted)]">
                              隔离环境虚拟 Git 身份
                            </span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <ToneInput
                                type="text"
                                size="sm"
                                aria-label="虚拟 Git 姓名"
                                wrapperClassName="w-[120px] flex-none basis-[120px]"
                                value={virtualGitName}
                                onKeyDown={guardImeEnter}
                                onChange={(e) => setVirtualGitName(e.target.value)}
                                placeholder="提交者姓名"
                              />
                              <ToneInput
                                type="email"
                                size="sm"
                                aria-label="虚拟 Git 邮箱"
                                wrapperClassName="w-auto min-w-[210px] flex-1"
                                value={virtualGitEmail}
                                onKeyDown={guardImeEnter}
                                onChange={(e) => setVirtualGitEmail(e.target.value)}
                                placeholder="developer@users.noreply.github.com"
                              />
                              <ToneButton
                                type="button"
                                size="xs"
                                variant="secondary"
                                disabled={
                                  !status.ready ||
                                  applyingGitOverride ||
                                  !virtualGitName.trim() ||
                                  !virtualGitEmail.trim()
                                }
                                onClick={() => void applyGitOverride()}
                              >
                                {applyingGitOverride ? "写入中…" : "写入虚拟 Git 身份"}
                              </ToneButton>
                            </div>
                            {gitOverrideDone && (
                              <p className="m-0 text-sm text-[var(--tone-success-ink)]">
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
          <ToneAlert tone="destructive">
            <SafetyMessage message={error} />
            {recovery && (
              <ProjectRecovery
                recovery={recovery}
                disabled={busy}
                onRetry={() => void open()}
                onSettings={onSettings ? (section) => onSettings(section) : undefined}
              />
            )}
          </ToneAlert>
        )}
      </form>
    </ToneDialog>
  );
}
