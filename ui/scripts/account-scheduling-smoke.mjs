import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createWorkbench } from "./workbench-fixture.mjs";

const out = new URL("../../docs/test-reports/2026-11-08-account-scheduling/", import.meta.url);
await mkdir(out, { recursive: true });
const scheduling = { mode: "balanced" };
let profiles = [
  { id: "a", label: "账号 A", email: "a@example.invalid", status: "ready", enabled: true },
  { id: "b", label: "账号 B", email: "b@example.invalid", status: "ready", enabled: true },
];
const fixture = await createWorkbench();
const { browser, page, errors } = fixture;
try {
  await page.route("**/api/claude-accounts*", async (route) => {
    const body = route.request().postDataJSON();
    if (body?.action === "scheduling") {
      Object.assign(scheduling, body.scheduling);
      if (body.order) profiles = body.order.map((id) => profiles.find((a) => a.id === id));
    }
    if (body?.action === "update")
      Object.assign(
        profiles.find((a) => a.id === body.id),
        body,
      );
    return route.fulfill({ json: { accounts: profiles, scheduling, detection_status: "offline" } });
  });

  await page.getByRole("button", { name: "Claude 账号管理", exact: true }).click();
  await page.getByText("调度设置 · 均衡分配", { exact: true }).click();
  const select = page.getByRole("combobox", { name: "新会话分配", exact: true });
  await select.click();
  await select.press("End");
  await select.press("Enter");
  await page.getByRole("region", { name: "账号优先顺序" }).count();
  assert.equal(scheduling.mode, "sequential");
  await page.getByRole("button", { name: "提高 账号 B 的优先级" }).click();
  await page.waitForFunction(() =>
    document.querySelector(".claude-account-order")?.textContent.startsWith("1. 账号 B"),
  );
  assert.equal(profiles[0].id, "b");
  await page.screenshot({ path: fileURLToPath(new URL("scheduling-desktop.png", out)) });
  await page.reload();
  await page.getByRole("button", { name: "Claude 账号管理", exact: true }).click();
  await page.getByText("调度设置 · 顺序优先", { exact: true }).waitFor();

  assert.deepEqual(errors, []);
  console.log("Scheduling: inline mouse/keyboard selection and ordering passed.");
} finally {
  await browser.close();
}
