#!/usr/bin/env bash
#
# Checks of www/public/install.sh (LadyBox release guidance & agent-bootstrap
# delegation) and of agent-vm.sh (legacy compatibility wrapper). Run by
# TestInstaller (setup_script_test.go), or standalone:
#
#   tests/installer.sh

set -uo pipefail

SELF_DIR="$(CDPATH= cd -- "$(dirname "${BASH_SOURCE[0]:-$0}")/.." >/dev/null && pwd)"
INSTALLER="$SELF_DIR/www/public/install.sh"

FAIL=0
PASSED=0
pass() { PASSED=$((PASSED + 1)); printf '  ok   %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; }
check() {
  if [ "$2" = "$3" ]; then pass "$1"
  else fail "$1"; printf '         expected: %s\n         actual:   %s\n' "$3" "$2"; fi
}

SB="$(mktemp -d)"
SB="$(CDPATH= cd -P -- "$SB" >/dev/null && pwd)"
trap 'rm -rf "$SB"' EXIT

WF="$SB/wfix"; WBIN="$SB/wbin"; WH="$SB/whome"
mkdir -p "$WBIN" "$WH" "$WF"

echo "www/public/install.sh (LadyBox release entrypoint)"

# 1. No args / -h / --help prints LadyBox Releases & bootstrap instructions and never points upstream.
for flag in "" "-h" "--help"; do
  if [ -z "$flag" ]; then
    out="$(sh "$INSTALLER" 2>&1)"; rc=$?
    label="no args"
  else
    out="$(sh "$INSTALLER" "$flag" 2>&1)"; rc=$?
    label="$flag"
  fi
  check "$label: exit 0" "$rc" "0"
  case "$out" in
    *"https://github.com/realchendahuang/LadyBox/releases"*"https://ladybox.chendahuang.com/agent.md"*)
      pass "$label: points to LadyBox Releases and agent.md" ;;
    *) fail "$label: missing expected URLs ($out)" ;;
  esac
  case "$out" in
    *"sylvinus/agent-vm"*) fail "$label: upstream repo leaked" ;;
    *) pass "$label: no upstream sylvinus/agent-vm reference" ;;
  esac
done

# 2. Unknown arguments exit 2 with LadyBox Releases hint.
out="$(sh "$INSTALLER" --nope 2>&1)"; rc=$?
check "unknown option: exit 2" "$rc" "2"
case "$out" in
  *"https://github.com/realchendahuang/LadyBox/releases"*) pass "unknown option: points to LadyBox Releases" ;;
  *) fail "unknown option: $out" ;;
esac

# 3. plan / download delegates to https://ladybox.chendahuang.com/agent-bootstrap.mjs via HTTPS-only curl.
cat > "$WBIN/curl" <<'STUB'
#!/bin/sh
echo "curl $*" >> "$WF/curl.log"
[ -z "${STUB_CURL_FAIL:-}" ] || exit 22
out=""
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift ;; esac
  shift
done
printf '// stub bootstrap\n' > "$out"
STUB
cat > "$WBIN/node" <<'STUB'
#!/bin/sh
script="$1"; shift
echo "node-file=$(basename "$script") args=$*" >> "$WF/node.log"
printf '{"protocol":1,"status":"planned","delegated":true}\n'
STUB
chmod +x "$WBIN/curl" "$WBIN/node"

: > "$WF/curl.log"; : > "$WF/node.log"
out="$(WF="$WF" PATH="$WBIN:$PATH" sh "$INSTALLER" plan --platform darwin-arm64 2>&1)"; rc=$?
check "plan: exits 0" "$rc" "0"
check "plan: outputs delegated JSON" "$out" '{"protocol":1,"status":"planned","delegated":true}'
case "$(cat "$WF/curl.log")" in
  *"--proto =https"*"--proto-redir =https"*"https://ladybox.chendahuang.com/agent-bootstrap.mjs"*)
    pass "plan: fetches bootstrap over strict HTTPS" ;;
  *) fail "plan: unexpected curl args ($(cat "$WF/curl.log"))" ;;
