// Check emitted pages, not just the locale configuration: catch missing routes,
// broken project subpaths, brand drift and obsolete links.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const bannedCopy = [
  "代理气闸",
  "气闸",
  "项目递信口",
  "递信口",
  "唤醒玻璃盒",
  "玻璃盒",
  "大小姐",
  "装进盒子",
  "为了更好地保护我们的相遇",
  "时光机快照",
  "小雏菊",
  "绝不偷偷",
  "护甲",
  "防护评分胶囊",
  "安检",
  "盒内",
];
const readmeFile = "README.md";
assert.ok(
  !fs.existsSync(path.join(root, "README.zh-CN.md")),
  "README.zh-CN.md must not remain; README.md is the sole Chinese README",
);
const readme = fs.readFileSync(path.join(root, readmeFile), "utf8");
assert.ok(readme.includes("LadyBox"), `${readmeFile}: title missing`);
assert.ok(!readme.includes("Lady Box"), `${readmeFile}: still contains spaced Lady Box`);
assert.ok(!readme.includes("README.zh-CN.md"), `${readmeFile}: stale README.zh-CN.md link remains`);
assert.ok(
  !readme.includes("https://realchendahuang.github.io/"),
  `${readmeFile}: old GitHub Pages URL remains`,
);
for (const term of bannedCopy) {
  assert.ok(!readme.includes(term), `${readmeFile}: still contains disallowed copy: ${term}`);
}

const codes = ["zh"];
const dist = path.join(root, "www/dist");
const measurementId = process.env.PUBLIC_GA_MEASUREMENT_ID?.trim();
const htmlFiles = fs
  .readdirSync(dist, { recursive: true })
  .filter((file) => file.endsWith(".html"));

const siteOrigin = "https://ladybox.chendahuang.com";
assert.equal(
  fs.readFileSync(path.join(dist, "CNAME"), "utf8").trim(),
  "ladybox.chendahuang.com",
  "Custom domain CNAME missing or mismatched in built output",
);
for (const file of htmlFiles) {
  const html = fs.readFileSync(path.join(dist, file), "utf8");
  assert.ok(
    !html.includes("https://realchendahuang.github.io/"),
    `${file}: old GitHub Pages URL remains`,
  );
  assert.ok(!/(?:src|href)="\/Claude-Cage(?:\/|")/.test(html), `${file}: old project base remains`);
  assert.ok(!html.includes("Lady Box"), `${file}: spaced brand name Lady Box remains`);
  assert.ok(!html.includes("fuck-claude"), `${file}: disallowed external link remains`);
  assert.ok(!html.includes("710792821"), `${file}: unused upstream QQ group remains`);
  for (const term of bannedCopy) {
    assert.ok(!html.includes(term), `${file}: disallowed copy remains: ${term}`);
  }
  if (file !== "404.html") {
    const route = file.replaceAll(path.sep, "/").replace(/index\.html$/, "");
    assert.ok(
      html.includes(`rel="canonical" href="${siteOrigin}/${route}"`),
      `${file}: incorrect canonical URL`,
    );
  }
  if (file !== path.join("privacy", "index.html")) {
    assert.ok(html.includes('href="/privacy/"'), `${file}: analytics disclosure link is missing`);
  }
  const tags = [
    ...html.matchAll(
      /<script\b[^>]*src="https:\/\/www\.googletagmanager\.com\/gtag\/js\?id=([^"]+)"[^>]*>/g,
    ),
  ];
  assert.equal(
    tags.length,
    measurementId ? 1 : 0,
    `${file}: expected one analytics tag only when configured`,
  );
  if (measurementId) {
    assert.equal(tags[0][1], measurementId, `${file}: incorrect analytics destination`);
    assert.ok(
      /\sasync(?:\s|>)/.test(tags[0][0]),
      `${file}: analytics must not block page rendering`,
    );
  }
}

const published = JSON.parse(fs.readFileSync(path.join(root, "www/src/data/release.json"), "utf8"));
const downloads = published.platforms;
assert.ok(downloads, "Per-platform release metadata is missing");

