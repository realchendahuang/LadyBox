import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createWorkbench } from "./workbench-fixture.mjs";

// Isolated UI data; no running environment, credentials or personal files.
const { browser, page, state, errors } = await createWorkbench();
page.setDefaultTimeout(10000);
const output =
  process.env.CAGE_MENU_CAPTURE || `/tmp/cage-browser-menu-${browser.browserType().name()}`;
await fs.mkdir(output, { recursive: true });
try {
  state.status.ready = state.status.vm_running = true;
  state.tabs = [{ id: "menu-web", kind: "web", title: "测试网页", url: "https://example.test" }];
  state.active = "menu-web";
  await page.reload();
  await page.getByRole("button", { name: "打开浏览器", exact: true }).click();
  await page.getByRole("button", { name: "收起侧栏", exact: true }).click();
  assert.equal(await page.getByRole("button", { name: "浏览器菜单", exact: true }).count(), 0);
  const downloadsButton = page.getByRole("button", { name: "浏览器下载", exact: true });
  const privateToggle = page.getByRole("button", { name: "新建无痕标签", exact: true });
  const header = page.locator(".browser-chrome");
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 850 });
    const address = await page.locator(".address-bar").boundingBox();
    const downloadsBox = await downloadsButton.boundingBox();
    const toggleBox = await privateToggle.boundingBox();
    assert.ok(
      address.x + address.width <= downloadsBox.x,
      "toolbar actions stay beside the address bar without overlapping",
    );
    assert.ok(
      downloadsBox.x + downloadsBox.width <= toggleBox.x,
      "incognito toggle stays beside downloads without overlapping",
    );
    assert.ok(toggleBox.x + toggleBox.width <= width, "toolbar actions stay within the viewport");
    await page.screenshot({ path: `${output}/toolbar-${width}.png` });
    const closed = await header.boundingBox();
    await downloadsButton.focus();
    await downloadsButton.click();
    const downloads = page.getByRole("dialog", { name: "下载文件", exact: true });
    await downloads.waitFor();
    assert.ok(
      Math.abs((await header.boundingBox()).height - closed.height) < 1,
      "dialog does not change header height",
    );
    await downloads.getByRole("button", { name: "关闭面板", exact: true }).click();
    await downloads.waitFor({ state: "hidden" });
    assert.equal(await downloadsButton.evaluate((el) => el === document.activeElement), true);
  }
  const addressInput = page.getByLabel("网页地址或搜索", { exact: true });
  await addressInput.fill("ladybox://settings");
  await addressInput.press("Enter");
  await page.getByRole("region", { name: "浏览器设置", exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log(
    `PASS: trimmed browser toolbar at 1280/375, focus restoration, downloads, incognito toggle and ladybox://settings. Screenshots: ${output}`,
  );
} finally {
  await browser.close();
}
