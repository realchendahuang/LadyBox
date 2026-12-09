import { Globe2, LoaderCircle } from "lucide-react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { ToneSwitch } from "./components/tone";
import { SettingsRow } from "./features/settings/SettingsPrimitives";
import { InlineSelect } from "./inline-select";
import {
  BTN_BASE,
  BTN_QUIET,
  INPUT_BASE,
  isImeComposing,
  SECTION_HEADING,
  SECTION_TITLE,
} from "./panel-helpers";
import { canonicalExitPolicy, type ExitPolicy } from "./safety-state";

function guardImeEnter(event: ReactKeyboardEvent<HTMLInputElement>): void {
  if (event.key === "Enter" && (event.nativeEvent.isComposing || isImeComposing(event))) {
    event.preventDefault();
  }
}

const COUNTRIES =
  "US GB CA DE FR NL HK TW SG JP KR AU NZ SE FI NO DK IE CH AT ES IT PT PL IN MY TH VN AE BR MX".split(
    " ",
  );
const REGION_NAMES = new Intl.DisplayNames(["zh-CN"], { type: "region" });

export type { ExitPolicy };

export interface ExitLocationObservation {
  ip?: string;
  country?: string;
  region?: string;
  city?: string;
  country_code?: string;
  timezone?: string;
  checked_at?: string;
  suggested_locale?: string;
  suggested_browser_language?: string;
}

export interface ExitPolicyFieldsProps {
  value?: ExitPolicy;
  onChange: (next: ExitPolicy) => void;
  observation?: ExitLocationObservation | null;
  currentLocation?: ExitLocationObservation | null;
  onProbe: () => void;
  busy?: boolean;
  probing?: boolean;
  embedded?: boolean;
}