for (const code of codes) {
  const html = fs.readFileSync(path.join(dist, code === "zh" ? "" : code, "index.html"), "utf8");
  const picker = html.match(/<details\b[^>]*id="site-language"[^>]*>([\s\S]*?)<\/details>/)?.[1];
  assert.ok(
    !picker && !html.includes('id="site-language"'),
    `${code}: single-language site must not render language picker`,
  );
  assert.ok(!html.includes("<select"), `${code}: system popup selector remains`);
  assert.ok(html.includes('name="twitter:card"'), `${code}: twitter:card meta tag missing`);
  assert.ok(html.includes('dir="ltr"'), `${code}: incorrect reading direction`);
  assert.ok(html.includes("/ladybox-hero.png"), `${code}: new hero artwork is missing`);
  assert.ok(html.includes("/ladybox-hero.webp"), `${code}: WebP hero artwork source is missing`);
  assert.ok(
    html.includes('property="og:image" content="https://ladybox.chendahuang.com/ladybox-og.jpg"') &&
      html.includes('property="og:image:width" content="1200"') &&
      html.includes('property="og:image:height" content="630"'),
    `${code}: 1200x630 OG image metadata is missing`,
  );
  assert.ok(
    fs.existsSync(path.join(dist, "ladybox-hero.webp")) &&
      fs.existsSync(path.join(dist, "ladybox-og.jpg")),
    `${code}: optimized hero/OG assets were not shipped`,
  );
  assert.ok(!html.includes("claude-cage-character.png"), `${code}: legacy iron-cage hero remains`);
  assert.ok(html.includes("<h2>为什么要把她关起来</h2>"), `${code}: manifesto heading missing`);
  assert.ok(
    html.includes("LadyBox — 把 Claude 姑娘请进笼子"),
    `${code}: updated brand title missing`,
  );
  assert.ok(
    html.includes("把 Claude 姑娘请进笼子") && html.includes("外面都是达里奥的眼线"),
    `${code}: updated hero headline missing`,
  );

  for (const match of html.matchAll(/(?:src|href)="(\/[^"#]+)"/g)) {
    const relative = decodeURIComponent(match[1].slice(1));
    const target = path.join(dist, relative.endsWith("/") ? relative + "index.html" : relative);
    assert.ok(fs.existsSync(target), `${code}: broken local asset or link ${match[1]}`);
  }
  assert.ok(!html.includes("/Users/"), `${code}: local developer path leaked`);
  assert.ok(
    html.includes(`href="${downloads.macos.downloadURL}"`),
    `${code}: macOS download is missing`,
  );
  const downloadSection = html.match(
    /<section\b[^>]*id="download"[^>]*>([\s\S]*?)<\/section>/,
  )?.[1];
  assert.ok(downloadSection?.includes("data-download-open"), `${code}: download trigger missing`);
  assert.ok(!downloadSection?.includes("LADYBOX · ALPHA"), `${code}: stale release channel label`);
  assert.equal(
    [...html.matchAll(/<a\b[^>]*\bdata-download-open(?:\s|>)/g)].length,
    3,
    `${code}: all download entries must open the platform chooser`,
  );
  assert.ok(
    html.includes('aria-labelledby="platform-title"'),
    `${code}: platform dialog has no accessible title`,
  );

  assert.ok(html.includes('data-platform="macOS"'), `${code}: missing macOS choice`);
  for (const removed of ["Windows", "Linux", "Android", "iOS"]) {
    assert.ok(
      !html.includes(`data-platform="${removed}"`),
      `${code}: removed ${removed} choice must not be advertised`,
    );
  }

  for (const forbidden of [
    "windows-amd64-setup.exe",
    "windows-amd64-setup-unsigned.exe",
    "linux-amd64.deb",
    "android-arm64.apk",
  ]) {
    assert.ok(!html.includes(forbidden), `${code}: legacy ${forbidden} link must not remain`);
  }

  const macEntry = downloads.macos;
  assert.ok(macEntry, `${code}: macOS release metadata is missing`);
  const article = html.match(
    /<article\b[^>]*data-platform="macOS"[^>]*>([\s\S]*?)<\/article>/,
  )?.[1];
  assert.ok(
    article?.includes(` · v${macEntry.version}</bdi>`),
    `${code}: macOS version must match its package`,
  );
  assert.ok(
    article?.includes(`href="${macEntry.releaseURL}"`),
    `${code}: macOS notes must match its package`,
  );
}
assert.ok(!fs.existsSync(path.join(dist, "en/index.html")), "Old English page still present");
console.log(
  `Verified ${codes.length} homepage locale(s), desktop platforms, brand hygiene and local assets.`,
);

// Check actual guide pages and every cross-page anchor.
const guideDir = path.join(dist, "docs");
const guideFiles = fs
  .readdirSync(guideDir, { recursive: true })
  .filter((file) => file.endsWith("index.html"));
assert.ok(guideFiles.length >= 11, "User guide chapters are missing");
const guideSourceFiles = fs
  .readdirSync(path.join(root, "docs/guide"))
  .filter((file) => file.endsWith(".md"));
assert.equal(guideFiles.length, guideSourceFiles.length, "Guide source and routes have drifted");

for (const relative of guideFiles) {
  const filename = path.join(guideDir, relative);
  const html = fs.readFileSync(filename, "utf8");
  assert.ok(html.includes('property="og:title"'), `${relative}: missing og:title meta`);
  assert.ok(html.includes('name="twitter:card"'), `${relative}: missing twitter:card meta`);
  assert.ok(html.includes('id="guide-search"'), `${relative}: missing search`);
  assert.ok(
    html.includes('data-search-index="/docs/search-index.json"'),
    `${relative}: missing static search index endpoint reference`,
  );
  assert.ok(
    !html.includes('id="guide-search-data"'),
    `${relative}: full search index must not be inlined into guide HTML`,
  );
  assert.ok(html.includes('id="guide-article"'), `${relative}: missing article`);
  assert.ok(html.includes('aria-label="前后章节"'), `${relative}: missing chapter navigation`);
  assert.ok(!html.includes("/Users/"), `${relative}: local developer path leaked`);
  assert.ok(!html.includes("<select"), `${relative}: system popup selector remains`);
  assert.equal([...html.matchAll(/<h1\b/g)].length, 1, `${relative}: expected one page title`);
  const current = `/docs/${relative.replace(/index\.html$/, "").replaceAll(path.sep, "/")}`;
  for (const match of html.matchAll(/href="([^"]+)"/g)) {
    const href = match[1].replaceAll("&amp;", "&");
    if (!href.startsWith("/") && !href.startsWith("#")) continue;
    const url = new URL(href, `https://example.test${current}`);
    const local = decodeURIComponent(url.pathname.slice(1));
    const target = path.join(dist, !local || local.endsWith("/") ? local + "index.html" : local);
    assert.ok(fs.existsSync(target), `${relative}: broken guide link ${href}`);
    if (url.hash) {
      const targetHTML = fs.readFileSync(target, "utf8");
      const id = decodeURIComponent(url.hash.slice(1));
      assert.ok(targetHTML.includes(`id="${id}"`), `${relative}: missing anchor ${href}`);
    }
  }
}
const searchIndexPath = path.join(guideDir, "search-index.json");
assert.ok(
  fs.existsSync(searchIndexPath),
  "Static docs search index /docs/search-index.json missing",
);
const searchIndexRaw = fs.readFileSync(searchIndexPath, "utf8");
assert.ok(!searchIndexRaw.includes("/Users/"), "search-index.json leaked local developer path");
assert.ok(!searchIndexRaw.includes("Lady Box"), "search-index.json contains spaced Lady Box");
for (const term of bannedCopy) {
  assert.ok(!searchIndexRaw.includes(term), `search-index.json contains disallowed copy: ${term}`);
}
const searchIndex = JSON.parse(searchIndexRaw);
assert.ok(Array.isArray(searchIndex), "search-index.json must be a JSON array");
assert.equal(
  searchIndex.length,
  guideFiles.length,
  "search-index.json entry count must match built guide pages",
);
for (const entry of searchIndex) {
  assert.ok(
    typeof entry.title === "string" &&
      entry.title.length > 0 &&
      typeof entry.description === "string" &&
      entry.description.length > 0 &&
      typeof entry.url === "string" &&
      entry.url.startsWith("/docs/") &&
      typeof entry.text === "string" &&
      entry.text.length > 0,
    `Invalid search-index.json entry: ${JSON.stringify(entry?.url)}`,
  );
  const local = decodeURIComponent(entry.url.slice(1));
  const target = path.join(dist, local.endsWith("/") ? local + "index.html" : local);
  assert.ok(fs.existsSync(target), `search-index.json points to missing page ${entry.url}`);
}
for (const code of codes) {
  const html = fs.readFileSync(path.join(dist, code === "zh" ? "" : code, "index.html"), "utf8");
  assert.ok(html.includes('href="/docs/"'), `${code}: homepage needs a guide entry`);
}
console.log(
  `Verified ${guideFiles.length} user guide pages, local links, anchors, search and homepage entries.`,
);

