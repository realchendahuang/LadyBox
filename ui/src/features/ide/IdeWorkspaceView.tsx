import { useQueryClient } from "@tanstack/react-query";
import {
  type ChangeEvent,
  type MutableRefObject,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { normalizeURL, writeClipboard } from "../../api";
import {
  closeSecureLogin,
  getSecureLoginStatus,
  openSecureLogin,
  type SecureLoginSource,
} from "../../api/secure-login";
import type { DownloadItem } from "../../browser-downloads";
import type { ClaudeAccountProfile, ClaudeExitNode } from "../../claude-accounts";
import { AnimatePresence, MOTION_EASE, m } from "../../motion";
import { type FailClosedBlockReason, isNativeBrowserAvailable } from "../../native-browser";
import { isGuestLocalURL } from "../../safety-state";
import {
  DEFAULT_BROWSER_DRAWER_WIDTH,
  MAX_BROWSER_DRAWER_WIDTH,
  MIN_BROWSER_DRAWER_WIDTH,
  useIdeStore,
} from "../../stores/ide";
import { type BrowserTabLayout, useWorkbenchStore } from "../../stores/workbench";
import type { WorkspaceTab } from "../../stores/workspace";
import type { WorkbenchRemoteHandle } from "../../types/workbench";
import { useWindowVisibility } from "../../window-visibility";
import { projectName } from "../../workspace-state";
import { BrowserPane } from "../browser/BrowserPane";
import type { ClaudeProvidersState, ProviderActiveMode } from "../providers/types";
import { IdeDiffDrawer } from "./IdeDiffDrawer";
import { IdeDropOverlay } from "./IdeDropOverlay";
import { IdeHandoffPopover } from "./IdeHandoffPopover";
import { IdeHeader } from "./IdeHeader";
import { IdeSidebar } from "./IdeSidebar";
import { IdeViewportPool, type IdeViewportPoolHandle } from "./IdeViewportPool";
import {
  browserCaptureFeedback,
  type IdeHandoffResponse,
  type IdeStatus,
  ideCreateHandoff,
  ideDiffQueryKey,
  ideRevertDiffFile,
  ideUploadAttachment,
  useIdeProjectDiff,
  useIdeSessions,
  useIdeWorkspace,
} from "./useIdeWorkspace";

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof blob.arrayBuffer === "function") {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    const chunks: string[] = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
    }
    return btoa(chunks.join(""));
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = res.indexOf(",");
      resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
    reader.readAsDataURL(blob);
  });
}

function extensionForMime(mime: string): string {
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  if (mime === "image/svg+xml") return "svg";
  return "png";
}

export interface IdeWorkspaceRegisteredActions {
  newConversation: (project?: string) => void;
  toggleLayoutMode: () => void;
  toggleTerminal: (project?: string) => void;
  newTerminal: (project?: string) => void;
  selectProject: (project: string) => void;
  openSession: (project: string, sessionId: string) => void;
  captureBrowserFeedback: () => void;
  toggleDiffDrawer: () => void;
  openHandoff: () => void;
  attachImage: () => void;
}

export interface IdeWorkspaceViewProps {
  ideStatus: IdeStatus | undefined;
  selectedProject: string;
  sidebarCollapsed: boolean;
  settingsOpen: boolean;
  /** False when user temporarily switches to Classic Mode while keeping warm iframes mounted. */
  workspaceVisible?: boolean;
  ready: boolean;
  running?: boolean;
  busy: boolean;
  keyboard?: "mac" | "native";
  systemClipboard?: boolean;
  setupProxy?: boolean;
  networkMode?: string;
  accountSignedIn?: boolean;
  accountsLoaded?: boolean;
  accounts: readonly ClaudeAccountProfile[];
  exitNodes?: readonly ClaudeExitNode[];
  onAtomicSwitchAccount?: (accountId: string) => Promise<unknown>;
  providersState?: ClaudeProvidersState;
  providerSwitching?: boolean;
  modelSwitching?: boolean;
  onActivateProvider?: (providerId: string) => Promise<unknown>;
  onSwitchProviderModel?: (providerId: string, model: string) => unknown;
  onRefreshProviders?: () => void;
  onManageProviders?: () => void;
  onConfigureProxy?: () => void;
  onOpenSafety?: () => void;
  browserTabs: readonly WorkspaceTab[];
  browserTabLayout?: BrowserTabLayout;
  downloads?: DownloadItem[];
  activeBrowserTabId?: string;
  browserBack?: boolean;
  browserForward?: boolean;
  remoteRef?: MutableRefObject<WorkbenchRemoteHandle | null>;
  onBrowserAction?: (path: string, body?: Record<string, unknown>) => unknown;
  onNewBrowserTab?: () => void;
  onNewIncognitoBrowserTab?: () => void;
  onCloseBrowserTab?: (tab: WorkspaceTab) => void;
  onNavigateBrowser?: (tabId: string, address: string) => void;
  onSelectBrowserTab?: (tabId: string) => void;
  onOpenBrowserSettings?: (section?: string) => void;
  onOpenProject: () => void;
  onCreateProject?: () => void;
  onManageProject?: (project: string, action?: "edit" | "remove") => void;
  onActiveProjectChange?: (project: string) => void;
  onManageAccounts: () => void;
  onStopEnvironment?: () => void;
  onOpenSettings: () => void;
  onNotify: (message: string) => void;
  onFallbackClipboard: (text: string, message: string) => void;
  onRegisterActions?: (actions: IdeWorkspaceRegisteredActions | null) => void;
}

