// One real desktop workbench against an isolated host fixture. No request reaches personal data.
import assert from "node:assert/strict";
import { join } from "node:path";
import { smokeCaptureDirectory } from "./smoke-captures.mjs";
import { createWorkbench } from "./workbench-fixture.mjs";

const base = process.env.CAGE_UI_URL || "http://127.0.0.1:5178";
const engine = process.env.CAGE_TEST_BROWSER || "chromium";
const output = await smokeCaptureDirectory("session-actions-" + engine);
const desktop = await createWorkbench({ url: base });
const { page, state, browser, errors } = desktop;
const workspace = state.settings.workspace;
const id = "12345678-1234-4321-aaaa-123456789abc";
const otherID = "12345678-1234-4321-aaaa-123456789abd";
const sessions = [
  {
    id,
    workspace,
    title: "待处理的会话",
    revision: 1,
    generation: id,
    updated_at: "2026-11-07T08:00:00Z",
    pinned: false,
  },
  {
    id: otherID,
    workspace,
    title: "另一段会话",
    revision: 1,
    generation: id,
    updated_at: "2026-11-07T09:00:00Z",
    pinned: false,
  },
];
let failSave = false;
const update = (target, body) => {
  if (body.title) target.title = target.custom_title = body.title;
  if (body.pinned !== undefined) target.pinned = body.pinned;
  target.metadata_set = true;
  target.revision++;
  state.terminals = state.terminals.map((t) =>
    t.cli_session_id === target.id
      ? {
          ...t,
          title: target.title,
          custom_title: target.custom_title,
          pinned: target.pinned,
          metadata_set: true,
        }
      : t,
  );
  return { ...target, turns: [] };
};
const remove = (target) => {
  const index = sessions.indexOf(target);
  if (index >= 0) sessions.splice(index, 1);
  state.terminals = state.terminals.filter((t) => t.cli_session_id !== target.id);
};
const tabActions = async (title) => {
  await page.getByRole("tab", { name: title, exact: true }).hover();
  const group = page.getByRole("group", { name: `${title} 的操作` });
  await group.waitFor();
  return group;
};
try {
  state.status.ready = state.status.vm_running = true;
  await page.evaluate(
    ({ workspace, title }) =>
      localStorage.setItem(
        "cage-tab-layout",
        JSON.stringify({ [workspace]: { "terminal:fixture-shared": { title, pinned: false } } }),
      ),
    { workspace, title: sessions[0].title },
  );
  state.terminals = [
    {
      id: "fixture-shared",
      kind: "claude",
      workspace,
      title: sessions[0].title,
      cli_session_id: id,
      metadata_set: false,
      pinned: false,
    },
  ];
  await page.route("**/api/terminals/*/metadata", async (route) => {
    if (failSave)
      return route.fulfill({
        status: 500,
        contentType: "text/plain",
        body: "测试：磁盘暂时不可写",
      });
    return route.fulfill({ json: update(sessions[0], route.request().postDataJSON()) });
  });
  await page.route("**/api/terminals/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    remove(sessions[0]);
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/cli/sessions/*/archive", async (route) => {
    const target = sessions.find((s) => route.request().url().includes(s.id));
    if (target) remove(target);
    await route.fulfill({ json: { ok: true } });
  });
  await page
    .getByRole("tab", { name: /待处理的会话/ })
    .first()
    .hover();
  await page.getByRole("group", { name: "待处理的会话 的操作" }).waitFor();
  assert.equal(
    sessions[0].metadata_set,
    true,
    "desktop local label was not imported into host metadata",
  );
  // Pin and unpin from the tab actions.
  let actions = await tabActions("待处理的会话");
  await actions.getByRole("button", { name: "置顶", exact: true }).click();
  actions = await tabActions("待处理的会话");
  await actions.getByRole("button", { name: "取消置顶", exact: true }).waitFor();
  assert.equal(sessions[0].pinned, true, "tab pin did not reach host metadata");
  await actions.getByRole("button", { name: "取消置顶", exact: true }).click();
  actions = await tabActions("待处理的会话");
  await actions.getByRole("button", { name: "置顶", exact: true }).waitFor();
  assert.equal(sessions[0].pinned, false, "tab unpin did not reach host metadata");
  // A failed rename keeps the dialog and host title, and the retry succeeds.
  actions = await tabActions("待处理的会话");
  await actions.getByRole("button", { name: "重命名", exact: true }).click();
  const renameBox = page.getByRole("textbox", { name: "标签名称" });
  await renameBox.fill("电脑内部标签");
  failSave = true;
  await page.getByRole("button", { name: "保存名称", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "磁盘暂时不可写" }).first().waitFor();
  assert.equal(sessions[0].title, "待处理的会话", "failed save changed the host title");
  assert.equal(await renameBox.isVisible(), true, "failed save closed the rename dialog");
  failSave = false;
  await page.getByRole("button", { name: "保存名称", exact: true }).click();
  await renameBox.waitFor({ state: "hidden" });
  assert.equal(sessions[0].title, "电脑内部标签", "tab rename did not reach host metadata");
  actions = await tabActions("电脑内部标签");
  await page.screenshot({ path: join(output, engine + "-session-actions.png") });
  // Archive needs confirmation; cancelling keeps the session and its tab.
  await actions.getByRole("button", { name: "归档", exact: true }).click();
  const archiveDialog = page.getByRole("dialog", { name: "归档这段会话？" });
  await archiveDialog.getByRole("button", { name: "取消", exact: true }).click();
  await archiveDialog.waitFor({ state: "hidden" });
  assert.equal(sessions.length, 2, "cancelled archive removed the session");
  assert.equal(await page.getByRole("tab", { name: "电脑内部标签", exact: true }).count(), 1);
  actions = await tabActions("电脑内部标签");
  await actions.getByRole("button", { name: "归档", exact: true }).click();
  await archiveDialog.getByRole("button", { name: "归档会话", exact: true }).click();
  await page.getByRole("tab", { name: "电脑内部标签", exact: true }).waitFor({ state: "detached" });
  assert.equal(sessions.length, 1, "confirmed archive did not reach the host");
  await page.getByRole("group", { name: "电脑内部标签 的操作" }).waitFor({ state: "hidden" });
  // The remaining conversation archives the same way and leaves the workbench empty.
  state.terminals = [
    {
      id: "fixture-second",
      kind: "claude",
      workspace,
      title: "另一段会话",
      cli_session_id: otherID,
    },
  ];
  const secondTab = page.getByRole("tab", { name: "另一段会话", exact: true });
  await secondTab.waitFor();
  const secondActions = await tabActions("另一段会话");
  await secondActions.getByRole("button", { name: "归档", exact: true }).click();
  await archiveDialog.getByRole("button", { name: "归档会话", exact: true }).click();
  await secondTab.waitFor({ state: "detached" });
  assert.equal(sessions.length, 0, "second archive did not reach the host");
  await page.getByRole("group", { name: "另一段会话 的操作" }).waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
  console.log(
    engine +
      ": label migration, pin/unpin, rename failure/retry, archive/cancel, second archive passed",
  );
} finally {
  await browser.close();
}
