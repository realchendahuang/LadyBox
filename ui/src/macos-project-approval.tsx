import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type MouseEvent, useRef, useState } from "react";
import { ApiError, api } from "./api";
import { queryKeys } from "./api/query-client";
import { MacOSLogin } from "./macos-login";
import { Modal } from "./modal";
import { BTN_BASE, BTN_PRIMARY, ERROR_BANNER } from "./panel-ui";

export interface ProjectApprovalPending {
  workspace: string;
  grant: unknown;
}

interface ProjectOpenResult {
  workspace: string;
  approval?: unknown;
}

interface ApprovalFrameResult {
  error?: string;
  image?: string;
  window?: number;
  pid?: number;
  nonce?: string;
}

export interface InitializationProjectApprovalProps {
  workspace: string;
  jobRunning?: boolean;
  onClose: () => void;
  onApproved?: () => void;
}

export interface MacOSProjectApprovalProps {
  pending: ProjectApprovalPending;
  onCheck: () => Promise<void> | void;
  onClose: () => void;
  onSettings?: () => void;
}

const permissionMessages: Record<string, string> = {
  project_screen_permission:
    "无法显示文件夹授权窗口。请在虚拟 Mac 的“系统设置 → 隐私与安全性 → 屏幕与系统音频录制”中允许 Workspace Window，并按系统提示重新打开助手。",
  accessibility_permission:
    "无法点击文件夹授权窗口。请在虚拟 Mac 的“系统设置 → 隐私与安全性 → 辅助功能”中允许 Workspace Window，然后重试。",
  requires_gui_login: "请先登录并解锁虚拟 Mac 的普通账户，然后重新打开项目。",
  project_button_not_hit:
    "尚未点中允许按钮。请点击下方「允许使用此文件夹」，或在 macOS 授权窗口中点击右下角 Use Project。",
  project_panel_still_open: "macOS 尚未完成确认。请稍后重试，或展开授权窗口查看系统提示。",
  no_project_panel:
    "当前未找到这次文件夹授权窗口。若已在 macOS 中允许，请点击重新检查；否则请重新请求授权。",
  window_changed: "授权窗口已变化，正在重新读取。请稍后再点击允许。",
  project_panel_changed: "这次文件夹授权请求已变化，正在重新读取。请确认文件夹后再点击允许。",
  project_window_identity_changed:
    "显示的授权窗口已被替换，正在重新读取。请看到新画面后再点击允许。",
  project_window_not_frontmost: "文件夹授权窗口未处于客机前台。请关闭遮挡它的窗口，再点击允许。",
  project_window_focus_unavailable: "无法读取文件夹授权窗口的焦点。请在客机中激活授权窗口后重试。",
  project_window_geometry_unavailable:
    "无法读取文件夹授权窗口的位置和尺寸。请重新打开授权窗口后重试。",
  project_window_geometry_changed:
    "文件夹授权窗口的位置或尺寸与当前画面不一致。请停止移动或缩放窗口，看到新画面后再点击允许。",
};

const APPROVAL_PATH_CLASS =
  "macos-approval-path my-2 px-2.5 py-1.5 border border-ds-card-border rounded-xs bg-ds-card font-mono text-[11.5px] break-words text-muted";

export function InitializationProjectApproval({
  workspace,
  jobRunning,
  onClose,
  onApproved = onClose,
}: InitializationProjectApprovalProps) {
  const [pending, setPending] = useState<ProjectApprovalPending | null>(null);
  const approved = useRef(onApproved);
  approved.current = onApproved;

  const { error, isFetching, refetch } = useQuery({
    queryKey: [...queryKeys.all, "project-approval-init", workspace],
    enabled: !jobRunning && !pending,
    retry: (_count, err) => err instanceof ApiError && err.recovery === "project-operation-busy",
    retryDelay: 1200,
    queryFn: async () => {
      const result = await api<ProjectOpenResult>("/projects/open", {
        workspace,
        add: false,
        activate: false,
      });
      if (result.approval) {
        setPending({ workspace: result.workspace, grant: result.approval });
      } else {
        approved.current();
      }
      return result;
    },
  });

  if (pending) {
    return (
      <MacOSProjectApproval
        pending={pending}
        onClose={onClose}
        onCheck={async () => {
          const result = await api<ProjectOpenResult>("/projects/open", {
            workspace,
            add: false,
            activate: false,
          });
          if (result.approval) {
            setPending({ workspace: result.workspace, grant: result.approval });
          } else {
            onApproved();
          }
        }}
      />
    );
  }

  return (
    <Modal
      title="允许客机访问所选项目"
      onClose={isFetching ? undefined : onClose}
      footer={
        <>
          <button type="button" className={BTN_BASE} disabled={isFetching} onClick={onClose}>
            取消
          </button>
          {error && (
            <button type="button" className={BTN_BASE} onClick={() => void refetch()}>
              重新请求授权
            </button>
          )}
        </>
      }
    >
      <div className="modal-body">
        <p className={APPROVAL_PATH_CLASS}>{workspace}</p>
        {error ? (
          <p className={ERROR_BANNER} role="alert">
            {error.message}
          </p>
        ) : (
          <p role="status">
            {jobRunning
              ? "当前客机操作结束后，会显示项目授权窗口。"
              : "正在连接客机的项目授权窗口…"}
          </p>
        )}
      </div>
    </Modal>
  );
}