const agentGuide = fs.readFileSync(path.join(dist, "agent.md"), "utf8");
assert.equal(
  agentGuide,
  fs.readFileSync(path.join(dist, "llms-full.txt"), "utf8"),
  "Agent text copies must share the same source",
);
assert.ok(
  agentGuide.includes("cage doctor") &&
    agentGuide.includes("cage info") &&
    agentGuide.includes("cage diagnostics --json"),
  "Agent guide lacks real CLI discovery or diagnostics contract",
);
assert.ok(
  !agentGuide.includes("cage agent ") && !agentGuide.includes("agent capabilities"),
  "Agent guide still references nonexistent `cage agent` subcommands",
);
assert.ok(!agentGuide.includes("title: 让 Agent"), "Agent Markdown must omit frontmatter");
for (const name of ["llms.txt", "agent-bootstrap.mjs", "cage-install.sh", "install.sh"]) {
  assert.ok(fs.existsSync(path.join(dist, name)), `Missing Agent/install entry ${name}`);
}
for (const name of [
  "agent.md",
  "llms.txt",
  "agent-bootstrap.mjs",
  "cage-install.sh",
  "install.sh",
]) {
  const text = fs.readFileSync(path.join(dist, name), "utf8");
  assert.ok(text.includes("https://ladybox.chendahuang.com/"), `${name}: website URL missing`);
  assert.ok(
    !text.includes("https://realchendahuang.github.io/"),
    `${name}: old GitHub Pages URL remains`,
  );
  assert.ok(!text.includes("https://lee-xeo.github.io/"), `${name}: old website URL remains`);
  assert.ok(!text.includes("sylvinus/agent-vm"), `${name}: upstream install repo leaked`);
  assert.ok(!text.includes("Lady Box"), `${name}: spaced brand name Lady Box remains`);
  assert.ok(
    !text.includes("cage agent ") && !text.includes("agent capabilities"),
    `${name}: nonexistent agent CLI reference remains`,
  );
  if (name === "agent.md" || name === "llms.txt") {
    for (const term of bannedCopy) {
      assert.ok(!text.includes(term), `${name}: disallowed copy remains: ${term}`);
    }
  }
}
const llmsText = fs.readFileSync(path.join(dist, "llms.txt"), "utf8");
assert.ok(
  llmsText.includes("LadyBox") &&
    llmsText.includes("https://ladybox.chendahuang.com/agent.md") &&
    llmsText.includes("diagnostics --json") &&
    /[\u4e00-\u9fff]/.test(llmsText),
  "llms.txt missing localized Chinese guidance or required entry points",
);
assert.ok(
  fs
    .readFileSync(path.join(dist, "docs/agent/index.html"), "utf8")
    .includes("当前真实可用的 CLI 命令"),
  "Rendered Agent guide missing",
);
console.log(
  "Verified Agent Markdown, discovery, download helper, install script and rendered guide.",
);

