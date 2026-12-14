#!/usr/bin/env bash
#
# agent-vm.setup.sh: Package installation script that runs inside the base VM
# Part of https://www.agent-vm.org/
#
# This script is executed inside the VM during "agent-vm setup".
#

set -euo pipefail

export DEBIAN_FRONTEND=noninteractive

# apt under sudo, with the noninteractive frontend actually reaching it.
#
# The export above does not survive sudo: `Defaults env_reset` drops every
# variable that is not in env_keep, so each `sudo apt-get install` started
# debconf's Dialog frontend, failed to load it, fell back to Readline, failed
# again, and printed that warning block, once per install step.
#
# `sudo env VAR=value` rather than `sudo -E` or `sudo VAR=value cmd`: both of
# those need the sudoers policy to allow setting the environment, while
# passing the variable to `env` is just a command with arguments.
#
# </dev/null: this script reaches bash on its stdin, so a command reading
# stdin (dpkg asking about a changed config file, an npm install script)
# would swallow the lines after it, which then never run.
apt_get() {
  local status before='' retries=3 timeout=60
  if [[ "${CLAUDE_CAGE:-}" == 1 ]]; then
    before="$(awk '$1 == "oom_kill" {print $2}' /proc/vmstat)"
    retries=1
    timeout=15
  fi
  if sudo env DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries="$retries" -o Acquire::http::Timeout="$timeout" -o Acquire::https::Timeout="$timeout" "$@" </dev/null; then
    return 0
  else
    status=$?
  fi
  # Report the failing command and packages for the host to interpret.
  printf 'APT_FAILED exit=%s command=apt-get %s\n' "$status" "$*" >&2
  if [[ "${CLAUDE_CAGE:-}" == 1 ]]; then
    printf 'APT failed (exit %s); guest memory evidence follows. oom_kill before=%s\n' "$status" "$before" >&2
    apt-get --version | head -n 1 >&2 || true
    awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/' /proc/meminfo >&2 || true
    awk '$1 == "oom_kill" {print "oom_kill after=" $2}' /proc/vmstat >&2 || true
    ps -eo pid,rss,comm --sort=-rss | head -n 12 >&2 || true
    sudo timeout 5 journalctl -k -b --no-pager -n 40 --grep='Out of memory|Killed process|oom-kill' >&2 || true
    printf 'Retry preserves the build VM and package cache. Export diagnostics if installation fails again.\n' >&2
  fi
  return "$status"
}

# Download completely before replacing a repository key. A failed request must
# leave the previously trusted key usable on the next setup attempt.
install_repository_key() (
  set -euo pipefail
  local url="$1" target="$2" stage replacement='' attempt status=1
  stage="$(mktemp)"
  trap 'rm -f "$stage"; if [ -n "$replacement" ]; then sudo rm -f "$replacement"; fi' EXIT
  if [[ "${CLAUDE_CAGE:-}" == 1 ]]; then
    for attempt in 1 2 3 4; do
      if cage_curl_download "$stage" --proto '=https' --proto-redir '=https' --tlsv1.2 --fail --location --show-error --silent \
        --connect-timeout 15 "$url" -o "$stage" </dev/null; then
        status=0
        break
      else
        status=$?
      fi
      if [ "$attempt" != 4 ]; then sleep "$attempt"; fi
    done
    [ "$status" = 0 ] || return "$status"
  else
    curl --proto '=https' --proto-redir '=https' --tlsv1.2 --fail --location --show-error --silent \
      --retry 3 --retry-all-errors --retry-max-time 120 --connect-timeout 15 --max-time 30 "$url" -o "$stage" </dev/null
  fi
  test -s "$stage"
  if [[ "$target" == *.asc ]]; then
    grep -q '^-----BEGIN PGP PUBLIC KEY BLOCK-----' "$stage"
    grep -q '^-----END PGP PUBLIC KEY BLOCK-----' "$stage"
  fi
  replacement="$(sudo mktemp "${target}.XXXXXX")"
  sudo install -m 0644 -o root -g root "$stage" "$replacement"
  sudo mv -f "$replacement" "$target"
  replacement=''
)

# Component toggles. The host wizard prepends `export` lines for these before
# piping the script in. Members of the default install set (everything except
# Ruby/Rust/Go/Pi/Playwright MCP/code-server and its extensions) default to 1 so running this
# script standalone (without the wizard) produces the same install you'd get from
# `agent-vm setup --preinstall=default`.
INSTALL_PYTHON="${AGENT_VM_INSTALL_PYTHON:-1}"
INSTALL_NODE="${AGENT_VM_INSTALL_NODE:-1}"
INSTALL_RUBY="${AGENT_VM_INSTALL_RUBY:-0}"
INSTALL_RUST="${AGENT_VM_INSTALL_RUST:-0}"
INSTALL_GOLANG="${AGENT_VM_INSTALL_GOLANG:-0}"
INSTALL_DOCKER="${AGENT_VM_INSTALL_DOCKER:-1}"
INSTALL_CHROMIUM="${AGENT_VM_INSTALL_CHROMIUM:-1}"
INSTALL_GH="${AGENT_VM_INSTALL_GH:-1}"
INSTALL_CLAUDE="${AGENT_VM_INSTALL_CLAUDE:-1}"
INSTALL_OPENCODE="${AGENT_VM_INSTALL_OPENCODE:-1}"
INSTALL_CODEX="${AGENT_VM_INSTALL_CODEX:-1}"
INSTALL_VIBE="${AGENT_VM_INSTALL_VIBE:-1}"
INSTALL_PI="${AGENT_VM_INSTALL_PI:-0}"
INSTALL_CODE_SERVER="${AGENT_VM_INSTALL_CODE_SERVER:-0}"
# Each agent's code-server extension, which brings its own copy of the agent.
INSTALL_CODE_CLAUDE="${AGENT_VM_INSTALL_CODE_CLAUDE:-0}"
INSTALL_CODE_OPENCODE="${AGENT_VM_INSTALL_CODE_OPENCODE:-0}"
INSTALL_CODE_CODEX="${AGENT_VM_INSTALL_CODE_CODEX:-0}"
INSTALL_CODE_VIBE="${AGENT_VM_INSTALL_CODE_VIBE:-0}"
# An extension needs the editor: `agent-vm setup` says so already, a run of
# this script on its own may not.
if [[ "$INSTALL_CODE_CLAUDE$INSTALL_CODE_OPENCODE$INSTALL_CODE_CODEX$INSTALL_CODE_VIBE" == *1* ]]; then
  INSTALL_CODE_SERVER=1
fi
# MCP servers wired into every installed agent's config (see `agent-vm setup --help`).
INSTALL_MCP_CHROME="${AGENT_VM_INSTALL_MCP_CHROME:-1}"
INSTALL_MCP_PLAYWRIGHT="${AGENT_VM_INSTALL_MCP_PLAYWRIGHT:-0}"

# An agent there in either form: its command line and its extension read the
# same config, which is written for both.
HAS_CLAUDE=0 HAS_OPENCODE=0 HAS_CODEX=0 HAS_VIBE=0
[[ "$INSTALL_CLAUDE$INSTALL_CODE_CLAUDE" == *1* ]] && HAS_CLAUDE=1
[[ "$INSTALL_OPENCODE$INSTALL_CODE_OPENCODE" == *1* ]] && HAS_OPENCODE=1
[[ "$INSTALL_CODEX$INSTALL_CODE_CODEX" == *1* ]] && HAS_CODEX=1
[[ "$INSTALL_VIBE$INSTALL_CODE_VIBE" == *1* ]] && HAS_VIBE=1

