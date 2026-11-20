package agent

// The agent adapter uses the same authenticated local workload as the desktop.
// It never follows the desktop gateway's currently selected remote connection.
import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"path/filepath"
	"reflect"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/remotehost"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// AgentProtocol identifies the CLI/JSON wire contract version exposed to agent clients.
const AgentProtocol = core.AgentProtocol

// Deps supplies domain dependencies to the agent HTTP service.
type Deps struct {
	Runtime core.RuntimeContext
	Jobs    core.JobLauncher
	Prefs   core.PreferencesProvider
	Env     core.EnvLifecycle
	Browser core.BrowserController
	Auth    core.AuthProvider
	Remote  core.RemoteRouter
	Logger  *slog.Logger
}

// Service owns agent HTTP routes (/api/agent/jobs/:id, /api/agent/settings, /api/agent/native*).
type Service struct {
	deps   Deps
	native nativeQueue
	logger *slog.Logger
}

// New constructs an agent Service wired through narrow core interfaces.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		deps:   deps,
		logger: logger,
	}
}

// AgentOperation describes one discoverable shortcut action exposed in agent capabilities.
type AgentOperation struct {
	Name         string         `json:"name"`
	Description  string         `json:"description"`
	Mutates      bool           `json:"mutates"`
	InputSchema  map[string]any `json:"input_schema"`
	method, path string
}

// Schema mirror structs matching domain request DTOs for AgentOperations() reflection.
type proxySchemaInput struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	URL          string   `json:"url"`
	Content      string   `json:"content"`
	Interval     int      `json:"interval_hours"`
	HostDownload bool     `json:"host_download"`
	NodeID       string   `json:"node_id"`
	NodeIDs      []string `json:"node_ids"`
	Port         int      `json:"port"`
}

type guestInstallSchemaInput struct {
	GuestProfile *guestprofile.Options `json:"guest_profile,omitempty"`
	EditorTerms  bool                  `json:"editor_terms"`
	System       string                `json:"guest_system"`
	Media        string                `json:"media"`
	SHA256       string                `json:"sha256"`
	CloneKey     string                `json:"clone_key,omitempty"`
}

type appearanceFontsSchema struct {
	UI   string `json:"ui"`
	Code string `json:"code"`
}

type appearanceThemeSchema struct {
	Preset        string                `json:"preset"`
	Accent        string                `json:"accent"`
	Surface       string                `json:"surface"`
	Ink           string                `json:"ink"`
	Contrast      int                   `json:"contrast"`
	OpaqueWindows bool                  `json:"opaqueWindows"`
	Fonts         appearanceFontsSchema `json:"fonts"`
	Colors        map[string]string     `json:"colors,omitempty"`
	Terminal      map[string]string     `json:"terminal,omitempty"`
}

type savedAppearanceThemeSchema struct {
	ID    string                `json:"id"`
	Name  string                `json:"name"`
	Light appearanceThemeSchema `json:"lightTheme"`
	Dark  appearanceThemeSchema `json:"darkTheme"`
}

type appearanceSchemaInput struct {
	CustomThemes   []savedAppearanceThemeSchema `json:"customThemes,omitempty"`
	Mode           string                       `json:"mode"`
	Light          appearanceThemeSchema        `json:"lightTheme"`
	Dark           appearanceThemeSchema        `json:"darkTheme"`
	UIFontSize     int                          `json:"uiFontSize"`
	CodeFontSize   int                          `json:"codeFontSize"`
	PointerCursors bool                         `json:"pointerCursors"`
	FontSmoothing  bool                         `json:"fontSmoothing"`
	ReducedMotion  string                       `json:"reducedMotion"`
}

type claudeSchedulingSchema struct {
	Mode         string `json:"mode"`
	SwitchPolicy string `json:"switch_policy"`
}

type claudeAccountSchemaInput struct {
	Action        string                  `json:"action"`
	Identity      string                  `json:"identity"`
	ID            string                  `json:"id"`
	Label         string                  `json:"label"`
	Enabled       *bool                   `json:"enabled"`
	HandoffGroup  *string                 `json:"handoff_group"`
	BoundExitNode *string                 `json:"bound_exit_node"`
	Scheduling    *claudeSchedulingSchema `json:"scheduling"`
	Order         []string                `json:"order"`
}

