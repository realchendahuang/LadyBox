import { QueryClientProvider } from "@tanstack/react-query";
import {
  Archive,
  ArrowLeft,
  ArrowUp,
  LoaderCircle,
  type LucideIcon,
  Monitor,
  RefreshCw,
  Settings,
  Square,
  Terminal,
} from "lucide-react";
import type React from "react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { queryClient } from "../api/query-client";
import { ArchivedSessions } from "../cli-sessions";
import { IconHints } from "../icon-hints";
import cageLogo from "../logo.png";
import { AnimatePresence, MOTION_EASE, MotionRoot, m, SPRING_MODAL, SPRING_PRESS } from "../motion";
import { SessionAccount } from "../session-account";
import "../styles/app.css";
import type { DisplaySession } from "./browser-session";
import { deviceCommand } from "./device-navigation";
import { RemoteDisplay } from "./remote-browser";
import {
  type ErrorWithStatus,
  type PendingMessage,
  recoverPendingMessage,
  retryableSessionError,
  sessionFailureMessage,
  sessionRetryDelay,
  sessionRetryLimit,
} from "./session-recovery";
import { SessionActionDialog, sortSessions } from "./session-row";
import { MessageBody, ToolActivity, TranscriptContext } from "./transcript";
import { accessDenied, request, sessionPath } from "./transport";
import type {
  DisplayTool,
  MobileApproval,
  MobileCatalog,
  MobileDeviceList,
  MobileProject,
  MobileProjectsResponse,
  MobileRoute,
  MobileSession,
  MobileSessionsResponse,
  MobileTool,
  SessionActionState,
} from "./types";
import { CodeNavigation, ProjectTree, WorkspaceDrawer, workspaceTools } from "./workspace-drawer";

interface MobileHostWindow extends Window {
  __cageDevices?: MobileDeviceList;
}

interface DraftEntry {
  text: string;
  pending?: PendingMessage;
}

interface ApprovalFeedback {
  id: string;
  checking?: boolean;
  message: string;
}

interface CreateSessionRequest {
  id: string;
  workspace: string;
  shared?: boolean;
}

const labels: Record<string, string> = {
  queued: "消息已送达",
  running: "正在运行",
  stopping: "正在停止",
  completed: "已完成",
  failed: "运行失败",
  stopped: "已停止",
  interrupted: "运行中断",
};

const activeStatus = (status?: string): boolean =>
  status === "running" || status === "stopping" || status === "queued";

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function displayTime(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? "" : dateFormat.format(date);
}

function readRoute(): MobileRoute {
  const state = (typeof history !== "undefined" ? history.state : null) as {
    cageCLI?: {
      tool?: string;
      displayID?: string;
      browser?: string;
      project?: string;
      session?: string;
    };
  } | null;
  const search = typeof globalThis.location !== "undefined" ? globalThis.location.search : "";
  const value =
    state?.cageCLI ||
    (new URLSearchParams(search).get("page") === "archived" ? { tool: "archived" } : null);
  const rawId = value?.displayID || value?.browser;
  const displayID = typeof rawId === "string" && /^[a-f0-9-]{36}$/.test(rawId) ? rawId : "";
  const tool: MobileTool =
    value?.tool === "settings" || value?.tool === "archived"
      ? value.tool
      : displayID &&
          (value?.tool === "browser" || value?.tool === "claude" || value?.tool === "desktop")
        ? value.tool
        : displayID
          ? "browser"
          : "code";
  return {
    tool,
    displayID,
    project: typeof value?.project === "string" ? value.project : "",
    session: typeof value?.session === "string" ? value.session : "",
  };
}

function saveRoute(next: MobileRoute, push: boolean): void {
  const currentState = (typeof history !== "undefined" ? history.state : null) as Record<
    string,
    unknown
  > | null;
  if (push) {
    history.pushState({ ...currentState, cageCLI: next }, "");
  } else {
    history.replaceState({ ...currentState, cageCLI: next }, "");
  }
}

function StatusBadge({ value, awaitingApproval }: { value?: string; awaitingApproval?: boolean }) {
  const toneClass = activeStatus(value)
    ? "bg-[color-mix(in_srgb,var(--success)_11%,var(--paper))] text-success"
    : value === "failed" || value === "interrupted"
      ? "bg-[color-mix(in_srgb,var(--danger)_11%,var(--paper))] text-danger"
      : "bg-ds-card text-muted";
  return (
    <span
      className={`inline-flex flex-none items-center gap-[5px] rounded-pill px-[9px] py-[3px] text-[12px] font-medium ${toneClass}`}
      role="status"
    >
      <i className="h-1.5 w-1.5 rounded-full bg-current" />
      {awaitingApproval ? "等待审批" : (value && labels[value]) || "就绪"}
    </span>
  );
}

function Notice({
  children,
  onRetry,
  label = "重新读取",
}: {
  children: ReactNode;
  onRetry?: () => void;
  label?: string;
}) {
  return (
    <div
      className="rounded-md border border-ds-card-border bg-ds-card px-4 py-3 text-[14px] leading-[1.55] [overflow-wrap:anywhere]"
      role="alert"
    >
      {children}
      {onRetry && (
        <button
          type="button"
          className="mt-2 flex min-h-[44px] cursor-pointer items-center justify-center gap-[7px] rounded-pill border border-ds-card-border bg-paper px-3 text-[14px] font-[560] transition-colors hover:bg-hover"
          onClick={onRetry}
        >
          <RefreshCw size={15} />
          {label}
        </button>
      )}
    </div>
  );
}

function Empty({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 px-4 py-12 text-center">
      <Icon size={25} strokeWidth={1.6} className="text-muted" />
      <strong className="text-[16px] text-strong">{title}</strong>
      {children && (
        <p className="m-0 text-[13px] leading-[1.65] text-muted [overflow-wrap:anywhere]">
          {children}
        </p>
      )}
    </div>
  );
}

