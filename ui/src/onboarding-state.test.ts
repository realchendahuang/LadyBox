import { describe, expect, it } from "vitest";
import { needsProxySetup } from "./onboarding-state";

describe("onboarding-state", () => {
  it("only an applied Lady Box node completes setup", () => {
    expect(needsProxySetup({}, {}, {})).toBe(true);
    expect(needsProxySetup({}, {}, { active: false, selected: "node" })).toBe(true);
    expect(needsProxySetup({}, {}, { active: true, selected: "node" })).toBe(false);
  });

  it("running VM, old endpoint and restore file cannot bypass node setup", () => {
    for (const status of [{ vm_running: true }, { can_restore: true }]) {
      expect(needsProxySetup({ proxy_url: "socks5://127.0.0.1:17896" }, status, {})).toBe(true);
    }
  });
});