type browserSchemaInput struct {
	Incognito      bool    `json:"incognito,omitempty"`
	Enabled        *bool   `json:"enabled,omitempty"`
	CookieKey      string  `json:"cookieKey,omitempty"`
	Scope          string  `json:"scope,omitempty"`
	Query          string  `json:"query,omitempty"`
	Page           int     `json:"page,omitempty"`
	Left           string  `json:"left,omitempty"`
	Right          string  `json:"right,omitempty"`
	ID             string  `json:"id"`
	URL            string  `json:"url"`
	X              int     `json:"x,omitempty"`
	Y              int     `json:"y,omitempty"`
	DeltaX         int     `json:"deltaX,omitempty"`
	DeltaY         int     `json:"deltaY,omitempty"`
	Width          int     `json:"width,omitempty"`
	Height         int     `json:"height,omitempty"`
	Scale          float64 `json:"scale,omitempty"`
	Workspace      string  `json:"workspace,omitempty"`
	ProjectID      string  `json:"project_id,omitempty"`
	ProjectGrant   string  `json:"grant,omitempty"`
	Text           string  `json:"text,omitempty"`
	Mode           string  `json:"mode,omitempty"`
	Target         string  `json:"target,omitempty"`
	Session        string  `json:"session,omitempty"`
	Context        string  `json:"context,omitempty"`
	Sequence       int     `json:"sequence"`
	SelectionStart int     `json:"selectionStart,omitempty"`
	SelectionEnd   int     `json:"selectionEnd,omitempty"`
}

type switchSchemaInput struct {
	ConnectionID      string `json:"connection_id"`
	CandidateID       string `json:"candidate_id,omitempty"`
	Mode              string `json:"mode,omitempty"`
	HostID            string `json:"host_id,omitempty"`
	Deploy            bool   `json:"deploy,omitempty"`
	Passphrase        string `json:"passphrase,omitempty"`
	LocalAction       string `json:"local_action,omitempty"`
	LocalControllerID string `json:"local_controller_id,omitempty"`
}