export function MobileApp() {
  const nativePhone =
    typeof globalThis.navigator !== "undefined" &&
    globalThis.navigator.userAgent.includes("CageMobile/1");
  const phoneWorkspace =
    nativePhone ||
    (typeof globalThis.location !== "undefined" && globalThis.location.pathname === "/");

  const [current, setCurrent] = useState<MobileRoute>(readRoute);
  const [addressSlot, setAddressSlot] = useState<HTMLDivElement | null>(null);
  const [drawer, setDrawer] = useState(() => {
    const state = (typeof history !== "undefined" ? history.state : null) as {
      cageCLI?: unknown;
    } | null;
    return phoneWorkspace && !state?.cageCLI && readRoute().tool === "code";
  });
  const drafts = useRef<Map<string, DraftEntry>>(new Map());
  const [expanded, setExpanded] = useState<Map<string, boolean>>(() => new Map());
  const [catalog, setCatalog] = useState<MobileCatalog | null>(null);
  const [error, setError] = useState("");
  const [gate, setGate] = useState("");
  const [visible, setVisible] = useState(typeof document !== "undefined" ? !document.hidden : true);
  const [creating, setCreating] = useState(false);
  const [sessionAction, setSessionAction] = useState<SessionActionState | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [sessionActionError, setSessionActionError] = useState("");
  const mutationBusy = useRef(false);
  const catalogGeneration = useRef(0);
  const archivedSessions = useRef<Set<string>>(new Set());
  const [devices, setDevices] = useState<MobileDeviceList>(() => {
    const win =
      typeof globalThis.window !== "undefined"
        ? (globalThis.window as MobileHostWindow)
        : undefined;
    return win?.__cageDevices || { current: "", devices: [] };
  });
  const createRequest = useRef<CreateSessionRequest | null>(null);
  const openBrowserRequest = useRef<{ id: string; url: string } | null>(null);
  const browserControls = useRef<DisplaySession | null>(null);
  const createBusy = useRef(false);
  const pageGeneration = useRef(0);
  const accessGeneration = useRef(0);
  const catalogLoader = useRef<(() => void) | null>(null);
  const sessionRefreshCallbacks = useRef<Set<() => void>>(new Set());

  const refreshAll = useCallback(() => {
    catalogLoader.current?.();
    for (const fn of sessionRefreshCallbacks.current) fn();
  }, []);

  useEffect(() => {
    const win = globalThis.window as MobileHostWindow;
    const update = (event: Event) => {
      const detail = (event as CustomEvent<MobileDeviceList>).detail;
      if (detail) setDevices(detail);
    };
    window.addEventListener("cage-devices", update);
    // Native bridges may become available after the document starts loading.
    if (win.__cageDevices) setDevices(win.__cageDevices);
    return () => window.removeEventListener("cage-devices", update);
  }, []);

  useEffect(() => {
    if (catalog?.host && devices.current) {
      deviceCommand("name", { id: devices.current, name: catalog.host });
    }
  }, [catalog?.host, devices.current]);

  const restricted = useCallback((err: unknown) => {
    pageGeneration.current++;
    accessGeneration.current++;
    drafts.current.clear();
    setSessionAction(null);
    if (readRoute().displayID) {
      const next: MobileRoute = { ...readRoute(), tool: "code", displayID: "" };
      saveRoute(next, false);
      setCurrent(next);
    }
    setGate(err instanceof Error ? err.message : String(err));
    setCatalog(null);
    setError("");
  }, []);

  useEffect(() => {
    const goBack = () => {
      openBrowserRequest.current = null;
      pageGeneration.current++;
      setCurrent(readRoute());
      const state = history.state as { cageCLI?: unknown } | null;
      setDrawer(phoneWorkspace && !state?.cageCLI);
      setError("");
    };
    const visibility = () => setVisible(!document.hidden);
    const viewport = window.visualViewport;
    const resize = () => {
      if (viewport?.scale === 1) {
        document.documentElement.style.setProperty("--mobile-height", `${viewport.height}px`);
      }
    };
    resize();
    window.addEventListener("popstate", goBack);
    window.addEventListener("online", refreshAll);
    document.addEventListener("visibilitychange", visibility);
    viewport?.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("popstate", goBack);
      window.removeEventListener("online", refreshAll);
      document.removeEventListener("visibilitychange", visibility);
      viewport?.removeEventListener("resize", resize);
    };
  }, [refreshAll, phoneWorkspace]);

  useEffect(() => {
    if (!visible) {
      catalogLoader.current = null;
      return;
    }
    let disposed = false;
    let activeController: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const load = async () => {
      clearTimeout(timer);
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      const options = { signal: controller.signal };
      const expectedAccess = accessGeneration.current;
      const expectedCatalog = catalogGeneration.current;
      try {
        const [info, list] = await Promise.all([
          request<MobileProjectsResponse>("/projects", options),
          request<MobileSessionsResponse>("/sessions", options),
        ]);
        if (
          disposed ||
          controller.signal.aborted ||
          expectedAccess !== accessGeneration.current ||
          expectedCatalog !== catalogGeneration.current
        ) {
          return;
        }
        for (const s of list.sessions || []) archivedSessions.current.delete(s.id);
        setCatalog({
          ...info,
          sessions: (list.sessions || []).map((s) => (list.notice ? { ...s, active: false } : s)),
        });
        setGate("");
        setError(list.notice || "");
      } catch (err) {
        if (disposed || controller.signal.aborted) return;
        if (accessDenied(err)) {
          restricted(err);
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
        setCatalog(
          (previous) =>
            previous && {
              ...previous,
              sessions: previous.sessions.map((s) => ({ ...s, active: false })),
            },
        );
      }
      if (
        !disposed &&
        !controller.signal.aborted &&
        (drawer || current.tool !== "code" || !current.session)
      ) {
        timer = setTimeout(() => void load(), 5000);
      }
    };

    catalogLoader.current = () => {
      void load();
    };
    void load();
    return () => {
      disposed = true;
      catalogLoader.current = null;
      clearTimeout(timer);
      activeController?.abort();
    };
  }, [visible, restricted, current.session, current.tool, drawer]);

  const open = (project: string, session = "", push = false) => {
    const next: MobileRoute = { tool: "code", displayID: "", project, session };
    pageGeneration.current++;
    saveRoute(next, push);
    setCurrent(next);
    setError("");
  };

  const updateSession = useCallback((snapshot: MobileSession) => {
    setCatalog((old) => {
      if (!old) return old;
      const {
        id,
        workspace,
        title,
        revision,
        updated_at,
        generation,
        pinned,
        custom_title,
        metadata_set,
        active,
      } = snapshot;
      if (archivedSessions.current.has(id)) return old;
      const previous = old.sessions.find((s) => s.id === id);
      if (
        previous &&
        previous.generation === generation &&
        (previous.revision ?? 0) >= (revision ?? 0)
      ) {
        return old;
      }
      return {
        ...old,
        sessions: [
          {
            id,
            workspace,
            title,
            revision,
            updated_at,
            generation,
            pinned,
            custom_title,
            metadata_set,
            active,
          },
          ...old.sessions.filter((s) => s.id !== id),
        ],
      };
    });
  }, []);

  const projects = catalog?.projects || [];
  const project =
    projects.find((p) => p.path === current.project || p.folders?.includes(current.project)) ||
    projects[0];
  const sessions =
    catalog?.sessions
      .filter((s) => (project?.folders || [project?.path]).includes(s.workspace))
      .sort(sortSessions) || [];

  const missingSession = useCallback(() => {
    const selected = readRoute();
    drafts.current.delete(selected.session);
    const next: MobileRoute = { ...selected, session: "" };
    saveRoute(next, false);
    setCurrent(next);
    setDrawer(phoneWorkspace);
    refreshAll();
  }, [refreshAll, phoneWorkspace]);

  const mutateSession = async (
    kind: "pin" | "rename" | "archive",
    target: MobileSession,
    body: { pinned?: boolean; title?: string },
  ) => {
    if (mutationBusy.current) return;
    mutationBusy.current = true;
    setActionBusy(true);
    setSessionActionError("");
    catalogGeneration.current++;
    try {
      const result = await request<MobileSession>(
        `${sessionPath(target.id)}${kind === "archive" ? "/archive" : "/metadata"}`,
        { body },
      );
      if (kind === "archive") {
        archivedSessions.current.add(target.id);
        drafts.current.delete(target.id);
        setCatalog(
          (old) => old && { ...old, sessions: old.sessions.filter((s) => s.id !== target.id) },
        );
        if (readRoute().session === target.id) missingSession();
      } else {
        updateSession(result);
      }
      setSessionAction(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (accessDenied(err)) restricted(err);
      else if (kind === "pin") setError(message);
      else setSessionActionError(message);
    } finally {
      catalogGeneration.current++;
      mutationBusy.current = false;
      setActionBusy(false);
      refreshAll();
    }
  };

  const chooseSessionAction = (kind: "pin" | "rename" | "archive", target: MobileSession) => {
    if (mutationBusy.current) return;
    if (kind === "pin") void mutateSession(kind, target, { pinned: !target.pinned });
    else {
      setSessionActionError("");
      setSessionAction({ kind, session: target });
    }
  };

  const start = async (target: MobileProject | undefined) => {
    if (!target || createBusy.current || !catalog?.ready) return;
    createBusy.current = true;
    setCreating(true);
    setError("");
    const generation = pageGeneration.current;
    try {
      if (createRequest.current?.workspace !== target.path) {
        createRequest.current = {
          id: crypto.randomUUID(),
          workspace: target.path,
          ...(catalog.shared_sessions ? { shared: true } : {}),
        };
      }
      const created = await request<MobileSession>("/sessions", {
        body: createRequest.current,
      });
      createRequest.current = null;
      if (generation !== pageGeneration.current) return;
      updateSession(created);
      setExpanded((previous) => new Map(previous).set(target.path, true));
      open(target.path, created.id, true);
      setDrawer(false);
    } catch (err) {
      if (generation !== pageGeneration.current) return;
      const status = (err as ErrorWithStatus)?.status;
      if (status && status < 500) createRequest.current = null;
      if (accessDenied(err)) restricted(err);
      else setError(err instanceof Error ? err.message : String(err));
    } finally {
      createBusy.current = false;
      setCreating(false);
    }
  };

  const session = current.session;

  const selectTool = (tool: DisplayTool, push = true, url = "") => {
    if (tool !== current.tool || !push) {
      const id = crypto.randomUUID();
      openBrowserRequest.current = { id, url };
      const next: MobileRoute = { ...current, tool, displayID: id };
      pageGeneration.current++;
      saveRoute(next, push);
      setCurrent(next);
    }
    setDrawer(false);
  };

  const leaveDisplay = () => {
    browserControls.current?.close();
    open(current.project, session);
    setDrawer(!openBrowserRequest.current?.url);
  };

  const exitWorkspace = (): boolean => {
    if (current.displayID) leaveDisplay();
    return deviceCommand("home");
  };

  const codeNavigation = (
    <CodeNavigation
      catalog={catalog}
      project={project}
      sessions={sessions}
      current={session}
      creating={creating || actionBusy}
      onAction={chooseSessionAction}
      onProject={(path) => open(path)}
      onNew={() => void start(project)}
      formatTime={displayTime}
      onSession={(id) => {
        const match = sessions.find((item) => item.id === id);
        open(match?.workspace || project?.path || "", id, true);
        setDrawer(false);
      }}
    />
  );

  const activeTool = workspaceTools.find((entry) => entry.id === current.tool);
  const ActiveToolIcon =
    current.tool === "settings" || current.tool === "archived"
      ? Settings
      : activeTool?.icon || Terminal;

  const settingsPage = useCallback(
    (tool: "settings" | "archived") => {
      browserControls.current?.close();
      const next: MobileRoute = { tool, displayID: "", project: current.project, session: "" };
      pageGeneration.current++;
      saveRoute(next, true);
      setCurrent(next);
      setDrawer(false);
    },
    [current.project],
  );

  const leaveSettings = () => {
    if (current.tool === "archived") settingsPage("settings");
    else {
      open(current.project);
      setDrawer(true);
    }
  };

  useEffect(() => {
    const openArchives = () => settingsPage("archived");
    window.addEventListener("cage-open-archives", openArchives);
    return () => window.removeEventListener("cage-open-archives", openArchives);
  }, [settingsPage]);

  const viewDepth =
    gate || !catalog
      ? 0
      : current.tool === "archived"
        ? 2
        : current.tool === "settings" || current.displayID || session
          ? 1
          : 0;
  const routeDepthRef = useRef(viewDepth);
  const viewDirection = viewDepth >= routeDepthRef.current ? 1 : -1;
  routeDepthRef.current = viewDepth;

  const viewKey = gate
    ? "gate"
    : !catalog
      ? error
        ? "load-error"
        : "loading"
      : current.tool === "settings" || current.tool === "archived"
        ? current.tool
        : current.displayID
          ? `display:${current.displayID}`
          : session
            ? `chat:${session}`
            : phoneWorkspace
              ? "placeholder"
              : "code";

  const displayTool: DisplayTool =
    current.tool === "browser" || current.tool === "claude" || current.tool === "desktop"
      ? current.tool
      : "browser";

  return (
    <main
      className={[
        "mobile-app m-auto flex h-[min(100dvh,var(--mobile-height,100dvh))] flex-col overflow-hidden bg-paper",
        phoneWorkspace
          ? "w-full border-0"
          : "w-[min(100%,780px)] min-[800px]:border-x min-[800px]:border-ds-hairline",
        nativePhone
          ? "[--safe-bottom:0px]"
          : "pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-0 pl-[env(safe-area-inset-left)]",
      ].join(" ")}
    >
      <header className="relative z-[3] flex min-h-[52px] flex-none items-center justify-between gap-[3px] border-b border-ds-hairline bg-paper py-1 pr-[15px] pl-[7px] [@media(max-height:490px)]:min-h-[42px] [@media(max-height:490px)]:py-0">
        {phoneWorkspace ? (
          <button
            type="button"
            className="flex min-h-[44px] w-[44px] flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover [@media(max-height:490px)]:min-h-[40px]"
            aria-haspopup="dialog"
            aria-expanded={drawer}
            aria-label="展开侧栏"
            onClick={() => setDrawer(true)}
          >
            <img className="h-7 w-7 flex-none rounded-xs" src={cageLogo} alt="Lady Box" />
          </button>
        ) : (
          <a
            className="flex min-h-[44px] w-[44px] flex-none items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover [@media(max-height:490px)]:min-h-[40px]"
            href="/"
            aria-label="返回工作台"
          >
            <img className="h-7 w-7 flex-none rounded-xs" src={cageLogo} alt="Lady Box" />
          </a>
        )}
        {phoneWorkspace && (current.tool === "browser" || current.tool === "claude") && (
          <div className="min-w-0 flex-1" ref={setAddressSlot} />
        )}
        <div
          className={`ml-auto flex min-w-0 items-center justify-end gap-1 ${
            phoneWorkspace && (current.tool === "browser" || current.tool === "claude")
              ? "flex-none"
              : "flex-1"
          }`}
        >
          {phoneWorkspace ? (
            <AnimatePresence mode="wait" initial={false}>
              <m.span
                key={current.tool || "code"}
                className="flex flex-none items-center justify-center"
                role="img"
                aria-label={activeTool?.name || "Claude Code"}
                initial={{ opacity: 0, scale: 0.88 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.88 }}
                transition={{ duration: 0.14, ease: MOTION_EASE }}
              >
                <ActiveToolIcon size={19} aria-hidden="true" />
              </m.span>
            </AnimatePresence>
          ) : (
            <div className="flex min-w-0 items-center gap-2 text-[13px] text-muted">
              <Monitor size={16} className="flex-none" />
              <span className="truncate">{catalog?.host || "连接电脑"}</span>
            </div>
          )}
        </div>
      </header>
      <AnimatePresence mode="wait" initial={false} custom={viewDirection}>
        <m.div
          key={viewKey}
          custom={viewDirection}
          className="flex min-h-0 w-full flex-1 flex-col"
          initial={{ opacity: 0, x: viewDirection * 14 }}
          animate={{ opacity: 1, x: 0, transition: { duration: 0.19, ease: MOTION_EASE } }}
          exit={{
            opacity: 0,
            x: viewDirection * -10,
            transition: { duration: 0.12, ease: MOTION_EASE },
          }}
        >
          {gate ? (
            <Notice onRetry={refreshAll}>{gate}</Notice>
          ) : !catalog ? (
            <section className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-6 min-[800px]:px-7">
              {error ? (
                <Notice onRetry={refreshAll}>{error}</Notice>
              ) : (
                <Empty icon={LoaderCircle} title="正在读取项目…" />
              )}
            </section>
          ) : current.tool === "settings" || current.tool === "archived" ? (
            <section
              className="flex min-h-0 flex-1 flex-col gap-[14px] overflow-y-auto px-4 pt-4 pb-6 min-[800px]:px-7"
              aria-label="会话设置"
            >
              <div className="flex items-center gap-[10px]">
                <button
                  type="button"
                  className="-ml-[10px] flex min-h-[44px] cursor-pointer items-center justify-center gap-[7px] rounded-sm border border-transparent bg-transparent px-3 text-[14px] font-[560] transition-colors hover:bg-hover"
                  onClick={leaveSettings}
                >
                  <ArrowLeft size={16} />
                  {current.tool === "archived" ? "返回设置" : "返回会话"}
                </button>
                {current.tool === "settings" && (
                  <h1 className="m-0 text-[19px] leading-[1.3] font-[620] tracking-[-0.015em] text-strong">
                    设置
                  </h1>
                )}
              </div>
              {current.tool === "archived" ? (
                <ArchivedSessions
                  request={request}
                  ready={catalog.ready}
                  onRestored={(id: string) => {
                    archivedSessions.current.delete(id);
                    refreshAll();
                  }}
                />
              ) : (
                <div className="grid max-w-[520px] gap-3">
                  <div className="rounded-lg border border-ds-card-border bg-ds-card px-4 py-1.5">
                    <div className="flex items-center justify-between gap-3 border-b border-ds-hairline py-[10px] text-[13px]">
                      <span className="text-muted">连接主机</span>
                      <strong className="truncate font-[560] text-strong">
                        {catalog.host || "已连接电脑"}
                      </strong>
                    </div>
                    <div className="flex items-center justify-between gap-3 border-b border-ds-hairline py-[10px] text-[13px]">
                      <span className="text-muted">环境状态</span>
                      <strong className="truncate font-[560] text-strong">
                        {catalog.ready ? "运行中" : "未启动"}
                      </strong>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-[10px] text-[13px]">
                      <span className="text-muted">已授权项目</span>
                      <strong className="truncate font-[560] text-strong">
                        {projects.length} 个
                      </strong>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="flex min-h-[44px] w-full cursor-pointer items-center justify-start gap-[7px] rounded-lg border border-ds-card-border bg-ds-card px-4 text-[14px] font-[560] transition-colors hover:bg-hover"
                    aria-label="已归档会话"
                    onClick={() => settingsPage("archived")}
                  >
                    <Archive size={16} aria-hidden="true" />
                    <span>已归档会话</span>
                  </button>
                </div>
              )}
            </section>
          ) : current.displayID ? (
            <RemoteDisplay
              controls={browserControls}
              key={current.displayID}
              id={current.displayID}
              tool={displayTool}
              addressSlot={addressSlot}
              start={openBrowserRequest.current?.id === current.displayID}
              initialURL={openBrowserRequest.current?.url || ""}
              visible={visible}
              onBack={leaveDisplay}
              onReopen={() => selectTool(displayTool, false, openBrowserRequest.current?.url || "")}
            />
          ) : session ? (
            <Chat
              key={session}
              id={session}
              drafts={drafts.current}
              ready={catalog.ready}
              visible={visible}
              registerRefresh={(fn) => {
                sessionRefreshCallbacks.current.add(fn);
                return () => sessionRefreshCallbacks.current.delete(fn);
              }}
              onOpenWeb={(url) => selectTool("browser", true, url)}
              onDenied={restricted}
              onMissing={missingSession}
              onSnapshot={updateSession}
              onBack={phoneWorkspace ? undefined : () => open(current.project)}
            />
          ) : phoneWorkspace ? (
            <div className="grid flex-1 place-content-center justify-items-center gap-[14px] p-4 text-center text-muted">
              <Terminal size={28} />
              <p className="m-0">{project ? "在侧栏选择或新建会话" : "请选择远程工具"}</p>
            </div>
          ) : (
            <section className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-6 min-[800px]:px-7">
              {error && <Notice onRetry={refreshAll}>{error}</Notice>}
              {codeNavigation}
            </section>
          )}
        </m.div>
      </AnimatePresence>
      {phoneWorkspace && (
        <WorkspaceDrawer
          open={drawer}
          active={current.tool}
          name={catalog?.host || devices.devices.find((d) => d.id === devices.current)?.name}
          onClose={() => setDrawer(false)}
          onTool={selectTool}
          onSettings={() => settingsPage("settings")}
          nativePhone={nativePhone}
          onExit={exitWorkspace}
        >
          {error && <Notice onRetry={refreshAll}>{error}</Notice>}
          {gate ? (
            <Notice onRetry={refreshAll}>{gate}</Notice>
          ) : (
            <ProjectTree
              catalog={catalog}
              projectPath={current.project}
              sessionID={current.tool === "code" ? session : ""}
              creating={creating || actionBusy}
              onNew={(proj) => void start(proj)}
              onAction={chooseSessionAction}
              onSession={(path, id) => {
                open(path, id, true);
                setDrawer(false);
              }}
              expanded={expanded}
              toggle={(path, next) => setExpanded((previous) => new Map(previous).set(path, next))}
            />
          )}
        </WorkspaceDrawer>
      )}
      {sessionAction && (
        <SessionActionDialog
          key={sessionAction.kind + sessionAction.session.id}
          action={sessionAction}
          busy={actionBusy}
          error={sessionActionError}
          onCancel={() => setSessionAction(null)}
          onSubmit={(body) => void mutateSession(sessionAction.kind, sessionAction.session, body)}
        />
      )}
    </main>
  );
}

interface ChatProps {
  id: string;
  drafts: Map<string, DraftEntry>;
  ready: boolean;
  visible: boolean;
  registerRefresh: (fn: () => void) => () => void;
  onOpenWeb: (url: string) => void;
  onDenied: (error: unknown) => void;
  onMissing: () => void;
  onSnapshot: (snapshot: MobileSession) => void;
  onBack?: () => void;
}

function Chat({
  id,
  drafts,
  ready,
  visible,
  registerRefresh,
  onOpenWeb,
  onDenied,
  onMissing,
  onSnapshot,
  onBack,
}: ChatProps) {
  const [session, setSession] = useState<MobileSession | null>(null);
  const [readError, setReadError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [actionError, setActionError] = useState("");
  const [readProgress, setReadProgress] = useState("");
  const [connectionProgress, setConnectionProgress] = useState("");
  const [sendProgress, setSendProgress] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [draft, setDraft] = useState(() => drafts.get(id)?.text || "");
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(() => Boolean(drafts.get(id)?.pending));
  const [approvalFeedback, setApprovalFeedback] = useState<ApprovalFeedback | null>(null);
  const checkApproval = useRef<ApprovalFeedback | null>(null);
  const readFailures = useRef(0);
  const live = useRef(true);
  const latest = useRef<MobileSession | null>(null);
  const submission = useRef<PendingMessage | null>(drafts.get(id)?.pending || null);
  const actionBusy = useRef(false);
  const transcript = useRef<HTMLElement>(null);
  const transcriptContext = useMemo(() => ({ sessionID: id, openWeb: onOpenWeb }), [id, onOpenWeb]);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const pollNowRef = useRef<(() => void) | null>(null);
  const recoverNowRef = useRef<(() => void) | null>(null);
  const connectNowRef = useRef<(() => void) | null>(null);
  const last = session?.turns?.at(-1);
  const running = activeStatus(last?.status);

  const resizeComposer = useCallback(() => {
    const input = composerInput.current;
    if (!input) return;
    input.style.height = "24px";
    input.style.height = `${Math.min(input.scrollHeight, 144)}px`;
  }, []);

  useEffect(() => {
    live.current = true;
    resizeComposer();
    return () => {
      live.current = false;
    };
  }, [resizeComposer]);

  const accept = useCallback(
    (snapshot: MobileSession, expectedGeneration?: number) => {
      if (!live.current || snapshot?.id !== id) return;
      const current = latest.current;
      if (
        current &&
        snapshot.generation !== current.generation &&
        expectedGeneration !== current.generation
      ) {
        return;
      }
      if (
        submission.current &&
        (snapshot.acknowledged_request_id === submission.current.request_id ||
          snapshot.turns?.some((turn) => turn.id === submission.current?.request_id))
      ) {
        drafts.delete(id);
        submission.current = null;
        setUncertain(false);
        setDraft("");
        setActionError("");
        setSendProgress("");
      }
      if (
        current &&
        snapshot.generation === current.generation &&
        (snapshot.revision ?? 0) < (current.revision ?? 0)
      ) {
        return;
      }
      latest.current = snapshot;
      setSession(snapshot);
      onSnapshot(snapshot);
      if (follow.current && transcript.current) {
        requestAnimationFrame(() => {
          if (follow.current && transcript.current) {
            transcript.current.scrollTop = transcript.current.scrollHeight;
          }
        });
      }
      const pending = snapshot.turns?.at(-1)?.approval?.id;
      if (checkApproval.current && pending !== checkApproval.current.id) {
        checkApproval.current = null;
      }
      setApprovalFeedback((old) => (old?.id === pending ? old : null));
    },
    [id, drafts, onSnapshot],
  );

  const fetchSession = useCallback(
    async (signal: AbortSignal, incremental: boolean): Promise<number | null> => {
      const checking = checkApproval.current;
      const generation = latest.current?.generation;
      const after =
        incremental && !checking && latest.current
          ? `?after=${encodeURIComponent(String(latest.current.revision ?? 0))}${
              generation ? `&epoch=${encodeURIComponent(String(generation))}` : ""
            }`
          : "";
      try {
        const snapshot = await request<MobileSession | null>(sessionPath(id) + after, { signal });
        if (signal.aborted || !live.current) return null;
        if (snapshot) accept(snapshot, generation);
        if (
          snapshot &&
          checking &&
          checkApproval.current === checking &&
          latest.current?.turns?.at(-1)?.approval?.id === checking.id
        ) {
          checkApproval.current = null;
          setApprovalFeedback({
            id: checking.id,
            message: "主机仍在等待这次审批。请核对参数后再次选择。",
          });
        }
        setReadError("");
        readFailures.current = 0;
        setReadProgress("");
        return activeStatus(latest.current?.turns?.at(-1)?.status) ? 1000 : 4000;
      } catch (err) {
        if (signal.aborted || !live.current) return null;
        const status = (err as ErrorWithStatus)?.status;
        if (accessDenied(err)) onDenied(err);
        else if (status === 404 || status === 410) onMissing();
        else if (retryableSessionError(err) && ++readFailures.current <= sessionRetryLimit) {
          setReadError("");
          setReadProgress(
            `${sessionFailureMessage(err)} 正在自动重连（${readFailures.current}/${sessionRetryLimit}）…`,
          );
          return sessionRetryDelay(readFailures.current);
        } else {
          setReadProgress("");
          setReadError(
            sessionFailureMessage(err) +
              (retryableSessionError(err) ? " 已自动重连5次，仍未恢复。可以稍后再次连接。" : ""),
          );
        }
        return null;
      }
    },
    [id, accept, onDenied, onMissing],
  );

  useEffect(() => {
    if (!visible || uncertain) {
      pollNowRef.current = null;
      return;
    }
    let disposed = false;
    let activeController: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let incremental = false;

    const poll = async (resetIncremental = false) => {
      clearTimeout(timer);
      activeController?.abort();
      if (resetIncremental) incremental = false;
      const controller = new AbortController();
      activeController = controller;
      const delay = await fetchSession(controller.signal, incremental);
      incremental = true;
      if (!disposed && !controller.signal.aborted && delay != null) {
        timer = setTimeout(() => void poll(), delay);
      }
    };

    pollNowRef.current = () => {
      void poll();
    };
    void poll();
    return () => {
      disposed = true;
      pollNowRef.current = null;
      clearTimeout(timer);
      activeController?.abort();
    };
  }, [fetchSession, visible, uncertain]);

  useEffect(() => {
    if (!uncertain || !visible || !ready) {
      recoverNowRef.current = null;
      return;
    }
    let disposed = false;
    let activeController: AbortController | null = null;

    const startRecovery = () => {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      setConfirming(true);
      setActionError("");
      setReadError("");
      setReadProgress("");
      const recovering = recoverPendingMessage({
        signal: controller.signal,
        pending: () => submission.current,
        progress: (attempt) =>
          setSendProgress(`正在重连并确认消息是否送达（${attempt}/${sessionRetryLimit}）…`),
        read: async () => {
          const generation = latest.current?.generation;
          const snapshot = await request<MobileSession>(sessionPath(id), {
            signal: controller.signal,
          });
          if (!controller.signal.aborted) {
            accept(snapshot, generation);
            setReadError("");
            setReadProgress("");
            readFailures.current = 0;
          }
          return latest.current;
        },
        send: async (message) => {
          const generation = latest.current?.generation;
          const snapshot = await request<MobileSession>(`${sessionPath(id)}/messages`, {
            body: message,
            signal: controller.signal,
          });
          if (!controller.signal.aborted) accept(snapshot, generation);
        },
      });
      void recovering
        .then((confirmed) => {
          if (!disposed && !controller.signal.aborted && !confirmed) {
            setActionError(
              "消息是否送达仍未确认。已自动重连5次，原消息已保留。再次连接后会继续确认，避免重复执行。",
            );
          }
        })
        .catch((err) => {
          if (disposed || controller.signal.aborted) return;
          const status = (err as ErrorWithStatus)?.status;
          if (accessDenied(err)) onDenied(err);
          else if (status === 404 || status === 410) onMissing();
          else setActionError(sessionFailureMessage(err));
        })
        .finally(() => {
          if (!disposed && !controller.signal.aborted) {
            setConfirming(false);
            setSendProgress("");
          }
        });
    };

    recoverNowRef.current = startRecovery;
    startRecovery();
    return () => {
      disposed = true;
      recoverNowRef.current = null;
      activeController?.abort();
      setConfirming(false);
      setSendProgress("");
    };
  }, [id, uncertain, visible, ready, accept, onDenied, onMissing]);

  const needsConnection = Boolean(
    ready && visible && session?.terminal_available && session.can_send === false,
  );

  useEffect(() => {
    if (!needsConnection) {
      connectNowRef.current = null;
      setConnectionError("");
      setConnectionProgress("");
      return;
    }
    let disposed = false;
    let activeController: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const startConnect = () => {
      clearTimeout(timer);
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      setConnectionError("");
      let started = Date.now();
      let failures = 0;
      const connect = async () => {
        let delay = 1000;
        try {
          const generation = latest.current?.generation;
          const snapshot = await request<MobileSession | null>(`${sessionPath(id)}/open`, {
            body: { automatic: true },
            signal: controller.signal,
          });
          if (disposed || controller.signal.aborted) return;
          if (snapshot) accept(snapshot, generation);
          failures = 0;
          setConnectionProgress("");
          if (snapshot?.can_send) return;
          if (snapshot?.connection_waiting) started = Date.now();
          if (!snapshot?.connection_waiting && Date.now() - started > 60000) {
            setConnectionError("会话连接暂未就绪，请重试。");
            return;
          }
        } catch (err) {
          if (disposed || controller.signal.aborted) return;
          const status = (err as ErrorWithStatus)?.status;
          if (accessDenied(err)) {
            onDenied(err);
            return;
          }
          if (retryableSessionError(err) && ++failures <= sessionRetryLimit) {
            setConnectionProgress(`正在恢复会话连接（${failures}/${sessionRetryLimit}）…`);
            delay = sessionRetryDelay(failures);
          } else if (status !== 409 || Date.now() - started > 60000) {
            setConnectionProgress("");
            setConnectionError(
              sessionFailureMessage(err) +
                (retryableSessionError(err) ? " 已自动重连5次，可以稍后再次连接。" : ""),
            );
            return;
          }
        }
        if (!disposed && !controller.signal.aborted) {
          timer = setTimeout(() => void connect(), delay);
        }
      };
      void connect();
    };

    connectNowRef.current = startConnect;
    startConnect();
    return () => {
      disposed = true;
      connectNowRef.current = null;
      activeController?.abort();
      clearTimeout(timer);
    };
  }, [id, needsConnection, accept, onDenied]);

  const triggerReload = useCallback(() => {
    pollNowRef.current?.();
    recoverNowRef.current?.();
    connectNowRef.current?.();
  }, []);

  useEffect(() => registerRefresh(triggerReload), [registerRefresh, triggerReload]);

  const retry = () => {
    readFailures.current = 0;
    setReadError("");
    setConnectionError("");
    triggerReload();
  };

  const send = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (
      actionBusy.current ||
      confirming ||
      readProgress ||
      readError ||
      running ||
      !ready ||
      !session ||
      session.single_turn ||
      session.can_send === false ||
      !draft.trim()
    ) {
      return;
    }
    actionBusy.current = true;
    setBusy(true);
    setActionError("");
    setSendProgress("正在发送消息…");
    try {
      follow.current = true;
      const generation = latest.current?.generation;
      submission.current ||= { request_id: crypto.randomUUID(), text: draft.trim() };
      drafts.set(id, { text: draft, pending: submission.current });
      const snapshot = await request<MobileSession>(`${sessionPath(id)}/messages`, {
        body: submission.current,
      });
      if (live.current) {
        accept(snapshot, generation);
        resizeComposer();
        pollNowRef.current?.();
      }
    } catch (err) {
      if (!live.current) return;
      if (accessDenied(err)) onDenied(err);
      else if (submission.current) {
        const status = (err as ErrorWithStatus)?.status;
        const unknown = !status || status >= 500;
        if (!unknown) {
          submission.current = null;
          drafts.set(id, { text: draft });
        }
        setUncertain(unknown);
        setActionError(unknown ? "" : err instanceof Error ? err.message : String(err));
        if (!unknown) setSendProgress("");
        if (unknown) recoverNowRef.current?.();
      }
    } finally {
      actionBusy.current = false;
      if (live.current) setBusy(false);
    }
  };

  const stop = async () => {
    if (actionBusy.current || last?.status !== "running") return;
    actionBusy.current = true;
    setBusy(true);
    setActionError("");
    const generation = latest.current?.generation;
    try {
      const snapshot = await request<MobileSession>(`${sessionPath(id)}/stop`, {
        body: { request_id: last.id },
      });
      accept(snapshot, generation);
    } catch (err) {
      if (!live.current) return;
      if (accessDenied(err)) onDenied(err);
      else {
        setActionError(err instanceof Error ? err.message : String(err));
        triggerReload();
      }
    } finally {
      actionBusy.current = false;
      if (live.current) setBusy(false);
    }
  };

  const decide = async (turnId: string, approvalId: string, allow: boolean) => {
    const turn = latest.current?.turns?.at(-1);
    if (
      actionBusy.current ||
      checkApproval.current?.id === approvalId ||
      turn?.id !== turnId ||
      turn?.status !== "running" ||
      turn.approval?.id !== approvalId
    ) {
      return;
    }
    actionBusy.current = true;
    setBusy(true);
    setApprovalFeedback(null);
    try {
      const generation = latest.current?.generation;
      const snapshot = await request<MobileSession>(`${sessionPath(id)}/approval`, {
        body: { request_id: turnId, approval_id: approvalId, allow },
      });
      accept(snapshot, generation);
    } catch (err) {
      if (!live.current) return;
      const status = (err as ErrorWithStatus)?.status;
      if (accessDenied(err)) onDenied(err);
      else if (latest.current?.turns?.at(-1)?.approval?.id === approvalId) {
        const checking: ApprovalFeedback = {
          id: approvalId,
          checking: true,
          message:
            status === 409
              ? "这次请求的状态已变化，正在重新读取。"
              : "审批结果尚未确认，正在重新读取主机状态。",
        };
        checkApproval.current = checking;
        setApprovalFeedback(checking);
        retry();
      }
    } finally {
      actionBusy.current = false;
      if (live.current) setBusy(false);
    }
  };

  const sendDisabled =
    busy ||
    confirming ||
    Boolean(readProgress) ||
    Boolean(readError) ||
    !ready ||
    !session ||
    Boolean(session.single_turn) ||
    session.can_send === false ||
    !draft.trim();
  const stopDisabled = busy || last?.status !== "running";

  return (
    <>
      <section className="flex-none border-b border-ds-hairline px-4 py-3 min-[800px]:px-7 [@media(max-height:490px)]:py-[5px]">
        <div className="flex items-center justify-between gap-3">
          {onBack && (
            <button
              type="button"
              className="-ml-2 flex min-h-[32px] w-8 flex-none cursor-pointer items-center justify-center rounded-pill border border-transparent bg-transparent p-0 transition-colors hover:bg-hover"
              aria-label="返回会话列表"
              onClick={onBack}
            >
              <ArrowLeft size={18} />
            </button>
          )}
          <h1 className="m-0 flex-1 truncate text-[17px] leading-[1.3] font-[620] tracking-[-0.02em] text-strong">
            {session?.title || "Claude Code 会话"}
          </h1>
          {session && (
            <StatusBadge
              value={last?.status}
              awaitingApproval={last?.status === "running" && Boolean(last.approval)}
            />
          )}
        </div>
        {session && (
          <p className="m-0 mt-1 truncate text-[13px] leading-[1.65] text-muted">
            {session.workspace}
          </p>
        )}
      </section>
      {!uncertain && (readError || connectionError) && (
        <Notice onRetry={retry} label="再次连接">
          {readError || connectionError}
        </Notice>
      )}
      {session && <SessionAccount id={id} request={request} onChanged={triggerReload} compact />}
      {(sendProgress || connectionProgress || readProgress) && (
        <p
          className="m-0 px-4 py-1 text-[13px] leading-[1.65] text-muted [overflow-wrap:anywhere]"
          role="status"
        >
          {sendProgress || connectionProgress || readProgress}
        </p>
      )}
      {session?.connection_notice && <Notice>{session.connection_notice}</Notice>}
      {session?.history_truncated && (
        <p className="m-0 px-4 py-1 text-[13px] leading-[1.65] text-muted [overflow-wrap:anywhere]">
          仅显示部分历史记录
        </p>
      )}
      <section
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-[19px] pt-[18px] pb-[26px] min-[800px]:px-7"
        ref={transcript}
        aria-label="会话消息"
        onScroll={(e) => {
          const box = e.currentTarget;
          follow.current = box.scrollHeight - box.scrollTop - box.clientHeight < 64;
        }}
      >
        {!session && !readError && <Empty icon={LoaderCircle} title="正在读取会话…" />}
        {session && !session.turns?.length && <Empty icon={Terminal} title="发送第一条消息" />}
        <TranscriptContext.Provider value={transcriptContext}>
          <AnimatePresence initial={false}>
            {session?.turns?.map((turn) => (
              <m.div
                key={turn.id}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.2, ease: MOTION_EASE }}
              >
                <article
                  className="mb-5 ms-[clamp(12px,8%,64px)] flex justify-end [overflow-wrap:anywhere] [&:has(.claude-record:first-child)]:ms-0"
                  aria-label="你的消息"
                >
                  <MessageBody text={turn.prompt} isUser />
                </article>
                <article className="mb-5 [overflow-wrap:anywhere]" aria-label="回复">
                  <ToolActivity tools={turn.tools} />
                  {turn.text && <MessageBody text={turn.text} />}
                  {turn.truncated && (
                    <p className="m-0 text-[13px] leading-[1.65] text-muted">输出已截断</p>
                  )}
                  {!turn.text && !turn.approval && activeStatus(turn.status) && (
                    <p className="m-0 text-[13px] leading-[1.65] text-muted">等待输出…</p>
                  )}
                  <AnimatePresence>
                    {turn.id === last?.id && turn.status === "running" && turn.approval?.id && (
                      <Approval
                        key={turn.approval.id}
                        approval={turn.approval}
                        busy={busy}
                        feedback={
                          approvalFeedback?.id === turn.approval.id ? approvalFeedback : null
                        }
                        onDecide={(allow) => void decide(turn.id, turn.approval?.id || "", allow)}
                      />
                    )}
                  </AnimatePresence>
                  {turn.error && (
                    <div className="mt-1.5 whitespace-pre-wrap text-[14px] leading-[1.55] text-danger [overflow-wrap:anywhere]">
                      {turn.error}
                    </div>
                  )}
                  {(turn.denied_tools?.length ?? 0) > 0 && (
                    <div className="mt-1.5 whitespace-pre-wrap text-[14px] leading-[1.55] text-muted [overflow-wrap:anywhere]">
                      以下工具需要授权，本次调用已拒绝。
                      <span className="block font-mono">{turn.denied_tools?.join("、")}</span>
                    </div>
                  )}
                  {(turn.status === "failed" ||
                    turn.status === "interrupted" ||
                    turn.status === "stopped") && (
                    <p className="m-0 text-[13px] leading-[1.65] text-muted">
                      {labels[turn.status]}
                    </p>
                  )}
                </article>
              </m.div>
            ))}
          </AnimatePresence>
        </TranscriptContext.Provider>
      </section>
      <form
        className="flex-none bg-paper px-[14px] pt-2 pb-[max(12px,var(--safe-bottom,env(safe-area-inset-bottom)))] [@media(max-height:490px)]:pt-[5px]"
        onSubmit={send}
      >
        {actionError && (
          <div className="mb-2">
            <Notice onRetry={uncertain ? retry : undefined} label="再次连接">
              {actionError}
            </Notice>
          </div>
        )}
        {session?.single_turn && (
          <p className="m-0 mb-2 text-[13px] leading-[1.65] text-muted">
            当前仅支持单轮会话，请新建会话继续
          </p>
        )}
        {!ready && (
          <p className="m-0 mb-2 text-[13px] leading-[1.65] text-muted">电脑端环境未启动</p>
        )}
        <div className="flex min-h-[48px] items-end gap-2 rounded-xl border border-ds-card-border bg-ds-card py-[5px] pr-1.5 pl-4 shadow-sm transition-colors focus-within:border-focus focus-within:bg-paper focus-within:shadow-[0_0_0_3px_color-mix(in_srgb,var(--focus)_14%,transparent),var(--shadow-sm)]">
          <textarea
            ref={composerInput}
            className="my-1.5 block h-6 w-full min-w-0 flex-1 resize-none border-0 bg-transparent p-0 text-[15.5px] leading-[22px] text-ink outline-none placeholder:text-muted"
            aria-label="消息"
            rows={1}
            placeholder="给 Claude Code 发消息"
            value={draft}
            disabled={!session || Boolean(session.single_turn) || !ready || uncertain || busy}
            onChange={(e) => {
              const value = e.target.value;
              if (value) drafts.set(id, { text: value });
              else drafts.delete(id);
              setDraft(value);
              requestAnimationFrame(resizeComposer);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {running ? (
            <m.button
              data-press-handled="true"
              whileTap={!stopDisabled ? { scale: 0.88 } : undefined}
              transition={SPRING_PRESS}
              type="button"
              className="flex h-9 w-9 flex-[0_0_36px] cursor-pointer items-center justify-center rounded-full border border-transparent bg-focus p-0 text-accent-ink transition-colors hover:enabled:bg-[color-mix(in_srgb,var(--focus)_88%,var(--strong))] disabled:cursor-default disabled:border-ds-card-border disabled:bg-ds-control-bg disabled:text-muted"
              aria-label={last?.status === "stopping" ? "正在停止" : "停止运行"}
              title={last?.status === "stopping" ? "正在停止" : "停止运行"}
              disabled={stopDisabled}
              onClick={() => void stop()}
            >
              <Square size={15} />
            </m.button>
          ) : (
            <m.button
              data-press-handled="true"
              whileTap={!sendDisabled ? { scale: 0.88 } : undefined}
              transition={SPRING_PRESS}
              type="submit"
              className="flex h-9 w-9 flex-[0_0_36px] cursor-pointer items-center justify-center rounded-full border border-transparent bg-focus p-0 text-accent-ink transition-colors hover:enabled:bg-[color-mix(in_srgb,var(--focus)_88%,var(--strong))] disabled:cursor-default disabled:border-ds-card-border disabled:bg-ds-control-bg disabled:text-muted"
              aria-label={uncertain ? "再次尝试发送" : "发送"}
              title={uncertain ? "再次尝试发送" : "发送"}
              disabled={sendDisabled}
            >
              <ArrowUp size={18} />
            </m.button>
          )}
        </div>
      </form>
    </>
  );
}

function Approval({
  approval,
  busy,
  feedback,
  onDecide,
}: {
  approval: MobileApproval;
  busy: boolean;
  feedback: ApprovalFeedback | null;
  onDecide: (allow: boolean) => void;
}) {
  let input: string | null = null;
  if (approval.input && typeof approval.input === "object" && !Array.isArray(approval.input)) {
    try {
      // Keep direction-control characters visible when reviewing command text.
      input = JSON.stringify(approval.input, null, 2).replace(
        /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
        (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
    } catch {
      /* An unreadable argument object cannot be approved. */
    }
  }
  return (
    <m.section
      className="mt-[10px] rounded-lg border border-ds-card-border bg-ds-card px-4 py-[14px] shadow-xs"
      aria-label="工具审批"
      initial={{ opacity: 0, y: 8, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -4, scale: 0.98 }}
      transition={SPRING_MODAL}
    >
      <h2 className="m-0 text-[16px] leading-[1.4] font-semibold text-strong">
        允许使用 {approval.tool}？
      </h2>
      {input === null ? (
        <p className="m-0 mt-1 text-[13px] leading-[1.65] text-muted">
          无法显示完整参数，请拒绝或重新读取。
        </p>
      ) : (
        <section aria-label={approval.preview ? "工具参数预览" : "完整工具参数"}>
          <pre className="my-2 max-h-[min(15rem,32vh)] overflow-auto whitespace-pre-wrap rounded-sm border border-ds-card-border bg-paper px-3 py-[10px] font-mono text-[13px] leading-[1.55] [overflow-wrap:anywhere]">
            {input}
          </pre>
        </section>
      )}
      {approval.preview && (
        <p className="m-0 text-[13px] leading-[1.65] text-muted">
          参数为预览片段，完整内容请到电脑确认
        </p>
      )}
      {feedback && (
        <p className="m-0 mt-1 text-[13px] leading-[1.65] text-muted" role="status">
          {feedback.message}
        </p>
      )}
      <div className="mt-[10px] flex flex-wrap justify-end gap-2">
        <button
          type="button"
          className="flex min-h-[44px] cursor-pointer items-center justify-center gap-[7px] rounded-pill border border-ds-card-border bg-paper px-3 text-[14px] font-[560] transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-48"
          disabled={busy || feedback?.checking}
          onClick={() => onDecide(false)}
        >
          拒绝
        </button>
        <button
          type="button"
          className="flex min-h-[44px] cursor-pointer items-center justify-center gap-[7px] rounded-pill border border-transparent bg-focus px-3 text-[14px] font-[560] text-accent-ink transition-colors hover:enabled:bg-[color-mix(in_srgb,var(--focus)_88%,var(--strong))] disabled:cursor-default disabled:border-[color-mix(in_srgb,var(--focus)_20%,var(--line))] disabled:bg-[color-mix(in_srgb,var(--focus)_14%,var(--chrome))] disabled:text-[color-mix(in_srgb,var(--ink)_70%,var(--paper))]"
          disabled={busy || feedback?.checking || input === null}
          onClick={() => onDecide(true)}
        >
          允许一次
        </button>
      </div>
    </m.section>
  );
}

const rootElement = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootElement) {
  createRoot(rootElement).render(
    <QueryClientProvider client={queryClient}>
      <MotionRoot reducedMotion="user">
        <IconHints />
        <MobileApp />
      </MotionRoot>
    </QueryClientProvider>,
  );
}
