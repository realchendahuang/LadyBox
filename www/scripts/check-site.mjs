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
const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
assert.ok(readme.includes("LadyBox"), "README title missing");
assert.ok(!readme.includes("Lady Box"), "README still contains spaced Lady Box");
for (const term of bannedCopy) {
  assert.ok(!readme.includes(term), `README still contains disallowed copy: ${term}`);
}

const codes = ["zh"];
const dist = path.join(root, "www/dist");
const measurementId = process.env.PUBLIC_GA_MEASUREMENT_ID?.trim();
const htmlFiles = fs
  .readdirSync(dist, { recursive: true })
  .filter((file) => file.endsWith(".html"));

for (const file of htmlFiles) {
  const html = fs.readFileSync(path.join(dist, file), "utf8");
  assert.ok(
    !html.includes("https://realchendahuang.github.io/LadyBox/"),
    `${file}: old website URL remains`,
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
      html.includes(`rel="canonical" href="https://realchendahuang.github.io/${route}"`),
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
  assert.ok(html.includes('dir="ltr"'), `${code}: incorrect reading direction`);
  assert.ok(html.includes("/ladybox-hero.png"), `${code}: new hero artwork is missing`);
  assert.ok(!html.includes("claude-cage-character.png"), `${code}: legacy iron-cage hero remains`);
  assert.ok(html.includes("<h2>为什么需要 LadyBox</h2>"), `${code}: manifesto heading missing`);
  assert.ok(
    html.includes("LadyBox — 独立、安全的本机 Claude 隔离工作区"),
    `${code}: updated brand title missing`,
  );
  assert.ok(
    html.includes("把 Claude 放进") && html.includes("独立隔离环境"),
    `${code}: updated hero headline missing`,
  );
  assert.ok(
    !html.includes("为什么需要 LadyBox</h2><p>源码与安装包公开"),
    `${code}: manifesto paragraph drifted`,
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
  assert.ok(
    downloadSection?.includes(`LADYBOX · v${published.version}`),
    `${code}: download release label must follow published metadata`,
  );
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

  for (const platform of ["macOS", "Windows", "Linux"]) {
    assert.ok(html.includes(`data-platform="${platform}"`), `${code}: missing ${platform} choice`);
  }
  for (const removed of ["Android", "iOS"]) {
    assert.ok(
      !html.includes(`data-platform="${removed}"`),
      `${code}: unshipped ${removed} choice must not be advertised`,
    );
  }

  const windowsLinks = [...html.matchAll(/href="([^"]*windows-amd64-setup\.exe)"/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(
    windowsLinks,
    downloads.windows && !downloads.windows.unsigned
      ? [downloads.windows.downloadURL, downloads.windows.downloadURL]
      : [],
    `${code}: Windows download must match the verified optional release metadata`,
  );
  for (const [suffix, url] of [
    ["linux-amd64.deb", downloads.linux?.downloadURL],
    [
      "windows-amd64-setup-unsigned.exe",
      downloads.windows?.unsigned ? downloads.windows.downloadURL : undefined,
    ],
  ]) {
    const links = [...html.matchAll(/href="([^"]+)"/g)]
      .map((match) => match[1])
      .filter((link) => link.endsWith(suffix));
    assert.deepEqual(
      links,
      url ? [url, url] : [],
      `${code}: ${suffix} must match verified metadata`,
    );
  }
  for (const [name, key] of Object.entries({
    macOS: "macos",
    Windows: "windows",
    Linux: "linux",
  })) {
    const entry = downloads[key];
    if (!entry) continue;
    const article = html.match(
      new RegExp(`<article\\b[^>]*data-platform="${name}"[^>]*>([\\s\\S]*?)<\\/article>`),
    )?.[1];
    assert.ok(
      article?.includes(` · v${entry.version}</bdi>`),
      `${code}: ${name} version must match its package`,
    );
    assert.ok(
      article?.includes(`href="${entry.releaseURL}"`),
      `${code}: ${name} notes must match its package`,
    );
  }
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
  assert.ok(html.includes('id="guide-search"'), `${relative}: missing search`);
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
  assert.ok(text.includes("https://realchendahuang.github.io/"), `${name}: website URL missing`);
  assert.ok(!text.includes("https://lee-xeo.github.io/"), `${name}: old website URL remains`);
  assert.ok(!text.includes("sylvinus/agent-vm"), `${name}: upstream install repo leaked`);
  assert.ok(!text.includes("Lady Box"), `${name}: spaced brand name Lady Box remains`);
  assert.ok(
    !text.includes("cage agent ") && !text.includes("agent capabilities"),
    `${name}: nonexistent agent CLI reference remains`,
  );
}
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