// AgentOperations returns discoverable shortcut operations mapping to UI endpoints.
// AgentRequest also accepts UI endpoints so the shortcut list is not a permission boundary.
func AgentOperations() []AgentOperation {
	object := func(fields map[string]string) map[string]any {
		properties := map[string]any{}
		for name, kind := range fields {
			if kind == "array" {
				properties[name] = map[string]any{"type": kind, "items": map[string]string{"type": "string"}}
			} else {
				properties[name] = map[string]string{"type": kind}
			}
		}
		return map[string]any{"type": "object", "properties": properties, "additionalProperties": false}
	}
	from := func(value any) map[string]any { return agentSchema(reflect.TypeOf(value)) }

	var ops []AgentOperation
	add := func(name, description, method, path string, schema map[string]any) {
		ops = append(ops, AgentOperation{Name: name, Description: description, Mutates: method != "GET", InputSchema: schema, method: method, path: path})
	}
	get := func(name, description, path string) { add(name, description, "GET", path, object(nil)) }
	post := func(name, description, path string, schema map[string]any) {
		add(name, description, "POST", path, schema)
	}
	get("status", "Environment readiness, network checks and current job", "/api/status")
	get("settings.get", "Read settings without proxy credentials", "/api/settings")
	post("settings.patch", "Merge specified fields under the operation lock; dry_run validates without writing", "/api/agent/settings", object(map[string]string{"patch": "object", "dry_run": "boolean"}))
	// Include the production Settings schema inside the patch field.
	ops[len(ops)-1].InputSchema["properties"].(map[string]any)["patch"] = from(core.Settings{})
	ops[len(ops)-1].InputSchema["properties"].(map[string]any)["patch"].(map[string]any)["properties"].(map[string]any)["exit_policy"] = object(map[string]string{"mode": "string", "scope": "string", "ip": "string", "country_code": "string", "region": "string", "city": "string"})
	post("settings.restore", "Restore the saved previous settings and restart the environment; inspect status and obtain permission to interrupt work first", "/api/restore", object(nil))
	get("proxy.status", "List source and node IDs without subscription URLs or node secrets", "/api/proxy")
	proxy := from(proxySchemaInput{})
	for _, action := range []string{"import", "refresh", "edit", "delete", "select", "route", "restart", "stop"} {
		post("proxy."+action, "Proxy operation; import creates a source, refresh updates an existing source. Read state before retrying. select/route applies the route", "/api/proxy/"+action, proxy)
	}
	get("guest.options", "Available guest systems and resumable installation state", "/api/environment/guest-systems")
	get("guest.match", "Inspect a host-matching clean image plan; pass key as clone_key and plan.host.system as guest_system to environment.start", "/api/environment/guest-systems/clone")
	post("guest.activate", "Activate an installed guest; controller may retire, reconnect afterwards", "/api/environment/guest-systems/activate", object(nil))
	get("initialization.status", "Read initial setup state", "/api/environment/initialization")
	post("initialization.set", "action: begin, install or complete; complete requires verified readiness", "/api/environment/initialization", object(map[string]string{"action": "string"}))
	post("environment.start", "Start or resume installation. Omit guest_system for an existing environment; use guest.options for supported choices", "/api/start", from(guestInstallSchemaInput{}))
	post("environment.stop", "Stop the environment and active terminals; preserves persistent data", "/api/stop", object(nil))
	get("environment.versions", "Read installed component and tool versions", "/api/environment/versions")
	post("environment.update", "Update guest components; may restart guest services", "/api/environment/update", object(nil))
	post("environment.tools", "Update tools to this build's versions", "/api/environment/tools", object(nil))
	get("resources.get", "Read platform resource limits and recommendations", "/api/environment/resources")
	post("resources.set", "Save allocation={automatic,memory_gib,cpus}; send {} separately to apply and restart", "/api/environment/resources", object(map[string]string{"allocation": "object"}))
	ops[len(ops)-1].InputSchema["properties"].(map[string]any)["allocation"] = object(map[string]string{"automatic": "boolean", "memory_gib": "integer", "cpus": "integer"})
	get("storage.get", "Read storage location and migration prerequisites", "/api/environment/storage")
	post("storage.set", "Migrate using the previous directory and has_environment value from storage.get; stops running tasks", "/api/environment/storage", object(map[string]string{"directory": "string", "previous": "string", "migrate": "boolean"}))
	post("network.check", "Run existing safety checks; may reopen networking when checks pass", "/api/safety/check", object(nil))
	post("network.pause", "Close external networking and persist pause intent", "/api/safety/close", object(nil))
	post("project.open", "Grant access only to a user-authorized directory; add=true remembers the grant", "/api/projects/open", object(map[string]string{"workspace": "string", "add": "boolean", "activate": "boolean"}))
	post("project.save", "Save a named project with user-authorized folders. For a new project, omit workspace; the first folder becomes its stable default directory. To edit, provide its existing workspace and keep that folder. Returns approval if macOS authorization is needed; retry the same request after approval", "/api/projects/save", from(core.ProjectGroup{}))
	post("project.remove", "Remove a project and revoke every bound folder share. Close its terminals, running sessions and editors first. Preserve files and history", "/api/projects/remove", object(map[string]string{"workspace": "string"}))
	post("project.refresh", "Linux guests only: forget cached names and attributes of project files so host-side changes show at once", "/api/projects/refresh", object(nil))

	get("appearance.get", "Read complete appearance and saved themes", "/api/appearance")
	post("appearance.set", "Save complete appearance using the workbench validator", "/api/appearance", from(appearanceSchemaInput{}))
	get("appearance.codex", "Read the same local Codex appearance import as the UI", "/api/appearance/codex")
	post("settings.probe", "Probe actual exit location for a complete settings draft", "/api/settings/probe", from(core.Settings{}))
	get("proxy.connections", "Inspect live proxy connections", "/api/proxy/connections")
	get("proxy.logs", "Inspect proxy logs", "/api/proxy/logs")
	post("proxy.delay", "Measure one proxy node", "/api/proxy/delay", object(map[string]string{"node_id": "string"}))
	add("guest.reselect", "Clear only the same unstarted installation the UI can reselect", "DELETE", "/api/environment/guest-systems", object(map[string]string{"id": "string"}))
	get("claude-accounts.get", "Read account roster, quotas and scheduling", "/api/claude-accounts")
	post("claude-accounts.change", "Apply the same join, cancel, update, scheduling, refresh and removal actions as the UI", "/api/claude-accounts", from(claudeAccountSchemaInput{}))
	get("mobile.get", "Inspect phone pairing", "/api/mobile-pair")
	post("mobile.pair", "Generate the same phone pairing invitation", "/api/mobile-pair", object(map[string]string{"admin": "string", "relay": "string"}))
	add("mobile.remove", "Remove the same paired device", "DELETE", "/api/mobile-pair", object(nil))
	get("tailscale.get", "Read guest private-network state", "/api/tailscale")
	for _, action := range []string{"install", "connect", "login", "disconnect", "logout", "add-key", "remove-key"} {
		schema := object(nil)
		if action == "add-key" || action == "remove-key" {
			schema = object(map[string]string{"key": "string"})
		}
		post("tailscale."+action, "Run the same Tailscale action as the workbench", "/api/tailscale/"+action, schema)
	}
	get("browser.preferences.get", "Read the browser homepage", "/api/browser/preferences")
	post("browser.preferences.set", "Apply and persist the browser homepage with the same rollback as the UI", "/api/browser/preferences", object(map[string]string{"browser_home_url": "string"}))
	get("browser.tabs", "Read browser tabs and state", "/api/browser/tabs")
	for _, action := range []string{"settings", "cookies", "extensions", "internal-page", "info", "new", "activate", "close", "navigate", "back", "forward", "reload", "editor", "editor-restart", "split"} {
		post("browser."+action, "Use the browser's existing workbench action", "/api/browser/"+action, from(browserSchemaInput{}))
	}
	get("favorites.get", "Read bookmarks and folders", "/api/favorites")
	post("favorites.change", "Save, move, reorder or delete using the same collection owner", "/api/favorites", from(core.FavoriteChange{}))
	get("terminals.get", "Read terminal sessions", "/api/terminals")
	post("terminals.create", "Create the same shell/Claude terminal as the UI", "/api/terminals", from(core.TerminalRequest{}))
	get("client.context", "Read the desktop connection generation; use desktop scope", "/api/client/context")
	get("client.hosts", "Read saved SSH hosts; use desktop scope", "/api/client/hosts")
	post("client.hosts.create", "Save an SSH host through the desktop store", "/api/client/hosts", from(remotehost.HostProfile{}))
	get("client.local-status", "Inspect local workload from the desktop chooser", "/api/client/local-status")
	for _, action := range []string{"candidate", "commit", "cancel", "disconnect", "local-stop"} {
		post("client."+action, "Use the desktop chooser's same explicit connection/candidate protocol", "/api/client/"+action, from(switchSchemaInput{}))
	}
	post("native.submit", "Queue an existing native bridge action or clientPreferences request for the desktop window; use desktop scope", "/api/agent/native", object(map[string]string{"request": "object", "connection_id": "string"}))

	get("diagnostics.status", "Read log collection status", "/api/diagnostics")
	return ops
}

