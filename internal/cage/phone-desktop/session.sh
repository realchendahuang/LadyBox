#!/bin/bash
set -eu
export DISPLAY=:78 XAUTHORITY=/run/ws-desktop/Xauthority
export XDG_RUNTIME_DIR=/run/ws-phone-desktop
exec /usr/bin/python3 /usr/local/lib/ws-phone-desktop/view.py "$@"
