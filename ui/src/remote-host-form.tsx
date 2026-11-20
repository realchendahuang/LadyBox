import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { api } from "./api";
import { InlineSelect } from "./inline-select";
import { Modal } from "./modal";
import { BTN_BASE, BTN_PRIMARY, ERROR_BANNER, INPUT_LG } from "./panel-ui";

export interface RemoteHostAuth {
  kind: "key_file" | "agent" | (string & {});
  identity_file?: string;
}

export interface RemoteHostConfig {
  id?: string;
  name: string;
  host: string;
  port: number | string;
  user: string;
  platform?: string;
  auth: RemoteHostAuth;
  executable?: string;
  config_path?: string;
  host_key?: unknown;
}

export interface HostFormProps {
  initial?: RemoteHostConfig | null;
  platform?: string;
  onSaved: (saved: RemoteHostConfig) => Promise<void> | void;
  onClose: () => void;
}

const emptyHost = (): RemoteHostConfig => ({
  name: "",
  host: "",
  port: 22,
  user: "",
  platform: "linux",
  auth: { kind: "key_file", identity_file: "" },
  executable: "cage",
  config_path: "",
});

const FIELD_LABEL_CLASS = "flex flex-col gap-1 text-sm font-medium text-strong";

export function HostForm({ initial, platform, onSaved, onClose }: HostFormProps) {
  const [form, setForm] = useState<RemoteHostConfig>(() =>
    initial ? structuredClone(initial) : emptyHost(),
  );
  const [error, setError] = useState("");

  const update = <K extends keyof RemoteHostConfig>(field: K, value: RemoteHostConfig[K]) =>
    setForm((old) => ({
      ...old,
      [field]: value,
      ...(field === "host" || field === "port" ? { host_key: undefined } : {}),
    }));

  const saveMutation = useMutation({
    mutationFn: async () => {
      const saved = await api<RemoteHostConfig>(
        form.id ? `/client/hosts/${form.id}` : "/client/hosts",
        { ...form, port: Number(form.port) },
        form.id ? "PUT" : "POST",
      );
      await onSaved(saved);
      return saved;
    },
    onMutate: () => {
      setError("");
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : String(err));
    },
  });

  const busy = saveMutation.isPending;

  function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    saveMutation.mutate();
  }

  return (
    <Modal title={form.id ? "编辑远程主机" : "添加远程主机"} onClose={busy ? undefined : onClose}>
      <form
        className="remote-host-form px-[18px] pt-3.5 pb-4 overflow-y-auto overscroll-contain"
        onSubmit={save}
      >
        {error && (
          <p className={`${ERROR_BANNER} mb-2.5 mt-0`} role="alert">
            {error}
          </p>
        )}
        <fieldset disabled={busy} className="border-0 p-0 min-w-0 m-0 grid gap-2.5">
          <label className={FIELD_LABEL_CLASS}>
            主机名称
            <input
              required
              className={INPUT_LG}
              value={form.name}
              onChange={(event) => update("name", event.target.value)}
              placeholder="例如：东京开发机"
              maxLength={200}
            />
          </label>
          <div className="remote-form-row flex max-[640px]:flex-col items-start gap-2.5">
            <label className={`${FIELD_LABEL_CLASS} flex-1 min-w-0 max-[640px]:w-full`}>
              服务器地址
              <input
                required
                className={INPUT_LG}
                value={form.host}
                onChange={(event) => update("host", event.target.value)}
                placeholder="IP 地址或域名"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label
              className={`${FIELD_LABEL_CLASS} remote-port flex-[0_0_84px] max-[640px]:flex-auto max-[640px]:w-full`}
            >
              SSH 端口
              <input
                required
                className={INPUT_LG}
                type="number"
                min="1"
                max="65535"
                value={form.port}
                onChange={(event) => update("port", event.target.value)}
              />
            </label>
          </div>
          <div className={FIELD_LABEL_CLASS}>
            <span>远程系统</span>
            <InlineSelect
              aria-label="远程系统"
              value={form.platform || "linux"}
              onValueChange={(value) => update("platform", value)}
            >
              <option value="linux">Linux</option>
              <option value="windows">Windows（已部署服务）</option>
            </InlineSelect>
          </div>
          <label className={FIELD_LABEL_CLASS}>
            SSH 用户名
            <input
              required
              className={INPUT_LG}
              value={form.user}
              onChange={(event) => update("user", event.target.value)}
              placeholder="cage"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <div className={FIELD_LABEL_CLASS}>
            <span>SSH 登录方式</span>
            <InlineSelect
              aria-label="SSH 登录方式"
              value={form.auth.kind}
              onValueChange={(kind) =>
                update("auth", {
                  kind,
                  identity_file: kind === "key_file" ? form.auth.identity_file || "" : "",
                })
              }
            >
              <option value="key_file">本机密钥文件</option>
              <option value="agent">本机 SSH agent</option>
            </InlineSelect>
          </div>
          {form.auth.kind === "key_file" && (
            <label className={FIELD_LABEL_CLASS}>
              本机私钥文件
              <input
                aria-label="本机私钥文件"
                required
                className={INPUT_LG}
                value={form.auth.identity_file || ""}
                onChange={(event) =>
                  update("auth", {
                    ...form.auth,
                    identity_file: event.target.value,
                  })
                }
                placeholder={
                  platform === "windows"
                    ? "C:\\Users\\你的名字\\.ssh\\id_ed25519"
                    : "/Users/你的名字/.ssh/id_ed25519"
                }
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          )}
          <details>
            <summary className="text-muted font-normal text-xs cursor-pointer">
              云端安装路径
            </summary>
            <div className="remote-advanced grid gap-2.5 mt-2">
              <label className={FIELD_LABEL_CLASS}>
                Lady Box 程序路径
                <input
                  className={INPUT_LG}
                  value={form.executable || ""}
                  onChange={(event) => update("executable", event.target.value)}
                  placeholder="cage"
                  spellCheck={false}
                />
              </label>
              <label className={FIELD_LABEL_CLASS}>
                Lady Box 配置文件
                <input
                  className={INPUT_LG}
                  value={form.config_path || ""}
                  onChange={(event) => update("config_path", event.target.value)}
                  placeholder={
                    form.platform === "windows"
                      ? "例如 C:\\ProgramData\\Cage Remote\\config.json"
                      : "默认使用云端账户的 ~/.ladybox/config.json"
                  }
                  spellCheck={false}
                />
              </label>
            </div>
          </details>
          <div className="remote-button-row flex items-center flex-wrap gap-2 mt-1">
            <button className={BTN_PRIMARY} type="submit">
              保存主机
            </button>
            <button className={BTN_BASE} type="button" onClick={onClose}>
              取消
            </button>
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}