// AgentError is the structured error payload returned by Agent* client calls.
type AgentError struct {
	Code       string `json:"code"`
	Message    string `json:"message"`
	NextAction string `json:"next_action"`
	Retryable  bool   `json:"retryable"`
	HTTPStatus int    `json:"http_status,omitempty"`
}

func (e *AgentError) Error() string { return e.Message }

func agentHTTPError(code int) *AgentError {
	e := &AgentError{Code: "request_rejected", Message: "Cage rejected the operation. Check the input and run doctor.", NextAction: "doctor", HTTPStatus: code}
	switch code {
	case http.StatusUnauthorized:
		e.Code = "authentication_failed"
		e.NextAction = "service.start"
	case http.StatusForbidden:
		e.Code = "user_action_required"
		e.Message = "This operation requires a local system or account action."
		e.NextAction = "open_desktop"
	case http.StatusConflict:
		e.Code = "state_conflict"
		e.Message = "The environment state does not permit this operation. Read status before retrying."
		e.NextAction = "status"
	case http.StatusGone:
		e.Code = "job_not_found"
		e.Message = "The original job is no longer available. Inspect state before submitting again."
		e.NextAction = "status"
	case http.StatusNotFound:
		e.Code = "unsupported_operation"
		e.Message = "This controller or guest does not support the operation."
		e.NextAction = "capabilities"
	case http.StatusTooManyRequests, http.StatusServiceUnavailable:
		e.Code = "service_busy"
		e.NextAction = "status"
		e.Retryable = true
	}
	return e
}

