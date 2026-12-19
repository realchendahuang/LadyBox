import { Globe2 } from "lucide-react";
import { memo, type KeyboardEvent as ReactKeyboardEvent, useId } from "react";
import { ToneButton, ToneInput, ToneSelect, ToneSwitch } from "./components/tone";
import { SettingsRow } from "./features/settings/SettingsPrimitives";
import { InlineSelect } from "./inline-select";
import { isImeComposing, SECTION_HEADING, SECTION_TITLE } from "./panel-helpers";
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
export const ExitPolicyFields = memo(function ExitPolicyFields({
  value,
  onChange,
  observation,
  currentLocation,
  onProbe,
  busy = false,
  probing = false,
  embedded = false,
}: ExitPolicyFieldsProps) {
  const fieldIdPrefix = useId();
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
                  <code className="tone-tabular rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-px font-mono text-xs text-[var(--tone-ink)] tabular-nums select-text">
                    {shown.ip}
                  </code>
                )}
              </span>
            ) : undefined
          }
        >
          <div className="flex flex-wrap items-center gap-1">
            <ToneButton
              type="button"
              size="xs"
              variant="ghost"
              loading={probing}
              disabled={busy}
              onClick={onProbe}
            >
              <Globe2 size={12} strokeWidth={1.5} aria-hidden="true" />
              检测
            </ToneButton>
            {observation && !(policy.mode === "dynamic" && policy.scope === "any") && (
              <ToneButton type="button" size="xs" variant="ghost" disabled={busy} onClick={bind}>
                填入
              </ToneButton>
            )}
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
            <ToneInput
              id="exit-static-ip"
              size="sm"
              aria-label="绑定的 IPv4 地址"
              wrapperClassName="w-full @[640px]:w-[228px]"
              className="tone-tabular font-mono tabular-nums"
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
              meta={
                policy.scope === "any"
                  ? "已关闭跨国飘移拦截，出口切至他国不会自动暂停外网"
                  : "出口 IP 超出所选地理范围时自动暂停隔离环境外网，防止账号地区飘移"
              }
              responsiveStack
            >
              <ToneSelect
                size="sm"
                mobileSheet={false}
                ariaLabel="动态 IP 的允许范围"
                value={policy.scope}
                className="w-full @[640px]:w-[196px]"
                triggerClassName="text-sm"
                options={[
                  { value: "city", label: "同一城市" },
                  { value: "region", label: "同一州 / 省" },
                  { value: "country", label: "同一国家 / 地区" },
                  { value: "any", label: "不限地区" },
                ]}
                onValueChange={(next) => update("scope", next)}
              />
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
                <ToneInput
                  id="exit-region"
                  size="sm"
                  aria-label="所属州 / 省"
                  wrapperClassName="w-full @[640px]:w-[196px]"
                  value={policy.region}
                  onKeyDown={guardImeEnter}
                  onChange={(e) => update("region", e.target.value)}
                  placeholder="例如 California"
                />
              </SettingsRow>
            )}

            {policy.scope === "city" && (
              <SettingsRow label="城市" htmlFor="exit-city" responsiveStack>
                <ToneInput
                  id="exit-city"
                  size="sm"
                  aria-label="允许的城市"
                  wrapperClassName="w-full @[640px]:w-[196px]"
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
        <h3 className={`${SECTION_HEADING} text-sm font-medium`}>IP 变化规则</h3>
      </div>
      <div className="probe-line mt-1.5 mb-2.5 flex flex-wrap items-center gap-1.5">
        <ToneButton
          type="button"
          size="sm"
          variant="ghost"
          loading={probing}
          disabled={busy}
          onClick={onProbe}
        >
          <Globe2 size={13} strokeWidth={1.5} aria-hidden="true" />
          检测当前出口
        </ToneButton>
        {observation && !(policy.mode === "dynamic" && policy.scope === "any") && (
          <ToneButton type="button" size="sm" variant="ghost" disabled={busy} onClick={bind}>
            用检测结果填写
          </ToneButton>
        )}
      </div>
      {shown && (
        <div className="exit-observation my-2 flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)] px-3 py-2 text-sm">
          <strong className="font-medium text-[var(--tone-ink)]">
            {[shown.country, shown.region, shown.city].filter(Boolean).join(" · ")}
          </strong>
          <code className="tone-tabular rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-[5px] py-px font-mono text-xs tabular-nums select-text">
            {shown.ip}
          </code>
          <small className="tone-tabular ml-auto font-sans text-xs text-[var(--tone-ink-muted)] tabular-nums">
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
          <strong className="block text-base font-medium text-[var(--tone-ink)]">静态 IP</strong>
        </span>
        <ToneSwitch
          ariaLabel="静态 IP"
          checked={policy.mode === "static"}
          disabled={busy}
          onCheckedChange={(checked) => update("mode", checked ? "static" : "dynamic")}
        />
      </div>
      {policy.mode === "static" ? (
        <div className="mb-3 flex flex-col gap-[5px] text-sm font-medium text-[var(--tone-ink)]">
          <label htmlFor={`${fieldIdPrefix}-ip`}>绑定的 IPv4 地址</label>
          <ToneInput
            id={`${fieldIdPrefix}-ip`}
            size="sm"
            className="tone-tabular font-mono tabular-nums"
            value={policy.ip}
            placeholder="首次使用此节点时自动检测并绑定"
            spellCheck={false}
            onKeyDown={guardImeEnter}
            onChange={(e) => update("ip", e.target.value)}
          />
        </div>
      ) : (
        <>
          <div className="field-row grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="mb-3 flex flex-col gap-[5px] text-sm font-medium text-[var(--tone-ink)]">
              <span>动态 IP 的允许范围</span>
              <ToneSelect
                size="sm"
                mobileSheet={false}
                ariaLabel="动态 IP 的允许范围"
                value={policy.scope}
                options={[
                  { value: "city", label: "同一城市" },
                  { value: "region", label: "同一州 / 省" },
                  { value: "country", label: "同一国家 / 地区" },
                  { value: "any", label: "不限地区（受限国家 / 地区除外）" },
                ]}
                onValueChange={(next) => update("scope", next)}
              />
              {policy.scope === "any" && (
                <small className="font-normal text-[var(--tone-warning-ink)]">
                  已关闭跨国飘移拦截，存在异地切换风险
                </small>
              )}
            </div>
            {policy.scope !== "any" && (
              <div className="mb-3 flex flex-col gap-[5px] text-sm font-medium text-[var(--tone-ink)]">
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
              <div className="mb-3 flex flex-col gap-[5px] text-sm font-medium text-[var(--tone-ink)]">
                <label htmlFor={`${fieldIdPrefix}-region`}>所属州 / 省</label>
                <ToneInput
                  id={`${fieldIdPrefix}-region`}
                  size="sm"
                  value={policy.region}
                  onKeyDown={guardImeEnter}
                  onChange={(e) => update("region", e.target.value)}
                  placeholder="例如 California"
                />
              </div>
              {policy.scope === "city" && (
                <div className="mb-3 flex flex-col gap-[5px] text-sm font-medium text-[var(--tone-ink)]">
                  <label htmlFor={`${fieldIdPrefix}-city`}>允许的城市</label>
                  <ToneInput
                    id={`${fieldIdPrefix}-city`}
                    size="sm"
                    value={policy.city}
                    onKeyDown={guardImeEnter}
                    onChange={(e) => update("city", e.target.value)}
                    placeholder="例如 Los Angeles"
                  />
                </div>
              )}
            </div>
          )}
        </>
      )}
    </>
  );
});