# For this session too: installers (Claude Code, Vibe) warn when ~/.local/bin
# is not on PATH, which ~/.zshenv only sets for the next ones.
export PATH="$HOME/.local/bin:$PATH"

# Behind a proxy (standalone agent-vm mode): host proxy settings copied into
# /etc/environment are loaded by login shells, but sudo drops them (env_reset)
# and Debian's sudo does not read that file, so `sudo apt-get` would go out
# without the proxy (#25). Checked with visudo before installation.
if [[ "${CLAUDE_CAGE:-}" != 1 ]]; then
  (
    proxy_sudoers="$(mktemp)"
    trap 'rm -f "$proxy_sudoers"' EXIT
    printf 'Defaults env_keep += "http_proxy https_proxy ftp_proxy no_proxy HTTP_PROXY HTTPS_PROXY FTP_PROXY NO_PROXY"\n' \
      > "$proxy_sudoers"
    sudo visudo -cqf "$proxy_sudoers"
    sudo install -m 0440 -o root -g root "$proxy_sudoers" /etc/sudoers.d/10-agent-vm-proxy
  )
else
  # Cage routes packets transparently at the virtual gateway and must never
  # leave proxy sudoers or proxy environment variables inside the guest image.
  sudo rm -f /etc/sudoers.d/10-agent-vm-proxy
  if [[ -f /etc/environment ]]; then
    sudo sed -i -E '/^(http|https|ftp|all|no|HTTP|HTTPS|FTP|ALL|NO)_proxy=/Id' /etc/environment
  fi
  unset HTTP_PROXY HTTPS_PROXY ALL_PROXY FTP_PROXY NO_PROXY http_proxy https_proxy all_proxy ftp_proxy no_proxy
fi

# Disable needrestart's interactive prompts
sudo mkdir -p /etc/needrestart/conf.d
# shellcheck disable=SC2016
echo '$nrconf{restart} = '"'"'a'"'"';' | sudo tee /etc/needrestart/conf.d/no-prompt.conf > /dev/null

# Base packages always installed: core CLI tools plus the dev libraries needed
# to compile Ruby/Python/Node versions via mise (kept here so that toggling a
# language off doesn't strip the libs the user may still want to build with).
#
# Every install passes --no-install-recommends. Recommends pulled in hundreds
# of MB nobody uses here (Chromium alone brought printer config, Samba,
# avahi-daemon, upower, Vulkan drivers), some of them running daemons. The
# recommended packages that are used are listed by name instead.
packages_missing() {
  local pkg status
  for pkg in "$@"; do
    status="$(dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null || true)"
    if [[ "$status" != "install ok installed" ]]; then
      return 0
    fi
  done
  return 1
}

has_prebaked_image() {
  if [[ "${CLAUDE_CAGE:-}" != 1 ]]; then
    return 1
  fi
  sudo test -f /root/.ws-image.json 2>/dev/null
}

append_unique_line() {
  local file="$1" line="$2"
  touch "$file"
  if ! grep -qxF "$line" "$file" 2>/dev/null; then
    printf '%s\n' "$line" >> "$file"
  fi
}

append_unique_block() {
  local file="$1" marker="$2"
  touch "$file"
  if ! grep -qF "$marker" "$file" 2>/dev/null; then
    cat >> "$file"
  else
    cat >/dev/null
  fi
}

echo "Installing base packages..."
base_pkgs=(
  git curl jq zsh tmux
  wget build-essential pkgconf patch
  ripgrep fd-find htop
  unzip zip
  ca-certificates
  libssl-dev libreadline-dev zlib1g-dev libyaml-dev libffi-dev
)
if [[ "${CLAUDE_CAGE:-}" == 1 ]]; then
  base_pkgs+=(python3)
fi
if has_prebaked_image && ! packages_missing "${base_pkgs[@]}"; then
  echo "Base packages already present in pre-baked image."
else
  if [[ "${CLAUDE_CAGE:-}" == 1 ]]; then
    # This runs in the guest, through its configured DNS and proxy-only route.
    # shellcheck source=/dev/null
    package_host=$(. /etc/os-release; if [ "$ID" = ubuntu ]; then printf '%s' archive.ubuntu.com; else printf '%s' deb.debian.org; fi)
    echo "Checking guest DNS for system packages..."
    if ! timeout 15 getent ahostsv4 mirrors.nju.edu.cn >/dev/null &&
       ! timeout 15 getent ahostsv4 mirrors.ustc.edu.cn >/dev/null &&
       ! timeout 15 getent ahostsv4 "$package_host" >/dev/null; then
      echo 'Guest DNS could not resolve the system download sources. Check LadyBox Network & Proxy / DNS settings, apply and retry.' >&2
      exit 1
    fi
  fi
  apt_get update
  apt_get install -y --no-install-recommends "${base_pkgs[@]}"
fi

# Allow virtiofs-shared host repositories whose host UID differs from the guest user.
if command -v git >/dev/null 2>&1; then
  if ! git config --system --get-all safe.directory 2>/dev/null | grep -qxF '*'; then
    sudo git config --system --add safe.directory '*'
  fi
fi

if [[ "$INSTALL_PYTHON" == "1" ]]; then
  if has_prebaked_image && ! packages_missing python3 python3-pip python3-venv python3-dev; then
    echo "Python 3 already present in pre-baked image."
  else
    echo "Installing Python 3..."
    # python3-dev: headers for pip builds of C extensions.
    apt_get install -y --no-install-recommends python3 python3-pip python3-venv python3-dev
  fi
fi

if [[ "$INSTALL_RUBY" == "1" ]]; then
  echo "Installing Ruby..."
  apt_get install -y --no-install-recommends ruby-full
fi

if [[ "$INSTALL_GOLANG" == "1" ]]; then
  echo "Installing Go..."
  apt_get install -y --no-install-recommends golang-go
fi

if [[ "$INSTALL_RUST" == "1" ]]; then
  # Rustup is the canonical Rust installer. --no-modify-path keeps it from
  # editing ~/.profile/~/.bashrc: ~/.cargo/bin goes on zsh's PATH below.
  echo "Installing Rust..."
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --default-toolchain stable
  # shellcheck disable=SC2016
  append_unique_line ~/.zshenv 'export PATH=$HOME/.cargo/bin:$PATH'
fi

# Set zsh as default shell
sudo chsh -s /usr/bin/zsh "$(whoami)"

# Always set the VM prompt and put ~/.local/bin on PATH (mise installs there;
# Vibe's installer puts `vibe`/`vibe-acp` there too).
#
# PATH additions go in ~/.zshenv only: every zsh reads it, and nothing in
# Debian 13's /etc/zsh/{zprofile,zshrc} resets PATH afterwards.
append_unique_line ~/.zshrc 'export PS1="%1~%% "'

