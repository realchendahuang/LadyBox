#!/bin/bash
# Executed as root over the authenticated provisioning channel of a fresh VM.
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
[[ $EUID == 0 && $(uname -s) == Darwin && ( $(sysctl -n hw.model) =~ ^VirtualMac[0-9]+,[0-9]+$ || $(/usr/local/libexec/ws-guest-check --check >/dev/null 2>&1; echo $?) == 0 ) ]] || exit 1
kit=$(cd "$1" && pwd -P)
[[ $(stat -f %u "$kit") == 0 ]] || exit 1
umask 022
marker=/var/db/ws-guest-os
if [[ ! -e $marker ]]; then echo macos > "$marker"; fi
[[ -f $marker && ! -L $marker && $(stat -f %u "$marker") == 0 && $(cat "$marker") == macos ]] || exit 1
# The password is supplied on stdin and is never a command line argument.
IFS= read -r login_password
[[ -n $login_password ]] || exit 1
cd /
provision=$3
[[ $provision == wsprovision ]] || exit 1
ordinary=${4:-devuser}
[[ $ordinary =~ ^[a-z][a-z0-9_]{0,30}$ && $ordinary != root && $ordinary != wsprovision && $ordinary != wssetup ]] || exit 1
full_name=$ordinary
/usr/bin/dscl . -create "/Users/$provision" IsHidden 1
claim=/var/db/ws-install-$ordinary
if [[ ! -e $claim ]]; then
    if id $ordinary >/dev/null 2>&1 || [[ -e /Users/$ordinary ]]; then echo 'An existing account uses the guest account name.' >&2; exit 1; fi
    install -m 600 /dev/null "$claim"
fi
[[ -f $claim && ! -L $claim && $(stat -f %u "$claim") == 0 ]] || exit 1
if ! id $ordinary >/dev/null 2>&1; then
    [[ ! -e /Users/$ordinary ]] || exit 1
    printf '%s\n' "$login_password" | /usr/sbin/sysadminctl -addUser $ordinary -fullName "$full_name" -password - -home /Users/$ordinary
    id $ordinary >/dev/null
    if [[ ! -e /Users/$ordinary ]]; then /usr/sbin/createhomedir -c -u $ordinary; fi
fi
[[ $(dscl . -read /Users/$ordinary NFSHomeDirectory) == "NFSHomeDirectory: /Users/$ordinary" && " $(id -Gn $ordinary) " != *' admin '* ]] || exit 1
if ! printf '%s\n' "$login_password" | dscl /Local/Default -authonly $ordinary >/dev/null; then
    echo '保存的客机凭据与安装账户不匹配。' >&2
    exit 1
fi
install -d -m 755 /usr/local/libexec
install -m 755 "$kit/ws-finish-initial-setup" /usr/local/libexec/ws-finish-initial-setup
printf '%s\n' "$login_password" | /usr/local/libexec/ws-finish-initial-setup prepare "$2" "$ordinary"
install -m 755 "$kit/configure-macos-session.sh" /usr/local/libexec/ws-configure-session
printf '%s\n' "$login_password" | /usr/local/libexec/ws-configure-session "$ordinary" "$2"
unset login_password
[[ ! -L /Users/$ordinary && $(stat -f %u /Users/$ordinary) == "$(id -u $ordinary)" ]] || exit 1
# Account-controlled paths are opened with that account's privileges.
cat "/Users/$provision/.ssh/authorized_keys" | sudo -Hu $ordinary /bin/sh -ec '
    umask 077
    mkdir -p "$HOME/.ssh"
    file="$HOME/.ssh/authorized_keys"
    if [ -e "$file" ] || [ -L "$file" ]; then cmp -s - "$file"; else (set -C; cat > "$file"); fi'

# Clean Apple restores restrict remote login to the guest's SSH access group.
if dscl . -read /Groups/com.apple.access_screensharing >/dev/null 2>&1; then :; fi
if dscl . -read /Groups/com.apple.access_ssh >/dev/null 2>&1; then
    /usr/sbin/dseditgroup -o edit -a $ordinary -t user com.apple.access_ssh
