import { useMutation, useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useState } from "react";
import { api } from "./api";
import { queryKeys } from "./api/query-client";
import { InlineSelect } from "./inline-select";
import {
  BTN_BASE,
  ERROR_BANNER,
  FIELD_HELP,
  INPUT_BASE,
  useActiveQueryClient,
} from "./panel-helpers";
import { SafetyMessage } from "./safety-message";

const TEXT_FIELDS = [
  ["hostname", "主机名", "留空使用随机 PC 名称", 15],
  ["username", "Linux 工作账户", "留空随机生成", 24],
  ["work_home", "工作账户主目录", "留空使用 /home/<工作账户>", 69],
  ["browser_username", "Linux 浏览器账户", "留空随机生成", 24],
  ["browser_home", "浏览器账户主目录", "留空使用 /home/<浏览器账户>", 69],
  ["extension_name", "Linux 控制扩展名称", "留空随机选择", 64],
] as const;

const DIMENSIONS = [
  ["display", "Linux 虚拟显示"],
  ["browser", "浏览器初始窗口"],
] as const;

const NATIVE_FIELDS = new Set([
  "hostname",
  "browser_width",
  "browser_height",
  "webgl",
  "canvas",
  "graphics_backend",
]);

const BACKEND_SYSTEMS: Record<string, string> = {
  metal: "macos",
  d3d11: "windows-11",
  vulkan: "linux",
};

export interface GuestProfileData {
  hostname?: string;
  username?: string;
  work_home?: string;
  browser_username?: string;
  browser_home?: string;
  extension_name?: string;
  display_width?: number;
  display_height?: number;
  browser_width?: number;
  browser_height?: number;
  audio_description?: string;
  graphics_backend?: string;
  gpu_backend?: string;
  webgl?: string;
  canvas?: string;
  [key: string]: string | number | undefined;
}

export interface GuestProfileResponse {
  profile: GuestProfileData | null;
  editable: boolean;
  audio_models?: string[];
  host_os?: string;
  container?: boolean;
}

/** Filters and validates initial guest profile fields for the selected guest OS. */
export function guestOptionsForSystem(input: GuestProfileData, system?: string): GuestProfileData {
  const isNative = system === "macos" || system === "windows-11";
  const options: GuestProfileData = isNative
    ? (Object.fromEntries(
        Object.entries(input).filter(([key]) => NATIVE_FIELDS.has(key)),
      ) as GuestProfileData)
    : { ...input };
  const required = options.graphics_backend ? BACKEND_SYSTEMS[options.graphics_backend] : undefined;
  if (required && required !== (isNative ? system : "linux")) {
    delete options.graphics_backend;
  }
  return options;
}

export interface GuestProfileOptionsProps {
  value: GuestProfileData | null;
  onChange: (next: GuestProfileData | null) => void;
  disabled?: boolean;
  system?: string;
}