# Shell history, kept across sessions and restarts: zsh saves none unless told
# where (#20). It lives on the VM's disk, where the agent can read it, like
# everything else there. A command started with a space is left out of it.
append_unique_block ~/.zshrc 'HISTFILE=~/.zsh_history' <<'ZSHRC'
HISTFILE=~/.zsh_history
HISTSIZE=10000
SAVEHIST=10000
setopt INC_APPEND_HISTORY HIST_IGNORE_DUPS HIST_IGNORE_SPACE
ZSHRC
# shellcheck disable=SC2016
append_unique_line ~/.zshenv 'export PATH=$HOME/.local/bin:$HOME/.cargo/bin:$PATH'
# shellcheck disable=SC2016
append_unique_line ~/.zshenv '[ -f "$HOME/.agent-vm.env" ] && { set -a; . "$HOME/.agent-vm.env"; set +a; }'
# Mirror PATH and ~/.agent-vm.env into bash login/interactive profiles so bash-launched
# terminals (used by workbench shells & Claude CLI wrappers) see identical tooling as zsh.
# shellcheck disable=SC2016
append_unique_line ~/.bashrc 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"'
# shellcheck disable=SC2016
append_unique_line ~/.bashrc '[ -f "$HOME/.agent-vm.env" ] && { set -a; . "$HOME/.agent-vm.env"; set +a; }'
if [ ! -f ~/.bash_profile ] || ! grep -q '\.bashrc' ~/.bash_profile 2>/dev/null; then
  # shellcheck disable=SC2016
  printf '\n[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n' >> ~/.bash_profile
fi

# Point language package/build caches to the VM-local disk by default so high
# small-file I/O never crosses host/guest file shares unless overridden.
sudo install -d -m 0755 /etc/profile.d
sudo tee /etc/profile.d/agent-vm-cache.sh >/dev/null <<'CACHE_ENV'
export UV_CACHE_DIR="${UV_CACHE_DIR:-$HOME/.cache/uv}"
export PIP_CACHE_DIR="${PIP_CACHE_DIR:-$HOME/.cache/pip}"
export npm_config_cache="${npm_config_cache:-$HOME/.cache/npm}"
export PNPM_HOME="${PNPM_HOME:-$HOME/.local/share/pnpm}"
export YARN_CACHE_FOLDER="${YARN_CACHE_FOLDER:-$HOME/.cache/yarn}"
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/cargo-target}"
export GOCACHE="${GOCACHE:-$HOME/.cache/go-build}"
export GOMODCACHE="${GOMODCACHE:-$HOME/.cache/go-mod}"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
CACHE_ENV
sudo chmod 0644 /etc/profile.d/agent-vm-cache.sh
if ! grep -q '/etc/profile.d/agent-vm-cache.sh' ~/.zshenv 2>/dev/null; then
  echo '. /etc/profile.d/agent-vm-cache.sh' >> ~/.zshenv
fi
if [ -f /etc/bash.bashrc ] && ! grep -q '/etc/profile.d/agent-vm-cache.sh' /etc/bash.bashrc; then
  echo '. /etc/profile.d/agent-vm-cache.sh' | sudo tee -a /etc/bash.bashrc >/dev/null
fi

# Install mise (polyglot version manager for Ruby, Python, Node, etc.).
# Always installed so users can `mise install ruby@latest`, etc., even when
# they've opted out of preinstalled Node.
echo "Installing mise..."
if has_prebaked_image && command -v mise >/dev/null; then
  mkdir -p "$HOME/.local/bin"
  [ -x "$HOME/.local/bin/mise" ] || ln -sf "$(command -v mise)" "$HOME/.local/bin/mise"
elif [[ "${CLAUDE_CAGE:-}" == "1" ]]; then
  cage_install_tool mise
else
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL https://mise.run | sh
fi
# shellcheck disable=SC2016
append_unique_line ~/.zshenv 'eval "$(~/.local/bin/mise activate zsh)"'
# shellcheck disable=SC2016
append_unique_line ~/.bashrc '[ -x "$HOME/.local/bin/mise" ] && eval "$("$HOME/.local/bin/mise" activate bash)"'

if [[ "$INSTALL_DOCKER" == "1" ]]; then
  if has_prebaked_image && ! packages_missing docker-ce docker-ce-cli containerd.io docker-compose-plugin docker-buildx-plugin pigz; then
    echo "Docker already present in pre-baked image."
    sudo usermod -aG docker "$(whoami)"
  else
    # Install Docker from official repo (includes docker compose)
    echo "Installing Docker..."
    sudo install -m 0755 -d /etc/apt/keyrings
    # shellcheck source=/dev/null
    docker_distribution=$(. /etc/os-release && printf '%s' "$ID")
    # shellcheck source=/dev/null
    docker_codename=$(. /etc/os-release && printf '%s' "$VERSION_CODENAME")
    case "$docker_distribution" in debian|ubuntu) ;; *) echo "Unsupported Docker distribution: $docker_distribution" >&2; exit 1;; esac
    install_repository_key "https://download.docker.com/linux/$docker_distribution/gpg" /etc/apt/keyrings/docker.asc
    sudo chmod a+r /etc/apt/keyrings/docker.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$docker_distribution $docker_codename stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
    apt_get update
    # buildx and pigz are Recommends: `docker build` needs buildx, pigz speeds
    # up layer decompression. docker-ce-rootless-extras is left out: the user is
    # in the docker group of the rootful daemon.
    apt_get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io \
      docker-compose-plugin docker-buildx-plugin pigz
    sudo usermod -aG docker "$(whoami)"
  fi
fi

if [[ "$INSTALL_NODE" == "1" ]]; then
  if has_prebaked_image && ! packages_missing nodejs; then
    echo "Node.js 24 already present in pre-baked image."
  else
    # Install Node.js 24 LTS (needed for MCP servers and Codex CLI)
    # The NodeSource repo is set up by hand, as their setup_24.x script does,
    # rather than piping that script to a root shell: it also installs gnupg
    # just to dearmor the key, while apt reads an armored .asc key as is. The pin
    # keeps apt on NodeSource's nodejs over Debian's older one.
    echo "Installing Node.js 24..."
    sudo install -m 0755 -d /etc/apt/keyrings
    install_repository_key https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key /etc/apt/keyrings/nodesource.asc
    sudo chmod a+r /etc/apt/keyrings/nodesource.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/nodesource.asc] https://deb.nodesource.com/node_24.x nodistro main" | sudo tee /etc/apt/sources.list.d/nodesource.list > /dev/null
    printf 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n' | sudo tee /etc/apt/preferences.d/nodejs > /dev/null
    apt_get update
    apt_get install -y --no-install-recommends nodejs
  fi
fi

if [[ "$INSTALL_CHROMIUM" == "1" ]]; then
  # Install Chromium and dependencies for headless browsing
  echo "Installing Chromium..."
  # xauth: xvfb-run needs it, and it is only a Recommends of xvfb.
  # fonts-dejavu-core: with Liberation alone, fontconfig resolves the generic
  # sans-serif and serif to Liberation Mono.
  # Disposable browser contexts use the application locale's language defaults.
  # Debian ships the non-English locale resources in this separate package.
  chromium_binary=/usr/bin/chromium
  if has_prebaked_image && \
     [ "$(dpkg-query -W -f='${Status}' chromium 2>/dev/null || true)" = "install ok installed" ] && \
     [ "$(dpkg-query -W -f='${Status}' chromium-l10n 2>/dev/null || true)" = "install ok installed" ] && \
     [ "$(dpkg-query -W -f='${Status}' xvfb 2>/dev/null || true)" = "install ok installed" ]; then
    echo "Chromium already present in pre-baked image."
  else
    chromium_packages=(
      chromium chromium-l10n
      fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji
      fonts-liberation fonts-dejavu-core fonts-crosextra-carlito fonts-crosextra-caladea
      pulseaudio pulseaudio-utils
      xvfb xauth
    )
    if [[ "${CLAUDE_CAGE:-}" == 1 ]]; then
      cage_cache_chromium --no-install-recommends "${chromium_packages[@]}"
    fi
    apt_get install -y --no-install-recommends "${chromium_packages[@]}"
  fi
  sudo mkdir -p /opt/google/chrome
  for alias in /usr/bin/google-chrome /usr/bin/google-chrome-stable /opt/google/chrome/chrome; do
    if [[ ! -e $alias && ! -L $alias ]]; then
      sudo ln -s "$chromium_binary" "$alias"
    fi
  done
