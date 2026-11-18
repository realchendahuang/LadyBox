import React, { useState } from "react";
import {
  ShieldCheck,
  ShieldAlert,
  Check,
  CircleHelp,
  X,
  LoaderCircle,
  ArrowUpRight,
  Copy,
  Settings,
  ChevronDown,
} from "lucide-react";
import { api, writeClipboard } from "./api";
import { Modal } from "./views";
import { DeviceChecks } from "./device-checks";
import { networkState, reportForSharing } from "./safety-state.mjs";

const externalTools = [
  { name: "IP 质量诊断 (ip.net.coffee)", url: "https://ip.net.coffee/claude/" },
  { name: "浏览器信号检测 (fuck-claude)", url: "https://fuck-claude.vercel.app/" },
];

export async function bindDetectedMacOSExit(ip, onConfirm) {
  if (!(await onConfirm({ title: "绑定固定出口？", body: `客机终端、浏览器和代理均测得 ${ip}。保存后请重启客机并重新检测。`, confirm: "绑定固定出口" }))) return null;
  return api("/macos/exit-policy", { ip });
}

export function SafetyPanel({
  status,
  onClose,
  onSettings,
  onOpenPage,
  onConfirm,
}) {
  const [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const network = networkState(status),
    safety = status.safety || {},
    report = safety.report;
  const busy = Boolean(status.job?.running),
    online = network.mode === "open";
  const criticalChecks = (report?.checks || [])
    .filter((c) => c.critical)
    .slice()
    .sort((a, b) => Number(a.state === "passed") - Number(b.state === "passed"));
  const passed = criticalChecks.filter((c) => c.state === "passed").length;
  const total = criticalChecks.length;

  const run = async () => {
    setError("");
    if (
      status.vm_running &&
      !safety.gate &&
      !(await onConfirm({
        title: "重启环境并加载检测组件？",
        body: "当前终端会话将结束。请先保存文件，浏览器登录与项目文件会保留。",
        confirm: "重启并检查",
      }))
    )
      return;
    try {
      await api(status.ready && safety.gate ? "/safety/check" : "/start", {});
    } catch (e) {
      setError(e.message);
    }
  };
  const pause = async () => {
    setError("");
    try {
      await api("/safety/close", {});
    } catch (e) {
      setError(e.message);
    }
  };
  const copy = async () => {
    try {
      await writeClipboard(JSON.stringify(reportForSharing(report), null, 2));
      setNotice("已复制脱敏报告（不含凭据、IP 与本机路径）");
    } catch {
      setError("无法写入本机剪贴板，请检查剪贴板权限。");
    }
  };
  const open = async (url) => {
    if (await onOpenPage(url)) onClose();
  };

  return (
    <Modal
      title="网络与隔离检查"
      wide
      onClose={onClose}
      footer={
        <>
          <span className="save-note">
            {busy ? status.job.message : "外网关闭时，离线终端和文件仍可使用"}
          </span>
          {(online || network.mode === "checking") && (
            <button onClick={pause}>
              {network.mode === "checking" ? "取消检测并关闭外网" : "暂停外网"}
            </button>
          )}
          <button className="primary" disabled={busy} onClick={run}>
            {busy ? <LoaderCircle size={14} className="spin" /> : <ShieldCheck size={14} />}
            {busy
              ? "检查进行中"
              : online
                ? "暂停外网并重检"
                : status.ready && safety.gate
                  ? "重新检测"
                  : status.vm_running
                    ? "重启并检查"
                    : "启动并检查"}
          </button>
        </>
      }
    >
      <div className="modal-body safety-body">
        {safety.macos_exit_candidate?.ip && (
          <button
            disabled={busy}
            onClick={async () => {
              try {
                if (await bindDetectedMacOSExit(safety.macos_exit_candidate.ip, onConfirm))
                  setNotice("固定出口已提交，请在保存完成后重启客机并重新检测。");
              } catch (e) {
                setError(e.message);
              }
            }}
          >
            绑定检测到的固定出口 {safety.macos_exit_candidate.ip}
          </button>
        )}
        <div className={`safety-summary ${network.mode}`}>
          {online ? (
            <ShieldCheck size={20} />
          ) : network.mode === "checking" ? (
            <LoaderCircle size={20} className="spin" />
          ) : (
            <ShieldAlert size={20} />
          )}
          <div>
            <h3>{network.label}</h3>
            <p>
              {busy
                ? status.job.message
                : online
                  ? status.network_error || "关键检查已通过，后台持续守护出口策略。"
                  : status.network_error || safety.error || safety.gate?.reason || "全部关键检查通过后放行外网。"}
            </p>
          </div>
          <button className="text-button" onClick={() => onSettings("network")}>
            <Settings size={14} />
            出口规则
          </button>
        </div>
        {(error || notice) && (
          <div role="status" className={error ? "error-message" : "inline-info"}>
            {error || notice}
          </div>
        )}
        <div className="safety-section-heading">
          <h4>关键检查</h4>
          <span>{total ? `${passed} / ${total} 通过` : "尚无检测记录"}</span>
          {report && (
            <button className="text-button" onClick={copy}>
              <Copy size={13} />
              复制报告
            </button>
          )}
        </div>
        {report ? (
          <>
            <p className="safety-timestamp">
              检测于 {new Date(report.created_at).toLocaleString("zh-CN")} ·{" "}
              {online ? "当前运行实例" : "未放行"}
            </p>
            <div className="safety-checks">
              {criticalChecks.map((check) => {
                const Icon = check.state === "passed" ? Check : check.state === "failed" ? X : CircleHelp;
                return (
                  <details className={`safety-check ${check.state}`} key={check.id}>
                    <summary>
                      <Icon size={14} />
                      <strong>{check.title}</strong>
                      <span>
                        {check.state === "passed"
                          ? "通过"
                          : check.state === "failed"
                            ? "未通过"
                            : busy && check.checked_at === report.created_at
                              ? "待检查"
                              : "未知"}
                      </span>
                      <ChevronDown size={13} />
                    </summary>
                    <div>
                      <p>{check.evidence}</p>
                      {check.state !== "passed" && check.remedy && (
                        <p className="check-remedy">{check.remedy}</p>
                      )}
                    </div>
                  </details>
                );
              })}
            </div>
          </>
        ) : (
          <p className="safety-empty">
            核验出站规则、代理故障关闭、加密 DNS、共享目录边界及浏览器语言/时区一致性。
          </p>
        )}
        {report?.checks?.some((check) => !check.critical) && (
          <div className="safety-advisories">
            {report.checks
              .filter((check) => !check.critical)
              .map((check) => (
                <p key={check.id}>
                  <CircleHelp size={13} />
                  <span>
                    <strong>{check.title}：</strong>
                    {check.evidence}
                  </span>
                </p>
              ))}
          </div>
        )}
        <DeviceChecks disabled={busy || !status.vm_running} compact />
        <details className="safety-scope">
          <summary>外部站点自检与检测说明</summary>
          <p>点击后在内置浏览器打开第三方站点，仅作参考，不参与准入判定：</p>
          <div className="safety-sources">
            {externalTools.map((site) => (
              <button key={site.url} type="button" disabled={!online || busy} onClick={() => open(site.url)}>
                {site.name}
                <ArrowUpRight size={12} />
              </button>
            ))}
          </div>
          <p>后台每 30 秒巡检 IPv4 出口，客机公网 IPv6 与 UDP 持续阻断；全面检查有效期 24 小时。</p>
        </details>
      </div>
    </Modal>
  );
}