const guestProfileQueryKey = [...queryKeys.environment.all(), "guest-profile"] as const;

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Advanced onboarding disclosure for customizing initial guest device/graphics fingerprint options. */
export function GuestProfileOptions({
  value,
  onChange,
  disabled = false,
  system,
}: GuestProfileOptionsProps) {
  const activeQueryClient = useActiveQueryClient();
  const [actionError, setActionError] = useState("");

  const profileQuery = useQuery<GuestProfileResponse>(
    {
      queryKey: guestProfileQueryKey,
      queryFn: ({ signal }) =>
        api<GuestProfileResponse>(
          "/environment/guest-profile",
          undefined,
          undefined,
          {},
          { signal },
        ),
    },
    activeQueryClient,
  );

  useEffect(() => {
    if (profileQuery.data && !profileQuery.data.editable) {
      onChange(null);
    }
  }, [profileQuery.data, onChange]);

  const previewMutation = useMutation<
    GuestProfileData,
    Error,
    { webgl: string; canvas: string; graphics_backend: string; gpu_backend: string }
  >(
    {
      mutationFn: (payload) => api<GuestProfileData>("/environment/guest-profile/preview", payload),
      onMutate: () => setActionError(""),
      onSuccess: (preview) => onChange(guestOptionsForSystem(preview, system)),
      onError: (failure) => setActionError(getErrorMessage(failure)),
    },
    activeQueryClient,
  );

  const capabilities = profileQuery.data ?? null;
  const saved = capabilities?.profile ?? null;
  const loaded = Boolean(capabilities);
  const editable = Boolean(capabilities?.editable);
  const error = actionError || (profileQuery.error ? getErrorMessage(profileQuery.error) : "");

  const isNative = system === "macos" || system === "windows-11";
  const options = guestOptionsForSystem(saved || value || {}, system);
  const locked = disabled || !editable || previewMutation.isPending;

  const set = (key: string, next: string | number) => {
    const updated: GuestProfileData = { ...(value || {}), [key]: next };
    if (key === "webgl" && next === "disabled") updated.graphics_backend = "auto";
    if (key === "gpu_backend" && next === "virgl" && updated.graphics_backend === "vulkan") {
      updated.graphics_backend = "opengl";
    }
    onChange(updated);
  };

  return (
    <details className="guest-profile-options pt-2.5 border-t border-line text-sm">
      <summary className="cursor-pointer text-muted font-medium select-none hover:text-strong">
        高级：客机名称与初始设备配置
      </summary>
      {error && (
        <p role="alert" className={ERROR_BANNER}>
          <SafetyMessage message={error} />
        </p>
      )}
      {loaded && !editable && <p className="my-1.5 mb-2.5 text-muted text-xs">已锁定为已有配置</p>}
      {loaded && (editable || saved) && (
        <fieldset
          disabled={locked}
          className="border-0 p-0 mt-2 mb-0 grid grid-cols-1 min-[521px]:grid-cols-2 gap-x-3 gap-y-2.5"
        >
          {TEXT_FIELDS.filter(([key]) => !isNative || key === "hostname").map(
            ([key, label, placeholder, maxLength]) => (
              <label key={key} className="grid gap-1 min-w-0 text-xs text-strong font-medium">
                {label}
                <input
                  className={`${INPUT_BASE} text-sm`}
                  value={String(options[key] ?? "")}
                  maxLength={maxLength}
                  placeholder={placeholder}
                  onChange={(event) => set(key, event.target.value)}
                  autoComplete="off"
                />
              </label>
            ),
          )}
          {DIMENSIONS.filter(([key]) => !isNative || key === "browser").map(([key, label]) => (
            <div key={key} className="grid gap-1 min-w-0 text-xs text-strong font-medium">
              <span>{label}</span>
              <span className="guest-profile-size flex gap-1 items-center">
                {(["width", "height"] as const).map((axis, i) => (
                  <Fragment key={axis}>
                    {i > 0 && "×"}
                    <input
                      aria-label={`${label}${axis === "width" ? "宽度" : "高度"}`}
                      type="number"
                      min={i ? 600 : 800}
                      max={i ? 2160 : 3840}
                      className={`${INPUT_BASE} min-w-0 w-1/2 text-sm`}
                      placeholder={i ? "高（随机）" : "宽（随机）"}
                      value={options[`${key}_${axis}`] || ""}
                      onChange={(event) =>
                        set(
                          `${key}_${axis}`,
                          event.target.value === "" ? 0 : Number(event.target.value),
                        )
                      }
                    />
                  </Fragment>
                ))}
              </span>
            </div>
          ))}
          {!isNative && (
            <label className="grid gap-1 min-w-0 text-xs text-strong font-medium">
              音频设备
              <output className="flex items-center min-h-control-md px-2.5 border border-dashed border-ds-card-border rounded-sm text-muted text-xs font-normal">
                {options.audio_description ||
                  `从 ${capabilities?.audio_models?.length || 12} 个真实型号随机`}
              </output>
            </label>
          )}
          <label className="grid gap-1 min-w-0 text-xs text-strong font-medium">
            浏览器身份
            <output className="flex items-center min-h-control-md px-2.5 border border-dashed border-ds-card-border rounded-sm text-muted text-xs font-normal">
              跟随内置浏览器 UA / Client Hints
            </output>
          </label>
          <div className="grid gap-1 min-w-0 text-xs text-strong font-medium">
            <span>图形渲染后端</span>
            <InlineSelect
              aria-label="图形渲染后端"
              value={String(options.graphics_backend || "auto")}
              onValueChange={(next) => set("graphics_backend", next)}
              disabled={locked || options.webgl === "disabled"}
            >
              <option value="auto">自动使用客机可用设备</option>
              {system === "macos" && <option value="metal">ANGLE / Metal</option>}
              {system === "windows-11" && <option value="d3d11">ANGLE / D3D11</option>}
              {!isNative && (
                <option value="vulkan" disabled={options.gpu_backend === "virgl"}>
                  ANGLE / Vulkan
                </option>
              )}
              <option value="opengl">ANGLE / OpenGL</option>
              <option value="software">SwiftShader 软件模式</option>
            </InlineSelect>
          </div>
          {!isNative && capabilities?.host_os === "linux" && !capabilities.container && (
            <div className="grid gap-1 min-w-0 text-xs text-strong font-medium">
              <span>虚拟 GPU</span>
              <InlineSelect
                aria-label="虚拟 GPU"
                value={String(options.gpu_backend || "default")}
                onValueChange={(next) => set("gpu_backend", next)}
              >
                <option value="default">使用现有虚拟设备</option>
                <option value="virgl">QEMU VirGL + DRI3（实验性）</option>
              </InlineSelect>
            </div>
          )}
          <div className="grid gap-1 min-w-0 text-xs text-strong font-medium">
            <span>WebGL</span>
            <InlineSelect
              aria-label="WebGL"
              value={String(options.webgl || "native")}
              onValueChange={(next) => set("webgl", next)}
            >
              <option value="native">使用客机原生图形能力</option>
              <option value="disabled">关闭网页 3D 图形能力</option>
            </InlineSelect>
          </div>
          <div className="grid gap-1 min-w-0 text-xs text-strong font-medium">
            <span>Canvas 图像读取</span>
            <InlineSelect
              aria-label="Canvas 图像读取"
              value={String(options.canvas || "native")}
              onValueChange={(next) => set("canvas", next)}
            >
              <option value="native">允许网页读取 Canvas 图像</option>
              <option value="blocked">阻止网页读取 Canvas 图像</option>
            </InlineSelect>
          </div>
          {(options.graphics_backend === "software" ||
            options.webgl === "disabled" ||
            options.canvas === "blocked") && (
            <p className={`${FIELD_HELP} col-span-full m-0 text-2xs text-muted`} role="alert">
              高风控提示：当前选择了软件渲染（SwiftShader）、关闭 WebGL 或阻止 Canvas 读取，极易触发
              Cloudflare / Stripe 等站点异常指纹拦截，建议保持客机原生默认设置。
            </p>
          )}
          <button
            type="button"
            className={`${BTN_BASE} col-span-full justify-self-start`}
            onClick={() =>
              previewMutation.mutate({
                webgl: String(options.webgl || "native"),
                canvas: String(options.canvas || "native"),
                graphics_backend: String(options.graphics_backend || "auto"),
                gpu_backend: String(options.gpu_backend || "default"),
              })
            }
          >
            {previewMutation.isPending ? "正在生成…" : "重新随机生成名称和尺寸"}
          </button>
        </fieldset>
      )}
    </details>
  );
}