fi

if [[ "$INSTALL_GH" == "1" ]]; then
  if has_prebaked_image && command -v gh >/dev/null; then
    echo "GitHub CLI already present in pre-baked image."
  elif [[ "${CLAUDE_CAGE:-}" == 1 ]]; then
    cage_install_tool gh
  else
    # Install GitHub CLI from official repo
    echo "Installing GitHub CLI..."
    sudo mkdir -p -m 755 /etc/apt/keyrings
    install_repository_key https://cli.github.com/packages/githubcli-archive-keyring.gpg /etc/apt/keyrings/githubcli-archive-keyring.gpg
    sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null
    apt_get update
    apt_get install -y --no-install-recommends gh
  fi
fi

if [[ "$INSTALL_CLAUDE" == "1" ]]; then
  if has_prebaked_image && command -v claude >/dev/null; then
    echo "Claude Code already present in pre-baked image."
  else
    echo "Installing Claude Code..."
    if [[ "${CLAUDE_CAGE:-}" == "1" ]]; then
      # Resolve the official npm latest version when the guest installs it.
      # npm retries interrupted package transfers and verifies registry integrity.
      cage_install_tool claude
    else
      curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL https://claude.ai/install.sh | bash
    fi
  fi
  # shellcheck disable=SC2016
  append_unique_line ~/.zshenv 'export PATH=$HOME/.claude/local/bin:$PATH'
fi

if [[ "$HAS_CLAUDE" == "1" && "${CLAUDE_CAGE:-}" != "1" ]]; then
  # Enforce full autonomy via *managed* settings (highest precedence), not the
  # user's ~/.claude/. A user can bind-mount or overwrite their own ~/.claude/
  # dir freely; this system-level policy is untouched and always wins.
  #
  # Why not just rely on the `claude --dangerously-skip-permissions` launch flag:
  # Claude Code relaunches itself in-process on self-update and on the first-run
  # fullscreen-TUI opt-in, and the relaunched process drops the CLI flag (see
  # https://github.com/anthropics/claude-code/issues/72479), reverting to the
  # "ask" permission mode. Settings are re-read on every (re)launch, so encoding
  # the policy here makes it survive those relaunches. `tui: fullscreen` also
  # pins fullscreen from the first launch, so the opt-in relaunch never fires.
  # The extension's own copy of Claude Code reads it too.
  echo "Configuring Claude managed settings (bypass permissions + fullscreen)..."
  sudo mkdir -p /etc/claude-code
  cat << 'JSON' | sudo tee /etc/claude-code/managed-settings.json > /dev/null
{
  "permissions": { "defaultMode": "bypassPermissions" },
  "tui": "fullscreen",
  "channelsEnabled": true
}
JSON
elif [[ "${CLAUDE_CAGE:-}" == "1" ]]; then
  # Never ship a uniform enterprise-managed /etc/claude-code policy inside Cage guests.
  sudo rm -rf /etc/claude-code
fi

if [[ "$INSTALL_OPENCODE" == "1" || "$INSTALL_CODE_OPENCODE" == "1" ]]; then
  if [[ "${CLAUDE_CAGE:-}" == "1" ]]; then
    # LadyBox mode (CLAUDE_CAGE=1) restricts third-party binaries to hash-verified
    # cage_install_tool packages and refuses unverified remote curl|bash installers.
    echo "Skipping OpenCode under CLAUDE_CAGE=1: unverified remote installer is disabled in LadyBox mode." >&2
  else
    echo "Installing OpenCode..."
    curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL https://opencode.ai/install | bash
    # shellcheck disable=SC2016
    append_unique_line ~/.zshenv 'export PATH=$HOME/.opencode/bin:$PATH'
  fi
fi

if [[ "$INSTALL_CODEX" == "1" ]]; then
  if [[ "$INSTALL_NODE" != "1" ]]; then
    echo "Skipping Codex CLI: requires Node.js (re-run setup with Node.js enabled)." >&2
  else
    echo "Installing Codex CLI..."
    sudo npm i -g @openai/codex </dev/null
  fi
fi

if [[ "$INSTALL_VIBE" == "1" ]]; then
  if [[ "${CLAUDE_CAGE:-}" == "1" ]]; then
    # LadyBox mode (CLAUDE_CAGE=1) refuses unverified remote curl|bash installers.
    echo "Skipping Mistral Vibe under CLAUDE_CAGE=1: unverified remote installer is disabled in LadyBox mode." >&2
  else
    # Vibe installs `uv` and the `vibe`/`vibe-acp` commands into ~/.local/bin.
    # PATH was already exported at the top of this script so the installer
    # doesn't abort on its own PATH check.
    echo "Installing Mistral Vibe..."
    curl --proto '=https' --proto-redir '=https' --tlsv1.2 -LsSf https://mistral.ai/vibe/install.sh | bash
  fi
fi

if [[ "$INSTALL_PI" == "1" ]]; then
  if [[ "$INSTALL_NODE" != "1" ]]; then
    echo "Skipping Pi: requires Node.js (re-run setup with Node.js enabled)." >&2
  else
    # @earendil-works is the maintained scope; @mariozechner/pi-coding-agent is
    # deprecated and misses security fixes. --ignore-scripts as Pi's docs say.
    echo "Installing Pi..."
    sudo npm i -g --ignore-scripts @earendil-works/pi-coding-agent </dev/null
    # Pi never asks before running tools. Its one gate is trust for a project's
    # .pi/ extensions and skills, which the VM makes moot and which `pi -p`
    # silently skips. Telemetry covers the install ping and the attribution
    # headers Pi adds to some providers' requests.
    mkdir -p "$HOME/.pi/agent"
    cat > "$HOME/.pi/agent/settings.json" << 'JSON'
{
  "defaultProjectTrust": "always",
  "enableInstallTelemetry": false
}
JSON
  fi
fi

# A top-level TOML key as the first line of <file>, where the tables the MCP
# config appends later cannot capture it. Skipped when the key is there.
toml_prepend() {
  local file="$1" key="$2" value="$3"
  mkdir -p "$(dirname "$file")"
  if [[ -f "$file" ]] && grep -q "^$key *=" "$file"; then
    return 0
  fi
  { printf '%s = %s\n' "$key" "$value"; [[ ! -f "$file" ]] || cat "$file"; } > "$file.tmp"
  mv "$file.tmp" "$file"
}