// AgentStartService starts only an absent service. It never hands off, upgrades
// or stops an existing controller as a side effect of an agent call.
func AgentStartService(ctx context.Context, configPath string) error {
	profile := filepath.Dir(configPath)
	c, err := core.ConnectController(profile)
	if err == nil {
		defer c.Close()
		return agentCheckController(c, configPath)
	}
	if !errors.Is(err, core.ErrControllerUnavailable) || !core.ControllerLockFree(profile) {
		return &AgentError{Code: "service_unavailable", Message: "The controller cannot be authenticated. Preserve its data and inspect diagnostics.", NextAction: "doctor"}
	}
	if err := core.StartController(configPath); err != nil {
		return &AgentError{Code: "service_start_failed", Message: "Cage could not start its controller.", NextAction: "doctor"}
	}
	timer := time.NewTicker(100 * time.Millisecond)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return &AgentError{Code: "service_start_timeout", Message: "The controller has not become ready. It may still be starting.", NextAction: "doctor", Retryable: true}
		case <-timer.C:
			c, err := core.ConnectController(profile)
			if err == nil {
				defer c.Close()
				return agentCheckController(c, configPath)
			}
		}
	}
}

func agentCheckController(c *core.ControllerClient, configPath string) error {
	want, err := core.CurrentController()
	if err != nil || !want.Matches(c.Launch.Controller) || c.Launch.DesktopGateway || c.Launch.ClientOnly {
		return &AgentError{Code: "controller_mismatch", Message: "Use the CLI shipped with the running workload. No controller was replaced.", NextAction: "open_desktop"}
	}
	if filepath.Clean(c.Launch.ConfigPath) != filepath.Clean(configPath) {
		return &AgentError{Code: "config_path_mismatch", Message: "This directory's controller uses a different configuration filename. Use its original absolute config path.", NextAction: "doctor"}
	}
	return nil
}

func agentConnect(ctx context.Context, configPath string) (*core.ControllerClient, error) {
	c, err := core.ConnectController(filepath.Dir(configPath))
	if err != nil {
		return nil, &AgentError{Code: "service_unavailable", Message: "The local Cage controller is unavailable. Run service.start or doctor.", NextAction: "service.start"}
	}
	fail := func(err error) (*core.ControllerClient, error) { c.Close(); return nil, err }
	if err := agentCheckController(c, configPath); err != nil {
		return fail(err)
	}
	u, _ := url.Parse(c.Launch.URL)
	code, err := c.CallContext(ctx, http.MethodPost, "/api/session", map[string]string{"token": u.Fragment}, nil)
	if err != nil || code != http.StatusOK {
		return fail(agentHTTPError(http.StatusUnauthorized))
	}
	c.SetTrustedViewCookie(u)
	return c, nil
}

// AgentCall invokes a named capability operation against the local controller.
func AgentCall(ctx context.Context, configPath, operation string, input json.RawMessage) (json.RawMessage, error) {
	return AgentCallTarget(ctx, configPath, AgentTarget{}, operation, input)
}

func agentValidateInput(input json.RawMessage, schema map[string]any) error {
	if len(input) == 0 {
		input = json.RawMessage(`{}`)
	}
	var value map[string]json.RawMessage
	if json.Unmarshal(input, &value) != nil || value == nil {
		return &AgentError{Code: "invalid_input", Message: "Expected one JSON object.", NextAction: "capabilities"}
	}
	properties := schema["properties"].(map[string]any)
	for key := range value {
		if _, ok := properties[key]; !ok {
			return &AgentError{Code: "invalid_input", Message: "Unknown input field; read the operation's input_schema.", NextAction: "capabilities"}
		}
	}
	return nil
}

// AgentJob queries the active job snapshot by 12-hex job ID.
func AgentJob(ctx context.Context, configPath, id string) (json.RawMessage, error) {
	if len(id) != 12 || strings.Trim(id, "0123456789abcdef") != "" {
		return nil, &AgentError{Code: "invalid_input", Message: "Expected a 12-character job id.", NextAction: "status"}
	}
	response, err := AgentRequest(ctx, configPath, AgentTarget{}, http.MethodGet, "/api/agent/jobs/"+id, nil, "application/json", "")
	return response.Data, err
}

