#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then echo 'LadyBox.app must be built on Apple Silicon macOS (darwin/arm64).' >&2; exit 1; fi
case "${1:-}" in ''|--install) ;; *) echo 'Usage: scripts/build-app.sh [--install]' >&2; exit 2 ;; esac
bundle_id=io.github.realchendahuang.ladybox
app_name='LadyBox'
real_home="$(/usr/bin/dscl . -read "/Users/$(id -un)" NFSHomeDirectory 2>/dev/null | sed -n 's/^NFSHomeDirectory: //p' | head -n 1 || true)"
if [[ -z "$real_home" || ! -d "$real_home" ]]; then
  real_home="$HOME"
fi
install_root="${CAGE_INSTALL_DIR:-$real_home/Applications}"
if [[ "$install_root" != /* ]]; then echo 'CAGE_INSTALL_DIR must be an absolute path.' >&2; exit 2; fi
installed_app="$install_root/$app_name.app"
app_destination="${CAGE_BUILD_OUTPUT:-$PWD/_output/$app_name.app}"
if [[ "$app_destination" != /*.app ]]; then echo 'CAGE_BUILD_OUTPUT must be an absolute .app path.' >&2; exit 2; fi

check_destination() {
  local target="$1"
  [[ ! -e "$target" ]] && return 0
  if [[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$target/Contents/Info.plist" 2>/dev/null)" != "$bundle_id" ]]; then
    echo 'Build destination is not a LadyBox application.' >&2; exit 1
  fi
  if ! codesign --verify --deep --strict "$target"; then
    echo '现有 LadyBox 应用包含修改内容或无法验证完整性，已保留。请将个人文件移出应用包，或选择新的构建目录后重试。' >&2
    exit 1
  fi
  local check_files=()
  local candidate
  for candidate in \
    "$target/Contents/MacOS/Cage" \
    "$target/Contents/Frameworks/LadyBox Helper.app/Contents/MacOS/LadyBox Helper" \
    "$target/Contents/Frameworks/LadyBox Helper (GPU).app/Contents/MacOS/LadyBox Helper (GPU)" \
    "$target/Contents/Frameworks/LadyBox Helper (Plugin).app/Contents/MacOS/LadyBox Helper (Plugin)" \
    "$target/Contents/Frameworks/LadyBox Helper (Renderer).app/Contents/MacOS/LadyBox Helper (Renderer)" \
    "$target/Contents/Resources/cage" \
    "$target/Contents/Resources/mihomo" \
    "$target/Contents/Resources/CageUpdateInstaller"; do
    [[ -e "$candidate" ]] && check_files+=("$candidate")
  done
  if (( ${#check_files[@]} > 0 )); then
    local running_pids
    running_pids="$(/usr/sbin/lsof -n -P -t "${check_files[@]}" 2>/dev/null || true)"
    if [[ -n "$running_pids" ]]; then
      echo 'LadyBox is running from this destination. Quit it before replacing the App.' >&2; exit 1
    fi
  fi
}

check_destination "$app_destination"
if [[ "${1:-}" == --install* ]]; then check_destination "$installed_app"; fi

version="$(tr -d '\n\r' < VERSION)"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$ ]]; then echo 'Invalid VERSION.' >&2; exit 1; fi
short_version="${version%%-*}"
build_version="${CAGE_BUILD_NUMBER:-1}"
if [[ ! "$build_version" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]]; then echo 'Invalid CAGE_BUILD_NUMBER.' >&2; exit 1; fi
identity="${CAGE_SIGNING_IDENTITY:--}"
export CAGE_SIGNING_IDENTITY="$identity"

# Locate or install the arm64 Electron runtime bundle.
electron_app="${CAGE_ELECTRON_APP:-$PWD/desktop-electron/node_modules/electron/dist/Electron.app}"
if [[ ! -d "$electron_app" || ( -z "${CAGE_ELECTRON_APP:-}" && ( ! -f desktop-electron/node_modules/.package-lock.json || desktop-electron/package-lock.json -nt desktop-electron/node_modules/.package-lock.json ) ) ]]; then
  if [[ -n "${CAGE_ELECTRON_APP:-}" ]]; then
    echo "CAGE_ELECTRON_APP not found: $electron_app" >&2
    exit 1
  fi
  npm --prefix desktop-electron ci --no-audit --no-fund
  if [[ ! -d "$electron_app" ]]; then
    node desktop-electron/node_modules/electron/install.js
  fi
fi
if [[ ! -x "$electron_app/Contents/MacOS/Electron" ]]; then
  echo "Invalid Electron.app bundle: $electron_app" >&2
  exit 1
fi
electron_dist="$(dirname "$electron_app")"

# The host SDK may default to the developer's newer macOS version. Set the
# deployment target for the Go/cgo helper as well as the Swift update installer.
export MACOSX_DEPLOYMENT_TARGET=14.0
export CGO_CFLAGS="${CGO_CFLAGS:-} -mmacosx-version-min=14.0"
export CGO_LDFLAGS="${CGO_LDFLAGS:-} -mmacosx-version-min=14.0"

bash scripts/fetch-proxy-core.sh
make cage VERSION="$version"
_output/bin/cage verify-vm-assets
_output/bin/cage verify-web-assets

build_stage="$(mktemp -d "$PWD/_output/app-build.XXXXXX")"
install_stage=''
replace_target=''
replace_backup_dir=''
replace_backup_app=''
replace_backup_safe_to_delete=0

cleanup_on_exit() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n "$replace_backup_app" && -e "$replace_backup_app" ]]; then
    if [[ "$replace_backup_safe_to_delete" == 1 ]]; then
      rm -rf "$replace_backup_dir"
    elif [[ -n "$replace_target" && ! -e "$replace_target" ]]; then
      if mv "$replace_backup_app" "$replace_target"; then
        echo "Restored previous LadyBox app after interrupted replacement: $replace_target" >&2
        rm -rf "$replace_backup_dir"
      else
        echo "CRITICAL: Failed to restore previous LadyBox app to $replace_target; backup preserved at: $replace_backup_app" >&2
      fi
    else
      echo "Preserving previous LadyBox app backup after interrupted replacement: $replace_backup_app" >&2
    fi
  elif [[ -n "$replace_backup_dir" && -d "$replace_backup_dir" ]]; then
    rm -rf "$replace_backup_dir"
  fi
  if [[ -n "$build_stage" ]]; then rm -rf "$build_stage"; fi
  if [[ -n "$install_stage" ]]; then rm -rf "$install_stage"; fi
  exit "$status"
}
trap cleanup_on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

replace_app_bundle() {
  local source_app="$1"
  local target_app="$2"
  local target_parent
  target_parent="$(dirname "$target_app")"
  mkdir -p "$target_parent"
  replace_target="$target_app"
  replace_backup_dir=''
  replace_backup_app=''
  replace_backup_safe_to_delete=0
  if [[ -e "$target_app" ]]; then
    replace_backup_dir="$(mktemp -d "$target_parent/.LadyBox-backup.XXXXXX")"
    replace_backup_app="$replace_backup_dir/previous.app"
    mv "$target_app" "$replace_backup_app"
  fi
  if ! mv "$source_app" "$target_app"; then
    if [[ -n "$replace_backup_app" && -e "$replace_backup_app" && ! -e "$target_app" ]]; then
      if mv "$replace_backup_app" "$target_app"; then
        rm -rf "$replace_backup_dir"
        replace_backup_dir=''
        replace_backup_app=''
      else
        echo "CRITICAL: Failed to restore previous LadyBox app to $target_app; backup preserved at: $replace_backup_app" >&2
      fi
    fi
    return 1
  fi
  replace_backup_safe_to_delete=1
  if [[ -n "$replace_backup_dir" ]]; then
    rm -rf "$replace_backup_dir"
  fi
  replace_target=''
  replace_backup_dir=''
  replace_backup_app=''
  replace_backup_safe_to_delete=0
}

prune_locales() {
  local resources_dir="$1"
  local lproj base_name
  [[ -d "$resources_dir" ]] || return 0
  for lproj in "$resources_dir"/*.lproj; do
    [[ -e "$lproj" ]] || continue
    base_name="$(basename "$lproj")"
    case "$base_name" in
      Base.lproj|en.lproj|en_GB.lproj|zh_CN.lproj|zh_TW.lproj) ;;
      *) rm -rf "$lproj" ;;
    esac
  done
}

bundle="$build_stage/LadyBox.app"

# Base bundle on authentic arm64 Electron.app so Frameworks & nibs stay intact.
ditto "$electron_app" "$bundle"
rm -f "$bundle/Contents/Resources/default_app.asar" "$bundle/Contents/Resources/electron.icns"
rm -rf "$bundle/Contents/_CodeSignature"
rm -rf "$bundle/Contents/Frameworks/Electron Framework.framework/Versions/A/_CodeSignature"
prune_locales "$bundle/Contents/Resources"
prune_locales "$bundle/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources"

# Rename main Electron binary to Cage so CFBundleExecutable=Cage stays compatible
# with existing scripts, launchctl/lsof checks, and CageUpdateInstaller.
mv "$bundle/Contents/MacOS/Electron" "$bundle/Contents/MacOS/Cage"

# Rename Electron Helper apps to match CFBundleName=LadyBox and re-brand bundle IDs.
rename_helper() {
  local suffix="$1"
  local id_suffix="$2"
  local src_name="Electron Helper${suffix}"
  local dst_name="${app_name} Helper${suffix}"
  local src_app="$bundle/Contents/Frameworks/${src_name}.app"
  local dst_app="$bundle/Contents/Frameworks/${dst_name}.app"
  [[ ! -d "$src_app" ]] && return 0
  mv "$src_app" "$dst_app"
  rm -rf "$dst_app/Contents/_CodeSignature"
  if [[ -f "$dst_app/Contents/MacOS/${src_name}" ]]; then
    mv "$dst_app/Contents/MacOS/${src_name}" "$dst_app/Contents/MacOS/${dst_name}"
  fi
  /usr/bin/python3 - "$dst_app/Contents/Info.plist" "$dst_name" "${bundle_id}.helper${id_suffix}" <<'PY'
import plistlib, sys
plist_path, name, bid = sys.argv[1], sys.argv[2], sys.argv[3]
with open(plist_path, "rb") as f:
    data = plistlib.load(f)
data["CFBundleName"] = name
data["CFBundleDisplayName"] = name
data["CFBundleExecutable"] = name
data["CFBundleIdentifier"] = bid
with open(plist_path, "wb") as f:
    plistlib.dump(data, f, fmt=plistlib.FMT_XML)
PY
}

rename_helper "" ""
rename_helper " (GPU)" ".GPU"
rename_helper " (Plugin)" ".Plugin"
rename_helper " (Renderer)" ".Renderer"

# Stage zero-dependency Electron desktop app source (no node_modules in bundle).
mkdir -p "$bundle/Contents/Resources/app"
ditto desktop-electron/src "$bundle/Contents/Resources/app/src"
cat > "$bundle/Contents/Resources/app/package.json" <<PKG
{
  "name": "ladybox-desktop",
  "version": "$version",
  "private": true,
  "type": "module",
  "main": "src/main.mjs"
}
PKG

# Compile Swift update installer & bundle Go control plane + Mihomo proxy core.
swiftc -O -target arm64-apple-macosx14.0 -parse-as-library -framework Cocoa -framework Security desktop/Updates.swift desktop/UpdateInstaller.swift -o "$bundle/Contents/Resources/CageUpdateInstaller"
cp _output/bin/cage "$bundle/Contents/Resources/cage"
cp _output/proxy-core/mihomo "$bundle/Contents/Resources/mihomo"

# Verify macOS 14.0 deployment target strictly on our self-compiled binaries
# (do not reject Electron's own prebuilt binaries/frameworks).
for executable in "$bundle/Contents/Resources/CageUpdateInstaller" "$bundle/Contents/Resources/cage" "$bundle/Contents/Resources/mihomo"; do
  minimum="$(otool -l "$executable" | awk '$1 == "minos" {print $2}')"
  if [[ -z "$minimum" ]] || ! awk -v version="$minimum" 'BEGIN {split(version,v,"."); exit !(v[1] < 14 || (v[1] == 14 && v[2] == 0 && v[3]+0 == 0))}'; then
    printf 'Unsupported deployment target %s in %s (expected macOS 14.0 or earlier).\n' "$minimum" "$executable" >&2
    exit 1
  fi
done

mkdir -p "$bundle/Contents/Resources/licenses/mihomo"
cp _output/proxy-core/LICENSE _output/proxy-core/NOTICE "$bundle/Contents/Resources/licenses/mihomo/"
node scripts/collect-app-licenses.mjs "$bundle/Contents/Resources/licenses" "$electron_dist"

iconset="$build_stage/Cage.iconset"
swift desktop/Icon.swift logo.png "$iconset"
iconutil -c icns "$iconset" -o "$bundle/Contents/Resources/Cage.icns"

mkdir -p "$bundle/Contents/Resources/zh_CN.lproj" "$bundle/Contents/Resources/en.lproj"
cat > "$bundle/Contents/Resources/zh_CN.lproj/InfoPlist.strings" <<'STRINGS'
"CFBundleName" = "LadyBox";
"CFBundleDisplayName" = "LadyBox";
"NSHumanReadableCopyright" = "Copyright © 2026 LadyBox. All rights reserved.";
STRINGS
cat > "$bundle/Contents/Resources/en.lproj/InfoPlist.strings" <<'STRINGS'
"CFBundleName" = "LadyBox";
"CFBundleDisplayName" = "LadyBox";
"NSHumanReadableCopyright" = "Copyright © 2026 LadyBox. All rights reserved.";
STRINGS

# Patch Electron's Info.plist in-place to preserve AtomApplication/MainMenu/LSEnvironment.
/usr/bin/python3 - "$bundle/Contents/Info.plist" "$app_name" "$bundle_id" "$build_version" "$short_version" "$version" <<'PY'
import plistlib, sys
plist_path, app_name, bundle_id, build_version, short_version, cage_version = sys.argv[1:7]
with open(plist_path, "rb") as f:
    data = plistlib.load(f)
data.pop("ElectronAsarIntegrity", None)
for unused_usage_key in (
    "NSAudioCaptureUsageDescription",
    "NSBluetoothAlwaysUsageDescription",
    "NSBluetoothPeripheralUsageDescription",
    "NSCameraUsageDescription",
    "NSMicrophoneUsageDescription",
    "NSLocationUsageDescription",
):
    data.pop(unused_usage_key, None)
data["CFBundleName"] = app_name
data["CFBundleDisplayName"] = app_name
data["CFBundleIdentifier"] = bundle_id
data["CFBundleVersion"] = build_version
data["CFBundleShortVersionString"] = short_version
data["CageVersion"] = cage_version
data["CFBundleExecutable"] = "Cage"
data["CFBundleIconFile"] = "Cage"
data["CFBundlePackageType"] = "APPL"
data["CFBundleDevelopmentRegion"] = "zh_CN"
data["CFBundleLocalizations"] = ["zh_CN", "en"]
data["LSApplicationCategoryType"] = "public.app-category.developer-tools"
data["NSHumanReadableCopyright"] = "Copyright © 2026 LadyBox. All rights reserved."
data["CFBundleDocumentTypes"] = [
    {
        "CFBundleTypeName": "Folder",
        "CFBundleTypeRole": "Viewer",
        "LSHandlerRank": "Alternate",
        "LSItemContentTypes": ["public.folder"],
    }
]
data["LSMinimumSystemVersion"] = "14.0"
data["NSHighResolutionCapable"] = True
data["NSAppTransportSecurity"] = {"NSAllowsLocalNetworking": True}
with open(plist_path, "wb") as f:
    plistlib.dump(data, f, fmt=plistlib.FMT_XML)
PY

# Strict bottom-up signing so `codesign --verify --deep --strict --verbose=2` passes.
sign=(codesign --force --sign "$identity")
if [[ "$identity" != - ]]; then sign+=(--timestamp --options runtime); fi

# 1. Sign nested libraries/helpers inside Electron Framework, then the framework itself.
efw="$bundle/Contents/Frameworks/Electron Framework.framework"
if [[ -d "$efw/Versions/A/Libraries" ]]; then
  for lib in "$efw"/Versions/A/Libraries/*.dylib; do
    [[ -f "$lib" ]] && "${sign[@]}" "$lib"
  done
fi
if [[ -d "$efw/Versions/A/Helpers" ]]; then
  for helper_bin in "$efw"/Versions/A/Helpers/*; do
    [[ -f "$helper_bin" && -x "$helper_bin" ]] && "${sign[@]}" "$helper_bin"
  done
fi
"${sign[@]}" "$efw"

# 2. Sign remaining frameworks (Squirrel + ShipIt, ReactiveObjC, Mantle).
squirrel="$bundle/Contents/Frameworks/Squirrel.framework"
if [[ -d "$squirrel" ]]; then
  if [[ -f "$squirrel/Versions/A/Resources/ShipIt" ]]; then
    "${sign[@]}" "$squirrel/Versions/A/Resources/ShipIt"
  fi
  "${sign[@]}" "$squirrel"
fi
for fw_name in ReactiveObjC.framework Mantle.framework; do
  fw="$bundle/Contents/Frameworks/$fw_name"
  [[ -d "$fw" ]] && "${sign[@]}" "$fw"
done

# 3. Sign LadyBox Helper apps with Electron helper entitlements.
for helper_app in "$bundle"/Contents/Frameworks/*.app; do
  [[ -d "$helper_app" ]] && "${sign[@]}" --entitlements desktop-electron/entitlements.helper.plist "$helper_app"
done

# 4. Sign bundled binaries (`vz.entitlements` ONLY on Contents/Resources/cage!).
"${sign[@]}" --entitlements desktop/vz.entitlements "$bundle/Contents/Resources/cage"
"${sign[@]}" "$bundle/Contents/Resources/mihomo"
"${sign[@]}" "$bundle/Contents/Resources/CageUpdateInstaller"

# 5. Sign main Electron executable and outer app bundle.
"${sign[@]}" --entitlements desktop-electron/entitlements.main.plist "$bundle/Contents/MacOS/Cage"
"${sign[@]}" --entitlements desktop-electron/entitlements.main.plist "$bundle"

codesign --verify --deep --strict --verbose=2 "$bundle"

# Keep the working App until the replacement has passed signature verification.
check_destination "$app_destination"
replace_app_bundle "$bundle" "$app_destination"
bundle="$app_destination"
printf 'Built: %s\n' "$bundle"

if [[ "${1:-}" == --install* ]]; then
  mkdir -p "$install_root"
  install_stage="$(mktemp -d "$install_root/.Cage-install.XXXXXX")"
  ditto "$bundle" "$install_stage/LadyBox.app"
  codesign --verify --deep --strict --verbose=2 "$install_stage/LadyBox.app"
  check_destination "$installed_app"
  replace_app_bundle "$install_stage/LadyBox.app" "$installed_app"
  printf 'Installed: %s\n' "$installed_app"
  # An installed build has one launchable copy. Remove the staging build too,
  # along with historical validation copies, after the installed App verifies.
  codesign --verify --deep --strict --verbose=2 "$installed_app"
  cleanup_roots=(
    --root "$bundle" --root "$PWD/_output" --root "$install_root"
    --root /Applications --root "$real_home/.ladybox-validation"
  )
  if [[ "$HOME" != "$real_home" ]]; then
    cleanup_roots+=(--root "$HOME/Applications" --root "$HOME/.ladybox-validation")
  fi
  node scripts/cleanup-apps.mjs --keep "$installed_app" "${cleanup_roots[@]}"
else
  if [[ -z "${CAGE_BUILD_OUTPUT:-}" ]]; then
    node scripts/cleanup-apps.mjs --keep "$bundle" --root "$PWD/_output"
  fi
fi
