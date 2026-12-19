# shellcheck shell=bash
# Functions are shared by first installation and an explicit in-place upgrade.
# Each invocation owns its staging files and leaves caller traps unchanged.
# Keep only version-shaped tokens; first-run notices can precede --version.
# Read all output so pipefail cannot turn an early reader exit into SIGPIPE.
cage_tool_version() {
  awk '$1 ~ /^v?[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/ && !found { print $1; found=1 }'
}

# Normalize a SemVer string for dpkg --compare-versions: drop leading 'v',
# strip '+build' metadata, and turn the pre-release '-' into '~' so pre-releases
# sort lower than final releases (e.g. 2.1.0-beta.1 < 2.1.0).
cage_semver_to_dpkg() {
  local ver="${1#v}"
  ver="${ver%%+*}"
  if [[ "$ver" == *-* ]]; then
    ver="${ver/-/~}"
  fi
  printf '%s' "$ver"
}

# The caller holds the checksum directory lock. Partial files survive a failed
# attempt; only a complete checksum-verified artifact is eligible for install.
cage_download_tool() (
  set -euo pipefail
  local upstream="$1" checksum="$2" artifact="$3" hash="${4:-sha256sum}" mirror="${5:-}"
  local attempts="${6:-4}" attempt status http url part host resumed_from
  if [ -f "$artifact" ]; then
    if printf '%s  %s\n' "$checksum" "$artifact" | "$hash" --check --status; then return 0; fi
    rm -f "$artifact"
  fi
  for ((attempt=1; attempt<=attempts; attempt++)); do
    url="$upstream"
    part="$artifact.part"
    # Keep each source's partial separate so a failed mirror can return to the
    # official source's saved offset, even when it stopped after receiving data.
    if [ "$attempt" = 2 ] && [ -n "$mirror" ]; then
      url="$mirror"
      part="$artifact.mirror.part"
    fi
    resumed_from=0
    if [ -f "$part" ]; then
      resumed_from="$(wc -c < "$part" | tr -d '[:space:]')"
    fi
    host="${url#https://}"
    printf 'Downloading %s from %s (attempt %s/%s; resume from %s bytes).\n' "${artifact##*/}" "${host%%/*}" "$attempt" "$attempts" "$resumed_from"
    if http="$(cage_curl_download "$part" --proto '=https' --proto-redir '=https' --tlsv1.2 --fail --location \
      --connect-timeout 15 \
      --continue-at - --write-out '%{http_code}' "$url" -o "$part" </dev/null)"; then
      status=0
    else
      status=$?
    fi
    # A previous attempt can have received the whole body before cancellation.
    if [ "$status" = 0 ] || [ "$http" = 416 ]; then
      if printf '%s  %s\n' "$checksum" "$part" | "$hash" --check --status; then
        mv -f "$part" "$artifact" || return 1
        rm -rf "$artifact.part.ranges" "$artifact.mirror.part.ranges"
        rm -f "$artifact.part" "$artifact.mirror.part"
        return 0
      fi
      rm -f "$part"
      rm -rf "$part.ranges"
      if [ "$url" != "$upstream" ]; then
        echo 'Mirror checksum mismatch; retrying from the official source.' >&2
        continue
      fi
      if [ "$resumed_from" -gt 0 ] && [ "$attempt" -lt "$attempts" ]; then
        echo 'Resumed partial download failed checksum verification; discarded stale .part and retrying fresh download.' >&2
        continue
      fi
      echo 'Tool checksum mismatch; installation refused. Retry downloads a fresh copy.' >&2
      return 1
    fi
    if [ "$url" != "$upstream" ]; then
      if [ "$http" = 404 ]; then
        echo 'This version is missing on the mirror; trying the official source.' >&2
      else
        echo 'Mirror download interrupted; trying the official source.' >&2
      fi
      continue
    fi
    if [ "$attempt" = 1 ] && [ -n "$mirror" ]; then
      echo 'Official download unavailable; trying the fallback mirror.' >&2
      continue
    fi
    case "$status" in
      33|36) rm -f "$artifact.part" ;; # Server cannot resume: next attempt starts at zero.
      5|6|7|18|28|35|52|55|56|92) ;; # Connection, partial body, TLS EOF or timeout.
      22) case "$http" in 408|429|500|502|503|504) ;; *) return "$status" ;; esac ;;
      *) return "$status" ;;
    esac
    if [ "$attempt" != "$attempts" ]; then sleep "$attempt"; fi
  done
  echo 'Download interrupted; partial data is saved. Retry setup to continue.' >&2
  return "$status"
)

