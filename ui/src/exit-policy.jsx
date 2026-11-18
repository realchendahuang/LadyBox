import { InlineSelect } from "./inline-select";
import React from "react";
import { Globe2, LoaderCircle } from "lucide-react";
import { canonicalExitPolicy } from "./safety-state.mjs";

const countries =
  "US GB CA DE FR NL SE FI IE CH AU NZ JP SG KR HK MO TW IN BR".split(" ");
const names = new Intl.DisplayNames(["zh-CN"], { type: "region" });

export function ExitPolicyFields({
  value,
  onChange,
  observation,
  currentLocation,
  onProbe,
  busy,
  probing,
}) {
  const policy = { ...canonicalExitPolicy(), ...value };
  const update = (key, next) => onChange({ ...policy, [key]: next });
  const shown = observation || currentLocation;
  const bind = () =>
    onChange(
      policy.mode === "static"
        ? { ...policy, ip: observation.ip }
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
  return (
    <>
      <div className="section-title">
        <h3>IP 变化规则</h3>
        <p>中国大陆出口禁止放行；静态 IP 和不限地区也必须确认出口国家。</p>
      </div>
      <div className="probe-line">
        <button type="button" disabled={busy} onClick={onProbe}>
          {probing ? <LoaderCircle size={13} className="spin" /> : <Globe2 size={13} />}
          检测当前出口
        </button>
        <button
          type="button"
          disabled={busy || !observation || (policy.mode === "dynamic" && policy.scope === "any")}
          onClick={bind}
        >
          用检测结果填写
        </button>
      </div>
      {shown && (
        <div className="exit-observation">
          <strong>
            {[shown.country, shown.region, shown.city].filter(Boolean).join(" · ")}
          </strong>
          <code>{shown.ip}</code>
          <small>
            {shown.country_code || shown.timezone} ·{" "}
            {new Date(shown.checked_at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}
            {observation ? " · 刚测得" : ""}
          </small>
        </div>
      )}
      <label className="toggle-row">
        <span>
          <strong>静态 IP</strong>
          <small>绑定当前出口节点 IPv4；地址漂移时自动暂停外网。</small>
        </span>
        <input
          type="checkbox"
          role="switch"
          checked={policy.mode === "static"}
          onChange={(e) => update("mode", e.target.checked ? "static" : "dynamic")}
        />
      </label>
      {policy.mode === "static" ? (
        <label>
          绑定的 IPv4 地址
          <input
            value={policy.ip}
            placeholder="首次使用此节点时自动检测并绑定"
            spellCheck="false"
            onChange={(e) => update("ip", e.target.value)}
          />
        </label>
      ) : (
        <>
          <div className="field-row">
            <label>
              动态 IP 的允许范围
              <InlineSelect
                aria-label="动态 IP 的允许范围"
                value={policy.scope}
                onValueChange={(next) => update("scope", next)}
              >
                <option value="city">同一城市</option>
                <option value="region">同一州／省</option>
                <option value="country">同一国家／地区</option>
                <option value="any">不限地区（中国大陆除外）</option>
              </InlineSelect>
            </label>
            {policy.scope !== "any" && (
              <label>
                允许的国家／地区代码
                <InlineSelect
                  editable
                  aria-label="允许的国家／地区代码"
                  value={policy.country_code}
                  onValueChange={(next) => update("country_code", next.toUpperCase())}
                  placeholder="例如 US；留空首次绑定"
                  maxLength={2}
                  spellCheck="false"
                >
                  {countries.map((code) => (
                    <option key={code} value={code}>
                      {names.of(code)}
                    </option>
                  ))}
                </InlineSelect>
              </label>
            )}
          </div>
          {policy.scope !== "any" && (policy.scope === "city" || policy.scope === "region") && (
            <div className="field-row">
              <label>
                所属州／省
                <input
                  value={policy.region}
                  onChange={(e) => update("region", e.target.value)}
                  placeholder="例如 California"
                />
              </label>
              {policy.scope === "city" && (
                <label>
                  允许的城市
                  <input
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
      <p className="footnote">
        规则按最终出口节点独立记忆；命中大陆网段、定位为中国大陆、无法确认出口地区或超出保存范围时自动暂停外网。
      </p>
    </>
  );
}
