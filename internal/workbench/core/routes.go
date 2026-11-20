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
		case "/api/status", "/api/settings", "/api/appearance", "/api/proxy",
			"/api/environment/storage", "/api/environment/initialization",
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