export function MacOSProjectApproval({
  pending,
  onCheck,
  onClose,
  onSettings,
}: MacOSProjectApprovalProps) {
  const queryClient = useQueryClient();
  const [frame, setFrame] = useState<ApprovalFrameResult | null>(null);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const [ended, setEnded] = useState(false);
  const [maintenance, setMaintenance] = useState("");
  const active = useRef(false);

  const call = (action: string, fields: Record<string, unknown> = {}) =>
    api<ApprovalFrameResult>("/macos/project-approval", {
      workspace: pending.workspace,
      grant: pending.grant,
      action,
      ...fields,
    });

  const frameQueryKey = [
    ...queryKeys.all,
    "macos-project-approval",
    pending.workspace,
    pending.grant,
  ] as const;

  const { isPending: _polling } = useQuery({
    queryKey: frameQueryKey,
    enabled: !ended && !active.current,
    refetchInterval: 650,
    retry: false,
    queryFn: async () => {
      try {
        const result = await call("frame");
        if (!active.current) {
          if (result.error === "project_screen_permission") setMaintenance("screen");
          if (result.error === "accessibility_permission") setMaintenance("input");
          const valid = Boolean(
            !result.error && result.image && result.window && result.pid && result.nonce,
          );
          setFrame(valid ? result : null);
          setNotice(
            valid
              ? ""
              : (result.error && permissionMessages[result.error]) ||
                  "等待虚拟 Mac 的项目授权窗口。已允许此文件夹时，可以直接验证授权。",
          );
        }
        return result;
      } catch (e) {
        if (!active.current) {
          setFrame(null);
          setNotice(e instanceof Error ? e.message : String(e));
          if (e instanceof ApiError && e.recovery === "project-approval-ended") {
            setEnded(true);
          }
        }
        return null;
      }
    },
  });

  const mutation = useMutation({
    mutationFn: async (fn: () => Promise<void> | void) => {
      active.current = true;
      await queryClient.cancelQueries({ queryKey: frameQueryKey });
      try {
        await fn();
      } finally {
        active.current = false;
      }
    },
    onMutate: () => {
      setActionError("");
    },
    onError: (e) => {
      setFrame(null);
      if (e instanceof ApiError && e.recovery === "project-approval-ended") {
        setEnded(true);
      }
      setActionError(e instanceof Error ? e.message : String(e));
    },
  });

  const busy = mutation.isPending;

  const act = (fn: () => Promise<void> | void) => {
    if (active.current || mutation.isPending) return;
    mutation.mutate(fn);
  };

  const cancel = () =>
    act(async () => {
      try {
        await call("cancel");
      } catch (error) {
        if (!(error instanceof ApiError) || error.recovery !== "project-approval-ended") {
          throw error;
        }
      }
      onClose();
    });

  const click = (event: MouseEvent<HTMLImageElement>) => {
    if (!frame) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    if (!(x >= 0 && x < 1 && y >= 0 && y < 1)) return;
    act(async () => {
      const result = await call("click", {
        window: frame.window,
        pid: frame.pid,
        nonce: frame.nonce,
        x,
        y,
      });
      setFrame(null);
      if (result.error === "accessibility_permission") setMaintenance("input");
      if (result.error) {
        throw new Error(permissionMessages[result.error] || "客机授权窗口已变化，请等待新画面。");
      }
      await onCheck();
    });
  };

  return (
    <Modal
      title="允许客机访问所选项目"
      onClose={busy ? undefined : cancel}
      footer={
        <>
          <button type="button" className={BTN_BASE} disabled={busy} onClick={cancel}>
            取消
          </button>
          <button
            type="button"
            className={BTN_PRIMARY}
            disabled={busy}
            onClick={() => act(onCheck)}
          >
            {ended ? "重新请求授权" : "验证授权"}
          </button>
        </>
      }
    >
      <div className="modal-body">
        <p>在下方的 macOS 授权窗口中确认所选项目。</p>
        <p className={APPROVAL_PATH_CLASS}>{pending.workspace}</p>
        {frame?.image && (
          <img
            src={`data:image/png;base64,${frame.image}`}
            alt="虚拟 Mac 的当前项目授权窗口"
            onClick={click}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                act(onCheck);
              }
            }}
            className="macos-approval-frame block max-w-full max-h-[54vh] w-auto h-auto my-2 mx-auto border border-ds-card-border rounded-md cursor-pointer"
            draggable={false}
          />
        )}
        {notice && (
          <p role="status" className="text-sm text-muted mt-2">
            {notice}
          </p>
        )}
        {maintenance && !ended && (
          <MacOSLogin
            maintenance={maintenance}
            onSettings={onSettings}
            onSessionClosed={() => act(onCheck)}
          />
        )}
        {actionError && (
          <p className={ERROR_BANNER} role="alert">
            {actionError}
          </p>
        )}
      </div>
    </Modal>
  );
}