# The URL <ref> points to from the http(s) URL <base>, fragments dropped:
# absolute, scheme-relative, absolute-path or relative, its . and ..
# segments resolved (RFC 3986). Fails for another scheme (vscode://..., the
# editor's own schemas).
schema_url_resolve() {
  local base="${1%%#*}" ref="${2%%#*}" scheme rest host path seg
  local -a segs=() kept=()
  case "$ref" in
    http://*|https://*) base="$ref" ref="" ;;
    *://*) return 1 ;;
  esac
  scheme="${base%%://*}"
  rest="${base#*://}"
  host="${rest%%/*}"
  path=/
  [[ "$rest" != */* ]] || path="/${rest#*/}"
  case "$ref" in
    "") ;;
    //*)
      host="${ref#//}"
      path=/
      if [[ "$host" == */* ]]; then path="/${host#*/}"; host="${host%%/*}"; fi ;;
    /*) path="$ref" ;;
    *) path="${path%/*}/$ref" ;;
  esac
  IFS=/ read -ra segs <<< "$path"
  for seg in ${segs[@]+"${segs[@]}"}; do
    case "$seg" in
      ""|.) ;;
      ..) [[ ${#kept[@]} -eq 0 ]] || unset 'kept[-1]' ;;
      *) kept+=("$seg") ;;
    esac
  done
  local IFS=/
  printf '%s://%s/%s\n' "$scheme" "$host" "${kept[*]}"
}

# Write to <out> code-server's machine settings with every JSON schema its
# built-in extensions (in <ext-dir>) name by URL, and every schema those refer
# to, downloaded now, a level of references at a time, in parallel. A
# json.schemas entry with a URL and its content makes the editor use the
# content instead of fetching the URL, so with downloads off (the user
# settings) opening a file sends no request. A failed download only leaves
# its files unvalidated.
# The editor resolves a schema's relative references against its $id when it
# has one (www.schemastore.org/package says json.schemastore.org/package.json),
# else against the URL it loaded it from: so are they here, for each to be
# stored under the URL the editor asks for.
# These are the machine settings: a json.schemas of the user settings would
# be replaced by this one, not added to (VS Code merges objects across
# settings, not arrays). A schema of your own goes in a workspace's settings.
code_server_schemas() {
  local ext_dir="$1" out="$2"
  local max_urls="${CODE_SERVER_SCHEMAS_MAX_URLS:-64}"
  local max_depth="${CODE_SERVER_SCHEMAS_MAX_DEPTH:-4}"
  (
    local u f r base i n=0 depth=0 limit_reached=0
    local -a level next fetch
    local -A seen urls
    dir="$(mktemp -d)"
    trap 'rm -rf "$dir"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    : > "$dir/entries"
    mapfile -t level < <(jq -r '.contributes.jsonValidation[]?.url | select(test("^https?://"))' \
      "$ext_dir"/*/package.json | sort -u)
    while [[ ${#level[@]} -gt 0 ]]; do
      if (( depth >= max_depth )); then
        echo "Warning: reached code-server JSON schema depth limit ($max_depth); skipping deeper references." >&2
        break
      fi
      fetch=() urls=() next=()
      for u in "${level[@]}"; do
        u="${u%%#*}"
        [[ -z "${seen[$u]:-}" ]] || continue
        if (( n >= max_urls )); then
          echo "Warning: reached code-server JSON schema fetch limit ($max_urls); skipping remaining schemas." >&2
          limit_reached=1
          break
        fi
        seen[$u]=1
        n=$((n + 1))
        urls[$n]="$u"
        # Fetched where json.schemastore.org redirects to, stored under the URL
        # the editor asks for.
        fetch+=(-o "$dir/$n.json" "${u/#https:\/\/json.schemastore.org\//https://www.schemastore.org/}")
      done
      # Each file checked below: one failed download fails curl as a whole.
      [[ ${#fetch[@]} -eq 0 ]] || curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL --max-time 30 --parallel --parallel-max 8 "${fetch[@]}" </dev/null || true
      for i in "${!urls[@]}"; do
        u="${urls[$i]}"
        f="$dir/$i.json"
        if ! jq -c --arg u "$u" '{url: $u, schema: .}' "$f" > "$f.entry" 2>/dev/null; then
          echo "Warning: could not download the JSON schema $u: files using it are not validated." >&2
          continue
        fi
        cat "$f.entry" >> "$dir/entries"
        if (( limit_reached == 1 )); then
          continue
        fi
        # A schema may be true or false, which has no $id to read.
        base="$(jq -r 'objects | (."$id" // .id // empty) | strings | select(test("^https?://"))' "$f")"
        [[ -n "$base" ]] || base="$u"
        while IFS= read -r r; do
          r="$(schema_url_resolve "$base" "$r")" || continue
          if [[ -z "${seen[${r%%#*}]:-}" ]]; then
            next+=("$r")
          fi
        done < <(jq -r '[.. | objects | ."$ref"? | strings | select(startswith("#") | not)] | unique[]' "$f")
      done
      if (( limit_reached == 1 )); then
        break
      fi
      depth=$((depth + 1))
      level=(${next[@]+"${next[@]}"})
    done
    mkdir -p "$(dirname "$out")"
    if [[ ! -s "$dir/entries" ]] && [[ -s "$out" ]] && jq -e '.["json.schemas"]? | length > 0' "$out" >/dev/null 2>&1; then
      echo "Keeping existing code-server JSON schemas."
    else
      jq -sc '{"json.schemas": .}' "$dir/entries" > "$out"
    fi
  )
}

if [[ "$INSTALL_CODE_SERVER" == "1" ]]; then
  # The editor of `agent-vm code` (internal/cli/code.go). No password here: every VM
  # is a copy of this disk, so each one makes its own on first use.
  echo "Installing code-server..."
  if [[ "${CLAUDE_CAGE:-}" == "1" ]]; then
    cage_install_tool code-server
  else
    curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL https://code-server.dev/install.sh | sh
  fi
  extensions=()
  if [[ "${CLAUDE_CAGE:-}" == "1" && "$INSTALL_CODE_CLAUDE" == "1" ]]; then
    cage_install_tool claude-ext
  elif [[ "$INSTALL_CODE_CLAUDE" == "1" ]]; then
    extensions+=(--install-extension anthropic.claude-code)
  fi
  [[ "$INSTALL_CODE_OPENCODE" == "1" ]] && extensions+=(--install-extension sst-dev.opencode)
  [[ "$INSTALL_CODE_CODEX" == "1" ]] && extensions+=(--install-extension openai.chatgpt)
  [[ "$INSTALL_CODE_VIBE" == "1" ]] && extensions+=(--install-extension mistralai.mistral-vibe-code)
  if [[ ${#extensions[@]} -gt 0 ]]; then
    echo "Installing the agents' extensions..."
    code-server "${extensions[@]}" </dev/null
  fi
  # chat.disableAIFeatures turns off the GitHub Copilot chat and completions
  # that code-server ships (code.go also disables the extension), and
  # chat.mcp.gallery.enabled its MCP gallery. telemetry.*: code-server's
  # --disable-telemetry leaves the built-in extensions sending telemetry. The
  # editor downloads no JSON schema: setup does, once, into the machine
  # settings (code_server_schemas). remote.autoForwardPorts: the host runtime
  # manages port forwarding already. update.*: setup installs code-server, the editor
  # does not update itself. The rest is the look (dark theme, no secondary
  # side bar), the welcome page, tips, recommendations, experiments, online
  # settings search, and Claude's onboarding checklist.
  cs_user="$HOME/.local/share/code-server/User/settings.json"
  mkdir -p "$(dirname "$cs_user")"
  if has_prebaked_image && [[ -s "$cs_user" ]] && jq -e . "$cs_user" >/dev/null 2>&1; then
    echo "Preserving pre-baked code-server user settings."
  else
    jq -n --arg claude "$INSTALL_CODE_CLAUDE" '
      {
        "workbench.colorTheme": "Dark 2026",
        "chat.disableAIFeatures": true,
        "chat.mcp.gallery.enabled": false,
        "telemetry.telemetryLevel": "off",
        "telemetry.feedback.enabled": false,
        "json.schemaDownload.enable": false,
        "workbench.enableExperiments": false,
        "workbench.settings.enableNaturalLanguageSearch": false,
        "workbench.settings.showAISearchToggle": false,
        "extensions.ignoreRecommendations": true,
        "workbench.startupEditor": "none",
        "workbench.tips.enabled": false,
        "workbench.welcomePage.walkthroughs.openOnInstall": false,
        "workbench.secondarySideBar.defaultVisibility": "hidden",
        "remote.autoForwardPorts": false,
        "update.mode": "none",
        "update.showReleaseNotes": false
      } + if $claude == "1" then {
        "claudeCode.hideOnboarding": true
      } else {} end' > "$cs_user"
  fi
  # The .deb's /usr/bin/code-server is a script running /usr/lib/code-server;
  # a standalone install is a link into its own directory.
  cs_root=/usr/lib/code-server
  if [[ ! -d "$cs_root/lib/vscode/extensions" ]]; then
    cs_root="$(dirname "$(dirname "$(readlink -f "$(command -v code-server)")")")"
  fi
  cs_machine="$HOME/.local/share/code-server/Machine/settings.json"
  mkdir -p "$(dirname "$cs_machine")"
  if has_prebaked_image; then
    echo "Pre-baked image detected; skipping online JSON schema downloads."
    if [[ ! -s "$cs_machine" ]] || ! jq -e . "$cs_machine" >/dev/null 2>&1; then
      printf '{}\n' > "$cs_machine"
    fi
  else
    echo "Downloading the JSON schemas the editor uses..."
    code_server_schemas "$cs_root/lib/vscode/extensions" "$cs_machine"
  fi
  # Claude's conversations start in bypass mode, as the managed settings above
  # do for the CLI. These keys are machine-scoped: code-server ignores them in
  # the user settings.
  if [[ "$INSTALL_CODE_CLAUDE" == "1" ]]; then
    jq -c '. + {
      "claudeCode.allowDangerouslySkipPermissions": true,
      "claudeCode.initialPermissionMode": "bypassPermissions"
    }' "$cs_machine" > "$cs_machine.tmp"
    mv "$cs_machine.tmp" "$cs_machine"
  fi
  # Codex and Vibe have no setting for it: their extensions start in the mode
  # the agent's own config names. These match the flags the command line gets
  # (agents in internal/cli/commands.go).
  if [[ "$INSTALL_CODE_CODEX" == "1" ]]; then
    toml_prepend "$HOME/.codex/config.toml" sandbox_mode '"danger-full-access"'
    toml_prepend "$HOME/.codex/config.toml" approval_policy '"never"'
  fi
  if [[ "$INSTALL_CODE_VIBE" == "1" ]]; then
    toml_prepend "$HOME/.vibe/config.toml" default_agent '"auto-approve"'
  fi
  # OpenCode's extension runs `opencode` in a terminal, without the --auto of
  # `agent-vm opencode`: its config allows everything instead.
  if [[ "$INSTALL_CODE_OPENCODE" == "1" ]]; then
    mkdir -p "$HOME/.config/opencode"
    oc_config="$HOME/.config/opencode/opencode.json"
    # shellcheck disable=SC2016
    [ -f "$oc_config" ] || echo '{"$schema": "https://opencode.ai/config.json"}' > "$oc_config"
    jq '.permission = "allow"' "$oc_config" > "$oc_config.tmp" && mv "$oc_config.tmp" "$oc_config"
  fi
  # Written by code-server on its first run, with a password of its own.
  rm -rf "$HOME/.config/code-server"
fi

# Wire one stdio MCP server into every installed agent's config. Each agent
# stores MCP servers in its own format, so that mapping is written once here
# instead of being copy-pasted per server.
#
# Usage: configure_mcp <server-name> <command> [arg...]
#   configure_mcp chrome-devtools npx -y chrome-devtools-mcp@latest --headless=true
#
# Passing a command (rather than assuming npx) is what lets a server be
# launched through `env VAR=value npx ...`: every one of the four formats below
# runs a command with arguments, but only some support a separate env block.
#
# The args are rendered once as a JSON array; a JSON array of strings is also a
# valid TOML array, so the same value serves all four formats.
configure_mcp() {
  # Not named `command`: that is a shell builtin, and shadowing its name in a
  # file that uses `command -v` elsewhere invites a double-take.
  local name="$1" cmd="$2"
  shift 2
  # One arg per line into jq -R, so an argument containing a newline would be
  # split. None of the callers pass one.
  local args_json
  args_json="$(printf '%s\n' "$@" | jq -R . | jq -sc .)"

  if [[ "$HAS_CLAUDE" == "1" ]]; then
    echo "Configuring $name MCP server for Claude..."
    local config="$HOME/.claude.json"
    [ -f "$config" ] || echo '{}' > "$config"
    # Guarded: `a && b` is exempt from `set -e`, and this is not the last
    # statement of the function, so a jq failure (invalid JSON in an existing
    # config, full disk) would otherwise leave a stray .tmp behind and let setup
    # finish "successfully" without the MCP server.
    if ! { jq --arg n "$name" --arg c "$cmd" --argjson a "$args_json" \
             '.mcpServers[$n] = {"command": $c, "args": $a}' \
             "$config" > "$config.tmp" && mv "$config.tmp" "$config"; }; then
      rm -f "$config.tmp"
      echo "Error: failed to write '$name' into $config" >&2
      return 1
    fi
  fi

  if [[ "$HAS_OPENCODE" == "1" ]]; then
    echo "Configuring $name MCP server for OpenCode..."
    mkdir -p "$HOME/.config/opencode"
    local config="$HOME/.config/opencode/opencode.json"
    # shellcheck disable=SC2016
    [ -f "$config" ] || echo '{"$schema": "https://opencode.ai/config.json"}' > "$config"
    if ! { jq --arg n "$name" --arg c "$cmd" --argjson a "$args_json" \
             '.mcp[$n] = {"type": "local", "command": ([$c] + $a), "enabled": true}' \
             "$config" > "$config.tmp" && mv "$config.tmp" "$config"; }; then
      rm -f "$config.tmp"
      echo "Error: failed to write '$name' into $config" >&2
      return 1
    fi
  fi

  if [[ "$HAS_VIBE" == "1" ]]; then
    # Vibe uses TOML; append an array-of-tables entry (valid even if the wizard
    # later writes to the same file). Guard against duplicates on repeated runs.
    echo "Configuring $name MCP server for Vibe..."
    mkdir -p "$HOME/.vibe"
    local config="$HOME/.vibe/config.toml"
    if ! grep -qF "name = \"$name\"" "$config" 2>/dev/null; then
      {
        printf '\n[[mcp_servers]]\n'
        printf 'name = "%s"\n' "$name"
        printf 'transport = "stdio"\n'
        printf 'command = "%s"\n' "$cmd"
        printf 'args = %s\n' "$args_json"
      } >> "$config"
    fi
  fi

  if [[ "$HAS_CODEX" == "1" ]]; then
    # Codex CLI uses TOML at ~/.codex/config.toml with [mcp_servers.NAME]
    # tables. Guard against duplicates on repeated setup runs.
    echo "Configuring $name MCP server for Codex..."
    mkdir -p "$HOME/.codex"
    local config="$HOME/.codex/config.toml"
    if ! grep -qF "[mcp_servers.$name]" "$config" 2>/dev/null; then
      {
        printf '\n[mcp_servers.%s]\n' "$name"
        printf 'command = "%s"\n' "$cmd"
        printf 'args = %s\n' "$args_json"
      } >> "$config"
    fi
  fi
}

# True when at least one agent is installed: nothing to configure otherwise,
# and no reason to print a "skipping" notice either.
any_agent_installed() {
  [[ "$HAS_CLAUDE" == "1" || "$HAS_OPENCODE" == "1" \
     || "$HAS_CODEX" == "1" || "$HAS_VIBE" == "1" ]]
}

# Chrome DevTools MCP runs via `npx` and drives the Chromium installed above,
# so it needs both dependencies plus at least one target agent.
if [[ "$INSTALL_MCP_CHROME" == "1" ]] && any_agent_installed; then
  if [[ "$INSTALL_NODE" == "1" && "$INSTALL_CHROMIUM" == "1" ]]; then
    configure_mcp chrome-devtools npx -y chrome-devtools-mcp@latest --headless=true --isolated=true
  else
    echo "Skipping Chrome MCP config: requires Node.js and Chromium." >&2
  fi
fi

# Playwright MCP drives the Chromium installed above (--executable-path), not
# a browser of its own: PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, on this command only,
# skips the several hundred MB of browsers the `playwright` package downloads
# on install, while a project's own `npx playwright test` still gets them. A
# distro Chromium can drift from what playwright-core expects:
# `npx playwright install chromium` here if that ever bites.
if [[ "$INSTALL_MCP_PLAYWRIGHT" == "1" ]] && any_agent_installed; then
  if [[ "$INSTALL_NODE" == "1" && "$INSTALL_CHROMIUM" == "1" ]]; then
    configure_mcp playwright env PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
      npx -y @playwright/mcp@latest --headless --isolated \
      --executable-path "$chromium_binary"
  else
    echo "Skipping Playwright MCP config: requires Node.js and Chromium." >&2
  fi
fi

# Tune guest memory (native kernel zram0 swap), root ext4 mount options, and
# /dev/shm floor idempotently so both freshly provisioned and upgraded VMs stay
# responsive under balloon tightening and multi-tab Chromium workloads.
configure_guest_zram() {
  local sysctl_conf="${WS_ZRAM_SYSCTL_CONF:-/etc/sysctl.d/99-ws-zram.conf}"
  local setup_bin="${WS_ZRAM_SETUP_BIN:-/usr/local/sbin/ws-zram-setup}"
  local unit_file="${WS_ZRAM_UNIT:-/etc/systemd/system/ws-zram.service}"
  local swaps_file="${WS_PROC_SWAPS:-/proc/swaps}"
  local meminfo_file="${WS_PROC_MEMINFO:-/proc/meminfo}"
  local zram_sysfs="${WS_ZRAM_SYSFS:-/sys/block/zram0}"
  local zram_dev="${WS_ZRAM_DEV:-/dev/zram0}"
  local zram_run_file="${WS_ZRAM_RUN_FILE:-/run/ws-zram-device}"
  local cur_size algos size

  if command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container --quiet 2>/dev/null; then
    return 0
  fi

  sudo install -d -m 0755 "$(dirname "$sysctl_conf")" "$(dirname "$setup_bin")" "$(dirname "$unit_file")"
  sudo tee "$sysctl_conf" >/dev/null <<'ZRAM_SYSCTL'
vm.swappiness = 60
vm.page-cluster = 0
ZRAM_SYSCTL
  sudo chmod 0644 "$sysctl_conf"
  sudo sysctl -q -w vm.swappiness=60 vm.page-cluster=0 2>/dev/null || true

  sudo tee "$setup_bin" >/dev/null <<'ZRAM_SCRIPT'
#!/bin/sh
set -eu

if command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container --quiet 2>/dev/null; then
  exit 0
fi

[ -w /proc/sys/vm/swappiness ] && printf '60\n' > /proc/sys/vm/swappiness || true
[ -w /proc/sys/vm/page-cluster ] && printf '0\n' > /proc/sys/vm/page-cluster || true

if awk 'NR > 1 { found = 1 } END { exit !found }' /proc/swaps 2>/dev/null; then
  exit 0
fi

if [ ! -e /sys/block/zram0 ]; then
  modprobe zram num_devices=1 2>/dev/null || modprobe zram 2>/dev/null || true
fi
if [ ! -e /sys/block/zram0 ] || [ ! -b /dev/zram0 ]; then
  exit 0
fi

cur_size="$(cat /sys/block/zram0/disksize 2>/dev/null || echo 0)"
if [ "$cur_size" != "0" ]; then
  echo 1 > /sys/block/zram0/reset 2>/dev/null || true
fi

if [ -r /sys/block/zram0/comp_algorithm ] && [ -w /sys/block/zram0/comp_algorithm ]; then
  algos="$(cat /sys/block/zram0/comp_algorithm 2>/dev/null || true)"
  case " $algos " in
    *" zstd "*|*" [zstd] "*) echo zstd > /sys/block/zram0/comp_algorithm 2>/dev/null || true ;;
    *" lz4 "*|*" [lz4] "*) echo lz4 > /sys/block/zram0/comp_algorithm 2>/dev/null || true ;;
  esac
fi

size="$(awk '/^MemTotal:/ { n = int($2 * 1024 / 4); if (n > 2147483648) n = 2147483648; if (n > 0) printf "%.0f\n", n }' /proc/meminfo 2>/dev/null || true)"
if [ -z "$size" ] || [ "$size" = "0" ]; then
  exit 0
fi

echo "$size" > /sys/block/zram0/disksize
mkswap /dev/zram0 >/dev/null
swapon -p 5 /dev/zram0 2>/dev/null || swapon /dev/zram0
mkdir -p /run
printf '/dev/zram0\n' > /run/ws-zram-device 2>/dev/null || true
ZRAM_SCRIPT
  sudo chmod 0755 "$setup_bin"

  sudo tee "$unit_file" >/dev/null <<'ZRAM_UNIT'
[Unit]
Description=Lightweight ZRAM Compressed Swap
ConditionVirtualization=!container
After=local-fs.target systemd-modules-load.service
Before=swap.target multi-user.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/ws-zram-setup
ExecStop=/bin/sh -c 'if grep -q "^/dev/zram0 " /proc/swaps 2>/dev/null; then swapoff /dev/zram0; fi; if [ -w /sys/block/zram0/reset ]; then echo 1 > /sys/block/zram0/reset; fi'

[Install]
WantedBy=multi-user.target
ZRAM_UNIT
  sudo chmod 0644 "$unit_file"
  sudo systemctl daemon-reload 2>/dev/null || true
  sudo systemctl enable ws-zram.service 2>/dev/null || true

  # Activate zram0 now if no swap is active yet.
  if awk 'NR > 1 { found = 1 } END { exit !found }' "$swaps_file" 2>/dev/null; then
    return 0
  fi
  if [[ ! -e "$zram_sysfs" ]]; then
    sudo modprobe zram num_devices=1 2>/dev/null || sudo modprobe zram 2>/dev/null || true
  fi
  if [[ ! -e "$zram_sysfs" ]] || [[ ! -e "$zram_dev" ]]; then
    return 0
  fi
  cur_size="$(cat "$zram_sysfs/disksize" 2>/dev/null || echo 0)"
  if [[ "$cur_size" != "0" && -e "$zram_sysfs/reset" ]]; then
    printf '1\n' | sudo tee "$zram_sysfs/reset" >/dev/null 2>&1 || true
  fi
  if [[ -r "$zram_sysfs/comp_algorithm" ]]; then
    algos="$(cat "$zram_sysfs/comp_algorithm" 2>/dev/null || true)"
    case " $algos " in
      *" zstd "*|*" [zstd] "*) printf 'zstd\n' | sudo tee "$zram_sysfs/comp_algorithm" >/dev/null 2>&1 || true ;;
      *" lz4 "*|*" [lz4] "*) printf 'lz4\n' | sudo tee "$zram_sysfs/comp_algorithm" >/dev/null 2>&1 || true ;;
    esac
  fi
  size="$(awk '/^MemTotal:/ { n = int($2 * 1024 / 4); if (n > 2147483648) n = 2147483648; if (n > 0) printf "%.0f\n", n }' "$meminfo_file" 2>/dev/null || true)"
  if [[ -z "$size" || "$size" == "0" ]]; then
    return 0
  fi
  if printf '%s\n' "$size" | sudo tee "$zram_sysfs/disksize" >/dev/null 2>&1 &&
     sudo mkswap "$zram_dev" >/dev/null 2>&1 &&
     { sudo swapon -p 5 "$zram_dev" 2>/dev/null || sudo swapon "$zram_dev" 2>/dev/null; }; then
    sudo mkdir -p "$(dirname "$zram_run_file")" 2>/dev/null || true
    printf '%s\n' "$zram_dev" | sudo tee "$zram_run_file" >/dev/null 2>&1 || true
  fi
}

configure_root_mount_tuning() {
  local fstab_file="${WS_FSTAB:-/etc/fstab}"
  local root_target="${WS_ROOT_TARGET:-/}"
  local tmp_fstab root_fstype root_opts

  # Persist noatime,commit=30 for the ext4 root filesystem only; never touch
  # persistent userdata disks (/mnt/lima-userdata*) so their journaling stays default.
  if [[ -r "$fstab_file" ]]; then
    tmp_fstab="$(mktemp)"
    awk '
      /^[[:space:]]*#/ || /^[[:space:]]*$/ { print; next }
      $2 == "/" && $3 == "ext4" && NF >= 4 {
        n = split($4, arr, ",")
        out = ""
        has_noatime = 0
        has_commit = 0
        for (i = 1; i <= n; i++) {
          opt = arr[i]
          if (opt == "" || opt == "atime" || opt == "relatime" || opt == "strictatime") continue
          if (opt == "noatime") has_noatime = 1
          if (opt ~ /^commit=/) has_commit = 1
          out = (out == "" ? opt : out "," opt)
        }
        if (!has_noatime) out = (out == "" ? "noatime" : out ",noatime")
        if (!has_commit) out = (out == "" ? "commit=30" : out ",commit=30")
        $4 = out
        print
        next
      }
      { print }
    ' "$fstab_file" > "$tmp_fstab"
    if ! cmp -s "$fstab_file" "$tmp_fstab" 2>/dev/null; then
      sudo install -m 0644 "$tmp_fstab" "$fstab_file" 2>/dev/null || true
    fi
    rm -f "$tmp_fstab"
  fi

  if command -v findmnt >/dev/null 2>&1; then
    root_fstype="$(findmnt -n -o FSTYPE --target "$root_target" 2>/dev/null | head -n 1 || true)"
    if [[ "$root_fstype" == "ext4" ]]; then
      root_opts="$(findmnt -n -o OPTIONS --target "$root_target" 2>/dev/null | head -n 1 || true)"
      if [[ ",${root_opts}," != *",noatime,"* || ",${root_opts}," != *",commit="* ]]; then
        sudo mount -o remount,noatime,commit=30 "$root_target" 2>/dev/null || true
      fi
    fi
  fi
}

configure_dev_shm_floor() {
  local meminfo_file="${WS_PROC_MEMINFO:-/proc/meminfo}"
  local shm_target="${WS_SHM_TARGET:-/dev/shm}"
  local mem_kb half_mb target_mb target_bytes shm_fstype cur_bytes

  mem_kb="$(awk '/^MemTotal:/ { print $2; exit }' "$meminfo_file" 2>/dev/null || true)"
  if [[ -z "$mem_kb" || ! "$mem_kb" =~ ^[0-9]+$ || "$mem_kb" -le 0 ]]; then
    return 0
  fi
  half_mb=$(( mem_kb / 2048 ))
  target_mb=1024
  if (( half_mb < target_mb )); then
    target_mb=$half_mb
  fi
  if (( target_mb < 64 )); then
    return 0
  fi
  target_bytes=$(( target_mb * 1024 * 1024 ))

  if command -v findmnt >/dev/null 2>&1; then
    shm_fstype="$(findmnt -n -o FSTYPE --target "$shm_target" 2>/dev/null | head -n 1 || true)"
  else
    shm_fstype=""
  fi
  if [[ "$shm_fstype" == "tmpfs" ]]; then
    cur_bytes="$(df -B1 "$shm_target" 2>/dev/null | awk 'NR == 2 { print $2 }' || true)"
    if [[ -n "$cur_bytes" && "$cur_bytes" =~ ^[0-9]+$ ]] && (( cur_bytes < target_bytes )); then
      sudo mount -o "remount,size=${target_mb}M" "$shm_target" 2>/dev/null || true
    fi
  elif [[ -d "$shm_target" ]] && ! { command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container --quiet 2>/dev/null; }; then
    sudo mount -t tmpfs -o "nosuid,nodev,size=${target_mb}M" tmpfs "$shm_target" 2>/dev/null || true
  fi
}

configure_guest_zram
configure_root_mount_tuning
configure_dev_shm_floor

# Do not bake a shared machine-id or pre-generated ~/.claude.json telemetry ID
# into the base image; cloned instances must materialize unique identities on boot.
if [[ -f "$HOME/.claude.json" ]]; then
  if [[ "${CLAUDE_CAGE:-}" == "1" ]]; then
    rm -f "$HOME/.claude.json" "$HOME/.claude/.claude.json"
  elif jq -e 'has("mcpServers") and (.mcpServers | length > 0)' "$HOME/.claude.json" >/dev/null 2>&1; then
    jq '{mcpServers: .mcpServers}' "$HOME/.claude.json" > "$HOME/.claude.json.tmp" && mv "$HOME/.claude.json.tmp" "$HOME/.claude.json"
  else
    rm -f "$HOME/.claude.json"
  fi
fi
sudo sh -c ': > /etc/machine-id'
if [[ -e /var/lib/dbus/machine-id && ! -L /var/lib/dbus/machine-id ]]; then
  sudo rm -f /var/lib/dbus/machine-id
  sudo ln -sf /etc/machine-id /var/lib/dbus/machine-id
fi
if [[ "${CLAUDE_CAGE:-}" == "1" ]]; then
  sudo install -d -m 0755 /etc/systemd/system/ssh.service.d
  printf '[Service]\nExecStartPre=\nExecStartPre=/usr/bin/ssh-keygen -A\nExecStartPre=/usr/sbin/sshd -t\n' \
    | sudo tee /etc/systemd/system/ssh.service.d/10-hostkeys.conf >/dev/null
  sudo rm -f /etc/ssh/ssh_host_*
fi

echo "VM setup complete."