# npm caches verified tarballs by their integrity. Populate it as the same
# guest user that installs Claude, so a setup retry does not fetch its large
# optional native package again. npm remains responsible for dependency setup.
cage_npm_view() {
  local out
  if out="$(npm view --registry=https://registry.npmjs.org "$@" </dev/null)"; then
    printf '%s' "$out"
    return 0
  fi
  npm view --registry=https://registry.npmmirror.com "$@" </dev/null
}

cage_cache_claude() (
  set -euo pipefail
  local wanted="$1" package=claude-code-linux-arm64 metadata integrity checksum url cache
  metadata="$(cage_npm_view "@anthropic-ai/$package@$wanted" dist --json)"
  integrity="$(printf '%s' "$metadata" | jq -er '.integrity | select(startswith("sha512-"))')"
  checksum="$(printf '%s' "${integrity#sha512-}" | base64 -d | od -An -v -tx1 | tr -d ' \n')"
  [[ "$checksum" =~ ^[0-9a-f]{128}$ ]]
  url="$(printf '%s' "$metadata" | jq -er '.tarball | select(startswith("https://registry.npmjs.org/") or startswith("https://registry.npmmirror.com/") or startswith("https://cdn.npmmirror.com/"))')"
  cache="$HOME/.cache/workbench/downloads/$checksum"
  mkdir -p "$cache"
  exec 9>"$cache/lock"
  flock -w 60 9
  local mirror="https://cdn.npmmirror.com/packages/%40anthropic-ai/$package/$wanted/$package-$wanted.tgz"
  cage_download_tool "$url" "$checksum" "$cache/$package.tgz" sha512sum "$mirror"
  npm cache add --offline --ignore-scripts "$cache/$package.tgz" </dev/null
)

# Both archives contain the same release executable, but npm and GitHub
# package it differently. Keep their partials and checksum checks separate.
# The caller holds the original release's cache lock for the whole install.
cage_install_mise() (
  set -euo pipefail
  local wanted="$1" release_url="$2" release_sum="$3" cache="$4"
  local archive="$cache/mise.tar.gz" member=mise/bin/mise
  local npm_sum="$CAGE_MISE_NPM_ARM64_SHA256" npm_url npm_archive stage
  # The GitHub release is preferred. The independently pinned npm archive is
  # a fallback, including when the official connection cannot make progress.
  if ! cage_download_tool "$release_url" "$release_sum" "$archive" sha256sum '' 1; then
    npm_url="https://cdn.npmmirror.com/packages/%40jdxcode/mise-linux-arm64/$wanted/mise-linux-arm64-$wanted.tgz"
    npm_archive="$cache/$npm_sum/mise.tar.gz"
    mkdir -p "${npm_archive%/*}"
    if cage_download_tool "$npm_url" "$npm_sum" "$npm_archive" sha256sum '' 1; then
      archive="$npm_archive"
      member=package/bin/mise
    else
      echo 'mise mirror unavailable or failed verification; retrying the official release.' >&2
    fi
  fi
  if [ "$member" = mise/bin/mise ] && [ ! -f "$archive" ]; then
    cage_download_tool "$release_url" "$release_sum" "$archive" || return $?
  fi
  if [ "${CAGE_SETUP_PROGRESS:-}" = 1 ]; then echo 'Installing mise...'; fi
  mkdir -p "$HOME/.local/bin"
  stage="$(mktemp "$HOME/.local/bin/.mise-new-XXXXXX")"
  trap 'rm -f "$stage"' EXIT
  tar -xOzf "$archive" "$member" >"$stage" || return $?
  chmod 0755 "$stage" || return $?
  mv -f "$stage" "$HOME/.local/bin/mise"
)

cage_configure_claude_npm_prefix() {
  local prefix="$HOME/.local" current_prefix
  # Claude's updater starts a new npm process without the install command's --prefix.
  current_prefix="$(npm prefix --global </dev/null)" || return
  if [ "$current_prefix" != "$prefix" ]; then
    npm config set --location=user "prefix=$prefix" </dev/null
  fi
}

cage_find_secure_browser() {
  local cand
  for cand in /opt/firefox/firefox /usr/bin/firefox /usr/bin/firefox-esr; do
    if [ -x "$cand" ]; then
      printf '%s' "$cand"
      return 0
    fi
  done
  return 1
}

# Install the clean, zero-CDP Firefox secure login pod browser and any missing
# X11/KasmVNC display prerequisites on demand. Uses signed Debian 13 APT
# packages (firefox-esr, openbox, x11-xserver-utils) plus pinned kasmvnc.
cage_install_secure_browser() (
  set -euo pipefail
  local arch
  arch="$(dpkg --print-architecture)"
  case "$arch" in arm64) ;; *) echo 'Secure browser packages support arm64 only.' >&2; exit 1 ;; esac

  local need_kasmvnc=0
  if ! command -v Xkasmvnc >/dev/null 2>&1; then
    need_kasmvnc=1
  fi

  local pkgs=()
  if ! cage_find_secure_browser >/dev/null 2>&1; then
    pkgs+=(firefox-esr)
  fi
  if ! command -v openbox >/dev/null 2>&1; then
    pkgs+=(openbox)
  fi
  if ! command -v xrandr >/dev/null 2>&1; then
    pkgs+=(x11-xserver-utils)
  fi

  # Ensure APT package indexes exist BEFORE installing kasmvnc (.deb depends on
  # APT resolving runtime dependencies) or any Firefox/X11 packages.
  if [ "$need_kasmvnc" = 1 ] || [ "${#pkgs[@]}" -gt 0 ]; then
    if ! find /var/lib/apt/lists -maxdepth 1 -type f -name '*_Packages*' -size +0c -print -quit 2>/dev/null | grep -q .; then
      sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get \
        -o 'APT::Update::Pre-Invoke::=find /var/lib/apt/lists -maxdepth 1 -type f -name "*_Packages*" -empty -delete' \
        -o APT::Update::Error-Mode=any update </dev/null
    fi
  fi

  if [ "$need_kasmvnc" = 1 ]; then
    cage_install_tool kasmvnc
  fi

  if [ "${#pkgs[@]}" -gt 0 ]; then
    sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get \
      -o Acquire::Retries=3 install -y --no-install-recommends "${pkgs[@]}" </dev/null
  fi

  if ! cage_find_secure_browser >/dev/null 2>&1; then
    echo 'Secure browser installation finished without a runnable Firefox binary.' >&2
    exit 1
  fi
  if ! command -v Xkasmvnc >/dev/null 2>&1 || ! command -v openbox >/dev/null 2>&1 || ! command -v xrandr >/dev/null 2>&1; then
    echo 'Secure browser display dependencies remain incomplete after installation.' >&2
    exit 1
  fi
)