esac
check "plan: forwards arguments to bootstrap.mjs" "$(cat "$WF/node.log")" "node-file=bootstrap.mjs args=plan --platform darwin-arm64"

: > "$WF/node.log"
out="$(WF="$WF" PATH="$WBIN:$PATH" sh "$INSTALLER" download --destination "$SB/dl" --version v0.1.8-rc 2>&1)"; rc=$?
check "download: exits 0 and forwards args" "$rc:$(cat "$WF/node.log")" "0:node-file=bootstrap.mjs args=download --destination $SB/dl --version v0.1.8-rc"

# 4. Download failure returns structured JSON error on stdout (aligned with cage-install.sh) and exit 1.
out="$(WF="$WF" STUB_CURL_FAIL=1 PATH="$WBIN:$PATH" sh "$INSTALLER" plan 2>/dev/null)"; rc=$?
check "curl failure: exit 1" "$rc" "1"
case "$out" in
  *'"code":"download_failed"'*"https://github.com/realchendahuang/LadyBox/releases"*)
    pass "curl failure: emits download_failed JSON on stdout" ;;
  *) fail "curl failure: $out" ;;
esac

# 5. Missing node dependency returns structured JSON error on stdout and exit 1.
MINBIN="$SB/minbin"
mkdir -p "$MINBIN"
for cmd in sh printf rm mktemp; do
  p="$(command -v "$cmd" 2>/dev/null || true)"
  [ -n "$p" ] && ln -sf "$p" "$MINBIN/$cmd"
done
out="$(PATH="$MINBIN" sh "$INSTALLER" plan 2>/dev/null)"; rc=$?
check "missing node/curl: exit 1" "$rc" "1"
case "$out" in
  *'"code":"dependency_missing"'*"https://ladybox.chendahuang.com/agent.md"*)
    pass "missing node/curl: emits dependency_missing JSON on stdout" ;;
  *) fail "missing node/curl: $out" ;;
esac

# 6. A download cut short before final main "$@" runs nothing.
sed '$d' "$INSTALLER" > "$SB/install-cut.sh"
out="$(sh "$SB/install-cut.sh" 2>&1)"; rc=$?
check "cut short: runs nothing" "$rc:$out" "0:"

# 7. Legacy agent-vm.sh compatibility checks (independent of www/public/install.sh).
if [ -f "$SELF_DIR/agent-vm.sh" ]; then
  echo "agent-vm.sh (compatibility wrapper)"
  stub_binary() {
    cat > "$1" <<EOF
#!/bin/sh
echo "$2 \$*" >> "\$WF/ran"
[ "\$1" = install ] || exit 0
mkdir -p "\$AGENT_VM_BIN_DIR"
ln -sfn "\$0" "\$AGENT_VM_BIN_DIR/agent-vm"
EOF
    chmod +x "$1"
  }

  WDIR="$WH/compat-bin"
  mkdir -p "$WDIR"
  cp "$SELF_DIR/agent-vm.sh" "$WDIR/"
  stub_binary "$WDIR/agent-vm" "compat"

  ln -sfn "$WDIR/agent-vm.sh" "$SB/old-link"
  : > "$WF/ran"
  ( export WF; "$SB/old-link" version )
  check "symlink to agent-vm.sh runs the sibling binary" "$(cat "$WF/ran")" "compat version"

  : > "$WF/ran"
  out="$(export WF; bash -c 'set +e; source "$1"; agent-vm list; echo "shell still here: $?"' _ "$WDIR/agent-vm.sh" 2>&1)"
  check "bash rc sourcing agent-vm.sh defines function and keeps shell" "$out:$(cat "$WF/ran")" "shell still here: 0:compat list"

  if command -v zsh >/dev/null 2>&1; then
    : > "$WF/ran"
    out="$(export WF; zsh -fc 'source "$1"; agent-vm list; echo "shell still here: $?"' _ "$WDIR/agent-vm.sh" 2>&1)"
    check "zsh rc sourcing agent-vm.sh works the same" "$out:$(cat "$WF/ran")" "shell still here: 0:compat list"
  fi
fi

printf '\n%s passed, %s failed\n' "$PASSED" "$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
