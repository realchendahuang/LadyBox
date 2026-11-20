import { useMutation, useQuery } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  KeyRound,
  LoaderCircle,
  Monitor,
  Network,
  RefreshCw,
  Search,
  Smartphone,
  Terminal,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, writeClipboard } from "./api";
import { queryKeys } from "./api/query-client";
import { AnimatedDisclosure } from "./motion";
import {
  BTN_ICON,
  BTN_PRIMARY,
  BTN_QUIET,
  CARD_SURFACE,
  ERROR_BANNER,
  FIELD_HELP,
  INPUT_BASE,
  TEXTAREA_BASE,
  useActiveQueryClient,
} from "./panel-helpers";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

const BACKEND_LABELS: Record<string, string> = {
  Running: "已连接",
  NeedsLogin: "等待登录",
  NeedsMachineAuth: "等待管理员批准",
  Starting: "正在连接",
  Stopped: "已断开",
  NotInstalled: "尚未安装",
};

const BACKEND_DESCRIPTIONS: Record<string, string> = {
  NeedsLogin: "请在内置浏览器中完成登录授权",
  NeedsMachineAuth: "等待网络管理员批准",
  Starting: "正在连接…",
};

export interface TailscalePeer {
  id?: string;
  hostname?: string;
  name?: string;
  ip: string;
  os?: string;
  online?: boolean;
}

export interface TailscaleForward {
  host: string;
  port: number;
  address: string;
}

export interface TailscaleState {
  installed?: boolean;
  enabled?: boolean;
  backend?: string;
  tailnet?: string;
  auth_url?: string;
  return_id?: string;
  account?: string;
  health?: string[];
  ips?: string[];
  hostname?: string;
  name?: string;
  os?: string;
  user?: string;
  peers?: TailscalePeer[];
  forwards?: TailscaleForward[];
  keys?: string[];
  proxy_url?: string;
}

export interface TailscalePanelProps {
  status: {
    ready?: boolean;
    guest_system?: string;
    job?: { running?: boolean };
  };
  onOpenLogin: (value: TailscaleState) => Promise<boolean> | boolean;
  onOpenBrowser: (url: string) => Promise<boolean> | boolean;
  onInstall: () => Promise<void>;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
}

const deviceName = (peer: TailscalePeer): string =>
  peer.hostname || peer.name?.split(".")[0] || peer.ip;