const screenshotManifest = JSON.parse(
  fs.readFileSync(path.join(root, "www/public/docs/screenshots/manifest.json"), "utf8"),
);
for (const shot of screenshotManifest) {
  assert.ok(
    shot.version && shot.platform && shot.capturedAt && shot.source,
    `${shot.id}: screenshot provenance missing`,
  );
  assert.ok(
    fs.existsSync(path.join(dist, "docs/screenshots", shot.file)),
    `${shot.id}: screenshot was not shipped`,
  );
  const article = fs.readFileSync(path.join(guideDir, shot.chapter, "index.html"), "utf8");
  assert.ok(
    article.includes(`src="/docs/screenshots/${shot.file}"`),
    `${shot.id}: broken screenshot URL`,
  );
  assert.ok(article.includes(shot.version), `${shot.id}: version caption missing`);
  assert.ok(
    article.includes(`width="${shot.width}" height="${shot.height}"`),
    `${shot.id}: original dimensions missing`,
  );
}
console.log(
  `Verified ${screenshotManifest.length} screenshots, original dimensions and version captions.`,
);

const privacyHTML = fs.readFileSync(path.join(dist, "privacy/index.html"), "utf8");
assert.ok(
  privacyHTML.includes('<meta name="description"'),
  "privacy page missing meta description",
);
assert.ok(
  privacyHTML.includes('class="nav-guide"') && privacyHTML.includes('href="#main"'),
  "privacy page missing mobile nav-guide link or skip link",
);
assert.ok(
  privacyHTML.includes("SIL Open Font License 1.1") &&
    privacyHTML.includes("Instrument Sans") &&
    privacyHTML.includes("Inter") &&
    privacyHTML.includes("MiSans VF") &&
    privacyHTML.includes("IBM Plex Mono") &&
    !privacyHTML.includes("Geist"),
  "privacy page missing Tone UI font notice or still references Geist",
);

