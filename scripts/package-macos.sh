#!/usr/bin/env bash
# Build and package macOS distribution (Developer ID + notarization, or explicit ad-hoc release). No installation.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  echo 'The supported release target is Apple Silicon macOS 14+.' >&2; exit 1
fi
case "${1:-}" in ''|--from-notarized-app) ;; *) echo 'Usage: scripts/package-macos.sh [--from-notarized-app]' >&2; exit 2 ;; esac
: "${CAGE_SIGNING_IDENTITY:?Set CAGE_SIGNING_IDENTITY to your Developer ID Application identity (or - with CAGE_SKIP_NOTARIZATION=1).}"
skip_notarization="${CAGE_SKIP_NOTARIZATION:-0}"
if [[ "$CAGE_SIGNING_IDENTITY" == - && "$skip_notarization" != 1 ]]; then
  echo 'Release packages require a Developer ID identity unless CAGE_SKIP_NOTARIZATION=1 is set explicitly.' >&2; exit 1
fi
notary_credentials=()
if [[ "$skip_notarization" != 1 ]]; then
  : "${CAGE_NOTARY_PROFILE:?Set CAGE_NOTARY_PROFILE to a notarytool keychain profile.}"
  notary_credentials=(--keychain-profile "$CAGE_NOTARY_PROFILE")
  if [[ -n "${CAGE_NOTARY_KEYCHAIN:-}" ]]; then
    notary_credentials+=(--keychain "$CAGE_NOTARY_KEYCHAIN")
  fi
fi
version="$(tr -d '\n\r' < VERSION)"
release="$PWD/_output/releases/$version"
bundle="$PWD/_output/LadyBox.app"
mkdir -p "$release"
if [[ "${1:-}" != --from-notarized-app ]]; then
  bash scripts/build-app.sh
  if [[ "$skip_notarization" != 1 ]]; then
    ditto -c -k --keepParent "$bundle" "$release/LadyBox-notarization.zip"
    xcrun notarytool submit "$release/LadyBox-notarization.zip" \
      "${notary_credentials[@]}" --wait --timeout 20m \
      --output-format json > "$release/app-notarization.json"
    node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1])); if(r.status!=="Accepted") throw new Error("Apple notarization: " + r.status + "; submission " + r.id)' "$release/app-notarization.json"
    xcrun stapler staple "$bundle"
  fi
fi
actual_version="$(/usr/libexec/PlistBuddy -c 'Print :CageVersion' "$bundle/Contents/Info.plist")"
if [[ "$actual_version" != "$version" ]]; then echo 'App version differs from VERSION; rebuild before packaging.' >&2; exit 1; fi
codesign --verify --deep --strict --verbose=2 "$bundle"
if [[ "$skip_notarization" != 1 ]]; then
  xcrun stapler validate "$bundle"
  spctl --assess --type execute --verbose=2 "$bundle"
fi

stage="$(mktemp -d "$PWD/_output/dmg-stage.XXXXXX")"
dmg_mount=''
cleanup_dmg() {
  if [[ -n "$dmg_mount" && -d "$dmg_mount" ]]; then
    hdiutil detach "$dmg_mount" >/dev/null 2>&1 || hdiutil detach -force "$dmg_mount" >/dev/null 2>&1 || true
  fi
  rm -rf "$stage"
}
trap cleanup_dmg EXIT

dmg_root="$stage/root"
mkdir -p "$dmg_root/.background"
ditto "$bundle" "$dmg_root/LadyBox.app"
ln -s /Applications "$dmg_root/Applications"
if [[ -f "$bundle/Contents/Resources/Cage.icns" ]]; then
  cp "$bundle/Contents/Resources/Cage.icns" "$dmg_root/.VolumeIcon.icns"
fi

# Generate a crisp warm-paper DMG background image with drag guidance (best-effort).
swift - "$dmg_root/.background/background.png" <<'SWIFT' || true
import Cocoa
import CoreGraphics

