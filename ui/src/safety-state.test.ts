import { describe, expect, it } from "vitest";
import {
  canonicalExitPolicy,
  isGuestLocalURL,
  isSafetyCheckMessage,
  networkState,
  reportForSharing,
  type SafetyStatusInput,
} from "./safety-state";

describe("safety-state", () => {
  it("check failures and incomplete evidence link to the checklist without tagging unrelated errors", () => {
    for (const message of [
      "关键检查尚未通过，外网保持关闭",
      "关键检测证据不完整，外网保持关闭",
      "Lady Box 外网未放行，请在工作台完成关键检查",
      "代理节点尚未应用或配置不一致，请重新应用节点；外网保持关闭",
      "浏览器配置检查未通过：语言不一致",
    ]) {
      expect(isSafetyCheckMessage(message), message).toBe(true);
    }
    for (const message of [
      undefined,
      "",
      "关键检查已通过",
      "关键检查进行中",
      "项目文件夹连接失败",
      "Git 设置已写入，但检查尚未通过。",
      "资源限制未通过核验",
    ]) {
      expect(isSafetyCheckMessage(message), String(message)).toBe(false);
    }
  });

  it("an unchanged exit policy does not restart the VM because of empty optional fields", () => {
    expect(
      canonicalExitPolicy({
        mode: "dynamic",
        scope: "country",
        country_code: "US",
      }),
    ).toEqual(
      canonicalExitPolicy({
        mode: "dynamic",
        scope: "country",
        country_code: "US",
        ip: "",
        region: "",
        city: "",
      }),
    );
  });

  it("only a live gate lease displays networking as allowed", () => {
    const now = Date.now();
    const status: SafetyStatusInput & {
      safety: { gate: { mode: string; until: string } | null; report: unknown };
    } = {
      vm_running: true,
      safety: {
        gate: { mode: "open", until: new Date(now + 1000).toISOString() },
        report: { checks: [{ state: "passed" }] },
      },
    };
    expect(networkState(status, now).mode).toBe("open");
    expect(networkState(status, now + 2000).mode).toBe("closed");
    if (status.safety.gate) status.safety.gate.mode = "closed";
    expect(networkState(status, now).mode).toBe("closed");
    status.safety.gate = null;
    expect(networkState(status, now).mode).toBe("unknown");
    status.vm_running = false;
    expect(networkState(status, now).mode).toBe("stopped");
  });

  it("shared reports omit identifiers and secret-derived configuration hashes", () => {
    const report = {
      policy: "v1",
      created_at: "today",
      checks: [],
      run_id: "private-run",
      check_id: "private-check",
      configuration: "secret-derived-hash",
      ip: "private-ip",
    };
    const text = JSON.stringify(reportForSharing(report));
    expect(text).not.toContain("private");
    expect(text).not.toContain("secret-derived");
  });

  it("redacts external IPv4/IPv6, ASN, host home paths, and bearer/sk tokens while keeping loopback", () => {
    const report = {
      policy: { mode: "fixed", ip: "203.0.113.42", country_code: "JP" },
      network: {
        mode: "open",
        exit_ip: "203.0.113.42",
        country: "JP",
      },
      checks: [
        {
          id: "proxy_exit",
          title: "代理出口",
          state: "passed",
          evidence:
            "exit 203.0.113.42 AS14061 2001:db8:85a3::8a2e:370:7334 local 127.0.0.1 path /Users/alice/secret key sk-ant-secret1234567890",
        },
      ],
    };
    const text = JSON.stringify(reportForSharing(report));
    expect(text).not.toContain("203.0.113.42");
    expect(text).not.toContain("AS14061");
    expect(text).not.toContain("2001:db8:85a3::8a2e:370:7334");
    expect(text).not.toContain("/Users/alice");
    expect(text).not.toContain("sk-ant-secret1234567890");
    expect(text).toContain("127.0.0.1");
  });

  it("offline browser previews allow guest loopback only", () => {
    expect(isGuestLocalURL("http://localhost:3000")).toBe(true);
    expect(isGuestLocalURL("http://127.0.0.1:18080")).toBe(true);
    expect(isGuestLocalURL("http://[::1]:3000")).toBe(true);
    expect(isGuestLocalURL("about:blank")).toBe(true);
    expect(isGuestLocalURL("https://localhost.attacker.example")).toBe(false);
    expect(isGuestLocalURL("http://192.168.105.1:17777")).toBe(false);
    expect(isGuestLocalURL("https://example.com")).toBe(false);
  });
});
