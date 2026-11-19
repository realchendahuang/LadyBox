import React, { useEffect, useState } from "react";
import { api } from "./api";
import { InlineSelect } from "./inline-select";
import { SafetyMessage } from "./safety-message";

const textFields = [
  ["hostname", "主机名", "留空使用随机 PC 名称", 15],
  ["username", "Linux 工作账户", "留空随机生成", 24],
  ["work_home", "工作账户主目录", "留空使用 /home/<工作账户>", 69],
  ["browser_username", "Linux 浏览器账户", "留空随机生成", 24],
  ["browser_home", "浏览器账户主目录", "留空使用 /home/<浏览器账户>", 69],
  ["extension_name", "Linux 控制扩展名称", "留空随机选择", 64],
];
const dimensions = [["display", "Linux 虚拟显示"], ["browser", "浏览器初始窗口"]];

const nativeFields = new Set(["hostname", "browser_width", "browser_height", "webgl", "canvas", "graphics_backend"]);
const backendSystems = { metal: "macos", d3d11: "windows-11", vulkan: "linux" };

export function guestOptionsForSystem(input, system) {
  const native = system === "macos" || system === "windows-11";
  const options = native
    ? Object.fromEntries(Object.entries(input).filter(([key]) => nativeFields.has(key)))
    : { ...input };
  const required = backendSystems[options.graphics_backend];
  if (required && required !== (native ? system : "linux")) delete options.graphics_backend;
  return options;
}

export function GuestProfileOptions({ value, onChange, disabled, system }) {
  const [saved, setSaved] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [editable, setEditable] = useState(false);
  const [error, setError] = useState("");
  const [generating, setGenerating] = useState(false);
  const [capabilities, setCapabilities] = useState(null);
  useEffect(() => {
    let live = true;
    api("/environment/guest-profile").then(result => {
      if (!live) return;
      setSaved(result.profile); setEditable(result.editable); setLoaded(true);
      setCapabilities(result);
      if (!result.editable) onChange(null);
    }).catch(error => { if (live) setError(error.message); });
    return () => { live = false; };
  }, [onChange]);
  const native = system === "macos" || system === "windows-11";
  const options = guestOptionsForSystem(saved || value || {}, system);
  const locked = disabled || !editable || generating;
  const set = (key, next) => {
    const updated = { ...(value || {}), [key]: next };
    if (key === "webgl" && next === "disabled") updated.graphics_backend = "auto";
    if (key === "gpu_backend" && next === "virgl" && updated.graphics_backend === "vulkan") updated.graphics_backend = "opengl";
    onChange(updated);
  };
  async function randomize() {
    setGenerating(true); setError("");
    try {
      const preview = await api("/environment/guest-profile/preview", { webgl: options.webgl || "native", canvas: options.canvas || "native", graphics_backend: options.graphics_backend || "auto", gpu_backend: options.gpu_backend || "default" });
      onChange(guestOptionsForSystem(preview, system));
    }
    catch (error) { setError(error.message); }
    finally { setGenerating(false); }
  }
  return (
    <details className="guest-profile-options">
      <summary>高级：客机名称与初始设备配置</summary>
      {error && <p role="alert"><SafetyMessage message={error} /></p>}
      {loaded && !editable && <p>已锁定为已有配置</p>}
      {loaded && (editable || saved) && (
        <fieldset disabled={locked}>
          {textFields.filter(([key]) => !native || key === "hostname").map(([key, label, placeholder, maxLength]) => (
            <label key={key}>
              {label}
              <input value={options[key] || ""} maxLength={maxLength} placeholder={placeholder} onChange={event => set(key, event.target.value)} autoComplete="off" />
            </label>
          ))}
          {dimensions.filter(([key]) => !native || key === "browser").map(([key, label]) => (
            <label key={key}>
              {label}
              <span className="guest-profile-size">
                {["width", "height"].map((axis, i) => (
                  <React.Fragment key={axis}>
                    {i > 0 && "×"}
                    <input
                      type="number"
                      min={i ? 600 : 800}
                      max={i ? 2160 : 3840}
                      placeholder={i ? "高（随机）" : "宽（随机）"}
                      value={options[`${key}_${axis}`] || ""}
                      onChange={event => set(`${key}_${axis}`, event.target.value === "" ? 0 : Number(event.target.value))}
                    />
                  </React.Fragment>
                ))}
              </span>
            </label>
          ))}
          {!native && (
            <label>
              音频设备
              <output>{options.audio_description || `从 ${capabilities?.audio_models?.length || 12} 个真实型号随机`}</output>
            </label>
          )}
          <label>
            浏览器身份
            <output>跟随内置浏览器 UA / Client Hints</output>
          </label>
          <label>
            图形渲染后端
            <InlineSelect aria-label="图形渲染后端" value={options.graphics_backend || "auto"} onValueChange={value => set("graphics_backend", value)} disabled={locked || options.webgl === "disabled"}>
              <option value="auto">自动使用客机可用设备</option>
              {system === "macos" && <option value="metal">ANGLE / Metal</option>}
              {system === "windows-11" && <option value="d3d11">ANGLE / D3D11</option>}
              {!native && <option value="vulkan" disabled={options.gpu_backend === "virgl"}>ANGLE / Vulkan</option>}
              <option value="opengl">ANGLE / OpenGL</option>
              <option value="software">SwiftShader 软件模式</option>
            </InlineSelect>
          </label>
          {!native && capabilities?.host_os === "linux" && !capabilities.container && (
            <label>
              虚拟 GPU
              <InlineSelect aria-label="虚拟 GPU" value={options.gpu_backend || "default"} onValueChange={value => set("gpu_backend", value)}>
                <option value="default">使用现有虚拟设备</option>
                <option value="virgl">QEMU VirGL + DRI3（实验性）</option>
              </InlineSelect>
            </label>
          )}
          <label>
            WebGL
            <InlineSelect aria-label="WebGL" value={options.webgl || "native"} onValueChange={value => set("webgl", value)}>
              <option value="native">使用客机原生图形能力</option>
              <option value="disabled">关闭网页 3D 图形能力</option>
            </InlineSelect>
          </label>
          <label>
            Canvas 图像读取
            <InlineSelect aria-label="Canvas 图像读取" value={options.canvas || "native"} onValueChange={value => set("canvas", value)}>
              <option value="native">允许网页读取 Canvas 图像</option>
              <option value="blocked">阻止网页读取 Canvas 图像</option>
            </InlineSelect>
          </label>
          {(options.graphics_backend === "software" || options.webgl === "disabled" || options.canvas === "blocked") && (
            <p className="field-help" role="alert">
              高风控提示：当前选择了软件渲染（SwiftShader）、关闭 WebGL 或阻止 Canvas 读取，极易触发 Cloudflare / Stripe 等站点异常指纹拦截，建议保持客机原生默认设置。
            </p>
          )}
          <button type="button" onClick={randomize}>{generating ? "正在生成…" : "重新随机生成名称和尺寸"}</button>
        </fieldset>
      )}
    </details>
  );
}