let output = URL(fileURLWithPath: CommandLine.arguments[1])
let width = 1280
let height = 800
let srgb = CGColorSpace(name: CGColorSpace.sRGB)!
guard let ctx = CGContext(
    data: nil,
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: srgb,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else { exit(0) }

// Warm stone paper backdrop (#f5f4ed) with subtle top glow.
ctx.setFillColor(CGColor(colorSpace: srgb, components: [245.0/255.0, 244.0/255.0, 237.0/255.0, 1])!)
ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))

let gradColors = [
    CGColor(colorSpace: srgb, components: [1.0, 0.996, 0.98, 0.85])!,
    CGColor(colorSpace: srgb, components: [245.0/255.0, 244.0/255.0, 237.0/255.0, 0.0])!,
] as CFArray
if let gradient = CGGradient(colorsSpace: srgb, colors: gradColors, locations: [0.0, 1.0]) {
    ctx.drawRadialGradient(
        gradient,
        startCenter: CGPoint(x: 640, y: 560),
        startRadius: 0,
        endCenter: CGPoint(x: 640, y: 520),
        endRadius: 560,
        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
    )
}

// Centered arrow pointing from LadyBox.app (left) to Applications (right).
let arrowY: CGFloat = 430
let arrowColor = CGColor(colorSpace: srgb, components: [198.0/255.0, 97.0/255.0, 63.0/255.0, 0.72])!
ctx.setStrokeColor(arrowColor)
ctx.setLineWidth(6)
ctx.setLineCap(.round)
ctx.setLineJoin(.round)
ctx.move(to: CGPoint(x: 560, y: arrowY))
ctx.addLine(to: CGPoint(x: 716, y: arrowY))
ctx.move(to: CGPoint(x: 688, y: arrowY + 24))
ctx.addLine(to: CGPoint(x: 716, y: arrowY))
ctx.addLine(to: CGPoint(x: 688, y: arrowY - 24))
ctx.strokePath()

// Subtle title and instruction labels via AppKit text rendering.
let graphics = NSGraphicsContext(cgContext: ctx, flipped: false)
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = graphics

let paragraph = NSMutableParagraphStyle()
paragraph.alignment = .center
let titleAttr: [NSAttributedString.Key: Any] = [
    .font: NSFont.systemFont(ofSize: 34, weight: .semibold),
    .foregroundColor: NSColor(srgbRed: 20.0/255.0, green: 20.0/255.0, blue: 19.0/255.0, alpha: 0.88),
    .paragraphStyle: paragraph,
]
let subtitleAttr: [NSAttributedString.Key: Any] = [
    .font: NSFont.systemFont(ofSize: 22, weight: .regular),
    .foregroundColor: NSColor(srgbRed: 96.0/255.0, green: 94.0/255.0, blue: 88.0/255.0, alpha: 0.85),
    .paragraphStyle: paragraph,
]
("LadyBox" as NSString).draw(in: CGRect(x: 120, y: 690, width: 1040, height: 48), withAttributes: titleAttr)
("拖入「应用程序」文件夹即可完成安装" as NSString).draw(in: CGRect(x: 120, y: 644, width: 1040, height: 34), withAttributes: subtitleAttr)

NSGraphicsContext.restoreGraphicsState()

if let cgImage = ctx.makeImage() {
    let rep = NSBitmapImageRep(cgImage: cgImage)
    rep.size = NSSize(width: 640, height: 400)
    if let png = rep.representation(using: .png, properties: [:]) {
        try? png.write(to: output)
    }
}
SWIFT

if [[ "$skip_notarization" == 1 ]]; then
cat > "$dmg_root/安装说明 - Read Me.txt" <<'EOF'
LadyBox — 独立、安全的本机 Claude 隔离工作台（开源 Ad-hoc 自签名直发版）

1. 下载本安装包后，请先使用随发 `SHA256SUMS` 校验 `.dmg` 文件完整性（例如 `shasum -a 256 --ignore-missing -c SHA256SUMS`）。
2. 将 LadyBox.app 拖入 Applications（应用程序）。
3. 首次打开（Ad-hoc 签名放行）：本开源分发包采用本地 Ad-hoc 自签名、未经 Apple Developer ID 公证。首次打开若遇 macOS Gatekeeper 安全拦截，请在确认 `SHA256SUMS` 校验一致后，前往「系统设置 → 隐私与安全性」点击「仍要打开」，或在终端运行：
   xattr -dr com.apple.quarantine /Applications/LadyBox.app
