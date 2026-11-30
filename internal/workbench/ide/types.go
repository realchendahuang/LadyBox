package ide

import "encoding/json"

const (
	// ModePure hides VS Code chrome (activity bar, sidebars, tabs, statusbar) so only the Claude panel is visible.
	ModePure = "pure"
	// ModeIDE restores standard VS Code navigation, explorer, terminal, and status bars inside the workspace frame.
	ModeIDE = "ide"
)

// IDEStatusResponse describes availability, runtime state, layout mode, and active context of guest code-server.
type IDEStatusResponse struct {
	Available           bool   `json:"available"`
	Running             bool   `json:"running"`
	Origin              string `json:"origin,omitempty"`
	Port                int    `json:"port,omitempty"`
	Mode                string `json:"mode"`
	ActiveProject       string `json:"active_project,omitempty"`
	ActiveAccountID     string `json:"active_account_id,omitempty"`
	ActiveMode          string `json:"active_mode,omitempty" enum:"subscription,provider"`
	ActiveProviderID    string `json:"active_provider_id,omitempty"`
	ActiveProviderName  string `json:"active_provider_name,omitempty"`
	ActiveProviderModel string `json:"active_provider_model,omitempty"`
	CodeServerVersion   string `json:"code_server_version,omitempty"`
	ClaudeExtVersion    string `json:"claude_ext_version,omitempty"`
	Error               string `json:"error,omitempty"`
}

// IDEStatusEventPayload is the Control WebSocket payload for ide.status events,
// mirroring IDEStatusResponse as a distinct Go type for OpenAPI schema separation.
type IDEStatusEventPayload struct {
	Available           bool   `json:"available"`
	Running             bool   `json:"running"`
	Origin              string `json:"origin,omitempty"`
	Port                int    `json:"port,omitempty"`
	Mode                string `json:"mode,omitempty"`
	ActiveProject       string `json:"active_project,omitempty"`
	ActiveAccountID     string `json:"active_account_id,omitempty"`
	ActiveMode          string `json:"active_mode,omitempty" enum:"subscription,provider"`
	ActiveProviderID    string `json:"active_provider_id,omitempty"`
	ActiveProviderName  string `json:"active_provider_name,omitempty"`
	ActiveProviderModel string `json:"active_provider_model,omitempty"`
	CodeServerVersion   string `json:"code_server_version,omitempty"`
	ClaudeExtVersion    string `json:"claude_ext_version,omitempty"`
	Error               string `json:"error,omitempty"`
}

// IDESessionSummary represents one Claude Code conversation found in the guest project store.
type IDESessionSummary struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	UpdatedAt int64  `json:"updated_at"`
	Running   bool   `json:"running"`
	Active    bool   `json:"active"`
	SizeBytes int64  `json:"size_bytes,omitempty"`
	Model     string `json:"model,omitempty"`
}

// IDEProjectSessions groups scanned Claude conversations under one authorized host workspace.
type IDEProjectSessions struct {
	Workspace   string              `json:"workspace"`
	Name        string              `json:"name"`
	GuestFolder string              `json:"guest_folder"`
	Sessions    []IDESessionSummary `json:"sessions"`
}

// IDEProjectsSessionsResponse returns all authorized projects and their indexed Claude conversations.
type IDEProjectsSessionsResponse struct {
	Projects      []IDEProjectSessions `json:"projects"`
	ActiveProject string               `json:"active_project,omitempty"`
	UpdatedAt     string               `json:"updated_at"`
	Error         string               `json:"error,omitempty"`
}

// IDETicketRequest requests a short-lived single-use bootstrap URL for loading a project inside the IDE frame.
type IDETicketRequest struct {
	Project      string `json:"project,omitempty"`
	SessionID    string `json:"session_id,omitempty"`
	Mode         string `json:"mode,omitempty" enum:",pure,ide"`
	ThemeVariant string `json:"theme_variant,omitempty" enum:",light,dark"`
}

// IDETicketResponse returns the single-use frame bootstrap URL scoped to localhost:<ide_port>.
type IDETicketResponse struct {
	URL         string `json:"url"`
	Origin      string `json:"origin"`
	Port        int    `json:"port"`
	Project     string `json:"project"`
	GuestFolder string `json:"guest_folder"`
	Mode        string `json:"mode"`
	ExpiresAt   string `json:"expires_at"`
}

// IDECommandRequest invokes an RPC method on the in-guest ladybox-companion extension.
type IDECommandRequest struct {
	Project string         `json:"project,omitempty"`
	Method  string         `json:"method" binding:"required" enum:"ping,openSession,newSession,setLayoutMode,syncTheme,getActiveContext,toggleTerminal,newTerminal"`
	Params  map[string]any `json:"params,omitempty"`
}

// IDECommandResponse returns the result or error of a companion extension RPC command.
type IDECommandResponse struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  string          `json:"error,omitempty"`
}

// IDEModeRequest switches the workspace presentation mode between pure Claude panel and full IDE.
type IDEModeRequest struct {
	Mode    string `json:"mode" binding:"required" enum:"pure,ide"`
	Project string `json:"project,omitempty"`
}

// IDEModeResponse acknowledges an IDE layout mode switch.
type IDEModeResponse struct {
	Mode string `json:"mode"`
	OK   bool   `json:"ok"`
}

// IDEAccountRequest switches the guest Claude Code account config used by code-server / ws-ide.
type IDEAccountRequest struct {
	AccountID string `json:"account_id"`
}

// IDEAccountResponse acknowledges switching the active guest Claude account and restarting ws-ide.
type IDEAccountResponse struct {
	AccountID string `json:"account_id"`
	Restarted bool   `json:"restarted"`
	OK        bool   `json:"ok"`
}