/** Form fields for configuring static vs. geographic dynamic exit-IP safety rules. */
export function ExitPolicyFields({
  value,
  onChange,
  observation,
  currentLocation,
  onProbe,
  busy = false,
  probing = false,
  embedded = false,
}: ExitPolicyFieldsProps) {
  const policy = { ...canonicalExitPolicy(), ...value };
  const update = <K extends keyof ReturnType<typeof canonicalExitPolicy>>(
    key: K,
    next: ReturnType<typeof canonicalExitPolicy>[K],
  ) => onChange({ ...policy, [key]: next });

  const shown = observation || currentLocation;
  const bind = () => {
    if (!observation) return;
    onChange(
      policy.mode === "static"
        ? { ...policy, ip: observation.ip || "" }
        : {
            ...policy,
            country_code: observation.country_code || "",
            ...(policy.scope === "city" || policy.scope === "region"
              ? {
                  region: observation.region || "",
                  ...(policy.scope === "city" ? { city: observation.city || "" } : {}),
                }
              : {}),
          },
    );
  };

  if (embedded) {
    const locationSummary = shown
      ? [shown.country, shown.region, shown.city].filter(Boolean).join(" · ")
      : "";
    return (
      <>
        <SettingsRow
          label="出口探测"
          searchId="network.exitProbe"
          responsiveStack
          meta={
            shown ? (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                {locationSummary && <span>{locationSummary}</span>}
                {shown.ip && (
                  <code className="tone-tabular dh-tabular rounded-[var(--tone-radius-xs)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-1 py-px font-mono text-2xs text-[var(--tone-ink)] tabular-nums select-text">
                    {shown.ip}
                  </code>
                )}
              </span>
            ) : (
              "检测当前代理的真实出口 IP 与地理位置，用于校验或自动填入下方规则"
            )
          }
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" className={BTN_QUIET} disabled={busy} onClick={onProbe}>
              {probing ? (
                <LoaderCircle
                  size={12}
                  strokeWidth={1.5}
                  className="animate-spin motion-reduce:animate-none"
                />
              ) : (
                <Globe2 size={12} strokeWidth={1.5} />
              )}
              检测
            </button>
            <button
              type="button"
              className={BTN_QUIET}
              disabled={
                busy || !observation || (policy.mode === "dynamic" && policy.scope === "any")
              }
              title={
                !observation
                  ? "请先点击「检测」获取当前出口信息"
                  : policy.mode === "dynamic" && policy.scope === "any"
                    ? "当前允许范围为「不限地区」，无需填入地区"
                    : undefined
              }
              onClick={bind}
            >
              填入
            </button>
          </div>
        </SettingsRow>

        <SettingsRow
          label="静态 IP"
          meta="开启后仅允许匹配指定固定 IPv4，适合独享住宅或固定出口节点"
          searchId="network.staticIp"
        >
          <ToneSwitch
            ariaLabel="静态 IP"
            checked={policy.mode === "static"}
            disabled={busy}
            onCheckedChange={(checked) => update("mode", checked ? "static" : "dynamic")}
          />
        </SettingsRow>

        {policy.mode === "static" ? (
          <SettingsRow label="IPv4 地址" htmlFor="exit-static-ip" responsiveStack>
            <input
              id="exit-static-ip"
              aria-label="绑定的 IPv4 地址"
              className={`${INPUT_BASE} tone-tabular dh-tabular h-8 w-full px-3 font-mono text-sm tabular-nums @[640px]:w-[228px]`}
              value={policy.ip}
              placeholder="首次使用自动绑定"
              spellCheck={false}
              onKeyDown={guardImeEnter}
              onChange={(e) => update("ip", e.target.value)}
            />
          </SettingsRow>
        ) : (
          <>
            <SettingsRow
              label="允许范围"
              meta="出口 IP 超出所选地理范围时自动暂停隔离环境外网，防止账号地区飘移"
              responsiveStack
            >
              <InlineSelect
                aria-label="动态 IP 的允许范围"
                value={policy.scope}
                className="w-full text-sm @[640px]:w-[196px]"
                onValueChange={(next) => update("scope", next)}
              >
                <option value="city">同一城市</option>
                <option value="region">同一州 / 省</option>
                <option value="country">同一国家 / 地区</option>
                <option value="any">不限地区</option>
              </InlineSelect>
            </SettingsRow>

            {policy.scope !== "any" && (
              <SettingsRow label="国家 / 地区" responsiveStack>
                <InlineSelect
                  editable
                  aria-label="允许的国家 / 地区代码"
                  value={policy.country_code}
                  className="w-full text-sm @[640px]:w-[196px]"
                  onValueChange={(next) => update("country_code", next.toUpperCase())}
                  placeholder="例如 US"
                  spellCheck={false}
                >
                  {COUNTRIES.map((code) => (
                    <option key={code} value={code}>
                      {REGION_NAMES.of(code)}
                    </option>
                  ))}
                </InlineSelect>
              </SettingsRow>
            )}

            {policy.scope !== "any" && (policy.scope === "city" || policy.scope === "region") && (
              <SettingsRow label="州 / 省" htmlFor="exit-region" responsiveStack>
                <input
                  id="exit-region"
                  aria-label="所属州 / 省"
                  className={`${INPUT_BASE} h-8 w-full px-3 text-sm @[640px]:w-[196px]`}
                  value={policy.region}
                  onKeyDown={guardImeEnter}
                  onChange={(e) => update("region", e.target.value)}
                  placeholder="例如 California"
                />
              </SettingsRow>
            )}

            {policy.scope === "city" && (
              <SettingsRow label="城市" htmlFor="exit-city" responsiveStack>
                <input
                  id="exit-city"
                  aria-label="允许的城市"
                  className={`${INPUT_BASE} h-8 w-full px-3 text-sm @[640px]:w-[196px]`}
                  value={policy.city}
                  onKeyDown={guardImeEnter}
                  onChange={(e) => update("city", e.target.value)}
                  placeholder="例如 Los Angeles"
                />
              </SettingsRow>
            )}
          </>
        )}
      </>
    );
  }

  return (
    <>
      <div className={`${SECTION_TITLE} mb-3 pb-2`}>
        <h3 className={`${SECTION_HEADING} text-md font-medium`}>IP 变化规则</h3>
      </div>
      <div className="probe-line mt-1.5 mb-2.5 flex flex-wrap items-center gap-2">
        <button type="button" className={BTN_BASE} disabled={busy} onClick={onProbe}>
          {probing ? (
            <LoaderCircle size={13} strokeWidth={1.5} className="spin motion-reduce:animate-none" />
          ) : (
            <Globe2 size={13} strokeWidth={1.5} />
          )}
          检测当前出口
        </button>
        <button
          type="button"
          className={BTN_BASE}
          disabled={busy || !observation || (policy.mode === "dynamic" && policy.scope === "any")}
          onClick={bind}
        >
          用检测结果填写
        </button>
      </div>
      {shown && (
        <div className="exit-observation my-2 flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-[var(--tone-radius-lg)] border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] px-2.5 py-2 text-sm">
          <strong className="font-medium text-strong">
            {[shown.country, shown.region, shown.city].filter(Boolean).join(" · ")}
          </strong>
          <code className="tone-tabular dh-tabular rounded-[var(--tone-radius-xs)] border border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-fill)] px-[5px] py-px font-mono text-xs tabular-nums select-text">
            {shown.ip}
          </code>
          <small className="tone-tabular dh-tabular ml-auto font-sans text-xs text-muted tabular-nums">
            {shown.country_code || shown.timezone} ·{" "}
            {shown.checked_at
              ? new Date(shown.checked_at).toLocaleTimeString("zh-CN", {
                  hour: "2-digit",
                  minute: "2-digit",
                })
              : ""}
            {observation ? " · 刚测得" : ""}
          </small>
        </div>
      )}
      <div className="toggle-row mb-2.5 flex items-center gap-4 border-b border-[var(--tone-border-subtle)] pt-1 pb-2.5">
        <span className="flex-1">
          <strong className="block text-base font-medium text-strong">静态 IP</strong>
        </span>
        <ToneSwitch
          ariaLabel="静态 IP"
          checked={policy.mode === "static"}
          disabled={busy}
          onCheckedChange={(checked) => update("mode", checked ? "static" : "dynamic")}
        />
      </div>
      {policy.mode === "static" ? (
        <label className="mb-3 flex flex-col gap-[5px] text-sm font-medium text-strong">
          绑定的 IPv4 地址
          <input
            className={`${INPUT_BASE} dh-tabular font-mono`}
            value={policy.ip}
            placeholder="首次使用此节点时自动检测并绑定"
            spellCheck={false}
            onKeyDown={guardImeEnter}
            onChange={(e) => update("ip", e.target.value)}
          />
        </label>
      ) : (
        <>
          <div className="field-row grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="mb-3 flex flex-col gap-[5px] text-sm font-medium text-strong">
              <span>动态 IP 的允许范围</span>
              <InlineSelect
                aria-label="动态 IP 的允许范围"
                value={policy.scope}
                onValueChange={(next) => update("scope", next)}
              >
                <option value="city">同一城市</option>
                <option value="region">同一州 / 省</option>
                <option value="country">同一国家 / 地区</option>
                <option value="any">不限地区（受限国家 / 地区除外）</option>
              </InlineSelect>
            </div>
            {policy.scope !== "any" && (
              <div className="mb-3 flex flex-col gap-[5px] text-sm font-medium text-strong">
                <span>允许的国家 / 地区代码</span>
                <InlineSelect
                  editable
                  aria-label="允许的国家 / 地区代码"
                  value={policy.country_code}
                  onValueChange={(next) => update("country_code", next.toUpperCase())}
                  placeholder="例如 US；留空首次绑定"
                  spellCheck={false}
                >
                  {COUNTRIES.map((code) => (
                    <option key={code} value={code}>
                      {REGION_NAMES.of(code)}
                    </option>
                  ))}
                </InlineSelect>
              </div>
            )}
          </div>
          {policy.scope !== "any" && (policy.scope === "city" || policy.scope === "region") && (
            <div className="field-row grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <label className="mb-3 flex flex-col gap-[5px] text-sm font-medium text-strong">
                所属州 / 省
                <input
                  className={INPUT_BASE}
                  value={policy.region}
                  onKeyDown={guardImeEnter}
                  onChange={(e) => update("region", e.target.value)}
                  placeholder="例如 California"
                />
              </label>
              {policy.scope === "city" && (
                <label className="mb-3 flex flex-col gap-[5px] text-sm font-medium text-strong">
                  允许的城市
                  <input
                    className={INPUT_BASE}
                    value={policy.city}
                    onKeyDown={guardImeEnter}
                    onChange={(e) => update("city", e.target.value)}
                    placeholder="例如 Los Angeles"
                  />
                </label>
              )}
            </div>
          )}
        </>
      )}
    </>
  );
}
