#!/bin/sh
set -eu
desktop_sentinel="${WS_DESKTOP_LOGIN_ID:-d35c70900000000000000001}"
login="${WS_CLI_LOGIN:-}"
explicit_login=0
if [ -n "$login" ]; then
  explicit_login=1
fi
account_id="${WS_CLI_ACCOUNT_ID:-${WS_CLAUDE_ACCOUNT_ID:-${CAGE_CLAUDE_ACCOUNT_ID:-}}}"

is_valid_account_id() {
  case "${1:-}" in
    default) return 0 ;;
    ''|*[!a-f0-9]*) return 1 ;;
  esac
  [ "${#1}" = 24 ] && [ "$1" != "$desktop_sentinel" ]
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --login-id)
      [ "$#" -ge 3 ] || exit 2
      login="$2"
      case "$login" in ''|*[!a-f0-9]*) exit 2 ;; esac
      [ "${#login}" = 24 ] || exit 2
      explicit_login=1
      shift 2
      ;;
    --account-id)
      [ "$#" -ge 3 ] || exit 2
      is_valid_account_id "$2" || exit 2
      account_id="$2"
      shift 2
      ;;
    *)
      break
      ;;
  esac
done

resolve_caller_account_id() {
  if is_valid_account_id "$account_id"; then
    printf '%s' "$account_id"
    return 0
  fi
  if [ "$explicit_login" = 1 ] && is_valid_account_id "$login"; then
    printf '%s' "$login"
    return 0
  fi
  if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
    resolved_cfg="$(readlink -f "$CLAUDE_CONFIG_DIR" 2>/dev/null || printf '%s' "$CLAUDE_CONFIG_DIR")"
    case "$resolved_cfg" in
      */claude-accounts/*/config)
        cand="$(basename "$(dirname "$resolved_cfg")")"
        if is_valid_account_id "$cand"; then
          printf '%s' "$cand"
          return 0
        fi
        ;;
    esac
    default_cfg="$(readlink -f "${HOME:-}/.claude" 2>/dev/null || printf '%s/.claude' "${HOME:-}")"
    if [ "$resolved_cfg" != "$default_cfg" ]; then
      return 0
    fi
  fi
  if [ -r /etc/machine-id ] && [ -d "${HOME:-}/.local/share/workbench/claude-accounts" ]; then
    cur_mid_id="$(stat -L -c '%d:%i' /etc/machine-id 2>/dev/null || stat -L -f '%d:%i' /etc/machine-id 2>/dev/null || true)"
    if [ -n "$cur_mid_id" ]; then
      for acct_dir in "${HOME}"/.local/share/workbench/claude-accounts/*; do
        [ -f "$acct_dir/machine-id" ] || continue
        acct_mid_id="$(stat -L -c '%d:%i' "$acct_dir/machine-id" 2>/dev/null || stat -L -f '%d:%i' "$acct_dir/machine-id" 2>/dev/null || true)"
        if [ -n "$acct_mid_id" ] && [ "$cur_mid_id" = "$acct_mid_id" ]; then
          cand="$(basename "$acct_dir")"
          if is_valid_account_id "$cand"; then
            printf '%s' "$cand"
            return 0
          fi
        fi
      done
    fi
  fi
  printf 'default'
}

resolved_account=""
case "${1:-}" in
  --finish-login)
    [ -n "$login" ] || exit 2
    resolved_account="$(resolve_caller_account_id)"
    set -- /login-finish "" "$login"
    ;;
  claude://*)
    # Never pass claude:// OAuth callback URLs as sudo CLI arguments (sudo logs
    # argv to systemd journal / auth.log). Deliver via stdin if the legacy
    # desktop handoff helper exists; otherwise fail without invoking sudo.
    if [ -x /usr/local/bin/ws-cli-open ]; then
      printf '%s\n' "$1" | sudo -n -u devuser /usr/local/bin/ws-cli-open
      # Publish focus only after the running application accepted the handoff.
      # The browser service never receives the login URL or its credentials.
      set -- /desktop-focus
    else
      exit 1
    fi
    ;;
  http://*|https://*|about:blank)
    if [ -n "$login" ]; then
      resolved_account="$(resolve_caller_account_id)"
      set -- /login-open "$1" "$login"
    else
      case "$1" in
        https://claude.ai/oauth/*|https://claude.com/oauth/*|https://claude.com/cai/oauth/*|https://console.anthropic.com/oauth/*|https://platform.claude.com/oauth/*|https://platform.anthropic.com/oauth/*|https://claude.ai/login*)
          resolved_account="$(resolve_caller_account_id)"
          set -- /login-open "$1" "$desktop_sentinel"
          ;;
        *)
          resolved_account="$(resolve_caller_account_id)"
          set -- /new "$1"
          ;;
      esac
    fi
    ;;
  *)
    # File operations belong to the desktop session, never the browser control
    # token. The host resolves them only within Workbench project directories.
    exec /usr/local/bin/ws-desktop-files --open "${1:-}"
    ;;
esac
# sudo records its arguments in the system journal. Send the URL on stdin.
browser_port="18500"
if [ "${CAGE_HEADLESS_VM:-0}" = "1" ] || [ -f /etc/workbench/host-browser-mode ]; then
  browser_port="18971"
fi
browser_request() {
  # Chromium already runs as webuser, whose sudo rules intentionally do
  # not allow running arbitrary commands (even as itself).
  if [ "$(id -un)" = webuser ]; then
    /usr/bin/node "$@"
  elif id -u webuser >/dev/null 2>&1; then
    sudo -u webuser /usr/bin/node "$@"
  else
    sudo /usr/bin/node "$@"
  fi
}
printf '%s' "${2:-}" | browser_request --input-type=module -e '
import {readFileSync} from "node:fs";
const {token}=JSON.parse(readFileSync("/etc/workbench/browser-control.json","utf8"));
const port=process.argv[3]||"18500";
const acct=process.argv[4]||"";
const payload={url:readFileSync(0,"utf8"),login:process.argv[2]};
if((process.argv[1]==="/login-open"||process.argv[1]==="/login-finish"||process.argv[1]==="/new")&&acct)payload.account_id=acct;
const response=await fetch("http://127.0.0.1:"+port+process.argv[1],{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify(payload)});
if(!response.ok)process.exit(1);
' "$1" "${3:-}" "$browser_port" "$resolved_account"
