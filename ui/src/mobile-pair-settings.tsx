import { useMutation, useQuery } from "@tanstack/react-query";
import { QrCode } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, writeClipboard } from "./api";
import { queryKeys } from "./api/query-client";
import {
  BTN_BASE,
  BTN_PRIMARY,
  CARD_SURFACE,
  ERROR_BANNER,
  FIELD_HELP,
  INPUT_BASE,
  SECTION_HEADING,
  SECTION_TITLE,
  useActiveQueryClient,
} from "./panel-helpers";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "./stores";

export interface MobilePairDevice {
  model?: string;
  platform?: string;
}

export interface MobilePairCode {
  image: string;
  manual: string;
  expires: string;
}

export interface MobilePairStatus {
  paired: boolean;
  status?: string;
  device?: MobilePairDevice | null;
  keep_awake?: { error?: string } | null;
}

export interface MobilePairSettingsProps {
  relay: string;
  savedRelay: string;
  onChange: (value: string) => void;
  onSaveRelay?: () => void;
  savingRelay?: boolean;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const mobilePairQueryKey = [...queryKeys.client.all(), "mobile-pair"] as const;

/** Manages mobile pairing QR code/manual token generation, paired device removal, and relay selection. */
export function MobilePairSettings({
  relay,
  savedRelay,
  onChange,
  onSaveRelay,
  savingRelay = false,
  onConfirm,
}: MobilePairSettingsProps) {
  const activeQueryClient = useActiveQueryClient();
  const [custom, setCustom] = useState(Boolean(relay));
  const [token, setToken] = useState("");
  const [code, setCode] = useState<MobilePairCode | null>(null);
  const [paired, setPaired] = useState(false);
  const [device, setDevice] = useState<MobilePairDevice | null>(null);
  const [power, setPower] = useState<{ error?: string } | null>(null);
  const [notice, setNotice] = useState("");
  const statusRevision = useRef(0);

  const pairQuery = useQuery<MobilePairStatus>(
    {
      queryKey: mobilePairQueryKey,
      queryFn: ({ signal }) =>
        api<MobilePairStatus>("/mobile-pair", undefined, undefined, {}, { signal }),
      refetchInterval: code ? 1500 : 3000,
    },
    activeQueryClient,
  );

  useEffect(() => {
    const state = pairQuery.data;
    if (!state) return;
    setPaired(state.paired);
    setDevice(state.paired ? (state.device ?? null) : null);
    setPower(state.paired ? (state.keep_awake ?? null) : null);
    if (state.paired) {
      setCode(null);
    } else if (code && Date.now() >= Date.parse(code.expires)) {
      setCode(null);
      setNotice("二维码已过期，请重新生成。");
    } else if (code && state.status?.includes("未完成")) {
      setCode(null);
      setNotice(state.status);
    }
  }, [pairQuery.data, code]);

  useEffect(() => {
    if (pairQuery.error) {
      setNotice(getErrorMessage(pairQuery.error));
    }
  }, [pairQuery.error]);

  const generateMutation = useMutation<MobilePairCode, Error, void>(
    {
      mutationFn: () =>
        api<MobilePairCode>("/mobile-pair", {
          relay: savedRelay,
          admin: custom ? token : "",
        }),
      onMutate: () => {
        setNotice("");
        setCode(null);
      },
      onSuccess: (next) => {
        setCode(next);
      },
      onError: (failure) => setNotice(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const removeMutation = useMutation<unknown, Error, void>(
    {
      mutationFn: () => api("/mobile-pair", {}, "DELETE"),
      onSuccess: () => {
        statusRevision.current++;
        setPaired(false);
        setDevice(null);
        setPower(null);
        setNotice("");
        void activeQueryClient.invalidateQueries({ queryKey: mobilePairQueryKey });
      },
      onError: (failure) => setNotice(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const busy = generateMutation.isPending || removeMutation.isPending;

  async function remove() {
    if (
      !(await onConfirm({
        title: "移除配对手机？",
        body: device?.model
          ? `移除 ${device.model} 后，这部手机需要重新扫码才能访问工作台。`
          : "这部手机需要重新扫码才能访问工作台。",
        confirm: "移除手机",
      }))
    ) {
      return;
    }
    removeMutation.mutate();
  }

  const relayDirty = relay !== savedRelay;

  return (
    <section className="remote-link-settings max-w-[680px] mx-auto" aria-label="远程连接">
      <div className={SECTION_TITLE}>
        <h3 className={SECTION_HEADING}>远程连接</h3>
      </div>
      <section className={`remote-pair-card ${CARD_SURFACE}`} aria-label="手机配对">
        <div className="remote-pair-main flex flex-col sm:flex-row items-start gap-3.5">
          {code && (
            <div className="remote-pair-code flex-none text-center">
              <img
                src={code.image}
                alt="手机配对二维码"
                width={176}
                height={176}
                className="block w-[176px] h-[176px] rounded-md [image-rendering:pixelated]"
              />
              <p className={`${FIELD_HELP} mt-2 mb-0`}>约 2 分钟内有效</p>
            </div>
          )}
          {!code && !paired && (
            <div
              className="remote-pair-placeholder w-[88px] h-[88px] flex-none grid place-items-center border border-dashed border-line rounded-md text-muted bg-paper"
              aria-hidden="true"
            >
              <QrCode size={36} strokeWidth={1.4} />
            </div>
          )}
          <div className="remote-pair-body flex-1 min-w-0 text-left">
            <h4 className="m-0 mb-1 text-base font-semibold text-strong">
              {paired ? "手机已配对" : "用手机连接 Lady Box"}
            </h4>
            {paired && (
              <p className="remote-pair-device flex flex-col gap-0.5 my-1.5 px-3 py-2 border border-ds-card-border rounded-sm bg-paper text-sm break-words">
                {device?.model ? (
                  <>
                    <strong className="text-strong font-semibold">{device.model}</strong>
                    <span className="text-xs text-muted">
                      {device.platform === "ios" ? "iOS" : "Android"}
                    </span>
                  </>
                ) : (
                  <span className="text-xs text-muted">
                    型号待获取，请更新手机端 Lady Box 后重新连接。
                  </span>
                )}
              </p>
            )}
            {!paired && (
              <p className="remote-pair-instruction mt-1 mb-2 text-xs leading-[1.45] text-muted">
                在手机 Lady Box 选择「连接电脑」，扫码或粘贴配对码
              </p>
            )}
            {paired && power?.error && (
              <p role="alert" className={ERROR_BANNER}>
                主机防休眠未生效：{power.error}
              </p>
            )}
            <div className="remote-pair-actions flex flex-wrap gap-2 mt-2">
              {paired ? (
                <button type="button" className={BTN_BASE} disabled={busy} onClick={remove}>
                  移除配对手机
                </button>
              ) : (
                <button
                  type="button"
                  className={BTN_PRIMARY}
                  disabled={busy || relayDirty || (custom && !relay)}
                  onClick={() => generateMutation.mutate()}
                >
                  <QrCode size={15} />
                  {busy ? "正在生成…" : code ? "刷新二维码" : "生成配对二维码"}
                </button>
              )}
              {code && (
                <button
                  type="button"
                  className={BTN_BASE}
                  onClick={async () => {
                    try {
                      await writeClipboard(code.manual);
                      setNotice("一次性配对码已复制，可在手机上粘贴。");
                    } catch {
                      setNotice("复制失败，请使用二维码。");
                    }
                  }}
                >
                  复制配对码
                </button>
              )}
            </div>
            {notice && (
              <p role="status" className={`${FIELD_HELP} mt-2 mb-0 break-words`}>
                {notice}
              </p>
            )}
          </div>
        </div>
      </section>
      <section className={`remote-relay-settings mt-3 ${CARD_SURFACE}`} aria-label="中继设置">
        <div className="remote-relay-row flex items-center justify-between flex-wrap gap-2.5">
          <div>
            <h4 className="m-0 text-base font-semibold text-strong">中继服务</h4>
          </div>
          <fieldset
            className="remote-relay-options inline-flex min-w-0 m-0 p-[3px] border border-ds-card-border rounded-pill bg-paper"
            aria-label="中继服务"
          >
            <button
              type="button"
              aria-pressed={!custom}
              className={`min-h-control-xs px-3 py-0.5 border-0 rounded-pill text-xs cursor-[var(--control-cursor,default)] transition-colors ${
                !custom
                  ? "bg-selected text-strong font-medium shadow-xs"
                  : "bg-transparent text-muted hover:text-strong"
              }`}
              onClick={() => {
                setCustom(false);
                setToken("");
                onChange("");
                setCode(null);
              }}
            >
              Lady Box 官方中继
            </button>
            <button
              type="button"
              aria-pressed={custom}
              className={`min-h-control-xs px-3 py-0.5 border-0 rounded-pill text-xs cursor-[var(--control-cursor,default)] transition-colors ${
                custom
                  ? "bg-selected text-strong font-medium shadow-xs"
                  : "bg-transparent text-muted hover:text-strong"
              }`}
              onClick={() => setCustom(true)}
            >
              自建中继
            </button>
          </fieldset>
        </div>
        {custom && (
          <div className="remote-relay-fields grid grid-cols-1 sm:grid-cols-2 gap-2.5 mt-2.5">
            <label className="flex flex-col gap-[5px] text-sm font-semibold text-strong">
              自建中继地址
              <input
                className={INPUT_BASE}
                value={relay}
                placeholder="https://relay.example.com"
                onChange={(e) => {
                  onChange(e.target.value);
                  setToken("");
                  setCode(null);
                }}
              />
            </label>
            <label className="flex flex-col gap-[5px] text-sm font-semibold text-strong">
              管理令牌（可选）
              <input
                className={INPUT_BASE}
                type="password"
                autoComplete="off"
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
            </label>
          </div>
        )}
        {relayDirty && (
          <div className="remote-relay-save flex items-center justify-between gap-2.5 mt-2.5 pt-2.5 border-t border-ds-hairline">
            {onSaveRelay && (
              <button
                type="button"
                className={BTN_PRIMARY}
                disabled={savingRelay || (custom && !relay.trim())}
                onClick={onSaveRelay}
              >
                {savingRelay ? "正在保存…" : "保存中继"}
              </button>
            )}
          </div>
        )}
      </section>
    </section>
  );
}
