import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderMinus, FolderOpen, LoaderCircle, PencilLine, Plus } from "lucide-react";
import type { FormEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { api, native, nativeAvailable } from "./api";
import { queryKeys } from "./api/query-client";
import { getClientContext, isRemoteClient } from "./client-context";
import { MacOSProjectApproval, type ProjectApprovalPending } from "./macos-project-approval";
import { AnimatedDisclosure, AnimatedView } from "./motion";
import { BTN_BASE, BTN_ICON, BTN_PRIMARY, BTN_QUIET, ERROR_BANNER, INPUT_MD } from "./panel-ui";
import { isMac, isWindows } from "./platform";
import { ProjectRecovery } from "./project-recovery";
import { SafetyMessage } from "./safety-message";
import { Modal } from "./views";
import {
  type ProjectGroup,
  projectGroups,
  projectName,
  rememberClientProjectName,
} from "./workspace-state";

interface ProjectShareItem {
  id: string;
  guest_path: string;
  path: string;
  readonly?: boolean;
  canceled?: boolean;
}

interface RemoteDirectoryEntry {
  path: string;
  name: string;
}

interface RemoteDirectoryListing {
  path: string;
  parent?: string;
  selectable?: boolean;
  directories?: RemoteDirectoryEntry[];
}

interface ProjectSaveResult {
  workspace: string;
  approval?: unknown;
}

interface ProjectOpenResult {
  workspace: string;
  approval?: unknown;
}

interface ProjectRemoveResult {
  workspace?: string;
}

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
  const queryClient = useQueryClient();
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
  const [pending, setPending] = useState<ProjectApprovalPending | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [removeTarget, setRemoveTarget] = useState("");
  const [removed, setRemoved] = useState<string[]>([]);
  const [directories, setDirectories] = useState<RemoteDirectoryListing | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [writeAccess, setWriteAccess] = useState(false);
  const [sharing, setSharing] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const remote = isRemoteClient();
  const context = getClientContext();
  const manifest = context.connection?.manifest as
    | { capabilities?: { client_project_share?: boolean } }
    | undefined;
  const canShare =
    remote && nativeAvailable() && manifest?.capabilities?.client_project_share === true;
  const sharesQueryKey = [
    ...queryKeys.all,
    "client",
    "project-shares",
    context.connection_id,
  ] as const;

  const { data: shares = [] } = useQuery<ProjectShareItem[]>({
    queryKey: sharesQueryKey,
    enabled: canShare,
    queryFn: async () => {
      const response = await api<{ shares?: ProjectShareItem[] }>("/client/project-shares");
      const list = response.shares || [];
      for (const shareItem of list) {
        rememberClientProjectName(shareItem);
      }
      return list;
    },
  });

  useEffect(() => {
    if (adding && !sharing) {
      nameInputRef.current?.focus();
    }
  }, [adding, sharing]);

  const revokeMutation = useMutation({
    mutationFn: (item: ProjectShareItem) =>
      api(`/client/project-shares/${item.id}`, undefined, "DELETE"),
  });

  const removeMutation = useMutation({
    mutationFn: (workspace: string) => api<ProjectRemoveResult>("/projects/remove", { workspace }),
  });

  const browseMutation = useMutation({
    mutationFn: (directory: string) =>
      api<RemoteDirectoryListing>(
        `/projects/directories?${new URLSearchParams({ path: directory })}`,
      ),
  });

  const saveMutation = useMutation({
    mutationFn: (payload: { workspace: string; name: string; folders: string[] }) =>
      api<ProjectSaveResult>("/projects/save", payload),
  });

  const openMutation = useMutation({
    mutationFn: (payload: { workspace: string; add: boolean; activate: boolean }) =>
      api<ProjectOpenResult>("/projects/open", payload),
  });

  const share = async () => {
    setSubmitting(true);
    setError("");
    try {
      const item = await native<ProjectShareItem>("shareLocalProject", {
        mode: writeAccess ? "write" : "read",
      });
      if (item.canceled) return;
      rememberClientProjectName(item);
      queryClient.setQueryData<ProjectShareItem[]>(sharesQueryKey, (old = []) => [
        ...old.filter((existing) => existing.id !== item.id),
        item,
      ]);
      setPath(item.guest_path);
      setAdding(false);
      setSharing(false);
      const result = await openMutation.mutateAsync({
        workspace: item.guest_path,
        add: false,
        activate,
      });
      await onOpened(result.workspace);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  };

  const revoke = async (item: ProjectShareItem) => {
    setSubmitting(true);
    setError("");
    try {
      await revokeMutation.mutateAsync(item);
      queryClient.setQueryData<ProjectShareItem[]>(sharesQueryKey, (old = []) =>
        old.filter((existing) => existing.id !== item.id),
      );
      if (path === item.guest_path) setPath(status.workspace || "");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  };

  const projectList = [...new Set([...projects, ...shares.map((item) => item.guest_path)])].filter(
    (project) => !removed.includes(project),
  );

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

  const selectedShare = shares.find((item) => item.guest_path === path);
  const busy = submitting || Boolean(status.job?.running);

  const remove = async () => {
    if (busy || !removeTarget) return;
    setSubmitting(true);
    setError("");
    try {
      const result = await removeMutation.mutateAsync(removeTarget);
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

  const browse = async (directory = path.trim()) => {
    setBrowsing(true);
    setError("");
    try {
      setDirectories(await browseMutation.mutateAsync(directory));
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBrowsing(false);
    }
  };

  const choose = async () => {
    if (remote) {
      await browse();
      return;
    }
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
    if (remote) void browse("");
    else if (nativeAvailable()) void choose();
  };

  const performOpen = async () => {
    let workspace = path.trim();
    if (adding) {
      const saved = await saveMutation.mutateAsync({
        workspace: editing,
        name: name.trim() || projectName(draftFolders[0]),
        folders: draftFolders,
      });
      if (saved.approval) {
        setPending({ workspace: saved.workspace, grant: saved.approval });
        return;
      }
      workspace = saved.workspace;
      setEditing(saved.workspace);
    }
    const result = await openMutation.mutateAsync({ workspace, add: false, activate });
    if (result.approval) {
      setPending({ workspace: result.workspace, grant: result.approval });
    } else {
      await onOpened(result.workspace);
    }
  };

  const open = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    if (
      busy ||
      sharing ||
      removeTarget ||
      !status.ready ||
      !(adding ? draftFolders.length : path.trim())
    ) {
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

  if (pending) {
    return (
      <MacOSProjectApproval
        pending={pending}
        onClose={onClose}
        onSettings={onSettings ? () => onSettings() : undefined}
        onCheck={async () => {
          await performOpen();
        }}
      />
    );
  }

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
              sharing ||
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
        {canShare && (
          <>
            <button
              type="button"
              className={`${BTN_QUIET} project-picker-add self-start`}
              onClick={() => {
                setSharing(!sharing);
                setWriteAccess(false);
              }}
              disabled={busy}
              aria-expanded={sharing}
            >
              <FolderOpen size={16} aria-hidden="true" />
              共享本机项目…
            </button>
            <AnimatedDisclosure open={sharing}>
              <fieldset
                className="project-picker-list project-permissions flex flex-col items-start gap-2.5 p-0 m-0 border-0 min-w-0 max-h-[260px] overflow-y-auto [&>legend]:text-xs [&>legend]:text-muted [&>legend]:mb-1.5"
                disabled={busy}
              >
                <legend>共享给{context.name || "当前云端 Lady Box"}</legend>
                <label className="inline-flex items-center gap-2 text-sm text-ink">
                  <input
                    type="checkbox"
                    checked={writeAccess}
                    onChange={(event) => setWriteAccess(event.target.checked)}
                  />
                  允许云端修改和删除本机项目文件
                </label>
                <button type="button" className={BTN_BASE} onClick={share}>
                  选择本机文件夹…
                </button>
              </fieldset>
            </AnimatedDisclosure>
          </>
        )}

        {!sharing && (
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
                            {shares.find((item) => item.guest_path === project)?.path ||
                              groups
                                .find((group) => group.workspace === project)
                                ?.folders.join(" · ") ||
                              project}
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
                      {path === project && !selectedShare && !removeTarget && (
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
                {selectedShare && (
                  <button
                    type="button"
                    className={BTN_BASE}
                    disabled={submitting}
                    onClick={() => revoke(selectedShare)}
                  >
                    停止共享本机项目（{selectedShare.readonly ? "只读" : "读写"}）
                  </button>
                )}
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
                  {remote ? "添加云端项目…" : "添加本机项目…"}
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
                      setPending(null);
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
                      remote
                        ? "/home/cage/Projects/my-project"
                        : isWindows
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
                  {(remote || nativeAvailable()) && (
                    <button
                      type="button"
                      className={`${BTN_BASE} flex-none`}
                      onClick={choose}
                      disabled={busy || browsing}
                    >
                      {browsing ? "正在读取…" : remote ? "浏览云端文件夹…" : "选择文件夹…"}
                    </button>
                  )}
                </div>
                {remote && directories && (
                  <section
                    className="remote-directory-picker grid gap-2 p-2.5 border border-line rounded-md bg-surface"
                    aria-label="云端文件夹"
                  >
                    <div className="remote-directory-heading flex items-center justify-between gap-2">
                      <strong className="text-xs font-medium text-strong truncate">
                        {directories.path}
                      </strong>
                      <button
                        type="button"
                        className={BTN_BASE}
                        disabled={browsing}
                        onClick={() => setDirectories(null)}
                      >
                        收起
                      </button>
                    </div>
                    <div className="remote-directory-list grid gap-1 max-h-[180px] overflow-y-auto">
                      {directories.parent && (
                        <button
                          type="button"
                          className={`${BTN_QUIET} justify-start`}
                          disabled={browsing}
                          onClick={() => browse(directories.parent)}
                        >
                          返回上级文件夹
                        </button>
                      )}
                      {directories.directories?.map((directory) => (
                        <button
                          type="button"
                          className={`${BTN_QUIET} justify-start`}
                          key={directory.path}
                          disabled={browsing}
                          onClick={() => browse(directory.path)}
                        >
                          <FolderOpen size={16} aria-hidden="true" />
                          {directory.name}
                        </button>
                      ))}
                      {directories.directories?.length === 0 && (
                        <p className="field-help text-muted text-xs m-0">
                          这个目录下没有可浏览的文件夹。
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      className={BTN_BASE}
                      disabled={browsing || !directories.selectable}
                      onClick={() => {
                        appendFolder(directories.path);
                        setDirectories(null);
                      }}
                    >
                      选择此云端文件夹
                    </button>
                  </section>
                )}
              </>
            )}
          </AnimatedView>
        )}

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
                onSessionClosed={() => void open()}
              />
            )}
          </div>
        )}
      </form>
    </Modal>
  );
}