// AgentRedact scrubs credential values from error/log/message/reason/*_error fields
// inside JSON payloads while preserving operational IDs and URLs.
func AgentRedact(data string) string {
	var value any
	if json.Unmarshal([]byte(data), &value) != nil {
		return diagnostics.Redact(data)
	}
	var clean func(any)
	clean = func(value any) {
		switch v := value.(type) {
		case map[string]any:
			for key, item := range v {
				if text, ok := item.(string); ok && (key == "error" || key == "log" || key == "message" || key == "reason" || strings.HasSuffix(key, "_error")) {
					v[key] = diagnostics.Redact(text)
				} else {
					clean(item)
				}
			}
		case []any:
			for _, item := range v {
				clean(item)
			}
		}
	}
	clean(value)
	body, _ := json.Marshal(value)
	return string(body)
}

// PatchSettingsRequest is the JSON payload accepted by POST /api/agent/settings.
type PatchSettingsRequest struct {
	Patch  map[string]json.RawMessage `json:"patch" binding:"required"`
	DryRun bool                       `json:"dry_run"`
}

// BrowserHomeResponse is returned when patching only browser_home_url.
type BrowserHomeResponse struct {
	BrowserHomeURL string `json:"browser_home_url"`
}

// RegisterRoutes mounts all agent job, settings, and native queue routes onto reg.
func (s *Service) RegisterRoutes(reg *openapi.Registry) {
	group := reg.Group("/api/agent")

	group.GET("/jobs/:id", openapi.Operation{
		OperationID: "agentGetJob",
		Summary:     "Read active workbench job snapshot by ID",
		Tags:        []string{"agent"},
		Response:    core.Job{},
		Errors:      []int{http.StatusGone},
	}, s.getJob)
	group.POST("/settings", openapi.Operation{
		OperationID: "agentPatchSettings",
		Summary:     "Validate or apply a partial settings patch",
		Tags:        []string{"agent"},
		Request:     PatchSettingsRequest{},
		Response:    core.Settings{},
		StatusCode:  http.StatusOK,
		Errors:      []int{http.StatusBadRequest, http.StatusConflict, http.StatusServiceUnavailable},
	}, s.patchSettings)

	s.registerNativeRoutes(group)
}

func (s *Service) getJob(c *gin.Context) {
	job := s.deps.Jobs.Snapshot()
	if job.ID == "" || job.ID != c.Param("id") {
		core.AbortError(c, http.StatusGone, "Original job no longer available")
		return
	}
	c.JSON(http.StatusOK, job)
}

func (s *Service) patchSettings(c *gin.Context) {
	var in PatchSettingsRequest
	if !core.ReadJSON(c, &in) {
		return
	}
	if home, ok := in.Patch["browser_home_url"]; ok && !in.DryRun {
		if len(in.Patch) != 1 {
			core.AbortError(c, http.StatusBadRequest, "Change browser_home_url through browser.preferences.set separately from environment settings")
			return
		}
		var value string
		if json.Unmarshal(home, &value) != nil {
			core.AbortError(c, http.StatusBadRequest, "Invalid browser_home_url")
			return
		}
		s.saveBrowserHome(c, value)
		return
	}
	if len(in.Patch) == 0 {
		core.AbortError(c, http.StatusBadRequest, "patch must contain at least one setting")
		return
	}
	propose := func() (core.SavedProfile, error) {
		old, err := core.LoadConfig(s.deps.Runtime.ConfigPath())
		if err != nil {
			return core.SavedProfile{}, err
		}
		p := s.deps.Prefs.GetPreferences()
		data, _ := json.Marshal(core.SettingsView(old, p))
		fields := map[string]json.RawMessage{}
		_ = json.Unmarshal(data, &fields)
		if err := MergeAgentSettings(fields, in.Patch); err != nil {
			return core.SavedProfile{}, err
		}
		data, _ = json.Marshal(fields)
		var input core.Settings
		d := json.NewDecoder(bytes.NewReader(data))
		d.DisallowUnknownFields()
		if d.Decode(&input) != nil {
			return core.SavedProfile{}, errors.New("unknown setting or invalid value")
		}
		if _, err := core.ValidateBrowserHome(input.BrowserHomeURL); err != nil {
			return core.SavedProfile{}, err
		}
		cfg, prefs, err := core.ProposedSettings(input, old, s.deps.Runtime.Profile())
		return core.SavedProfile{Config: cfg, Preferences: prefs}, err
	}
	// Validate even when a different job is running; the real mutation reloads
	// current settings only after acquiring the shared operation lock.
	v, err := propose()
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	if in.DryRun {
		c.JSON(http.StatusOK, core.SettingsView(v.Config, v.Preferences))
		return
	}
	s.deps.Jobs.Launch(c, "settings", func() error {
		v, err := propose()
		if err != nil {
			return err
		}
		return s.deps.Env.Apply(v, true)
	})
}