cage_install_tool() (
  set -euo pipefail
  local tool="$1" arch current='' wanted url checksum artifact mirror=''
  if [ "$tool" = "secure-browser" ]; then
    cage_install_secure_browser
    exit 0
  fi
  arch="$(dpkg --print-architecture)"
  case "$arch" in arm64) ;; *) echo 'LadyBox tool packages support arm64 only.' >&2; exit 1 ;; esac
  case "$tool" in
    gh)
      wanted="$CAGE_GH_VERSION"
      if command -v gh >/dev/null; then current="$(gh --version | awk '$1 == "gh" && $2 == "version" { print $3 }' | cage_tool_version)" || current=''; fi
      url="https://github.com/cli/cli/releases/download/v$wanted/gh_${wanted}_linux_arm64.deb"
      checksum="$CAGE_GH_ARM64_SHA256"
      artifact=gh.deb
      ;;
    kasmvnc)
      wanted="$CAGE_KASMVNC_VERSION"
      if command -v Xkasmvnc >/dev/null; then current="$(dpkg-query -W -f='${Version}' kasmvncserver 2>/dev/null || true)"; fi
      url="https://github.com/kasmtech/KasmVNC/releases/download/v$wanted/kasmvncserver_debian_trixie_${wanted}_arm64.deb"
      checksum="$CAGE_KASMVNC_ARM64_SHA256"
      artifact=kasmvncserver.deb
      ;;
    mise)
      wanted="$CAGE_MISE_VERSION"
      if [ -x "$HOME/.local/bin/mise" ]; then
        current="$(MISE_DISABLE_UPDATE_WARNING=1 "$HOME/.local/bin/mise" --version | cage_tool_version)" || current=''
      elif command -v mise >/dev/null; then
        current="$(MISE_DISABLE_UPDATE_WARNING=1 mise --version | cage_tool_version)" || current=''
      fi
      checksum="$CAGE_MISE_ARM64_SHA256"
      url="https://github.com/jdx/mise/releases/download/v$wanted/mise-v$wanted-linux-arm64.tar.gz"
      artifact=mise.tar.gz
      ;;
    code-server)
      wanted="$CAGE_CODE_SERVER_VERSION"
      if command -v code-server >/dev/null; then current="$(code-server --version 2>/dev/null | cage_tool_version)" || current=''; fi
      checksum="$CAGE_CODE_SERVER_ARM64_SHA256"
      url="https://github.com/coder/code-server/releases/download/v$wanted/code-server_${wanted}_arm64.deb"
      artifact=code-server.deb
      ;;
    claude-ext)
      wanted="$CAGE_CLAUDE_EXT_VERSION"
      if command -v code-server >/dev/null; then
        current="$(code-server --list-extensions --show-versions 2>/dev/null | awk -F@ 'tolower($1)=="anthropic.claude-code"{print $2}' | cage_tool_version)" || current=''
      fi
      checksum="$CAGE_CLAUDE_EXT_ARM64_SHA256"
      url="https://open-vsx.org/api/Anthropic/claude-code/linux-arm64/$wanted/file/Anthropic.claude-code-${wanted}@linux-arm64.vsix"
      artifact=anthropic-claude-code.vsix
      ;;
    claude)
      # When CAGE_CLAUDE_PINNED=1 (image baking / reproducible bootstrap), use the
      # pinned baseline; otherwise resolve latest at update time and keep that exact
      # version for both the integrity-checked native cache and npm installation.
      export npm_config_fetch_retries=3 npm_config_fetch_timeout=120000
      if [ "${CAGE_CLAUDE_PINNED:-}" = 1 ] && [ -n "${CAGE_CLAUDE_CODE_VERSION:-}" ]; then
        wanted="$CAGE_CLAUDE_CODE_VERSION"
      else
        local latest_json
        latest_json="$(cage_npm_view @anthropic-ai/claude-code@latest version --json)"
        wanted="$(printf '%s' "$latest_json" | jq -er 'select(type == "string") | select(test("^[0-9]+\\.[0-9]+\\.[0-9]+$"))')"
      fi
      if command -v claude >/dev/null; then current="$(DISABLE_AUTOUPDATER=1 claude --version | cage_tool_version)" || current=''; fi
      ;;
    *) echo 'Unknown LadyBox tool.' >&2; exit 2 ;;
  esac
  local current_cmp="${current#v}" wanted_cmp="${wanted#v}"
  if [ "$tool" != kasmvnc ]; then
    current_cmp="$(cage_semver_to_dpkg "$current")"
    wanted_cmp="$(cage_semver_to_dpkg "$wanted")"
  fi
  if [ -n "$current" ] && dpkg --compare-versions "$current_cmp" ge "$wanted_cmp"; then
    # Repair existing Cage npm installs even when no package upgrade is needed.
    local claude_package="$HOME/.local/lib/node_modules/@anthropic-ai/claude-code"
    if [ "$tool" = claude ] && [ -d "$claude_package" ] &&
      [[ "$(readlink -f -- "$(command -v claude)")" == "$(cd "$claude_package" && pwd -P)/"* ]]; then
      cage_configure_claude_npm_prefix
    fi
    printf '%s already meets required version %s.\n' "$tool" "$wanted"
    exit 0
  fi
  if [ "$tool" = claude ]; then
    export npm_config_fetch_retries=3 npm_config_fetch_timeout=120000
    cage_cache_claude "$wanted"
    if [ "${CAGE_SETUP_PROGRESS:-}" = 1 ]; then echo "Installing Claude Code..."; fi
    if [ -e "$HOME/.local/bin/claude" ] || [ -d "$HOME/.local/lib/node_modules/@anthropic-ai/claude-code" ]; then
      # Atomic upgrade: install into an isolated prefix, verify the new binary,
      # then atomically switch ~/.local/bin/claude so an interruption never breaks
      # the existing working Claude CLI.
      local releases_root="$HOME/.local/lib/claude-code-releases"
      local stage_prefix release_dir old_release="" bin_stage=""
      mkdir -p "$releases_root" "$HOME/.local/bin"
      stage_prefix="$(mktemp -d "$releases_root/.stage-${wanted}-XXXXXX")"
      trap 'rm -rf "${stage_prefix:-}" "${bin_stage:-}"' EXIT
      if ! npm install --registry=https://registry.npmjs.org --prefix "$stage_prefix" --global "@anthropic-ai/claude-code@$wanted" </dev/null; then
        npm install --registry=https://registry.npmmirror.com --prefix "$stage_prefix" --global "@anthropic-ai/claude-code@$wanted" </dev/null
      fi
      if [ ! -x "$stage_prefix/bin/claude" ] || ! DISABLE_AUTOUPDATER=1 "$stage_prefix/bin/claude" --version >/dev/null; then
        echo 'Staged Claude Code verification failed; keeping existing installation untouched.' >&2
        exit 1
      fi
      release_dir="$releases_root/$wanted"
      if [ -e "$release_dir" ]; then
        old_release="${release_dir}.old.$$"
        mv "$release_dir" "$old_release"
      fi
      mv "$stage_prefix" "$release_dir"
      stage_prefix=""
      bin_stage="$(mktemp "$HOME/.local/bin/.claude-link-XXXXXX")"
      ln -sf "$release_dir/bin/claude" "$bin_stage"
      mv -f "$bin_stage" "$HOME/.local/bin/claude"
      bin_stage=""
      [ -z "$old_release" ] || rm -rf "$old_release"
      local prev
      for prev in "$releases_root"/*; do
        [ -e "$prev" ] || continue
        if [ "$prev" != "$release_dir" ]; then
          rm -rf "$prev"
        fi
      done
    else
      # Fresh install into ~/.local: clean up partial files on interruption so a
      # pre-baked /usr/local/bin/claude fallback is never shadowed by a broken shim.
      local fresh_cleanup=1
      trap 'if [ "${fresh_cleanup:-0}" = 1 ]; then rm -rf "$HOME/.local/bin/claude" "$HOME/.local/lib/node_modules/@anthropic-ai/claude-code"; fi' EXIT
      if ! npm install --registry=https://registry.npmjs.org --prefix "$HOME/.local" --global "@anthropic-ai/claude-code@$wanted" </dev/null; then
        npm install --registry=https://registry.npmmirror.com --prefix "$HOME/.local" --global "@anthropic-ai/claude-code@$wanted" </dev/null
      fi
      fresh_cleanup=0
    fi
    cage_configure_claude_npm_prefix
    exit 0
  fi
  local cache="$HOME/.cache/workbench/downloads/$checksum"
  mkdir -p "$cache"
  # First setup and maintenance can both reach this helper in a Linux guest.
  exec 9>"$cache/lock"
  flock -w 60 9
  if [ "$tool" = mise ]; then
    cage_install_mise "$wanted" "$url" "$checksum" "$cache"
    exit $?
  fi
  if [ "$tool" = claude-ext ]; then
    local baked_vsix=/usr/local/share/workbench/anthropic.claude-code.vsix
    if [ -f "$baked_vsix" ] && printf '%s  %s\n' "$checksum" "$baked_vsix" | sha256sum --check --status; then
      cp -f "$baked_vsix" "$cache/$artifact"
    else
      cage_download_tool "$url" "$checksum" "$cache/$artifact" sha256sum "$mirror"
      if command -v sudo >/dev/null 2>&1; then
        sudo install -d -m 0755 /usr/local/share/workbench 2>/dev/null || true
        sudo install -m 0644 "$cache/$artifact" "$baked_vsix" 2>/dev/null || true
      fi
    fi
    if [ "${CAGE_SETUP_PROGRESS:-}" = 1 ]; then echo 'Installing Claude Code IDE extension...'; fi
    code-server --install-extension "$cache/$artifact" --force </dev/null
    exit $?
  fi
  cage_download_tool "$url" "$checksum" "$cache/$artifact" sha256sum "$mirror"
  if [ "${CAGE_SETUP_PROGRESS:-}" = 1 ]; then printf 'Installing %s...\n' "$tool"; fi
  sudo env DEBIAN_FRONTEND=noninteractive APT_CONFIG="${CAGE_APT_CONFIG:-/dev/null}" apt-get -o Acquire::Retries=3 install -y --no-install-recommends "$cache/$artifact" </dev/null
)
