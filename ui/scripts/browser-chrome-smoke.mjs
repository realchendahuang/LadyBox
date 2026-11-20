// Real DOM pointer interactions for browser tabs using the isolated workbench fixture.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkbench } from "./workbench-fixture.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output = path.join(
  root,
  "docs/test-reports/2026-11-01-browser-tabs-favorites",
);
await fs.mkdir(output, { recursive: true });
let browser;
const checks = [];
try {
  const fixture = await createWorkbench();
  browser = fixture.browser;
  const { page, state, errors } = fixture;
  const shot = (name) =>
    page.screenshot({
      path: path.join(output, name + ".png"),
      animations: "disabled",
    });
  const tabs = page.getByRole("tablist", { name: "浏览器标签页" });
  await page
    .getByRole("button", { name: "启动 Lady Box 环境", exact: true })
    .click();
  await page
    .getByRole("heading", { name: "Lady Box 环境已就绪", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "打开浏览器", exact: true }).click();
  await tabs.getByRole("tab").waitFor();
  await page.getByRole("button", { name: "新建网页", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('.browser-tabs [role="tab"]').length === 2,
  );
  for (let i = 3; i <= 8; i++)
    state.tabs.push({
      id: "qa-" + i,
      kind: "web",
      title: "设计文档 " + i,
      url: `https://example.com/${i}`,
    });
  await page.waitForFunction(
    () => document.querySelectorAll('.browser-tabs [role="tab"]').length === 8,
  );
  await page.waitForFunction(() => {
    const list = document.querySelector(".browser-tabs");
    return (
      list.querySelector(".active").getBoundingClientRect().width >
      list.querySelector(".browser-tab:not(.active)").getBoundingClientRect()
        .width +
        20
    );
  });
  let layout = await page.evaluate(() => {
    const list = document.querySelector(".browser-tabs");
    const active = list.querySelector(".active").getBoundingClientRect();
    const add = document
      .querySelector(".browser-new-tab")
      .getBoundingClientRect();
    return {
      overflow: list.scrollWidth > list.clientWidth + 1,
      active: active.width,
      other: list.querySelector(":not(.active)").getBoundingClientRect().width,
      centers: Math.abs(active.y + active.height / 2 - add.y - add.height / 2),
    };
  });
  assert.equal(layout.overflow, false);
  assert.ok(layout.active > layout.other);
  assert.ok(layout.centers < 1);
  await shot("desktop-tabs");
  const from = tabs.getByRole("tab", { name: "设计文档 3", exact: true });
  const to = tabs.getByRole("tab", { name: "设计文档 6", exact: true });
  const initial = await from.boundingBox(),
    target = await to.boundingBox();
  const before = await to.boundingBox();
  await page.mouse.move(initial.x + initial.width / 2, initial.y + 16);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width - 6, target.y + 16, {
    steps: 18,
  });
  await page.locator(".browser-tab.dragging").waitFor();
  assert.ok(
    Math.abs((await from.boundingBox()).x - initial.x) > 100,
    "dragged tab must follow pointer before mouseup",
  );
  await page.waitForFunction(
    (x) =>
      document.querySelector('[data-tab-id="qa-6"]').getBoundingClientRect().x <
      x - 20,
    before.x,
  );
  await shot("drag-in-progress");
  await page.mouse.up();
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll(".browser-tab")].findIndex(
        (e) => e.dataset.tabId === "qa-3",
      ) >
      [...document.querySelectorAll(".browser-tab")].findIndex(
        (e) => e.dataset.tabId === "qa-6",
      ),
  );
  const ordered = await tabs.getByRole("tab").allTextContents();
  const again = await from.boundingBox();
  await page.mouse.move(again.x + 20, again.y + 16);
  await page.mouse.down();
  await page.mouse.move(again.x - 200, again.y + 16, { steps: 12 });
  await page.keyboard.press("Escape");
  await page.mouse.up();
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), ordered);
  await page.reload();
  await page.getByRole("button", { name: "打开浏览器", exact: true }).click();
  assert.deepEqual(await tabs.getByRole("tab").allTextContents(), ordered);
  checks.push(
    "8 tabs: aligned add button, active expansion, pointer tracking and live neighbor movement, Escape cancellation, persisted order",
  );

  for (let i = 9; i <= 32; i++)
    state.tabs.push({
      id: "qa-" + i,
      kind: "web",
      title: "参考网页 " + i,
      url: `https://example.com/${i}`,
    });
  await page.waitForFunction(
    () => document.querySelectorAll('.browser-tabs [role="tab"]').length === 33,
  );
  for (const width of [1280, 820, 375]) {
    await page.setViewportSize({ width, height: 850 });
    await page.waitForFunction(() => {
      const list = document.querySelector(".browser-tabs");
      return list.scrollWidth <= list.clientWidth + 1;
    });
    await shot("many-tabs-" + width);
  }
  await page.setViewportSize({ width: 820, height: 558 });
  await page.getByRole("button", { name: "搜索标签页", exact: true }).click();
  await page
    .getByLabel("搜索已打开的标签页", { exact: true })
    .fill("参考网页 28");
  await page
    .getByRole("dialog", { name: "搜索标签页", exact: true })
    .getByRole("button", { name: "参考网页 28", exact: true })
    .click();
  await page.waitForFunction(
    () =>
      document.querySelector('.browser-tabs [aria-selected="true"]')
        .textContent === "参考网页 28",
  );
  await page.evaluate(() =>
    document.documentElement.style.setProperty("--ui-font-size", "20px"),
  );
  await shot("narrow-large-text");
  checks.push(
    "33 tabs: no horizontal scroll at 1280/820/375, tab search selects crowded tabs, 820px large text",
  );
  assert.deepEqual(errors, []);
  await fs.writeFile(
    path.join(output, "result.json"),
    JSON.stringify(
      {
        passed: true,
        checks,
        pageErrors: errors,
        scope:
          "Real DOM browser tab strip; VM pages, navigation and noVNC are simulated.",
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ passed: true, checks }, null, 2));
} finally {
  await browser?.close();
}
