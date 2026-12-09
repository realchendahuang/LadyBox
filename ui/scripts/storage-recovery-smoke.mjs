import assert from "node:assert/strict";
import { createWorkbench } from "./workbench-fixture.mjs";

let exports = 0;
const { browser, page, state, errors } = await createWorkbench({
  viewport: { width: Number(process.env.CAGE_STORAGE_WIDTH || 1280), height: 850 },
  clientContext: {
    mode: "local",
    connection_id: "local",
    client_platform: "darwin",
    server_platform: "darwin",
    connection: { state: "disconnected" },
  },
  nativeRequest: async ({ action }) => {
    if (action === "exportDiagnostics") {
      exports++;
      return { saved: true };
    }
    return null;
  },
});
try {
  const attempts = [];
  let location = null;
  Object.assign(state.status, {
    local_vm_storage: true,
    ready: false,
    vm_running: false,
    storage_recovery: { required: true, error: "环境存储尚未完成旧磁盘恢复" },
  });
  await page.route("**/api/environment/storage", (route) => {
    assert.equal(route.request().method(), "GET", "pending recovery admitted a migration");
    return route.fulfill({ json: location || { recovery: state.status.storage_recovery } });
  });
  await page.route("**/api/environment/storage/recover", (route) => {
    attempts.push(route.request().postDataJSON());
    state.status.job = {
      id: `storage-recovery-${attempts.length}`,
      kind: "storage-recovery",
      running: true,
      message: "正在恢复环境存储并检查数据位置…",
    };
    return route.fulfill({ json: state.status.job });
  });
  await page.route("**/api/diagnostics", (route) =>
    route.fulfill({ json: { bytes: 2048, files: 2 } }),
  );
  await page.reload();
  await page.getByRole("heading", { name: "环境存储需要恢复", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "启动 LadyBox 环境", exact: true }).count(),
    0,
  );
  await page.getByRole("button", { name: "恢复环境存储", exact: true }).click();
  const panel = page.getByRole("region", { name: "本机环境存储", exact: true });
  const retry = panel.getByRole("button", { name: "重试恢复", exact: true });
  await retry.waitFor();
  await panel.getByText(state.status.storage_recovery.error, { exact: true }).waitFor();
  assert.equal(await panel.getByLabel("新存储位置").count(), 0);
  assert.equal(await page.getByRole("region", { name: "环境版本", exact: true }).count(), 0);

  await retry.click();
  await panel.getByRole("status").waitFor();
  assert.deepEqual(attempts, [{}]);
  assert.equal(await retry.isDisabled(), true);
  await retry.evaluate((button) => {
    button.click();
    button.click();
  });
  assert.equal(attempts.length, 1, "disabled recovery button submitted the same operation twice");
  await page.getByRole("button", { name: "导出诊断包", exact: true }).click();
  await page.getByText("诊断包已保存。分享前请检查其中内容。", { exact: true }).waitFor();
  assert.equal(exports, 1, "recovery blocked diagnostic export");

  state.status.storage_recovery.error = "旧磁盘仍待恢复";
  state.status.job = {
    ...state.status.job,
    running: false,
    error: state.status.storage_recovery.error,
  };
  await panel.getByText(state.status.storage_recovery.error, { exact: true }).waitFor();
  await page.waitForFunction(() =>
    [...document.querySelectorAll(".environment-storage button")].every(
      (button) => !button.disabled,
    ),
  );
  if (process.env.CAGE_STORAGE_SCREENSHOT) {
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: process.env.CAGE_STORAGE_SCREENSHOT });
  }
  assert.equal(state.requests.filter((request) => request.path === "/start").length, 0);

  location = {
    directory: "/Volumes/LadyBox/state",
    has_environment: true,
    custom: true,
    backup: "/Users/demo/.ladybox/state",
  };
  state.status.storage_recovery = { required: false };
  state.status.job = {
    ...state.status.job,
    running: false,
    error: "",
    message: "环境存储已恢复，可以启动环境",
  };
  await panel.getByText(location.directory, { exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector(".environment-storage input")?.disabled);
  assert.equal(await retry.count(), 0);
  await page.getByRole("button", { name: "返回工作台", exact: true }).first().click();
  await page.getByRole("button", { name: "启动 LadyBox 环境", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".welcome h1")?.textContent === "LadyBox 环境已就绪",
  );
  assert.equal(state.requests.filter((request) => request.path === "/start").length, 1);
  assert.deepEqual(errors, []);
  console.log(
    `Storage recovery login, settings, failure cause, duplicate rejection, diagnostics, preparation and normal start passed (${page.viewportSize().width}px)`,
  );
} finally {
  await browser.close();
}
