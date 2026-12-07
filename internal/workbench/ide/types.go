package ide

import "encoding/json"

const (
	// ModePure hides VS Code chrome (activity bar, sidebars, tabs, statusbar) so only the Claude panel is visible.
	ModePure = "pure"
	// ModeIDE restores standard VS Code navigation, explorer, terminal, and status bars inside the workspace frame.
	ModeIDE = "ide"

	// ActivityIdle indicates no active Claude turn or recent completion.
	ActivityIdle = "idle"
	// ActivityRunning indicates Claude is actively processing a user prompt or executing tools.
	ActivityRunning = "running"
	// ActivityWaitingPermission indicates Claude is blocked waiting for user permission or interactive confirmation.
	ActivityWaitingPermission = "waiting_permission"
	// ActivityCompleted indicates Claude recently finished a turn.
	ActivityCompleted = "completed"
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
	ID              string `json:"id"`
	Title           string `json:"title"`
	UpdatedAt       int64  `json:"updated_at"`
	Running         bool   `json:"running"`
	Active          bool   `json:"active"`
	SizeBytes       int64  `json:"size_bytes,omitempty"`
	Model           string `json:"model,omitempty"`
	Activity        string `json:"activity,omitempty" enum:",idle,running,waiting_permission,completed"`
	ActivitySummary string `json:"activity_summary,omitempty"`
	Pinned          bool   `json:"pinned,omitempty"`
	CustomTitle     string `json:"custom_title,omitempty"`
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

// IDESessionManageRequest pins, unpins, renames, or deletes a Claude session for an authorized project.
type IDESessionManageRequest struct {
	Project   string `json:"project" binding:"required"`
	SessionID string `json:"session_id" binding:"required"`
	Action    string `json:"action" binding:"required" enum:"pin,unpin,rename,delete"`
	Title     string `json:"title,omitempty"`
}

// IDESessionManageResponse returns the updated metadata state after a session management operation.
type IDESessionManageResponse struct {
	OK        bool   `json:"ok"`
	SessionID string `json:"session_id"`
	Pinned    *bool  `json:"pinned,omitempty"`
	Title     string `json:"title,omitempty"`
	Deleted   *bool  `json:"deleted,omitempty"`
}

// IDEAttachmentRequest uploads a base64-encoded host image or file into the project's temporary attachment directory.
type IDEAttachmentRequest struct {
	Project    string `json:"project" binding:"required"`
	Name       string `json:"name" binding:"required"`
	MimeType   string `json:"mime_type"`
	DataBase64 string `json:"data_base64" binding:"required"`
}

// IDEAttachmentResponse returns the saved host, guest, and relative paths for a project attachment.
type IDEAttachmentResponse struct {
	OK           bool   `json:"ok"`
	HostPath     string `json:"host_path"`
	GuestPath    string `json:"guest_path"`
	RelativePath string `json:"relative_path"`
	SizeBytes    int64  `json:"size_bytes"`
}

// IDEDiffQuery identifies the authorized workspace whose Git diff should be inspected.
type IDEDiffQuery struct {
	Project string `query:"project" form:"project" json:"project,omitempty"`
}

// IDEDiffFile describes one dirty file and its bounded unified diff inside an authorized Git repository.
type IDEDiffFile struct {
	Path       string `json:"path"`
	Status     string `json:"status"`
	Staged     bool   `json:"staged"`
	Insertions int    `json:"insertions"`
	Deletions  int    `json:"deletions"`
	Binary     bool   `json:"binary"`
	Diff       string `json:"diff"`
}

// IDEDiffResponse summarizes the current Git branch, dirty count, line stats, and per-file diffs for a workspace.
type IDEDiffResponse struct {
	Project    string        `json:"project"`
	Branch     string        `json:"branch"`
	DirtyCount int           `json:"dirty_count"`
	Insertions int           `json:"insertions"`
	Deletions  int           `json:"deletions"`
	IsGitRepo  bool          `json:"is_git_repo"`
	Files      []IDEDiffFile `json:"files"`
}

// IDEDiffRevertRequest reverts a single modified or untracked file inside an authorized Git workspace.
type IDEDiffRevertRequest struct {
	Project string `json:"project" binding:"required"`
	Path    string `json:"path" binding:"required"`
}

// IDEDiffRevertResponse acknowledges reverting a single workspace file.
type IDEDiffRevertResponse struct {
	OK   bool   `json:"ok"`
	Path string `json:"path"`
}

// IDEHandoffRequest composes a redacted Markdown context handoff prompt for switching accounts or providers.
type IDEHandoffRequest struct {
	Project   string `json:"project" binding:"required"`
	SessionID string `json:"session_id,omitempty"`
}

// IDEHandoffResponse returns project metadata, dirty files, and a ready-to-paste handoff summary.
type IDEHandoffResponse struct {
	OK           bool     `json:"ok"`
	ProjectName  string   `json:"project_name"`
	Branch       string   `json:"branch"`
	SessionTitle string   `json:"session_title"`
	ChangedFiles []string `json:"changed_files"`
	Summary      string   `json:"summary"`
}