fi
cd "$kit"
bash install-macos-node.sh "$kit/node.tgz"
bash install-macos-browser.sh "$kit"
bash cli/install-macos-cli.sh "$kit/cli"
bash claude-desktop-macos.sh install "$kit/claude.dmg"
bash claude-desktop-macos.sh migrate "$ordinary"
install -m 755 ws-macos-ipv6-check /usr/local/libexec/ws-macos-ipv6-check
# Move a verified staged bundle into place. The installed copy is moved aside
# first and rolls back if the new bundle cannot land, so a failed replacement
# never destroys the only usable bundle; an interruption between the two moves
# leaves the previous copy in the move-aside directory.
swap_dir() { # staged_dir target
    local new=$1 target=$2 old
    old=$(mktemp -d "$(dirname "$target")/.ws-workbench-old.XXXXXXXX")
    if mv "$target" "$old/app"; then
        if mv "$new" "$target"; then
            rm -rf "$old"
            return 0
        fi
        if mv "$old/app" "$target" 2>/dev/null; then rm -rf "$old"; fi
        return 1
    fi
    rm -rf "$old"
    return 1
}

# A resumed installation may carry a differently signed build of the same
# verified identifier, and ditto onto an existing app would merge bundles,
# leaving stale resources that fail signature verification. Stage and verify
# this kit's copy first, then replace the installed app in one move.
replace_app() { # source target requirement [deep]
    local source=$1 target=$2 requirement=$3 deep=${4:-} verify stage
    verify=(codesign --verify --strict)
    [[ -z $deep ]] || verify=(codesign --verify --deep --strict)
    if [[ -e $target || -L $target ]]; then
        [[ ! -L $target && -d $target ]] || { echo "Unexpected application at $target" >&2; exit 1; }
        codesign --verify --strict -R "=$requirement" "$target"
    fi
    stage=$(mktemp -d /Applications/.ws-workbench-install.XXXXXXXX)
    if ! ditto "$source" "$stage/app" || ! chmod -R a+rX,go-w "$stage/app" ||
        ! "${verify[@]}" -R "=$requirement" "$stage/app"; then
        rm -rf "$stage"
        echo "Could not verify this kit's build of ${target##*/}" >&2
        exit 1
    fi
    if [[ -e $target || -L $target ]]; then
        if ! swap_dir "$stage/app" "$target"; then
            rm -rf "$stage"
            echo "Could not refresh $target" >&2
            exit 1
        fi
    elif ! mv "$stage/app" "$target"; then
        rm -rf "$stage"
        echo "Could not install $target" >&2
        exit 1
    fi
    rmdir "$stage"
}
replace_app 'Workspace Window.app' '/Applications/Workspace Window.app' 'identifier "local.ws.GuestClaudeWindow"'
replace_app 'Workspace Clipboard.app' '/Applications/Workspace Clipboard.app' 'identifier "local.ws.GuestClipboard"' deep
# Staging and move-aside directories left by an interrupted earlier run are
# removed only now that both applications are verified in place.
rm -rf /Applications/.ws-workbench-install.* /Applications/.ws-workbench-old.*
install -m 755 register-macos-claude-window.sh /usr/local/libexec/ws-register-claude-window
install -m 755 register-macos-clipboard.sh /usr/local/libexec/ws-register-clipboard
install -m 755 register-macos-browser.sh /usr/local/libexec/ws-register-browser
# Install the user's actual socket-activated LaunchAgent before the first Aqua
# login. launchd reads it during login, including while Setup Assistant runs.
cd /
sudo -Hu $ordinary /usr/local/libexec/ws-register-claude-window --prepare
sudo -Hu $ordinary /usr/local/libexec/ws-register-clipboard --prepare
sudo -Hu $ordinary /usr/local/libexec/ws-register-browser --prepare
# Enable Screen Sharing during first install, while the guest is still isolated.
# Later repair must be started from the host only after the egress gate is closed.
install -m 755 "$kit/enable-macos-screensharing.sh" /usr/local/libexec/ws-enable-screensharing
/usr/local/libexec/ws-enable-screensharing "$ordinary"
cd "$kit"
project_args=("$kit/project")
if [[ ${WS_MACOS_GUI_AUTHORIZE:-0} == 1 ]]; then
    project_args+=(--gui-authorize)
    export WS_MACOS_GUI_USER=$ordinary
fi
bash install-macos-project-tools.sh "${project_args[@]}"