4. 打开 LadyBox 并确认存储位置后，无需先配代理即可一键启动内置 Debian 13 隔离环境（未配置代理时外网保持关闭、绝不回退宿主机直连）。首次启动会优先拉取经 SHA-512 校验的预烘焙镜像（未发布或不可用时自动回退官方 Debian 13 云镜像并准备组件），请保持宿主机网络连接。
5. 按需选择模型接入方式：
   - 自定义模型供应商（无需官方订阅）：前往「设置 → 模型供应商」，可直接启用 Magpie 本机路由（免外网代理直连），或配置 DeepSeek、智谱 GLM、MiniMax、Kimi、OpenRouter 等 10 项预设；真实 API Key 仅留存宿主机，经单端口安全桥接转发并与官方订阅物理隔离。
   - 官方 Claude 订阅或隔离上网：前往「设置 → 网络与代理」添加 Clash/Mihomo 订阅、本地配置或手动节点，选择最终出口并应用代理，通过三路网络检查后即可登录账户。
6. 在工作台添加本机项目（macOS 原生支持零重启热插拔）即可在无外框双栏工作区或终端中使用 Claude Code；也可以直接将项目文件夹拖到程序坞中的 LadyBox 图标打开。

运行要求：Apple Silicon Mac、macOS 14 或更新版本。无需在本机预装 Go、Node.js 或 Clash。
LadyBox 不提供代理服务、模型额度或 Claude 账户。仅您明确共享的项目目录会挂载到隔离环境，请定期备份重要项目。
升级方式：应用支持自动发现新版本与菜单栏「检查应用更新…」。开源 Ad-hoc 自签名版本不支持应用内一键覆盖安装；发现新版本后请先保存工作并退出 LadyBox，从 GitHub Releases 下载最新 `.dmg` 并核对 `SHA256SUMS` 后覆盖安装到 Applications 即可（配置、登录状态、项目授权与虚拟机持久化磁盘都会完整保留）。

---

LadyBox — Isolated local Claude workbench (Open-source Ad-hoc signed release)

1. Verify the downloaded `.dmg` against `SHA256SUMS` (`shasum -a 256 --ignore-missing -c SHA256SUMS`).
2. Drag LadyBox.app into Applications.
3. First launch (macOS Gatekeeper for Ad-hoc builds): this open-source build is Ad-hoc signed without Apple notarization. After confirming `SHA256SUMS` matches, if macOS blocks the first launch, go to System Settings > Privacy & Security and click "Open Anyway", or run:
   xattr -dr com.apple.quarantine /Applications/LadyBox.app
4. Launch LadyBox from Applications, confirm your storage folder, and start the built-in Debian 13 isolated environment—no proxy is required for local offline use (external internet stays closed with no direct host fallback).

Choose how to connect Claude Code as needed:
- Custom model providers (Settings > Model Providers): enable Magpie local routing without an external proxy, or configure presets such as DeepSeek, GLM, MiniMax, Kimi, and OpenRouter. API keys stay strictly on the host.
- Official Claude subscription or external browsing (Settings > Network & Proxy): import your Clash/Mihomo subscription or proxy node, select an exit node, and apply it to run network checks.

Upgrading: Ad-hoc builds check for updates automatically but do not overwrite themselves in place. Quit LadyBox, download the latest `.dmg` from GitHub Releases, verify `SHA256SUMS`, and replace LadyBox.app in Applications (your settings, accounts, and VM disk are preserved).

You can also drag any project folder onto the LadyBox Dock icon (or run `open -a LadyBox <dir>`) to open it.
Requires Apple Silicon and macOS 14+. Bring your own proxy, API key, or Claude account.

入门文档 / Getting started:
https://github.com/realchendahuang/LadyBox/blob/main/docs/getting-started.md
问题反馈 / Issues:
https://github.com/realchendahuang/LadyBox/issues
EOF
else
cat > "$dmg_root/安装说明 - Read Me.txt" <<'EOF'
LadyBox — 独立、安全的本机 Claude 隔离工作台

