package cage

import _ "embed"

//go:embed ws-editor-bridge/package.json
var companionPackageJSON string

//go:embed ws-editor-bridge/extension.js
var companionExtensionJS string

//go:embed ide-sessions.py
var ideSessionsScript string

//go:embed ide-rpc.py
var ideRPCScript string

//go:embed ws-ide-start.sh
var wsIDEStartScript string

// IDESessionsScript returns the read-only guest Claude session scanner helper script.
func IDESessionsScript() string { return ideSessionsScript }

// IDERPCScript returns the guest Unix-socket RPC helper for the editor bridge extension.
func IDERPCScript() string { return ideRPCScript }

func ideServices() string {
	return "\nsudo install -d -m 0755 /usr/local/lib/ws-editor-bridge /usr/local/share/workbench\n" +
		"sudo tee /usr/local/lib/ws-editor-bridge/package.json >/dev/null <<'CAGE_COMPANION_PKG'\n" + companionPackageJSON + "\nCAGE_COMPANION_PKG\n" +
		"sudo tee /usr/local/lib/ws-editor-bridge/extension.js >/dev/null <<'CAGE_COMPANION_EXT'\n" + companionExtensionJS + "\nCAGE_COMPANION_EXT\n" +
		"sudo chmod 0644 /usr/local/lib/ws-editor-bridge/package.json /usr/local/lib/ws-editor-bridge/extension.js\n" +
		"sudo tee /usr/local/lib/ws-ide-sessions.py >/dev/null <<'CAGE_IDE_SESSIONS'\n" + ideSessionsScript + "\nCAGE_IDE_SESSIONS\n" +
		"sudo chmod 0755 /usr/local/lib/ws-ide-sessions.py\n" +
		"sudo tee /usr/local/bin/ws-ide-rpc >/dev/null <<'CAGE_IDE_RPC'\n" + ideRPCScript + "\nCAGE_IDE_RPC\n" +
		"sudo chmod 0755 /usr/local/bin/ws-ide-rpc\n" +
		"sudo tee /usr/local/bin/ws-ide-start >/dev/null <<'CAGE_IDE_START'\n" + wsIDEStartScript + "\nCAGE_IDE_START\n" +
		"sudo chmod 0755 /usr/local/bin/ws-ide-start\n"
}
