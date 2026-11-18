import React, { useEffect, useState } from "react";
import { FolderOpen } from "lucide-react";
import { api, native, nativeAvailable } from "./api";

export function InitializationStorage({ value, onChange, disabled }) {
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (value) return;
    let live = true;
    api("/environment/storage").then(location => {
      if (live) onChange({ location, directory: location.suggested_directory || location.directory });
    }).catch(error => { if (live) setError(error.message); });
    return () => { live = false; };
  }, [Boolean(value), onChange, attempt]);
  const locked = disabled || !value || value.location.has_environment;
  async function choose() {
    try {
      const directory = await native("chooseFolder", { purpose: "environmentStorage" });
      if (directory) { onChange({ ...value, directory }); setError(""); }
    } catch (error) { setError(error.message); }
  }
  return (
    <section className="initialization-storage" aria-label="环境存储目录">
      <div className="initialization-storage-head">
        <label htmlFor="initialization-directory">存储目录</label>
        <span>保存系统镜像与持久虚拟磁盘</span>
      </div>
      <div className="initialization-directory-control">
        <input
          id="initialization-directory"
          value={value?.directory || ""}
          disabled={locked}
          spellCheck={false}
          placeholder={value ? "请输入存储目录的完整路径" : "正在读取默认目录…"}
          onChange={event => onChange({ ...value, directory: event.target.value })}
        />
        {nativeAvailable() && (
          <button type="button" disabled={locked} onClick={choose}>
            <FolderOpen size={14} />选择文件夹
          </button>
        )}
      </div>
      <small className="initialization-storage-note">
        {value?.location.has_environment
          ? "已有虚拟磁盘，继续使用原目录（完成后可在设置中迁移）。"
          : "这是 Lady Box 的环境数据目录。更新、重装或卸载应用会保留这里的数据；请勿手动删除。"}
      </small>
      {error && (
        <p role="alert" className="initialization-inline-error">
          {error}
          <button type="button" onClick={() => { setError(""); retry(value => value + 1); }}>重新读取</button>
        </p>
      )}
    </section>
  );
}