1. 将 LadyBox.app 拖入 Applications（应用程序）。
2. 从应用程序打开 LadyBox，确认存储位置后无需先配代理即可直接一键启动内置 Debian 13 隔离环境（未配置代理时外网保持关闭、绝不回退宿主机直连）。首次启动会自动拉取经 SHA-512 校验的预烘焙镜像（若尚未发布预烘焙条目，则自动回退官方 Debian 13 云镜像并准备组件），请保持宿主机网络连接。
3. 按需选择模型接入方式：
   - 自定义模型供应商（无需官方订阅）：前往「设置 → 模型供应商」，可直接启用 Magpie 本机路由（免外网代理直连），或配置 DeepSeek、智谱 GLM、MiniMax、Kimi、OpenRouter 等 10 项预设；真实 API Key 仅留存宿主机，经单端口安全桥接转发并与官方订阅物理隔离。
   - 官方 Claude 订阅或隔离上网：前往「设置 → 网络与代理」添加 Clash/Mihomo 订阅、本地配置或手动节点，选择最终出口并应用代理，通过三路网络检查后即可登录账户。
4. 在工作台添加本机项目（macOS 原生支持零重启热插拔）即可在无外框双栏工作区或终端中使用 Claude Code；也可以直接将项目文件夹拖到程序坞中的 LadyBox 图标打开。

运行要求：Apple Silicon Mac、macOS 14 或更新版本。无需在本机预装 Go、Node.js 或 Clash。
LadyBox 不提供代理服务、模型额度或 Claude 账户。仅您明确共享的项目目录会挂载到隔离环境，请定期备份重要项目。
应用支持自动发现更新与菜单栏「检查应用更新…」：正式签名发布版可在应用内校验签名后一键原子替换并重启（失败自动回滚）；也可随时从 GitHub Releases 下载最新 .dmg 安装包手动替换（您的配置、登录状态与项目文件都会完整保留）。

---

Drag LadyBox.app into Applications, then launch LadyBox from Applications.
Confirm your storage folder and start the built-in Debian 13 isolated
environment right away—no proxy is required for local offline use (external
internet stays closed with no direct host fallback).

Choose how to connect Claude Code as needed:
- Custom model providers (Settings > Model Providers): enable Magpie local
  routing without an external proxy, or configure presets such as DeepSeek,
  GLM, MiniMax, Kimi, and OpenRouter. API keys stay strictly on the host.
- Official Claude subscription or external browsing (Settings > Network &
  Proxy): import your Clash/Mihomo subscription or proxy node, select an exit
  node, and apply it to run network checks.

You can also drag any project folder onto the LadyBox Dock icon (or run
`open -a LadyBox <dir>`) to open it.

Requires Apple Silicon and macOS 14+. Bring your own proxy, API key, or Claude account.

入门文档 / Getting started:
https://github.com/realchendahuang/LadyBox/blob/main/docs/getting-started.md
问题反馈 / Issues:
https://github.com/realchendahuang/LadyBox/issues
EOF
fi

artifact="LadyBox-$version-macos-arm64.dmg"
stage_dmg="$stage/LadyBox-rw.dmg"
dmg_size_mb="$(( $(du -sm "$dmg_root" | awk '{print $1}') + 64 ))"
hdiutil create -volname "LadyBox" -srcfolder "$dmg_root" -ov -format UDRW -fs HFS+ -size "${dmg_size_mb}m" "$stage_dmg"

dmg_mount="$stage/mount"
mkdir -p "$dmg_mount"
hdiutil attach -readwrite -noverify -noautoopen -mountpoint "$dmg_mount" "$stage_dmg"

if [[ -f "$dmg_mount/.VolumeIcon.icns" ]]; then
  setfile_bin="$(xcrun --find SetFile 2>/dev/null || command -v SetFile 2>/dev/null || true)"
  if [[ -n "$setfile_bin" ]]; then
    "$setfile_bin" -a C "$dmg_mount" >/dev/null 2>&1 || true
  fi
fi

