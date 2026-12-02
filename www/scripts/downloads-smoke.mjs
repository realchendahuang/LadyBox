import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.CAGE_PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CAGE_SITE_URL || "http://127.0.0.1:4833/";
const output = process.env.CAGE_SITE_REPORT || "_output/platform-publication/site";
const release = JSON.parse(
  await readFile(new URL("../src/data/release.json", import.meta.url), "utf8"),
);
const mac = release.platforms?.macos;
assert.ok(mac, "macOS must have a verified public installer");
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  for (const { route, width, height } of [
    { route: "", width: 1280, height: 900 },
    { route: "", width: 390, height: 844 },
  ]) {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(new URL(route, origin).href);
    await page.locator("[data-download-open]").first().click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor({ state: "visible" });
    const option = dialog.locator('[data-platform="macOS"]');
    await option.getByRole("heading", { name: "macOS", exact: true }).waitFor();
    assert.equal(await option.locator("a.button").getAttribute("href"), mac.downloadURL);
    assert.ok(
      (await option.locator(".platform-status").textContent()).includes(`v${mac.version}`),
    );
    assert.equal(
      await option.locator("a.text-link").first().getAttribute("href"),
      mac.releaseURL,
    );
    const bounds = await dialog.boundingBox();
    assert.ok(
      bounds.x >= 0 && bounds.x + bounds.width <= width + 1,
      "download dialog overflows viewport",
    );
    await page.screenshot({ path: `${output}/${route.replaceAll("/", "") || "zh"}-${width}.png` });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.goto(new URL(`${route}#download`, origin).href);
    await dialog.waitFor({ state: "visible" });
    await dialog.getByRole("button").click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
    await page.close();
  }
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto(origin);
  const link = page.locator(`noscript a[href="${mac.downloadURL}"]`);
  await link.waitFor({ state: "visible" });
  assert.ok(
    (await link.textContent()).includes(`v${mac.version}`),
    "No-JavaScript download must show the package version",
  );
  await context.close();
  console.log(
    "PASS: macOS public installer link and version, desktop/mobile layout, modal open/close, deep link and no-JavaScript download",
  );
} finally {
  await browser.close();
}
