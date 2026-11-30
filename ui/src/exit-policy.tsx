import { Globe2, LoaderCircle } from "lucide-react";
import { SettingsRow } from "./features/settings/SettingsPrimitives";
import { InlineSelect } from "./inline-select";
import {
  BTN_BASE,
  BTN_QUIET,
  INPUT_BASE,
  SECTION_HEADING,
  SECTION_TITLE,
  SWITCH_BASE,
} from "./panel-helpers";
import { canonicalExitPolicy, type ExitPolicy } from "./safety-state";

const COUNTRIES = "US GB CA DE FR NL SE FI IE CH AU NZ JP SG KR TW IN BR".split(" ");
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
              <span className="inline-flex items-center gap-1.5 flex-wrap">
                {locationSummary && <span>{locationSummary}</span>}
                {shown.ip && (
                  <code className="px-1 py-px rounded-xs bg-paper font-mono text-2xs text-ink select-text">
                    {shown.ip}
                  </code>
                )}
              </span>
            ) : undefined
          }
        >
          <div className="flex items-center flex-wrap gap-1.5">
            <button type="button" className={BTN_QUIET} disabled={busy} onClick={onProbe}>
              {probing ? (
                <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" />
              ) : (
                <Globe2 size={12} />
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

        <SettingsRow label="静态 IP" searchId="network.staticIp">
          <input
            type="checkbox"
            role="switch"
            aria-label="静态 IP"
            aria-checked={policy.mode === "static"}
            className={SWITCH_BASE}
            checked={policy.mode === "static"}
            onChange={(e) => update("mode", e.target.checked ? "static" : "dynamic")}
          />
        </SettingsRow>

        {policy.mode === "static" ? (
          <SettingsRow label="IPv4 地址" htmlFor="exit-static-ip" responsiveStack>
            <input
              id="exit-static-ip"
              aria-label="绑定的 IPv4 地址"
              className={`${INPUT_BASE} w-full @[640px]:w-[228px] h-8 px-3 text-sm font-mono`}
              value={policy.ip}
              placeholder="首次使用自动绑定"
              spellCheck={false}
              onChange={(e) => update("ip", e.target.value)}
            />
          </SettingsRow>
        ) : (
          <>
            <SettingsRow label="允许范围" responsiveStack>
              <InlineSelect
                aria-label="动态 IP 的允许范围"
                value={policy.scope}
                className="w-full @[640px]:w-[196px] text-sm"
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
                  className="w-full @[640px]:w-[196px] text-sm"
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
                  className={`${INPUT_BASE} w-full @[640px]:w-[196px] h-8 px-3 text-sm`}
                  value={policy.region}
                  onChange={(e) => update("region", e.target.value)}
                  placeholder="例如：加利福尼亚（California）"
                />
              </SettingsRow>
            )}

            {policy.scope === "city" && (
              <SettingsRow label="城市" htmlFor="exit-city" responsiveStack>
                <input
                  id="exit-city"
                  aria-label="允许的城市"
                  className={`${INPUT_BASE} w-full @[640px]:w-[196px] h-8 px-3 text-sm`}
                  value={policy.city}
                  onChange={(e) => update("city", e.target.value)}
                  placeholder="例如：洛杉矶（Los Angeles）"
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
      <div className="probe-line flex items-center flex-wrap gap-2 mt-1.5 mb-2.5">
        <button type="button" className={BTN_BASE} disabled={busy} onClick={onProbe}>
          {probing ? (
            <LoaderCircle
              size={13}
              strokeWidth={1.65}
              className="spin motion-reduce:animate-none"
            />
          ) : (
            <Globe2 size={13} strokeWidth={1.65} />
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
        <div className="exit-observation flex items-center flex-wrap gap-x-2.5 gap-y-2 px-2.5 py-2 my-2 border border-line rounded-lg bg-chrome text-sm">
          <strong className="text-strong font-medium">
            {[shown.country, shown.region, shown.city].filter(Boolean).join(" · ")}
          </strong>
          <code className="px-[5px] py-px rounded-xs bg-paper font-mono text-xs select-text">
            {shown.ip}
          </code>
          <small className="ml-auto text-xs text-muted">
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
      <label className="toggle-row flex items-center gap-4 pt-1 pb-2.5 mb-2.5 border-b border-ds-hairline">
        <span className="flex-1">
          <strong className="block text-base font-medium text-strong">静态 IP</strong>
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-checked={policy.mode === "static"}
          className={SWITCH_BASE}
          checked={policy.mode === "static"}
          onChange={(e) => update("mode", e.target.checked ? "static" : "dynamic")}
        />
      </label>
      {policy.mode === "static" ? (
        <label className="flex flex-col gap-[5px] mb-3 text-sm font-medium text-strong">
          绑定的 IPv4 地址
          <input
            className={INPUT_BASE}
            value={policy.ip}
            placeholder="首次使用此节点时自动检测并绑定"
            spellCheck={false}
            onChange={(e) => update("ip", e.target.value)}
          />
        </label>
      ) : (
        <>
          <div className="field-row grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="flex flex-col gap-[5px] mb-3 text-sm font-medium text-strong">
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
              <div className="flex flex-col gap-[5px] mb-3 text-sm font-medium text-strong">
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
            <div className="field-row grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <label className="flex flex-col gap-[5px] mb-3 text-sm font-medium text-strong">
                所属州 / 省
                <input
                  className={INPUT_BASE}
                  value={policy.region}
                  onChange={(e) => update("region", e.target.value)}
                  placeholder="例如 California"
                />
              </label>
              {policy.scope === "city" && (
                <label className="flex flex-col gap-[5px] mb-3 text-sm font-medium text-strong">
                  允许的城市
                  <input
                    className={INPUT_BASE}
                    value={policy.city}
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
