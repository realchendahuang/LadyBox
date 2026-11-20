package core

import (
	"net/http"
	"strings"
)

// IsBootstrapRoute reports whether path is an unauthenticated/bootstrap endpoint
// exempted from guest view-proof checks.
func IsBootstrapRoute(path string) bool {
	switch path {
	case "/api/session", "/api/launch", "/api/handoff", "/api/remote/manifest":
		return true
	default:
		return false
	}
}

// NativeWorkbenchRoute reports whether path belongs to shared native workbench
// services supported by macOS and Windows guest profiles.
func NativeWorkbenchRoute(path string) bool {
	if !strings.HasPrefix(path, "/api/") {
		return true
	}
	switch path {
	case "/api/agent/settings", "/api/agent/routes", "/api/openapi.json", "/api/control/ws":
		return true
	case "/api/session", "/api/launch", "/api/handoff", "/api/remote/manifest",
		"/api/appearance", "/api/favorites", "/api/status", "/api/settings", "/api/settings/probe",
		"/api/start", "/api/stop", "/api/restore", "/api/projects/open", "/api/projects/save", "/api/projects/remove", "/api/projects/directories",
		"/api/environment/initialization", "/api/environment/versions", "/api/environment/update", "/api/environment/tools", "/api/environment/resources", "/api/environment/storage",
		"/api/environment/storage/recover",
		"/api/terminals", "/api/claude-accounts", "/api/cli/sessions", "/api/proxy", "/api/client/browser-extensions",
		"/api/input", "/api/input/text", "/api/input/image", "/api/input/paste/start", "/api/input/paste/cancel", "/api/input/files/start", "/api/input/files/finish", "/api/input/files/cancel", "/api/input/files/directory", "/api/input/files/download-retry",
		"/api/vnc", "/api/vnc-credentials", "/api/audio", "/api/clipboard", "/api/clipboard/copy", "/api/clipboard/files",
		"/api/tailscale", "/api/mobile-pair", "/api/mobile/device", "/api/safety/check", "/api/safety/close", "/api/safety/report":
		return true
	}
	for _, prefix := range []string{
		"/api/agent/jobs/",
		"/api/terminals/", "/api/claude-accounts/", "/api/cli/sessions/", "/api/proxy/",
		"/api/browser/", "/api/clipboard/files/", "/api/input/files/browser/", "/api/input/files/terminal/",
		"/api/tailscale/", "/api/mobile/cli/", "/api/mobile/browser/", "/api/mobile/desktop/", "/api/diagnostics",
	} {
		if strings.HasPrefix(path, prefix) {
			return true
		}
	}
	return false
}

// MacOSWorkbenchRoute reports whether path is permitted when a macOS guest is bound.
func MacOSWorkbenchRoute(path string) bool {
	if NativeWorkbenchRoute(path) {
		return true
	}
	if id, ok := strings.CutPrefix(path, "/api/input/files/desktop/"); ok {
		return id == "requests" || id == "open" || IsValidBrowserFileID(id)
	}
	switch path {
	case "/api/environment/macos-screen-sharing", "/api/macos/first-setup", "/api/appearance/codex",
		"/api/macos/project-approval", "/api/macos/exit-policy", "/api/macos/login", "/api/macos/maintenance":
		return true
	}
	return strings.HasPrefix(path, "/api/macos/claude/") || strings.HasPrefix(path, "/api/macos-browser/")
}

// MacOSSetupRoute reports whether path is permitted while initial macOS guest setup is pending.
func MacOSSetupRoute(path string) bool {
	if strings.HasPrefix(path, "/api/agent/jobs/") {
		return true
	}
	if !strings.HasPrefix(path, "/api/") {
		return true
	}
	switch path {
	case "/api/appearance", "/api/session", "/api/launch", "/api/handoff", "/api/remote/manifest",
		"/api/status", "/api/start", "/api/stop", "/api/macos/first-setup", "/api/environment/initialization",
		"/api/control/ws", "/api/openapi.json":
		return true
	}
	return strings.HasPrefix(path, "/api/diagnostics")
}

// MacOSInstallRecoveryRoute reports whether method+path is permitted when a pending macOS installation is blocked.
func MacOSInstallRecoveryRoute(method, path string) bool {
	if path == "/api/diagnostics" || path == "/api/diagnostics/export" ||
		strings.HasPrefix(path, "/api/diagnostics/events") {
		return true
	}
	if method == http.MethodGet {
		switch path {
		case "/api/status", "/api/proxy", "/api/proxy/connections", "/api/proxy/logs",
			"/api/environment/initialization", "/api/environment/guest-systems", "/api/host/git",
			"/api/macos/install-recovery", "/api/remote/manifest", "/api/control/ws", "/api/openapi.json":
			return true
		}
		return strings.HasPrefix(path, "/api/agent/jobs/")
	}
	if method == http.MethodPost {
		switch path {
		case "/api/environment/initialization",
			"/api/environment/guest-systems/activate", "/api/host/git", "/api/stop", "/api/start",
			"/api/macos/install-recovery", "/api/session", "/api/launch", "/api/handoff":
			return true
		}
	}
	if method == http.MethodDelete {
		return path == "/api/environment/guest-systems"
	}
	return false
}

// WindowsWorkbenchRoute reports whether path is permitted when a Windows guest is bound.
func WindowsWorkbenchRoute(path string) bool {
	if NativeWorkbenchRoute(path) || path == "/api/claude-desktop" {
		return true
	}
	return strings.HasPrefix(path, "/api/claude-desktop/") ||
		strings.HasPrefix(path, "/api/safety/") ||
		strings.HasPrefix(path, "/api/settings/") ||
		strings.HasPrefix(path, "/api/input/")
}

// StorageRecoveryRoute reports whether method+path is permitted while storage recovery is required.
func StorageRecoveryRoute(method, path string) bool {
	if !strings.HasPrefix(path, "/api/") || strings.HasPrefix(path, "/api/diagnostics") {
		return true
	}
	switch path {
	case "/api/session", "/api/launch", "/api/handoff", "/api/remote/manifest", "/api/environment/storage/recover":
		return true
	}
	if method == http.MethodGet {
		switch path {
		case "/api/status", "/api/settings", "/api/appearance", "/api/favorites", "/api/proxy",
			"/api/agent/routes", "/api/environment/storage", "/api/environment/initialization",
			"/api/control/ws", "/api/openapi.json":
			return true
		}
	}
	return false
}

// RequestConnection extracts the target connection generation from header or query parameter.
func RequestConnection(r *http.Request) string {
	if value := r.Header.Get(ConnectionHeader); value != "" {
		return value
	}
	return r.URL.Query().Get("connection")
}