const notFoundHTML = fs.readFileSync(path.join(dist, "404.html"), "utf8");
assert.ok(
  notFoundHTML.includes('name="robots" content="noindex"') &&
    notFoundHTML.includes('<meta name="description"'),
  "404 page missing noindex or meta description",
);
assert.ok(
  notFoundHTML.includes('class="nav-guide"') && notFoundHTML.includes('href="#main"'),
  "404 page missing mobile nav-guide link or skip link",
);

const robots = fs.readFileSync(path.join(dist, "robots.txt"), "utf8");
assert.ok(
  robots.includes(`Sitemap: ${siteOrigin}/sitemap.xml`),
  "robots.txt missing Sitemap directive",
);
const sitemap = fs.readFileSync(path.join(dist, "sitemap.xml"), "utf8");
assert.ok(
  sitemap.startsWith('<?xml version="1.0" encoding="UTF-8"?>') &&
    sitemap.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'),
  "sitemap.xml missing XML declaration or urlset root",
);
assert.ok(!sitemap.includes("/Users/"), "sitemap.xml leaked local developer path");
const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
assert.ok(locs.includes(`${siteOrigin}/`), "sitemap.xml missing homepage URL");
assert.ok(locs.includes(`${siteOrigin}/privacy/`), "sitemap.xml missing privacy URL");
for (const relative of guideFiles) {
  const route = `docs/${relative.replace(/index\.html$/, "").replaceAll(path.sep, "/")}`;
  assert.ok(locs.includes(`${siteOrigin}/${route}`), `sitemap.xml missing guide URL /${route}`);
}
for (const loc of locs) {
  const parsed = new URL(loc);
  assert.equal(parsed.origin, siteOrigin, `sitemap.xml unexpected origin: ${loc}`);
}
console.log(`Verified sitemap.xml (${locs.length} URLs), robots.txt and page SEO metadata.`);