export function IdeWorkspaceView({
  ideStatus,
  selectedProject,
  sidebarCollapsed,
  settingsOpen,
  workspaceVisible = true,
  ready,
  running = true,
  busy,
  keyboard = "mac",
  systemClipboard = true,
  setupProxy = false,
  networkMode,
  accountSignedIn,
  accounts,
  exitNodes = [],
  onAtomicSwitchAccount,
  providersState,
  providerSwitching = false,
  modelSwitching = false,
  onActivateProvider,
  onSwitchProviderModel,
  onRefreshProviders,
  onManageProviders,
  onConfigureProxy,
  onOpenSafety,
  browserTabs,
  browserTabLayout = "horizontal",
  downloads,
  activeBrowserTabId,
  browserBack = false,
  browserForward = false,
  remoteRef,
  onBrowserAction,
  onNewBrowserTab,
  onNewIncognitoBrowserTab,
  onCloseBrowserTab,
  onNavigateBrowser,
  onSelectBrowserTab,
  onOpenBrowserSettings,
  onOpenProject,
  onCreateProject,
  onManageProject,
  onActiveProjectChange,
  onManageAccounts,
  onOpenSettings,
  onNotify,
  onFallbackClipboard,
  onRegisterActions,
}: IdeWorkspaceViewProps) {
  const queryClient = useQueryClient();
  const storeWindowVisible = useWorkbenchStore((state) => state.windowVisible);
  const nativeWindowVisible = useWindowVisibility();
  const effectiveWindowVisible = storeWindowVisible && nativeWindowVisible;

  const browserDrawerOpen = useIdeStore((state) => state.browserDrawerOpen);
  const setBrowserDrawerOpen = useIdeStore((state) => state.setBrowserDrawerOpen);
  const browserDrawerWidth = useIdeStore((state) => state.browserDrawerWidth);
  const setBrowserDrawerWidth = useIdeStore((state) => state.setBrowserDrawerWidth);
  const browserDrawerExpanded = useIdeStore((state) => state.browserDrawerExpanded);
  const setBrowserDrawerExpanded = useIdeStore((state) => state.setBrowserDrawerExpanded);
  const browserDisplayMode = useIdeStore((state) => state.browserDisplayMode);
  const setBrowserDisplayMode = useIdeStore((state) => state.setBrowserDisplayMode);
  const secureLoginState = useIdeStore((state) => state.secureLoginState);
  const secureLoginEventSeq = useIdeStore((state) => state.secureLoginEventSeq);
  const applySecureLoginState = useIdeStore((state) => state.applySecureLoginState);
  const resetSecureLoginState = useIdeStore((state) => state.resetSecureLoginState);
  const nativeBrowser = isNativeBrowserAvailable();

  const [secureLoginBusy, setSecureLoginBusy] = useState(false);
  const [drawerZoom, setDrawerZoom] = useState(1);
  const [drawerAddress, setDrawerAddress] = useState("");
  const [bypassOfflineUrl, setBypassOfflineUrl] = useState("");
  const [nativeLoading, setNativeLoading] = useState(false);
  const [failClosedBlock, setFailClosedBlock] = useState<{
    blocked: boolean;
    reason?: FailClosedBlockReason;
  }>({ blocked: false });
  const handleBlockedChange = useCallback(
    (blocked: boolean, detail?: { reason?: FailClosedBlockReason }) => {
      setFailClosedBlock(blocked ? { blocked: true, reason: detail?.reason } : { blocked: false });
    },
    [],
  );
  const [isResizingDrawer, setIsResizingDrawer] = useState(false);
  const [dragDrawerWidth, setDragDrawerWidth] = useState<number | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");

  const [fileDragActive, setFileDragActive] = useState(false);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [capturingFeedback, setCapturingFeedback] = useState(false);
  const [diffDrawerOpen, setDiffDrawerOpen] = useState(false);
  const [revertingDiffPath, setRevertingDiffPath] = useState("");
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffLoading, setHandoffLoading] = useState(false);
  const [handoffError, setHandoffError] = useState("");
  const [handoffData, setHandoffData] = useState<IdeHandoffResponse | null>(null);
  const [handoffSwitching, setHandoffSwitching] = useState(false);

  const findInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mainFrameRef = useRef<HTMLDivElement | null>(null);
  const viewportPoolRef = useRef<IdeViewportPoolHandle | null>(null);
  const workspaceSplitRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{ startX: number; startWidth: number; latestWidth: number } | null>(
    null,
  );
  const drawerRemoteRef = useRef<WorkbenchRemoteHandle | null>(null);
  const mountedRef = useRef(true);
  const handoffSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      handoffSeqRef.current += 1;
    };
  }, []);

  const sessionsQuery = useIdeSessions(Boolean(ideStatus?.available && workspaceVisible));
  const sessionsData = sessionsQuery.data;

  const {
    activeProject,
    activeSessionId,
    layoutMode,
    pool,
    selectProject,
    retryTicket,
    openSession,
    newConversation,
    toggleLayoutMode,
    toggleTerminal,
    newTerminal,
    manageSession,
    switchAccount,
    switchProvider,
    onFrameLoaded,
    ticketPending,
    ticketError,
    modePending,
    accountPending,
    providerPending,
  } = useIdeWorkspace({
    ideStatus,
    sessionsData,
    selectedProject,
    busy,
    accounts,
    onSelectProjectSync: onActiveProjectChange,
    onAtomicSwitchAccount,
    onActivateProvider,
    onNotify,
  });

  const diffPollingEnabled = Boolean(
    ready &&
    running &&
    workspaceVisible &&
    !settingsOpen &&
    effectiveWindowVisible &&
    activeProject,
  );
  const diffQuery = useIdeProjectDiff(activeProject, diffPollingEnabled);

  const deliverPromptToClaude = useCallback(
    async (
      promptText: string,
      options: { insertedToast?: string; copiedToast: string; project?: string },
    ) => {
      const inserted =
        (await viewportPoolRef.current?.insertPrompt(promptText, options.project)) ?? false;
      if (inserted) {
        if (options.insertedToast) onNotify(options.insertedToast);
        return true;
      }
      const clipboardText = promptText.trim();
      try {
        await writeClipboard(clipboardText);
        onNotify(options.copiedToast);
      } catch {
        onFallbackClipboard(clipboardText, options.copiedToast);
      }
      return false;
    },
    [onFallbackClipboard, onNotify],
  );

  const uploadFilesToActiveProject = useCallback(
    async (files: readonly File[]) => {
      if (!files.length) return;
      if (!activeProject) {
        onNotify("请先选择工作项目");
        return;
      }
      for (const file of files) {
        if (file.size > MAX_ATTACHMENT_BYTES) {
          onNotify("单个附件不能超过 20 MB");
          return;
        }
      }
      setUploadingAttachment(true);
      try {
        const refs: string[] = [];
        for (const file of files) {
          const base64 = await blobToBase64(file);
          const res = await ideUploadAttachment({
            project: activeProject,
            name: file.name || `attachment-${Date.now()}.png`,
            mime_type: file.type || "application/octet-stream",
            data_base64: base64,
          });
          if (res?.relative_path) {
            refs.push(`@${res.relative_path}`);
          }
        }
        if (refs.length > 0) {
          await deliverPromptToClaude(`${refs.join(" ")} `, {
            insertedToast: refs.length > 1 ? `已附加 ${refs.length} 个文件` : "已附加文件",
            copiedToast: "已附文件 · 路径已复制",
            project: activeProject,
          });
        }
      } catch (error) {
        onNotify(error instanceof Error ? error.message : String(error));
      } finally {
        setUploadingAttachment(false);
      }
    },
    [activeProject, deliverPromptToClaude, onNotify],
  );

  const handleAttachImage = useCallback(async () => {
    if (!activeProject) {
      onNotify("请先选择工作项目");
      return;
    }
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.read === "function") {
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imgType = item.types.find((type) => type.startsWith("image/"));
          if (imgType) {
            const blob = await item.getType(imgType);
            const ext = extensionForMime(imgType);
            const file = new File([blob], `clipboard-${Date.now()}.${ext}`, { type: imgType });
            await uploadFilesToActiveProject([file]);
            return;
          }
        }
      } catch {
        // Fall through to native file picker when clipboard image read is unavailable or denied.
      }
    }
    fileInputRef.current?.click();
  }, [activeProject, onNotify, uploadFilesToActiveProject]);

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    if (selected.length > 0) {
      void uploadFilesToActiveProject(selected);
    }
  };

  useEffect(() => {
    if (!fileDragActive) return undefined;
    const clearDrag = () => setFileDragActive(false);
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    return () => {
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
    };
  }, [fileDragActive]);

  useEffect(() => {
    const node = mainFrameRef.current;
    if (!node || !activeProject) return undefined;
    const onDragEnter = (event: globalThis.DragEvent) => {
      const types = Array.from(event.dataTransfer?.types ?? []);
      if (types.includes("Files")) {
        event.preventDefault();
        setFileDragActive(true);
      }
    };
    node.addEventListener("dragenter", onDragEnter);
    return () => node.removeEventListener("dragenter", onDragEnter);
  }, [activeProject]);

  const handleOverlayDragOver = (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
  };

  const handleOverlayDragLeave = (event: ReactDragEvent<HTMLElement>) => {
    if (event.target === event.currentTarget) {
      setFileDragActive(false);
    }
  };

  const handleOverlayDrop = (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault();
    setFileDragActive(false);
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length > 0) {
      void uploadFilesToActiveProject(dropped);
    }
  };

  const activeBrowserTab = useMemo(
    () => browserTabs.find((tab) => tab.id === activeBrowserTabId) ?? browserTabs[0],
    [browserTabs, activeBrowserTabId],
  );

  const handleCaptureBrowserFeedback = useCallback(async () => {
    if (!activeProject) {
      onNotify("请先选择工作项目");
      return;
    }
    if (capturingFeedback) return;
    setCapturingFeedback(true);
    try {
      const res = await browserCaptureFeedback({
        project: activeProject,
        ...(activeBrowserTab?.id ? { tab_id: activeBrowserTab.id } : {}),
      });
      const errCount = res.console_errors?.length ?? 0;
      const toast = errCount > 0 ? `已捕获页面 · ${errCount} 条报错` : "已捕获页面";
      const snippet = res.prompt_snippet?.trim()
        ? `${res.prompt_snippet.trimEnd()} `
        : `@${res.relative_image_path} `;
      await deliverPromptToClaude(snippet, {
        insertedToast: toast,
        copiedToast: toast,
        project: activeProject,
      });
    } catch (error) {
      onNotify(error instanceof Error ? error.message : String(error));
    } finally {
      setCapturingFeedback(false);
    }
  }, [activeBrowserTab?.id, activeProject, capturingFeedback, deliverPromptToClaude, onNotify]);

  const fetchHandoff = useCallback(async () => {
    if (!activeProject) {
      onNotify("请先选择工作项目");
      return;
    }
    const seq = ++handoffSeqRef.current;
    setHandoffLoading(true);
    setHandoffError("");
    try {
      const res = await ideCreateHandoff({
        project: activeProject,
        ...(activeSessionId ? { session_id: activeSessionId } : {}),
      });
      if (!mountedRef.current || handoffSeqRef.current !== seq) return;
      setHandoffData(res);
    } catch (error) {
      if (!mountedRef.current || handoffSeqRef.current !== seq) return;
      setHandoffError(error instanceof Error ? error.message : String(error));
    } finally {
      if (mountedRef.current && handoffSeqRef.current === seq) {
        setHandoffLoading(false);
      }
    }
  }, [activeProject, activeSessionId, onNotify]);

  useEffect(() => {
    void activeProject;
    handoffSeqRef.current += 1;
    setHandoffData(null);
    setHandoffError("");
    setHandoffLoading(false);
  }, [activeProject]);

  const handleOpenHandoff = useCallback(() => {
    if (!activeProject) {
      onNotify("请先选择工作项目");
      return;
    }
    setHandoffOpen(true);
    void fetchHandoff();
  }, [activeProject, fetchHandoff, onNotify]);

  const handleRevertDiffFile = useCallback(
    async (path: string) => {
      if (!activeProject || !path) return;
      setRevertingDiffPath(path);
      try {
        await ideRevertDiffFile(activeProject, path);
        await queryClient.invalidateQueries({ queryKey: ideDiffQueryKey(activeProject) });
        onNotify(`已还原 ${path}`);
      } catch (error) {
        onNotify(error instanceof Error ? error.message : String(error));
      } finally {
        setRevertingDiffPath("");
      }
    },
    [activeProject, onNotify, queryClient],
  );

  const toggleDiffDrawer = useCallback(() => {
    setDiffDrawerOpen((open) => {
      const next = !open;
      if (next && activeProject) {
        void queryClient.invalidateQueries({ queryKey: ideDiffQueryKey(activeProject) });
      }
      return next;
    });
  }, [activeProject, queryClient]);

  // Expose keyboard & GlobalCommandPalette actions to App / useWorkbenchKeyboard cleanly.
  useEffect(() => {
    onRegisterActions?.({
      newConversation: (project?: string) => void newConversation(project),
      toggleLayoutMode: () => void toggleLayoutMode(),
      toggleTerminal: (project?: string) => void toggleTerminal(project),
      newTerminal: (project?: string) => void newTerminal(project),
      selectProject: (project: string) => void selectProject(project),
      openSession: (project: string, sessionId: string) => void openSession(project, sessionId),
      captureBrowserFeedback: () => void handleCaptureBrowserFeedback(),
      toggleDiffDrawer,
      openHandoff: handleOpenHandoff,
      attachImage: () => void handleAttachImage(),
    });
    return () => {
      onRegisterActions?.(null);
    };
  }, [
    onRegisterActions,
    newConversation,
    toggleLayoutMode,
    toggleTerminal,
    newTerminal,
    selectProject,
    openSession,
    handleCaptureBrowserFeedback,
    toggleDiffDrawer,
    handleOpenHandoff,
    handleAttachImage,
  ]);

  // Auto-open right-side isolated browser drawer ONLY for genuine post-hydration newly opened tabs
  // (tab count increases with an unseen tab ID), never on initial hydration, Stop -> Start
  // rehydration, or Chromium cold-start 1->1 target replacement (e.g. about:blank -> home page).
  // Once hydrated for a running VM, keep hydrated=true even if the user closes all tabs so a
  // later 0 -> 1 tab open (e.g. OAuth / xdg-open) still opens the drawer automatically.
  const browserTabsHydratedRef = useRef(ready && running && browserTabs.length > 0);
  const knownBrowserTabsRef = useRef(new Set(ready && running ? browserTabs.map((t) => t.id) : []));
  useEffect(() => {
    if (!ready || !running) {
      browserTabsHydratedRef.current = false;
      knownBrowserTabsRef.current = new Set();
      return;
    }
    if (!browserTabsHydratedRef.current) {
      if (browserTabs.length === 0) {
        knownBrowserTabsRef.current = new Set();
        return;
      }
      browserTabsHydratedRef.current = true;
      knownBrowserTabsRef.current = new Set(browserTabs.map((t) => t.id));
      return;
    }
    const prevKnown = knownBrowserTabsRef.current;
    let hasNewTab = false;
    for (const tab of browserTabs) {
      if (!prevKnown.has(tab.id)) {
        hasNewTab = true;
        break;
      }
    }
    const grewTabCount = browserTabs.length > prevKnown.size;
    knownBrowserTabsRef.current = new Set(browserTabs.map((t) => t.id));
    if (hasNewTab && grewTabCount && workspaceVisible) {
      setBrowserDrawerOpen(true);
    }
  }, [browserTabs, ready, running, setBrowserDrawerOpen, workspaceVisible]);

  // Route external HTTP(S) links intercepted by the macOS native shell inside code-server
  // directly into the guest isolated browser and slide out the right-side browser drawer.
  useEffect(() => {
    if (!workspaceVisible) return undefined;
    const onExternalUrl = (event: Event) => {
      if (event.defaultPrevented) return;
      const detail = (event as CustomEvent<{ url?: unknown }>).detail;
      const url = typeof detail?.url === "string" ? detail.url.trim() : "";
      if (!url || !/^https?:\/\//i.test(url)) return;
      event.preventDefault();
      setBrowserDrawerOpen(true);
      if (!ready) {
        onNotify("浏览器尚未就绪");
        return;
      }
      void onBrowserAction?.("/browser/new", { url, incognito: false });
    };
    window.addEventListener("cage-open-external-url", onExternalUrl);
    return () => window.removeEventListener("cage-open-external-url", onExternalUrl);
  }, [onBrowserAction, onNotify, ready, setBrowserDrawerOpen, workspaceVisible]);

  // Hydrate initial VM Secure Login Pod status when the workspace becomes ready, and clear on stop.
  useEffect(() => {
    if (!ready || !running) {
      resetSecureLoginState();
      return undefined;
    }
    if (!workspaceVisible) return undefined;
    let cancelled = false;
    void getSecureLoginStatus()
      .then((status) => {
        if (cancelled || !status || typeof status.active !== "boolean") return;
        applySecureLoginState(status);
      })
      .catch(() => {
        // Ignore hydration failures when backend is restarting or in mocked tests.
      });
    return () => {
      cancelled = true;
    };
  }, [applySecureLoginState, ready, resetSecureLoginState, running, workspaceVisible]);

  // Auto-open the browser drawer when Control WS activates the VM Secure Login Pod (e.g. Claude CLI OAuth).
  const prevSecureLoginActiveRef = useRef(false);
  const prevSecureLoginSeqRef = useRef(secureLoginEventSeq);
  useEffect(() => {
    const wasActive = prevSecureLoginActiveRef.current;
    const prevSeq = prevSecureLoginSeqRef.current;
    prevSecureLoginActiveRef.current = secureLoginState.active;
    prevSecureLoginSeqRef.current = secureLoginEventSeq;

    if (!workspaceVisible || !secureLoginState.active) return;
    const justActivated = !wasActive;
    const freshOAuthPush =
      secureLoginEventSeq !== prevSeq &&
      secureLoginState.source === "oauth" &&
      (secureLoginState.phase === "installing" ||
        secureLoginState.phase === "starting" ||
        secureLoginState.phase === "ready");
    if (justActivated || freshOAuthPush) {
      setBrowserDrawerOpen(true);
    }
  }, [
    secureLoginEventSeq,
    secureLoginState.active,
    secureLoginState.phase,
    secureLoginState.source,
    setBrowserDrawerOpen,
    workspaceVisible,
  ]);

  const activeAccountId = ideStatus?.active_account_id || "default";

  const handleOpenSecureLogin = useCallback(
    (url?: string, source: SecureLoginSource = "manual", accountId?: string) => {
      if (secureLoginBusy) return;
      setSecureLoginBusy(true);
      const targetAccountId = accountId || activeAccountId;
      void openSecureLogin({
        ...(url ? { url } : {}),
        ...(targetAccountId ? { account_id: targetAccountId } : {}),
        source,
      })
        .then((res) => {
          if (!mountedRef.current) return;
          if (res && typeof res.active === "boolean") {
            applySecureLoginState(res);
          } else {
            applySecureLoginState({
              active: true,
              phase: "starting",
              engine: "",
              account_id: targetAccountId,
              ...(url ? { url } : {}),
              source,
            });
          }
          setBrowserDrawerOpen(true);
        })
        .catch((error) => {
          if (!mountedRef.current) return;
          onNotify(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (mountedRef.current) {
            setSecureLoginBusy(false);
          }
        });
    },
    [activeAccountId, applySecureLoginState, onNotify, secureLoginBusy, setBrowserDrawerOpen],
  );

  const handleCloseSecureLogin = useCallback(() => {
    if (secureLoginBusy) return;
    setSecureLoginBusy(true);
    void closeSecureLogin({ stop_display: true })
      .then((res) => {
        if (!mountedRef.current) return;
        if (res && typeof res.active === "boolean") {
          applySecureLoginState(res);
        } else {
          resetSecureLoginState();
        }
      })
      .catch((error) => {
        if (!mountedRef.current) return;
        onNotify(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (mountedRef.current) {
          setSecureLoginBusy(false);
        }
      });
  }, [applySecureLoginState, onNotify, resetSecureLoginState, secureLoginBusy]);

  const projects = sessionsData?.projects ?? [];
  const activeProjectMeta = useMemo(
    () => projects.find((item) => item.workspace === activeProject),
    [projects, activeProject],
  );
  const activeSessionMeta = useMemo(
    () => activeProjectMeta?.sessions.find((item) => item.id === activeSessionId),
    [activeProjectMeta, activeSessionId],
  );

  // Refresh project git diff whenever active project sessions transition activity or update timestamp.
  const sessionActivitySignature = useMemo(() => {
    if (!activeProjectMeta) return "";
    return activeProjectMeta.sessions
      .map(
        (sess) =>
          `${sess.id}:${sess.activity ?? ""}:${String(Boolean(sess.running))}:${sess.updated_at}`,
      )
      .join("|");
  }, [activeProjectMeta]);
  const prevActivitySigRef = useRef("");
  useEffect(() => {
    const prev = prevActivitySigRef.current;
    prevActivitySigRef.current = sessionActivitySignature;
    if (!prev || !sessionActivitySignature || prev === sessionActivitySignature || !activeProject) {
      return;
    }
    void queryClient.invalidateQueries({ queryKey: ideDiffQueryKey(activeProject) });
  }, [activeProject, queryClient, sessionActivitySignature]);

  const providers = providersState?.providers ?? [];
  const presets = providersState?.presets ?? [];
  const resolvedActiveMode: ProviderActiveMode =
    ideStatus?.active_mode === "provider" || ideStatus?.active_mode === "subscription"
      ? ideStatus.active_mode
      : providersState?.active_mode === "provider"
        ? "provider"
        : "subscription";
  const resolvedActiveProviderId =
    resolvedActiveMode === "provider"
      ? ideStatus?.active_provider_id || providersState?.active_provider_id || ""
      : "";
  const resolvedActiveProvider = useMemo(
    () =>
      resolvedActiveMode === "provider"
        ? (providers.find((item) => item.id === resolvedActiveProviderId) ?? null)
        : null,
    [resolvedActiveMode, providers, resolvedActiveProviderId],
  );
  const resolvedActiveProviderName =
    resolvedActiveMode === "provider"
      ? resolvedActiveProvider?.name || ideStatus?.active_provider_name || ""
      : "";
  const resolvedActiveProviderModel =
    resolvedActiveMode === "provider"
      ? resolvedActiveProvider?.default_model || ideStatus?.active_provider_model || ""
      : "";

  useEffect(() => {
    setDrawerAddress(activeBrowserTab?.url || "");
  }, [activeBrowserTab?.url]);

  const officialAccountSignedIn =
    accountSignedIn ?? accounts.some((item) => item.status !== "signed_out");
  const isOffline = Boolean(setupProxy || (networkMode && networkMode !== "open"));
  const currentDrawerUrl = activeBrowserTab?.url || "";
  const showDrawerOfflineOverlay = Boolean(
    ready &&
    isOffline &&
    currentDrawerUrl &&
    !isGuestLocalURL(currentDrawerUrl) &&
    bypassOfflineUrl !== currentDrawerUrl,
  );

  useEffect(() => {
    if (!browserDrawerOpen) {
      setFindOpen(false);
      setFindQuery("");
      drawerRemoteRef.current?.stopFindInPage?.();
      return undefined;
    }
    const frameId = requestAnimationFrame(() => {
      drawerRemoteRef.current?.syncSize?.();
    });
    return () => cancelAnimationFrame(frameId);
  }, [browserDrawerOpen]);

  useEffect(() => {
    if (!nativeBrowser || !workspaceVisible || !browserDrawerOpen) return undefined;
    const onFind = () => {
      setFindOpen(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    };
    window.addEventListener("ladybox-browser-find", onFind);
    return () => window.removeEventListener("ladybox-browser-find", onFind);
  }, [nativeBrowser, workspaceVisible, browserDrawerOpen]);

  const computeMaxDrawerWidth = useCallback(() => {
    const containerWidth =
      workspaceSplitRef.current?.getBoundingClientRect().width ||
      (typeof window !== "undefined" ? window.innerWidth : 1280);
    return Math.max(
      MIN_BROWSER_DRAWER_WIDTH,
      Math.min(MAX_BROWSER_DRAWER_WIDTH, Math.floor(containerWidth * 0.72)),
    );
  }, []);

  const effectiveDrawerWidth = useMemo(() => {
    if (dragDrawerWidth !== null) return dragDrawerWidth;
    if (browserDrawerExpanded) {
      return computeMaxDrawerWidth();
    }
    return Math.max(
      MIN_BROWSER_DRAWER_WIDTH,
      Math.min(browserDrawerWidth, computeMaxDrawerWidth()),
    );
  }, [browserDrawerExpanded, browserDrawerWidth, computeMaxDrawerWidth, dragDrawerWidth]);

  const isFullBrowser = Boolean(
    workspaceVisible && browserDrawerOpen && browserDisplayMode === "full",
  );
  const useVerticalTabs =
    browserTabLayout === "vertical" && (isFullBrowser || effectiveDrawerWidth >= 460);

  useEffect(() => {
    if (!browserDrawerOpen) return undefined;
    void browserDrawerExpanded;
    void browserDisplayMode;
    void useVerticalTabs;
    const frameId = requestAnimationFrame(() => {
      drawerRemoteRef.current?.syncSize?.();
    });
    return () => cancelAnimationFrame(frameId);
  }, [browserDrawerOpen, browserDrawerExpanded, browserDisplayMode, useVerticalTabs]);

  const handleDrawerResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const target = event.currentTarget;
      try {
        target.setPointerCapture(event.pointerId);
      } catch {
        // Ignore capture failures in jsdom.
      }
      const startWidth = effectiveDrawerWidth;
      dragStartRef.current = {
        startX: event.clientX,
        startWidth,
        latestWidth: startWidth,
      };
      setDragDrawerWidth(startWidth);
      setIsResizingDrawer(true);
    },
    [effectiveDrawerWidth],
  );

  const handleDrawerResizePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const drag = dragStartRef.current;
      if (!drag) return;
      const delta = drag.startX - event.clientX;
      const maxWidth = computeMaxDrawerWidth();
      const nextWidth = Math.max(
        MIN_BROWSER_DRAWER_WIDTH,
        Math.min(maxWidth, Math.round(drag.startWidth + delta)),
      );
      drag.latestWidth = nextWidth;
      setDragDrawerWidth(nextWidth);
    },
    [computeMaxDrawerWidth],
  );

  const finishDrawerResize = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const drag = dragStartRef.current;
      if (!drag) return;
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore capture release errors.
      }
      const finalWidth = drag.latestWidth;
      dragStartRef.current = null;
      setIsResizingDrawer(false);
      setDragDrawerWidth(null);
      setBrowserDrawerWidth(finalWidth, true);
      requestAnimationFrame(() => {
        drawerRemoteRef.current?.syncSize?.();
      });
    },
    [setBrowserDrawerWidth],
  );

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    setFindQuery("");
    drawerRemoteRef.current?.stopFindInPage?.();
    drawerRemoteRef.current?.focus();
  }, []);

  const adjustDrawerZoom = (delta: number) => {
    setDrawerZoom((z) => Math.max(0.5, Math.min(2, Math.round((z + delta) * 100) / 100)));
  };

  const setDrawerRemoteRef = useCallback(
    (handle: WorkbenchRemoteHandle | null) => {
      const prev = drawerRemoteRef.current;
      drawerRemoteRef.current = handle;
      if (!remoteRef) return;
      if (handle !== null) {
        remoteRef.current = handle;
      } else if (remoteRef.current === prev) {
        remoteRef.current = null;
      }
    },
    [remoteRef],
  );

  // Restore remoteRef when returning from Classic Mode to a Claude workspace with an open drawer.
  useEffect(() => {
    if (workspaceVisible && browserDrawerOpen && ready && remoteRef && drawerRemoteRef.current) {
      remoteRef.current = drawerRemoteRef.current;
    }
  }, [workspaceVisible, browserDrawerOpen, ready, remoteRef]);

  const handleNewDrawerTab = useCallback(() => {
    if (onNewBrowserTab) {
      onNewBrowserTab();
      return;
    }
    void onBrowserAction?.("/browser/new", {
      url: isOffline ? "about:blank" : "https://www.bing.com/",
      incognito: false,
    });
  }, [isOffline, onBrowserAction, onNewBrowserTab]);

  const handleNewIncognitoDrawerTab = useCallback(() => {
    if (onNewIncognitoBrowserTab) {
      onNewIncognitoBrowserTab();
      return;
    }
    void onBrowserAction?.("/browser/new", {
      url: isOffline ? "about:blank" : "https://www.bing.com/",
      incognito: true,
    });
  }, [isOffline, onBrowserAction, onNewIncognitoBrowserTab]);

  const handleCloseDrawerTab = useCallback(
    (tab: WorkspaceTab) => {
      if (onCloseBrowserTab) {
        onCloseBrowserTab(tab);
        return;
      }
      void onBrowserAction?.("/browser/close", { id: tab.id });
    },
    [onBrowserAction, onCloseBrowserTab],
  );

  const handleSwitchAndHandoff = useCallback(
    async (
      target: { kind: "account"; id: string } | { kind: "provider"; id: string },
      summary: string,
    ) => {
      setHandoffSwitching(true);
      try {
        const switched =
          target.kind === "account"
            ? await switchAccount(target.id)
            : await switchProvider(target.id);
        if (!switched || !mountedRef.current) return;
        setHandoffOpen(false);
        await deliverPromptToClaude(`${summary.trimEnd()}\n\n`, {
          insertedToast: "已切换来源并注入上下文接力",
          copiedToast: "已切换来源 · 接力摘要已复制",
          project: activeProject,
        });
      } finally {
        if (mountedRef.current) {
          setHandoffSwitching(false);
        }
      }
    },
    [activeProject, deliverPromptToClaude, switchAccount, switchProvider],
  );

  const activeSessionDisplayTitle =
    activeSessionMeta?.custom_title?.trim() || activeSessionMeta?.title;

  const handleNewConversationCb = useCallback(
    (proj?: string) => {
      void newConversation(proj);
    },
    [newConversation],
  );
  const handleSelectProjectCb = useCallback(
    (proj: string) => {
      void selectProject(proj);
    },
    [selectProject],
  );
  const handleSelectSessionCb = useCallback(
    (proj: string, sessId: string) => {
      void openSession(proj, sessId);
    },
    [openSession],
  );
  const handleManageSessionCb = useCallback(
    (
      proj: string,
      sessId: string,
      action: "pin" | "unpin" | "rename" | "delete",
      title?: string,
    ) => {
      void manageSession(proj, sessId, action, title);
    },
    [manageSession],
  );
  const handleRefreshSessionsCb = useCallback(() => {
    void sessionsQuery.refetch();
  }, [sessionsQuery]);
  const handleSwitchAccountCb = useCallback(
    (id: string) => {
      void switchAccount(id);
    },
    [switchAccount],
  );
  const handleActivateProviderCb = useCallback(
    (id: string) => {
      void switchProvider(id);
    },
    [switchProvider],
  );
  const handleSwitchProviderModelCb = useMemo(
    () =>
      onSwitchProviderModel
        ? (id: string, model: string) => {
            void onSwitchProviderModel(id, model);
          }
        : undefined,
    [onSwitchProviderModel],
  );
  const handleOpenProjectTerminalCb = useCallback(
    (proj: string) => {
      void toggleTerminal(proj);
    },
    [toggleTerminal],
  );
  const handleToggleLayoutModeCb = useCallback(() => {
    void toggleLayoutMode();
  }, [toggleLayoutMode]);
  const handleToggleTerminalCb = useCallback(() => {
    void toggleTerminal();
  }, [toggleTerminal]);
  const handleNewTerminalCb = useCallback(() => {
    void newTerminal();
  }, [newTerminal]);
  const handleAttachImageCb = useCallback(() => {
    void handleAttachImage();
  }, [handleAttachImage]);
  const handleReloadViewportCb = useCallback(() => {
    void selectProject(activeProject, true);
  }, [activeProject, selectProject]);
  const handleRefreshDiffCb = useCallback(() => {
    void diffQuery.refetch();
  }, [diffQuery]);
  const handleCloseDiffDrawerCb = useCallback(() => {
    setDiffDrawerOpen(false);
  }, []);
  const handleRefreshHandoffCb = useCallback(() => {
    void fetchHandoff();
  }, [fetchHandoff]);
  const handleCopyHandoffCb = useCallback(
    (summary: string) => {
      void writeClipboard(summary)
        .then(() => onNotify("已复制上下文接力摘要"))
        .catch(() => onFallbackClipboard(summary, "已复制上下文接力摘要"));
    },
    [onFallbackClipboard, onNotify],
  );
  const handleInjectCurrentHandoffCb = useCallback(
    (summary: string) => {
      setHandoffOpen(false);
      void deliverPromptToClaude(`${summary.trimEnd()}\n\n`, {
        insertedToast: "已注入上下文接力",
        copiedToast: "已复制上下文接力摘要",
        project: activeProject,
      });
    },
    [activeProject, deliverPromptToClaude],
  );
  const handleSwitchAndHandoffCb = useCallback(
    (
      target: { kind: "account"; id: string } | { kind: "provider"; id: string },
      summary: string,
    ) => {
      void handleSwitchAndHandoff(target, summary);
    },
    [handleSwitchAndHandoff],
  );
  const handleCloseHandoffCb = useCallback(() => {
    setHandoffOpen(false);
  }, []);

  return (
    <div className="ide-workspace-shell flex min-h-0 min-w-0 flex-1 overflow-hidden bg-transparent">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*,.pdf,.txt,.md,.json,.csv,.log,.ts,.tsx,.js,.jsx,.py,.go,.rs,.html,.css"
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleFileInputChange}
      />

      <AnimatePresence initial={false}>
        {!sidebarCollapsed && !isFullBrowser && (
          <m.div
            key="ide-sidebar-shell"
            className="flex min-h-0 flex-none"
            initial={{ opacity: 0, width: 0, overflow: "hidden" }}
            animate={{ opacity: 1, width: 248, transitionEnd: { overflow: "visible" } }}
            exit={{ opacity: 0, width: 0, overflow: "hidden" }}
            transition={{ duration: 0.16, ease: MOTION_EASE }}
            onAnimationComplete={() => {
              if (browserDrawerOpen) drawerRemoteRef.current?.syncSize?.();
            }}
          >
            <IdeSidebar
              projects={projects}
              activeProject={activeProject}
              activeSessionId={activeSessionId}
              ideStatus={ideStatus}
              accounts={accounts}
              exitNodes={exitNodes}
              accountSignedIn={officialAccountSignedIn}
              providers={providers}
              presets={presets}
              activeMode={resolvedActiveMode}
              activeProviderId={resolvedActiveProviderId}
              activeProviderName={resolvedActiveProviderName}
              activeProviderModel={resolvedActiveProviderModel}
              providerSwitching={providerSwitching || providerPending}
              modelSwitching={modelSwitching}
              sessionsLoading={sessionsQuery.isFetching}
              sessionsError={
                sessionsQuery.error ? sessionsQuery.error.message : sessionsData?.error || ""
              }
              busy={busy}
              onNewConversation={handleNewConversationCb}
              onSelectProject={handleSelectProjectCb}
              onSelectSession={handleSelectSessionCb}
              onManageSession={handleManageSessionCb}
              onOpenHandoff={handleOpenHandoff}
              onRefreshSessions={handleRefreshSessionsCb}
              onOpenProject={onOpenProject}
              onCreateProject={onCreateProject}
              onManageProject={onManageProject}
              onSwitchAccount={handleSwitchAccountCb}
              onActivateProvider={handleActivateProviderCb}
              onSwitchProviderModel={handleSwitchProviderModelCb}
              onRefreshProviders={onRefreshProviders}
              onManageAccounts={onManageAccounts}
              onManageProviders={onManageProviders}
              onOpenProjectTerminal={handleOpenProjectTerminalCb}
              onOpenSettings={onOpenSettings}
            />
          </m.div>
        )}
      </AnimatePresence>

      <div
        ref={workspaceSplitRef}
        className={`relative flex min-h-0 min-w-0 flex-1 gap-1 pt-0 pr-1.5 pb-1.5 transition-[padding] duration-150 ${
          sidebarCollapsed || isFullBrowser ? "pl-1.5" : "pl-0"
        } ${isResizingDrawer ? "cursor-col-resize select-none" : ""}`}
      >
        <div
          ref={mainFrameRef}
          aria-hidden={isFullBrowser || undefined}
          inert={isFullBrowser || undefined}
          className={`ide-main-frame relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] ${
            isResizingDrawer ? "pointer-events-none" : ""
          } ${isFullBrowser ? "pointer-events-none invisible absolute inset-0 -z-10" : ""}`}
        >
          <IdeHeader
            activeProject={activeProject}
            activeProjectName={
              activeProjectMeta?.name || (activeProject ? projectName(activeProject) : "")
            }
            activeSessionTitle={activeSessionDisplayTitle}
            activeMode={resolvedActiveMode}
            activeAccountId={ideStatus?.active_account_id || "default"}
            accountSignedIn={officialAccountSignedIn}
            accounts={accounts}
            exitNodes={exitNodes}
            accountSwitching={accountPending}
            activeProviderId={resolvedActiveProviderId}
            activeProviderName={resolvedActiveProviderName}
            activeProviderModel={resolvedActiveProviderModel}
            activeProviderIconKey={resolvedActiveProvider?.icon_key}
            activeProviderPresetId={resolvedActiveProvider?.preset_id}
            activeProviderBaseUrl={resolvedActiveProvider?.base_url}
            providers={providers}
            presets={presets}
            providerSwitching={providerSwitching || providerPending}
            modelSwitching={modelSwitching}
            diffSummary={diffQuery.data}
            diffDrawerOpen={diffDrawerOpen}
            attaching={uploadingAttachment}
            layoutMode={layoutMode}
            modePending={modePending}
            setupProxy={setupProxy}
            isOffline={isOffline}
            onToggleLayoutMode={handleToggleLayoutModeCb}
            onToggleTerminal={handleToggleTerminalCb}
            onNewTerminal={handleNewTerminalCb}
            onAttachImage={handleAttachImageCb}
            onToggleDiffDrawer={toggleDiffDrawer}
            onOpenHandoff={handleOpenHandoff}
            onSwitchAccount={handleSwitchAccountCb}
            onActivateProvider={handleActivateProviderCb}
            onSwitchProviderModel={handleSwitchProviderModelCb}
            onManageAccounts={onManageAccounts}
            onReloadViewport={handleReloadViewportCb}
            onManageProviders={onManageProviders}
            onConfigureProxy={onConfigureProxy}
            onOpenSafety={onOpenSafety}
            onOpenSettings={onOpenSettings}
          />

          <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
            <IdeViewportPool
              ref={viewportPoolRef}
              pool={pool}
              activeProject={activeProject}
              ideRunning={Boolean(ideStatus?.running ?? true)}
              layoutMode={layoutMode}
              obscured={settingsOpen || !workspaceVisible || isFullBrowser}
              sourceSwitching={providerSwitching || providerPending || accountPending}
              switchingLabel={
                providerSwitching || providerPending
                  ? "正在切换模型供应商…"
                  : accountPending
                    ? "正在切换 Claude 账号…"
                    : ""
              }
              ticketPending={ticketPending}
              ticketError={ticketError}
              onFrameLoaded={onFrameLoaded}
              onRetry={retryTicket}
              onAddProject={onCreateProject ?? onOpenProject}
            />

            <AnimatePresence initial={false}>
              {diffDrawerOpen && activeProject && (
                <IdeDiffDrawer
                  key="ide-diff-drawer"
                  diff={diffQuery.data}
                  loading={diffQuery.isFetching}
                  error={
                    diffQuery.error
                      ? diffQuery.error instanceof Error
                        ? diffQuery.error.message
                        : String(diffQuery.error)
                      : ""
                  }
                  revertingPath={revertingDiffPath}
                  onRefresh={handleRefreshDiffCb}
                  onRevertFile={handleRevertDiffFile}
                  onClose={handleCloseDiffDrawerCb}
                />
              )}
            </AnimatePresence>

            <IdeDropOverlay
              visible={fileDragActive}
              uploading={uploadingAttachment}
              onDragOver={handleOverlayDragOver}
              onDragLeave={handleOverlayDragLeave}
              onDrop={handleOverlayDrop}
            />
          </div>
        </div>

        {workspaceVisible && (
          <AnimatePresence initial={false}>
            {browserDrawerOpen && (
              <BrowserPane
                visible={workspaceVisible && browserDrawerOpen}
                settingsOpen={settingsOpen}
                ready={ready}
                busy={busy}
                keyboard={keyboard}
                systemClipboard={systemClipboard}
                nativeBrowser={nativeBrowser}
                displayMode={browserDisplayMode}
                drawerWidth={effectiveDrawerWidth}
                isResizing={isResizingDrawer}
                useVerticalTabs={useVerticalTabs}
                tabs={browserTabs}
                activeTab={activeBrowserTab}
                address={drawerAddress}
                onAddressChange={setDrawerAddress}
                onSubmitAddress={(address) => {
                  if (activeBrowserTab?.id) {
                    onNavigateBrowser?.(activeBrowserTab.id, address);
                    return;
                  }
                  const trimmed = address.trim();
                  const internal =
                    /^(?:ladybox|cage):\/\/settings(?:#(general|appearance|privacy|extensions|about))?\/?$/i.exec(
                      trimmed,
                    );
                  if (internal) {
                    onOpenBrowserSettings?.(internal[1] || "general");
                    return;
                  }
                  let normalized: string;
                  try {
                    normalized = normalizeURL(trimmed);
                  } catch (error) {
                    onNotify(error instanceof Error ? error.message : String(error));
                    return;
                  }
                  if (networkMode !== "open" && !isGuestLocalURL(normalized)) {
                    if (setupProxy) {
                      const isClaudeHost = (() => {
                        try {
                          const host = new URL(normalized).hostname.toLowerCase();
                          return host === "claude.ai" || host.endsWith(".claude.ai");
                        } catch {
                          return false;
                        }
                      })();
                      onNotify(
                        isClaudeHost
                          ? "当前未配置代理，环境处于离线模式；前往「设置 → 网络与代理」配置节点后即可访问 claude.ai。"
                          : "当前未配置代理，环境处于离线模式；前往「设置 → 网络与代理」配置节点后即可访问外部网站。",
                      );
                      return;
                    }
                    onOpenSafety?.();
                    onNotify("请先完成关键检查，再访问外部网站。");
                    return;
                  }
                  void onBrowserAction?.("/browser/new", { url: normalized, incognito: false });
                }}
                canGoBack={browserBack}
                canGoForward={browserForward}
                loading={Boolean((nativeBrowser && nativeLoading) || activeBrowserTab?.loading)}
                zoom={drawerZoom}
                onZoomChange={setDrawerZoom}
                onLoadingChange={setNativeLoading}
                failClosedBlocked={failClosedBlock.blocked}
                failClosedReason={failClosedBlock.reason}
                onBlockedChange={handleBlockedChange}
                isOffline={isOffline}
                setupProxy={setupProxy}
                showOfflineOverlay={showDrawerOfflineOverlay}
                onBypassOffline={() => setBypassOfflineUrl(currentDrawerUrl)}
                downloads={downloads}
                findOpen={findOpen}
                findQuery={findQuery}
                findInputRef={findInputRef}
                onFindQueryChange={(next) => {
                  setFindQuery(next);
                  if (next.trim()) {
                    drawerRemoteRef.current?.findInPage?.(next, {
                      forward: true,
                      findNext: false,
                    });
                  } else {
                    drawerRemoteRef.current?.stopFindInPage?.();
                  }
                }}
                onFindStep={(forward) => {
                  if (findQuery.trim()) {
                    drawerRemoteRef.current?.findInPage?.(findQuery, {
                      forward,
                      findNext: true,
                    });
                  }
                }}
                onCloseFind={closeFindBar}
                onOpenFind={() => {
                  setFindOpen(true);
                  requestAnimationFrame(() => {
                    findInputRef.current?.focus();
                    findInputRef.current?.select();
                  });
                }}
                canCaptureFeedback={Boolean(ready && activeProject && activeBrowserTab?.id)}
                capturingFeedback={capturingFeedback}
                onCaptureFeedback={() => void handleCaptureBrowserFeedback()}
                onBack={() =>
                  activeBrowserTab?.id &&
                  onBrowserAction?.("/browser/back", { id: activeBrowserTab.id })
                }
                onForward={() =>
                  activeBrowserTab?.id &&
                  onBrowserAction?.("/browser/forward", { id: activeBrowserTab.id })
                }
                onReload={() =>
                  activeBrowserTab?.id &&
                  onBrowserAction?.("/browser/reload", { id: activeBrowserTab.id })
                }
                onStopLoading={() =>
                  activeBrowserTab?.id &&
                  onBrowserAction?.("/browser/stop", { id: activeBrowserTab.id })
                }
                onAdjustZoom={adjustDrawerZoom}
                onResetZoom={() => setDrawerZoom(1)}
                onOpenDevTools={() => drawerRemoteRef.current?.openDevTools?.()}
                onToggleDisplayMode={() =>
                  setBrowserDisplayMode(browserDisplayMode === "full" ? "docked" : "full")
                }
                onSelectTab={(tabId) => onSelectBrowserTab?.(tabId)}
                onNewTab={handleNewDrawerTab}
                onNewIncognitoTab={handleNewIncognitoDrawerTab}
                onCloseTab={handleCloseDrawerTab}
                onOpenBrowserSettings={(section) => onOpenBrowserSettings?.(section)}
                onCloseDrawer={() => setBrowserDrawerOpen(false)}
                onConfigureProxy={onConfigureProxy}
                onOpenSafety={onOpenSafety}
                onOpenSettings={onOpenSettings}
                onNotify={onNotify}
                onFallbackClipboard={onFallbackClipboard}
                secureLoginState={secureLoginState}
                secureLoginBusy={secureLoginBusy}
                onOpenSecureLogin={handleOpenSecureLogin}
                onCloseSecureLogin={handleCloseSecureLogin}
                onResizePointerDown={handleDrawerResizePointerDown}
                onResizePointerMove={handleDrawerResizePointerMove}
                onResizePointerEnd={finishDrawerResize}
                onResizeReset={() => {
                  setBrowserDrawerExpanded(false);
                  setBrowserDrawerWidth(DEFAULT_BROWSER_DRAWER_WIDTH, true);
                  requestAnimationFrame(() => drawerRemoteRef.current?.syncSize?.());
                }}
                onSyncSize={() => {
                  if (browserDrawerOpen) drawerRemoteRef.current?.syncSize?.();
                }}
                setRemoteRef={setDrawerRemoteRef}
              />
            )}
          </AnimatePresence>
        )}
      </div>

      <IdeHandoffPopover
        open={handoffOpen}
        loading={handoffLoading}
        error={handoffError}
        handoff={handoffData}
        accounts={accounts}
        providers={providers}
        activeMode={resolvedActiveMode}
        activeAccountId={ideStatus?.active_account_id || "default"}
        activeProviderId={resolvedActiveProviderId}
        switchingTarget={handoffSwitching}
        onRefresh={handleRefreshHandoffCb}
        onCopy={handleCopyHandoffCb}
        onInjectCurrent={handleInjectCurrentHandoffCb}
        onSwitchAndHandoff={handleSwitchAndHandoffCb}
        onClose={handleCloseHandoffCb}
      />
    </div>
  );
}
