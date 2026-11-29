#!/bin/sh
set -eu
login="${WS_CLI_LOGIN:-}"
if [ "${1:-}" = --login-id ]; then
  [ "$#" -ge 3 ] || exit 2
  login="$2"
  case "$login" in ''|*[!a-f0-9]*) exit 2 ;; esac
  [ "${#login}" = 24 ] || exit 2
  shift 2
fi
case "${1:-}" in
  --finish-login)
    [ -n "$login" ] || exit 2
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
      set -- /login-open "$1" "$login"
    else
      case "$1" in
        https://claude.ai/oauth/*|https://claude.com/oauth/*|https://claude.com/cai/oauth/*|https://console.anthropic.com/oauth/*|https://platform.claude.com/oauth/*|https://platform.anthropic.com/oauth/*|https://claude.ai/login*)
          # Route Claude Desktop OAuth through an isolated ephemeral login
          # BrowserContext instead of polluting the main persistent browser profile.
          set -- /login-open "$1" "${WS_DESKTOP_LOGIN_ID:-d35c70900000000000000001}"
          ;;
        *)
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
browser_request() {
  # Chromium already runs as webuser, whose sudo rules intentionally do
  # not allow running arbitrary commands (even as itself).
  if [ "$(id -un)" = webuser ]; then
    /usr/bin/node "$@"
  else
    sudo -u webuser /usr/bin/node "$@"
  fi
}
printf '%s' "${2:-}" | browser_request --input-type=module -e '
import {readFileSync} from "node:fs";
const {token}=JSON.parse(readFileSync("/etc/workbench/browser-control.json","utf8"));
const response=await fetch("http://127.0.0.1:18500"+process.argv[1],{method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify({url:readFileSync(0,"utf8"),login:process.argv[2]})});
if(!response.ok)process.exit(1);
' "$1" "${3:-}"