function DeviceIcon({ os }: { os?: string }) {
  return os === "android" || os === "iOS" ? (
    <Smartphone size={16} className="shrink-0 text-muted" />
  ) : (
    <Monitor size={16} className="shrink-0 text-muted" />
  );
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Manages Tailscale private network connection, peer discovery, SSH access, and port forwarding. */
export function TailscalePanel({
  status,
  onOpenLogin,
  onOpenBrowser,
  onInstall,
  onConfirm,
}: TailscalePanelProps) {
  const activeQueryClient = useActiveQueryClient();
  const [actionError, setActionError] = useState("");
  const [loginError, setLoginError] = useState("");
  const [key, setKey] = useState("");
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [sshOpen, setSSHOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [username, setUsername] = useState("");
  const [port, setPort] = useState("80");
  const [appsOpen, setAppsOpen] = useState(false);

  const mounted = useRef(true);
  const loginRequested = useRef(false);
  const onOpenLoginRef = useRef(onOpenLogin);
  onOpenLoginRef.current = onOpenLogin;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      loginRequested.current = false;
    };
  }, []);

  const ready = Boolean(status.ready && !status.job?.running);

  const tailscaleQuery = useQuery<TailscaleState>(
    {
      queryKey: queryKeys.tailscale.all(),
      enabled: ready,
      queryFn: ({ signal }) =>
        api<TailscaleState>("/tailscale", undefined, undefined, {}, { signal }),
      refetchInterval: ready ? 3000 : false,
    },
    activeQueryClient,
  );

  const openLogin = useCallback(async (value: TailscaleState) => {
    loginRequested.current = false;
    setLoginError("");
    try {
      if ((await onOpenLoginRef.current(value)) === false && mounted.current) {
        setLoginError("登录页面未能打开，请点击“打开登录页面”重试。");
      }
    } catch {
      if (mounted.current) setLoginError("登录页面未能打开，请点击“打开登录页面”重试。");
    }
  }, []);

  useEffect(() => {
    const value = tailscaleQuery.data;
    if (!value) return;
    if (loginRequested.current && value.auth_url) {
      void openLogin(value);
    }
    if (value.backend === "Running") {
      loginRequested.current = false;
    }
  }, [tailscaleQuery.data, openLogin]);

  const actMutation = useMutation<
    TailscaleState,
    Error,
    { action: string; body?: Record<string, unknown> }
  >(
    {
      mutationFn: ({ action, body = {} }) => api<TailscaleState>(`/tailscale/${action}`, body),
      onMutate: () => {
        setActionError("");
        setLoginError("");
        setNotice("");
      },
      onSuccess: (value, vars) => {
        activeQueryClient.setQueryData(queryKeys.tailscale.all(), value);
        if (vars.action === "add-key") setKey("");
      },
      onError: (failure) => setActionError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const installMutation = useMutation<void, Error, void>(
    {
      mutationFn: () => onInstall(),
      onMutate: () => setActionError(""),
      onError: (failure) => setActionError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const state = tailscaleQuery.data ?? null;
  const busy = actMutation.isPending || installMutation.isPending;
  const error =
    actionError || (ready && tailscaleQuery.error ? getErrorMessage(tailscaleQuery.error) : "");
  const connected = ready && state?.backend === "Running";
  const address = state?.ips?.find((ip) => !ip.includes(":"));
  const peers = [...(state?.peers || [])].sort(
    (a, b) =>
      Number(Boolean(b.online)) - Number(Boolean(a.online)) ||
      deviceName(a).localeCompare(deviceName(b)),
  );
  const visible = peers.filter((peer) =>
    [deviceName(peer), peer.name, peer.ip, peer.os].some((value) =>
      value?.toLowerCase().includes(query.trim().toLowerCase()),
    ),
  );

  const act = async (action: string, body: Record<string, unknown> = {}) => {
    if (busy) return undefined;
    try {
      return await actMutation.mutateAsync({ action, body });
    } catch {
      return undefined;
    }
  };

  const login = async () => {
    loginRequested.current = true;
    const result = await act(state?.enabled ? "login" : "connect");
    if (mounted.current && result?.auth_url) await openLogin(result);
    else if (!result || result.backend === "Running") loginRequested.current = false;
  };

  const copy = async (text: string, message = "已复制") => {
    try {
      await writeClipboard(text);
      setNotice(message);
    } catch {
      setNotice("复制失败，请选中文本手动复制。");
    }
  };

  const stop = async (logout: boolean) => {
    if (
      !(await onConfirm({
        title: logout ? "退出 Tailscale 登录？" : "断开 Tailscale？",
        body: logout
          ? "私网连接会中断，下次连接需要重新登录。已添加的 SSH 公钥保留。"
          : "正在使用的私网连接会中断，登录状态和 SSH 公钥保留。",
        confirm: logout ? "退出登录" : "断开连接",
      }))
    ) {
      return;
    }
    loginRequested.current = false;
    if (await act(logout ? "logout" : "disconnect")) {
      setSelected("");
      setSSHOpen(false);
    }
  };

  return (
    <div className="tailscale-panel @container w-full max-w-[720px] mx-auto min-w-0 flex flex-col gap-3 text-base">
      <div
        className={`tailscale-overview ${CARD_SURFACE} px-[18px]${connected ? " connected" : ""}`}
      >
        <div className="tailscale-state flex items-center gap-2.5" role="status">
          <div
            className={`tailscale-network-icon flex p-2 border border-ds-card-border rounded-md ${
              connected ? "text-focus bg-ds-brand-soft" : "bg-paper text-ink"
            }`}
          >
            <Network size={18} />
          </div>
          <div className="flex-1 min-w-0">
            <strong className="block text-md font-semibold text-strong">
              {!ready
                ? "等待 Lady Box 环境就绪"
                : (state?.backend && BACKEND_LABELS[state.backend]) ||
                  (state ? "连接状态待确认" : "正在读取状态…")}
            </strong>
            {connected && (
              <span className="block text-muted text-xs mt-0.5 break-words">
                {state.tailnet || "Tailscale 私网"}
              </span>
            )}
          </div>
          <button
            type="button"
            className={BTN_ICON}
            aria-label="刷新 Tailscale 状态"
            disabled={!ready || busy}
            onClick={() => {
              setActionError("");
              void tailscaleQuery.refetch();
            }}
          >
            <RefreshCw size={16} />
          </button>
        </div>
        {(!ready ||
          (state?.backend === "NeedsLogin" && !state.auth_url) ||
          (!connected && state?.backend && BACKEND_DESCRIPTIONS[state.backend])) && (
          <p className={`${FIELD_HELP} mt-2 mb-0`}>
            {!ready
              ? "环境未启动"
              : state?.backend === "NeedsLogin" && !state.auth_url
                ? "正在获取登录链接…"
                : state?.backend
                  ? BACKEND_DESCRIPTIONS[state.backend]
                  : ""}
          </p>
        )}
        {state?.account && connected && (
          <p className="tailscale-account text-muted text-xs mt-1 mb-0 break-words">
            登录账号 · {state.account}
          </p>
        )}
        {ready && state && (
          <div className="tailscale-actions flex flex-wrap gap-2 mt-3">
            {!state.installed ? (
              <button
                type="button"
                className={`${BTN_PRIMARY} primary-button min-h-control-md px-3 py-1 text-sm`}
                disabled={busy}
                onClick={() => installMutation.mutate()}
              >
                {["macos", "windows-11"].includes(status.guest_system || "")
                  ? "更新环境组件以安装"
                  : "安装 Tailscale"}
              </button>
            ) : (
              <>
                {!connected && !["NeedsMachineAuth", "Starting"].includes(state.backend || "") && (
                  <button
                    type="button"
                    className={`${BTN_PRIMARY} primary-button min-h-control-md px-3 py-1 text-sm`}
                    disabled={busy}
                    onClick={login}
                  >
                    {busy ? (
                      <LoaderCircle size={15} className="animate-spin motion-reduce:animate-none" />
                    ) : (
                      <ExternalLink size={15} />
                    )}
                    {state.enabled ? "重新发起登录" : "连接并登录"}
                  </button>
                )}
                {state.auth_url && !connected && (
                  <button
                    type="button"
                    className={`${BTN_QUIET} min-h-control-md px-3 py-1 text-sm`}
                    disabled={busy}
                    onClick={() => openLogin(state)}
                  >
                    打开登录页面
                  </button>
                )}
                {state.enabled && (
                  <button
                    type="button"
                    className={`${BTN_QUIET} min-h-control-md px-3 py-1 text-sm`}
                    disabled={busy}
                    onClick={() => stop(false)}
                  >
                    断开连接
                  </button>
                )}
                {connected && (
                  <button
                    type="button"
                    className={`${BTN_QUIET} min-h-control-md px-3 py-1 text-sm`}
                    disabled={busy}
                    onClick={() => stop(true)}
                  >
                    退出登录
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>
      {(error || (loginError && !connected)) && (
        <p className={`${ERROR_BANNER} mt-0`} role="alert">
          {error || loginError}
        </p>
      )}
      {ready && (state?.health?.length ?? 0) > 0 && (
        <div
          className="tailscale-health border-l-2 border-focus px-2.5 py-0.5 text-xs"
          role="status"
        >
          <strong className="text-strong">网络需要留意</strong>
          {state?.health?.map((message) => (
            <p key={message} className="mt-1 mb-0 break-words">
              {message}
            </p>
          ))}
        </div>
      )}
      {connected && (
        <section
          className="tailscale-self flex flex-wrap sm:flex-nowrap items-center gap-2.5 min-w-0 px-3.5 py-2.5 border border-ds-card-border rounded-md bg-paper"
          aria-label="当前 Lady Box 设备"
        >
          <DeviceIcon os={state.os} />
          <div className="flex-1 min-w-0">
            <strong className="text-sm font-medium text-strong break-words">
              {state.hostname || state.name?.split(".")[0] || "Lady Box"}{" "}
              <span className="tailscale-badge inline-block text-2xs font-medium px-[7px] py-0.5 ml-1 rounded-pill text-muted border border-ds-card-border bg-paper">
                当前环境
              </span>
            </strong>
            <span className="tailscale-address block text-muted text-xs mt-0.5 break-words">
              {address || "正在分配地址…"}
              {state.os ? ` · ${state.os}` : ""}
            </span>
          </div>
          {address && (
            <button
              type="button"
              className={BTN_QUIET}
              onClick={() => copy(address, "已复制 Lady Box 私网地址")}
            >
              <Copy size={14} />
              复制地址
            </button>
          )}
        </section>
      )}
      <section
        className={`tailscale-section tailscale-devices flex flex-col gap-2.5 min-w-0 ${CARD_SURFACE} px-4 py-3.5`}
        aria-labelledby="tailscale-devices-title"
      >
        <div className="tailscale-section-heading flex justify-between gap-2 items-center">
          <h3 id="tailscale-devices-title" className="m-0 text-base font-semibold text-strong">
            网络中的设备
            {connected && (
              <span className="ml-1.5 text-muted font-normal text-xs">{peers.length}</span>
            )}
          </h3>
          {connected && peers.length > 0 && (
            <span className={`${FIELD_HELP} m-0`}>
              {peers.filter((peer) => peer.online).length} 台在线
            </span>
          )}
        </div>
        {connected && peers.length > 0 && (
          <label className="tailscale-search flex gap-1.5 items-center h-control-md text-muted border border-ds-card-border rounded-pill bg-input px-3">
            <Search size={16} />
            <input
              aria-label="搜索设备"
              type="search"
              className="w-full border-0 bg-transparent p-0 text-sm text-ink outline-none min-w-0"
              placeholder="搜索设备名称或地址"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
        )}
        {!connected ? (
          <div className="tailscale-empty flex flex-col items-center gap-1.5 text-center text-muted px-3.5 py-[18px] bg-paper border border-dashed border-ds-card-border rounded-md">
            <Monitor size={20} />
            <strong className="text-sm font-medium text-strong">尚未连接</strong>
          </div>
        ) : peers.length === 0 ? (
          <div className="tailscale-empty flex flex-col items-center gap-1.5 text-center text-muted px-3.5 py-[18px] bg-paper border border-dashed border-ds-card-border rounded-md">
            <Monitor size={20} />
            <strong className="text-sm font-medium text-strong">暂无其他设备</strong>
          </div>
        ) : visible.length === 0 ? (
          <p className="tailscale-empty flex flex-col items-center text-center text-muted px-3.5 py-[18px] bg-paper border border-dashed border-ds-card-border rounded-md m-0">
            没有匹配的设备
          </p>
        ) : (
          <div className="tailscale-peers flex flex-col">
            {visible.map((peer) => (
              <article
                className="tailscale-peer border-b border-ds-hairline py-2 last:border-b-0 last:pb-0"
                key={peer.id || peer.ip}
              >
                <div className="tailscale-peer-row flex flex-wrap @[601px]:flex-nowrap items-center gap-1.5 @[601px]:gap-2.5 min-w-0">
                  <DeviceIcon os={peer.os} />
                  <div className="tailscale-peer-info basis-[calc(100%-92px)] @[601px]:basis-auto flex-1 min-w-0">
                    <strong className="text-sm font-medium text-strong break-words">
                      {deviceName(peer)}
                    </strong>
                    <span className="block text-muted text-xs mt-0.5 break-words">
                      {peer.ip}
                      {peer.os ? ` · ${peer.os}` : ""}
                    </span>
                  </div>
                  <span className="tailscale-presence ml-[26px] @[601px]:ml-0 flex items-center gap-[5px] whitespace-nowrap text-muted text-xs">
                    <i
                      className={`block w-1.5 h-1.5 rounded-full ${
                        peer.online ? "bg-success" : "bg-muted"
                      }`}
                    />
                    {peer.online ? "在线" : "离线"}
                  </span>
                  <button
                    type="button"
                    className={`${BTN_ICON} shrink-0`}
                    aria-label={`复制 ${deviceName(peer)} 的地址`}
                    onClick={() => copy(peer.ip, "已复制设备私网地址")}
                  >
                    <Copy size={15} />
                  </button>
                  <button
                    type="button"
                    className={`${BTN_QUIET} group shrink-0 min-h-6 text-xs`}
                    aria-expanded={selected === peer.ip}
                    aria-controls={`tailnet-device-${peer.ip}`}
                    onClick={() => {
                      setSelected(selected === peer.ip ? "" : peer.ip);
                      setUsername("");
                      setPort("80");
                    }}
                  >
                    使用设备
                    <ChevronDown
                      size={14}
                      className={`transition-transform duration-150 motion-reduce:transition-none ${
                        selected === peer.ip ? "rotate-180" : ""
                      }`}
                    />
                  </button>
                </div>
                <AnimatedDisclosure open={selected === peer.ip}>
                  <div
                    className="tailscale-device-detail flex flex-col gap-2 px-3.5 py-3 mt-2 bg-paper border border-ds-card-border rounded-md"
                    id={`tailnet-device-${peer.ip}`}
                  >
                    {peer.name && (
                      <p className={`${FIELD_HELP} tailscale-dns m-0 break-words`}>{peer.name}</p>
                    )}
                    {!peer.online && <p className={`${FIELD_HELP} m-0`}>设备当前离线</p>}
                    <label
                      className="field-label text-sm font-medium text-strong"
                      htmlFor={`tailnet-service-port-${peer.ip}`}
                    >
                      访问设备上的服务
                    </label>
                    <div className="tailscale-connect-form flex flex-col @[601px]:flex-row gap-1.5">
                      <input
                        id={`tailnet-service-port-${peer.ip}`}
                        aria-label="服务端口"
                        type="number"
                        min="1"
                        max="65535"
                        inputMode="numeric"
                        className={`${INPUT_BASE} flex-1 min-w-0 bg-paper`}
                        value={port}
                        onChange={(e) => setPort(e.target.value)}
                      />
                      <button
                        type="button"
                        className={BTN_QUIET}
                        disabled={
                          busy ||
                          !Number.isInteger(Number(port)) ||
                          Number(port) < 1 ||
                          Number(port) > 65535
                        }
                        onClick={async () => {
                          if (await act("open-service", { host: peer.ip, port: Number(port) })) {
                            setNotice("本地连接地址已就绪，请在 Lady Box 环境内使用。");
                          }
                        }}
                      >
                        创建连接地址
                      </button>
                    </div>
                    {(state.forwards || [])
                      .filter((entry) => entry.host === peer.ip)
                      .map((entry) => (
                        <div
                          className="tailscale-forward flex flex-wrap @[601px]:flex-nowrap items-center gap-2 border border-ds-card-border rounded-sm px-2.5 py-2 bg-paper"
                          key={`${entry.host}:${entry.port}`}
                        >
                          <span className="flex-1 min-w-0">
                            <strong className="block text-xs mb-0.5 text-strong">
                              端口 {entry.port}
                            </strong>
                            <code className="text-xs break-words font-mono">{entry.address}</code>
                          </span>
                          <button
                            type="button"
                            className={BTN_ICON}
                            aria-label={`复制端口 ${entry.port} 的连接地址`}
                            onClick={() => copy(entry.address, "已复制 Lady Box 内可用的连接地址")}
                          >
                            <Copy size={14} />
                          </button>
                          <button
                            type="button"
                            className={BTN_QUIET}
                            onClick={async () => {
                              try {
                                if (!(await onOpenBrowser(`http://${entry.address}`))) {
                                  setActionError("服务页面未能打开，请重试。");
                                }
                              } catch {
                                setActionError("服务页面未能打开，请重试。");
                              }
                            }}
                          >
                            打开 HTTP 页面
                          </button>
                        </div>
                      ))}
                    <label
                      className="field-label flex items-center gap-1.5 text-sm font-medium text-strong"
                      htmlFor={`tailnet-ssh-user-${peer.ip}`}
                    >
                      <Terminal size={14} />
                      SSH 连接
                    </label>
                    <div className="tailscale-connect-form flex flex-col @[601px]:flex-row gap-1.5">
                      <input
                        id={`tailnet-ssh-user-${peer.ip}`}
                        className={`${INPUT_BASE} flex-1 min-w-0 bg-paper`}
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        placeholder="设备的系统用户名"
                        autoComplete="off"
                        maxLength={128}
                      />
                      <button
                        type="button"
                        className={BTN_QUIET}
                        disabled={!username.trim() || !/^[a-zA-Z0-9_.@-]+$/.test(username.trim())}
                        onClick={() =>
                          copy(
                            `ssh -l '${username.trim()}' ${peer.ip}`,
                            "已复制 SSH 命令，请在 Lady Box 终端运行",
                          )
                        }
                      >
                        复制 SSH 命令
                      </button>
                    </div>
                  </div>
                </AnimatedDisclosure>
              </article>
            ))}
          </div>
        )}
      </section>
      {connected && (
        <section
          className={`tailscale-section flex flex-col gap-2.5 min-w-0 ${CARD_SURFACE} px-4 py-3.5`}
        >
          <button
            type="button"
            className="tailscale-disclosure flex items-center justify-between gap-2 border-0 bg-transparent p-0 w-full text-strong cursor-pointer text-sm font-medium text-left"
            aria-expanded={sshOpen}
            aria-controls="tailnet-inbound-ssh"
            onClick={() => setSSHOpen(!sshOpen)}
          >
            <span className="flex items-center gap-1.5 text-sm">
              <KeyRound size={16} />
              从其他设备 SSH 到 Lady Box
            </span>
            <ChevronDown
              size={16}
              className={`transition-transform duration-150 motion-reduce:transition-none ${
                sshOpen ? "rotate-180" : ""
              }`}
            />
          </button>
          <AnimatedDisclosure open={sshOpen}>
            <div id="tailnet-inbound-ssh" className="tailscale-detail flex flex-col gap-2 pt-1">
              {address && (
                <div className="tailscale-command flex items-center gap-2 min-w-0 border border-ds-card-border rounded-sm px-2.5 py-1.5 bg-paper">
                  <code className="flex-1 min-w-0 text-xs break-words font-mono">{`ssh ${state.user}@${address}`}</code>
                  <button
                    type="button"
                    className={BTN_ICON}
                    aria-label="复制连接 Lady Box 命令"
                    onClick={() => copy(`ssh ${state.user}@${address}`)}
                  >
                    <Copy size={15} />
                  </button>
                </div>
              )}
              <label
                className="field-label text-sm font-medium text-strong"
                htmlFor="tailscale-key"
              >
                连接设备的 SSH 公钥
              </label>
              <textarea
                id="tailscale-key"
                rows={3}
                className={`${TEXTAREA_BASE} min-h-[60px] bg-paper`}
                placeholder="ssh-ed25519 AAAA…"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                maxLength={8192}
                spellCheck={false}
              />
              <button
                type="button"
                className={`${BTN_QUIET} self-start`}
                disabled={busy || !key.trim()}
                onClick={() => act("add-key", { key: key.trim() })}
              >
                添加公钥
              </button>
              <div className="tailscale-keys flex flex-col gap-1.5">
                {(state.keys || []).map((entry) => (
                  <div className="tailscale-key flex items-center gap-2 min-w-0" key={entry}>
                    <code
                      className="flex-1 min-w-0 whitespace-nowrap overflow-hidden text-ellipsis text-xs font-mono"
                      title={entry}
                    >
                      {entry}
                    </code>
                    <button
                      type="button"
                      className={BTN_ICON}
                      disabled={busy}
                      aria-label="移除 SSH 公钥"
                      onClick={() => act("remove-key", { key: entry })}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </AnimatedDisclosure>
        </section>
      )}
      {connected && state.proxy_url && (
        <section
          className={`tailscale-section flex flex-col gap-2.5 min-w-0 ${CARD_SURFACE} px-4 py-3.5`}
        >
          <button
            type="button"
            className="tailscale-disclosure flex items-center justify-between gap-2 border-0 bg-transparent p-0 w-full text-strong cursor-pointer text-sm font-medium text-left"
            aria-expanded={appsOpen}
            aria-controls="tailnet-apps"
            onClick={() => setAppsOpen(!appsOpen)}
          >
            <span className="flex items-center gap-1.5 text-sm">
              <Network size={16} />
              应用访问私网
            </span>
            <ChevronDown
              size={16}
              className={`transition-transform duration-150 motion-reduce:transition-none ${
                appsOpen ? "rotate-180" : ""
              }`}
            />
          </button>
          <AnimatedDisclosure open={appsOpen}>
            <div id="tailnet-apps" className="tailscale-detail flex flex-col gap-2 pt-1">
              <button
                type="button"
                className={`${BTN_QUIET} self-start`}
                onClick={() =>
                  copy(state.proxy_url || "", "已复制私网 HTTP 代理地址（含本地访问凭据）")
                }
              >
                复制私网代理地址
              </button>
            </div>
          </AnimatedDisclosure>
        </section>
      )}
      {notice && (
        <p
          className="tailscale-notice flex gap-[5px] items-center text-xs m-0 text-focus"
          role="status"
        >
          <Check size={14} />
          {notice}
        </p>
      )}
    </div>
  );
}