# Customize Finder DMG window layout when running in an interactive desktop session;
# safely fall back in headless CI without failing the build.
if pgrep -qx Finder && [[ -f "$dmg_mount/.background/background.png" ]]; then
  osascript - "$dmg_mount" <<'APPLESCRIPT' >/dev/null 2>&1 || true
on run argv
  set mountPath to POSIX file (item 1 of argv) as alias
  tell application "Finder"
    set dmgDisk to disk of mountPath
    open dmgDisk
    delay 0.5
    set dmgWindow to container window of dmgDisk
    set current view of dmgWindow to icon view
    set toolbar visible of dmgWindow to false
    set statusbar visible of dmgWindow to false
    set bounds of dmgWindow to {200, 140, 840, 540}
    set viewOpts to icon view options of dmgWindow
    set arrangement of viewOpts to not arranged
    set icon size of viewOpts to 112
    set text size of viewOpts to 13
    set background picture of viewOpts to file ".background:background.png" of dmgDisk
    set position of item "LadyBox.app" of dmgDisk to {180, 185}
    set position of item "Applications" of dmgDisk to {460, 185}
    set position of item "安装说明 - Read Me.txt" of dmgDisk to {320, 325}
    update dmgDisk without registering applications
    delay 0.5
    close dmgWindow
  end tell
end run
APPLESCRIPT
fi

sync
hdiutil detach "$dmg_mount" || hdiutil detach -force "$dmg_mount"
dmg_mount=''

hdiutil convert "$stage_dmg" -format UDZO -imagekey zlib-level=9 -ov -o "$release/$artifact"
if [[ "$skip_notarization" == 1 ]]; then
  codesign --force --sign "$CAGE_SIGNING_IDENTITY" "$release/$artifact"
  codesign --verify --verbose=2 "$release/$artifact"
else
  codesign --force --sign "$CAGE_SIGNING_IDENTITY" --timestamp "$release/$artifact"
  xcrun notarytool submit "$release/$artifact" "${notary_credentials[@]}" \
    --wait --timeout 20m --output-format json > "$release/dmg-notarization.json"
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1])); if(r.status!=="Accepted") throw new Error("Apple notarization: " + r.status + "; submission " + r.id)' "$release/dmg-notarization.json"
  xcrun stapler staple "$release/$artifact"
  xcrun stapler validate "$release/$artifact"
  spctl --assess --type open --context context:primary-signature --verbose=2 "$release/$artifact"
fi

# Distribute the corresponding unmodified Mihomo source beside its executable.
core_version="$(sed -n 's/^version=//p' scripts/fetch-proxy-core.sh)"
core_source_checksum="$(sed -n 's/^source_checksum=//p' scripts/fetch-proxy-core.sh)"
if [[ -z "$core_version" || ! "$core_source_checksum" =~ ^[a-f0-9]{64}$ ]]; then
  echo 'Missing pinned Mihomo source version or SHA-256 in scripts/fetch-proxy-core.sh.' >&2
  exit 1
fi
core_source="mihomo-$core_version-source.tar.gz"
curl --proto '=https' --proto-redir '=https' --tlsv1.2 --fail --location --retry 2 --connect-timeout 15 --max-time 180 \
  "https://github.com/MetaCubeX/mihomo/archive/refs/tags/$core_version.tar.gz" \
  -o "$release/$core_source.part"
actual_core_source_checksum="$(shasum -a 256 "$release/$core_source.part" | cut -d ' ' -f 1)"
if [[ "$actual_core_source_checksum" != "$core_source_checksum" ]]; then
  rm -f "$release/$core_source.part"
  echo "Mihomo source archive checksum mismatch: expected $core_source_checksum, got $actual_core_source_checksum" >&2
  exit 1
fi
mv "$release/$core_source.part" "$release/$core_source"
tar -tzf "$release/$core_source" > /dev/null
(cd "$release" && shasum -a 256 "$artifact" "$core_source" > SHA256SUMS)
node scripts/cleanup-apps.mjs --keep "$bundle" --root "$PWD/_output"
printf 'Verified release artifacts:\n%s/%s\n%s/%s\n%s/SHA256SUMS\n' "$release" "$artifact" "$release" "$core_source" "$release"