func (s *Service) saveBrowserHome(c *gin.Context, value string) {
	home, err := core.ValidateBrowserHome(value)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	if !s.deps.Runtime.OpTryLock() {
		core.AbortError(c, http.StatusConflict, "环境正在执行其他操作，请稍后保存")
		return
	}
	defer s.deps.Runtime.OpUnlock()
	if s.deps.Runtime.IsClosing() {
		core.AbortError(c, http.StatusServiceUnavailable, "服务正在关闭")
		return
	}
	previous := s.deps.Prefs.BrowserHomeURL()
	ready := s.deps.Runtime.IsReady()
	if ready && s.deps.Browser != nil {
		if err = s.deps.Browser.SetBrowserHome(c.Request.Context(), home); err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
	}
	if err = s.deps.Prefs.SaveBrowserHomeURL(home); err != nil {
		if ready && s.deps.Browser != nil {
			_ = s.deps.Browser.SetBrowserHome(c.Request.Context(), previous)
		}
		core.RequestError(c, s.logger, errors.New("保存浏览器设置失败，请重试"))
		return
	}
	c.JSON(http.StatusOK, BrowserHomeResponse{BrowserHomeURL: home})
}

// MergeAgentSettings recursively merges patch fields into current, preserving omitted anchors
// and rejecting explicit null values.
func MergeAgentSettings(current, patch map[string]json.RawMessage) error {
	for key, value := range patch {
		value = bytes.TrimSpace(value)
		if bytes.Equal(value, []byte("null")) {
			return errors.New("settings cannot be null")
		}
		var nested map[string]json.RawMessage
		if len(value) > 0 && value[0] == '{' && json.Unmarshal(value, &nested) == nil {
			existing := map[string]json.RawMessage{}
			_ = json.Unmarshal(current[key], &existing)
			if existing == nil {
				existing = map[string]json.RawMessage{}
			}
			if err := MergeAgentSettings(existing, nested); err != nil {
				return err
			}
			value, _ = json.Marshal(existing)
		}
		current[key] = value
	}
	return nil
}

func agentSchema(t reflect.Type) map[string]any {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch t.Kind() {
	case reflect.Struct:
		properties := map[string]any{}
		for i := 0; i < t.NumField(); i++ {
			f := t.Field(i)
			if f.PkgPath != "" {
				continue
			}
			if f.Anonymous {
				for name, schema := range agentSchema(f.Type)["properties"].(map[string]any) {
					properties[name] = schema
				}
				continue
			}
			name := strings.Split(f.Tag.Get("json"), ",")[0]
			if name != "" && name != "-" {
				properties[name] = agentSchema(f.Type)
			}
		}
		return map[string]any{"type": "object", "properties": properties, "additionalProperties": false}
	case reflect.Map:
		return map[string]any{"type": "object", "additionalProperties": agentSchema(t.Elem())}
	case reflect.Slice, reflect.Array:
		return map[string]any{"type": "array", "items": agentSchema(t.Elem())}
	case reflect.Bool:
		return map[string]any{"type": "boolean"}
	case reflect.Int, reflect.Int32, reflect.Int64, reflect.Uint, reflect.Uint32, reflect.Uint64:
		return map[string]any{"type": "integer"}
	case reflect.Float32, reflect.Float64:
		return map[string]any{"type": "number"}
	default:
		return map[string]any{"type": "string"}
	}
}
