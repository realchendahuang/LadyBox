package env

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/version"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// MaxDiagnosticBundle caps combined diagnostic bundle archives at 96 MiB.
const MaxDiagnosticBundle int64 = 96 << 20

// DiagnosticEventRequest describes POST /api/diagnostics/events.
type DiagnosticEventRequest struct {
	Source  string `json:"source"`
	Level   string `json:"level"`
	Message string `json:"message"`
}

// OKResponse is a standard boolean acknowledgement DTO.
type OKResponse struct {
	OK bool `json:"ok"`
}

func (s *Service) registerDiagnosticsRoutes(api *openapi.Group) {
	api.GET("/diagnostics", openapi.Operation{
		OperationID: "getDiagnostics",
		Summary:     "Get local diagnostic store size and summary metadata",
		Tags:        []string{"diagnostics"},
		Response:    diagnostics.Info{},
	}, s.handleDiagnosticStatus)
	api.POST("/diagnostics/events", openapi.Operation{
		OperationID: "recordDiagnosticEvent",
		Summary:     "Record a bounded frontend/react diagnostic event",
		Tags:        []string{"diagnostics"},
		Request:     DiagnosticEventRequest{},
		Response:    OKResponse{},
	}, s.handleDiagnosticEvent)
	api.GET("/diagnostics/export", openapi.Operation{
		OperationID: "exportDiagnostics",
		Summary:     "Export redacted host and guest diagnostics as a ZIP archive",
		Tags:        []string{"diagnostics"},
		ContentType: "application/zip",
	}, s.handleDiagnosticExport)
}

func (s *Service) publishDiagnostics(level, source, message string) {
	if s.deps.Events == nil {
		return
	}
	s.deps.Events.Publish(string(controlws.EventDiagnostics), controlws.DiagnosticsPayload{
		Level:   level,
		Source:  source,
		Message: diagnostics.Redact(message),
	})
}

func (s *Service) handleDiagnosticStatus(c *gin.Context) {
	info, err := s.store().Info()
	if err != nil {
		if s.log != nil {
			s.log.Error("read diagnostics store info failed", slog.Any("err", err))
		}
		core.AbortError(c, http.StatusInternalServerError, "无法读取诊断日志，请检查本机存储权限和剩余空间")
		return
	}
	c.JSON(http.StatusOK, info)
}

func (s *Service) handleDiagnosticEvent(c *gin.Context) {
	s.diagnosticRateMu.Lock()
	if time.Since(s.diagnosticWindow) > time.Minute {
		s.diagnosticWindow = time.Now()
		s.diagnosticCount = 0
	}
	s.diagnosticCount++
	permitted := s.diagnosticCount <= 60
	s.diagnosticRateMu.Unlock()
	if !permitted {
		core.AbortErrorCode(c, http.StatusTooManyRequests, "rate_limited", "诊断上报过于频繁")
		return
	}

	var event DiagnosticEventRequest
	if !core.ReadJSON(c, &event, 32<<10) {
		return
	}
	if event.Source != "frontend" && event.Source != "react" {
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_source", "日志来源无效")
		return
	}
	if err := s.store().Record(event.Level, event.Source, event.Message); err != nil {
		core.AbortErrorCode(c, http.StatusServiceUnavailable, "diagnostics_write_failed", "诊断日志写入失败")
		return
	}
	s.publishDiagnostics(event.Level, event.Source, event.Message)
	c.JSON(http.StatusOK, OKResponse{OK: true})
}

const guestDiagnosticCollectScript = `sudo python3 - <<'CAGE_DIAGNOSTIC_JOURNAL'
import json, subprocess, sys

units = [
    "ws-ide",
    "ws-display",
    "ws-window-manager",
    "ws-browser",
    "ws-audio",
    "lima-guestagent",
]
unit_status = {}
for u in units:
    try:
        res = subprocess.run(
            ["systemctl", "is-active", u],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=2,
        )
        state = res.stdout.decode("utf-8", "replace").strip()
        unit_status[u] = state if state else "unknown"
    except Exception:
        unit_status[u] = "unknown"

sections = [
    ("ws-ide", ["journalctl", "--namespace=workbench", "--no-pager", "-o", "short-iso", "-u", "ws-ide", "-n", "120", "--since", "14 days ago"], 32768),
    ("ws-display", ["journalctl", "--namespace=workbench", "--no-pager", "-o", "short-iso", "-u", "ws-display", "-n", "120", "--since", "14 days ago"], 32768),
    ("ws-window-manager", ["journalctl", "--namespace=workbench", "--no-pager", "-o", "short-iso", "-u", "ws-window-manager", "-n", "120", "--since", "14 days ago"], 32768),
    ("ws-browser", ["journalctl", "--namespace=workbench", "--no-pager", "-o", "short-iso", "-u", "ws-browser", "-n", "120", "--since", "14 days ago"], 32768),
    ("ws-audio", ["journalctl", "--namespace=workbench", "--no-pager", "-o", "short-iso", "-u", "ws-audio", "-n", "120", "--since", "14 days ago"], 32768),
    ("lima-guestagent", ["journalctl", "--no-pager", "-o", "short-iso", "-u", "lima-guestagent", "-n", "120", "--since", "14 days ago"], 32768),
    ("kernel-oom", ["journalctl", "-k", "--no-pager", "-o", "short-iso", "-g", "Out of memory|Killed process", "-n", "50", "--since", "14 days ago"], 16384),
]

def trim_section_body(body, cap):
    if cap <= 0:
        return b""
    if len(body) <= cap:
        return body
    marker = b"[section truncated]\n"
    raw_body = body[len(marker):] if body.startswith(marker) else body
    if cap <= len(marker):
        return raw_body[-cap:]
    tail_cap = cap - len(marker)
    trimmed = raw_body[-tail_cap:]
    _, sep, after = trimmed.partition(b"\n")
    if sep and after:
        trimmed = after
    return marker + trimmed

chunks = []
for name, cmd, section_cap in sections:
    try:
        res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=4)
        body = res.stdout or b""
        if not body:
            continue
        body = trim_section_body(body, section_cap)
        chunks.append((f"=== {name} ===\n".encode("utf-8"), body))
    except Exception:
        continue

def encode_payload(entries):
    text = b"\n".join(header + body for header, body in entries).decode("utf-8", "replace")
    return json.dumps({"units": unit_status, "logs": text}, ensure_ascii=False).encode("utf-8")

max_json_bytes = 491520
encoded = encode_payload(chunks)
if len(encoded) > max_json_bytes and chunks:
    # Keep all unit states intact and scale each log section's raw byte budget
    # using the measured UTF-8 JSON expansion ratio so heavy ANSI/emoji logs
    # never exceed the 480 KiB target or 512 KiB stdout ceiling.
    base_bytes = len(json.dumps({"units": unit_status, "logs": ""}, ensure_ascii=False).encode("utf-8"))
    target_log_bytes = max(0, max_json_bytes - base_bytes - 1024)
    caps = [len(body) for _, body in chunks]
    cur = chunks
    for _ in range(12):
        if len(encoded) <= max_json_bytes:
            break
        actual_log_bytes = max(1, len(encoded) - base_bytes)
        scale = (target_log_bytes / actual_log_bytes) * 0.92
        next_caps = []
        changed = False
        for cap in caps:
            new_cap = int(cap * scale)
            if new_cap >= cap and cap > 0:
                new_cap = cap - 1
            if new_cap < cap:
                changed = True
            next_caps.append(max(0, new_cap))
        caps = next_caps
        cur = [(header, trim_section_body(body, cap)) for (header, body), cap in zip(chunks, caps)]
        encoded = encode_payload(cur)
        if not changed or all(cap == 0 for cap in caps):
            break
    if len(encoded) > max_json_bytes:
        logs_bytes = b"\n".join(header + body for header, body in cur)
        while len(encoded) > max_json_bytes and logs_bytes:
            next_len = len(logs_bytes) // 2
            logs_bytes = logs_bytes[-next_len:] if next_len > 0 else b""
            encoded = json.dumps(
                {"units": unit_status, "logs": logs_bytes.decode("utf-8", "replace")},
                ensure_ascii=False,
            ).encode("utf-8")
sys.stdout.buffer.write(encoded)
CAGE_DIAGNOSTIC_JOURNAL`

type guestDiagnosticPayload struct {
	Units map[string]string `json:"units"`
	Logs  string            `json:"logs"`
}

func parseGuestDiagnosticOutput(raw []byte) (logs []byte, units map[string]string) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil
	}
	var payload guestDiagnosticPayload
	if json.Unmarshal(trimmed, &payload) == nil && (len(payload.Units) > 0 || payload.Logs != "") {
		cleanUnits := make(map[string]string, len(payload.Units))
		for k, v := range payload.Units {
			state := strings.TrimSpace(v)
			if len(state) > 32 {
				state = state[:32]
			}
			cleanUnits[k] = state
		}
		if payload.Logs != "" {
			return []byte(payload.Logs), cleanUnits
		}
		return nil, cleanUnits
	}
	return raw, nil
}

func providerSecretProfiles(profile string) []string {
	trimmed := strings.TrimSpace(profile)
	if trimmed == "" {
		return nil
	}
	clean := filepath.Clean(trimmed)
	dirs := []string{clean}
	if filepath.Base(clean) == "desktop-entry" {
		if parent := filepath.Dir(clean); parent != "" && parent != clean {
			dirs = append(dirs, parent)
		}
	}
	return dirs
}

// registerProfileProviderSecrets reads claude-providers.json read-only (refusing symlinks)
// and temporarily registers all saved custom provider API keys with diagnostics.RegisterSecretSource
// so offline or auxiliary diagnostic exports never leak non-sk- custom keys.
// When invoked under a desktop-entry/ subprofile, it also inspects the parent main profile.
func registerProfileProviderSecrets(profile string) func() {
	dirs := providerSecretProfiles(profile)
	if len(dirs) == 0 {
		return func() {}
	}
	seen := make(map[string]struct{})
	var secrets []string
	for _, dir := range dirs {
		path := filepath.Join(dir, "claude-providers.json")
		st, err := os.Lstat(path)
		if err != nil || !st.Mode().IsRegular() {
			continue
		}
		f, err := os.Open(path)
		if err != nil {
			continue
		}
		raw, readErr := io.ReadAll(io.LimitReader(f, 1<<20))
		_ = f.Close()
		if readErr != nil {
			continue
		}
		var store struct {
			Providers []struct {
				APIKey string `json:"api_key"`
			} `json:"providers"`
		}
		if json.Unmarshal(raw, &store) != nil {
			continue
		}
		for _, p := range store.Providers {
			if k := strings.TrimSpace(p.APIKey); len(k) >= 8 {
				if _, dup := seen[k]; !dup {
					seen[k] = struct{}{}
					secrets = append(secrets, k)
				}
			}
		}
	}
	if len(secrets) == 0 {
		return func() {}
	}
	ownerID := "diag-export:" + core.RandomToken()[:16]
	diagnostics.RegisterSecretSource(ownerID, secrets)
	return func() {
		diagnostics.UnregisterSecretSource(ownerID)
	}
}

// buildRedactedRuntimeStatus builds a strictly redacted runtime/status.json summary
// covering guest ws-* service states and providers/proxy/accounts metadata without
// any API keys, tokens, cookies, emails, hostnames, node names, or raw URLs.
func buildRedactedRuntimeStatus(
	profile string,
	configPath string,
	guestUnits map[string]string,
	envSummary map[string]any,
	safetySummary map[string]any,
	extras map[string]any,
) []byte {
	status := map[string]any{
		"environment": envSummary,
	}
	if len(guestUnits) > 0 {
		status["guest_services"] = guestUnits
	} else {
		status["guest_services"] = map[string]string{}
	}

	// 1. Providers redacted summary (no api_key, no base_url, no names/extra_env values).
	provSummary := map[string]any{
		"active_mode":              "subscription",
		"has_active_provider":      false,
		"provider_count":           0,
		"providers_with_key_count": 0,
	}
	if running, ok := extras["provider_bridge_running"].(bool); ok {
		provSummary["bridge_running"] = running
	}
	if errText, ok := extras["provider_bridge_error"].(string); ok && errText != "" {
		provSummary["bridge_error"] = diagnostics.Redact(errText)
	}
	if profile != "" {
		provPath := filepath.Join(profile, "claude-providers.json")
		if st, err := os.Lstat(provPath); err == nil && st.Mode().IsRegular() {
			if raw, err := os.ReadFile(provPath); err == nil {
				var ps struct {
					ActiveMode       string `json:"active_mode"`
					ActiveProviderID string `json:"active_provider_id"`
					Providers        []struct {
						ID          string `json:"id"`
						APIKey      string `json:"api_key"`
						AuthMode    string `json:"auth_mode"`
						NetworkMode string `json:"network_mode"`
						TargetKind  string `json:"target_kind"`
					} `json:"providers"`
				}
				if json.Unmarshal(raw, &ps) == nil {
					if ps.ActiveMode != "" {
						provSummary["active_mode"] = ps.ActiveMode
					}
					provSummary["provider_count"] = len(ps.Providers)
					withKey := 0
					for _, p := range ps.Providers {
						if strings.TrimSpace(p.APIKey) != "" {
							withKey++
						}
						if ps.ActiveProviderID != "" && p.ID == ps.ActiveProviderID {
							provSummary["has_active_provider"] = true
							provSummary["active_provider_target_kind"] = p.TargetKind
							provSummary["active_provider_network_mode"] = p.NetworkMode
							provSummary["active_provider_auth_mode"] = p.AuthMode
						}
					}
					provSummary["providers_with_key_count"] = withKey
				}
			}
		}
	}
	status["providers"] = provSummary

	// 2. Proxy redacted summary (counts/booleans/policy mode only; zero node IDs, names, or URLs).
	proxySummary := map[string]any{
		"configured":     false,
		"source_count":   0,
		"total_nodes":    0,
		"has_chain":      false,
		"listener_count": 0,
	}
	if profile != "" {
		if ps, err := managedproxy.Load(profile); err == nil {
			totalNodes := 0
			for _, src := range ps.Sources {
				totalNodes += len(src.Nodes)
			}
			proxySummary["configured"] = ps.Selected != ""
			proxySummary["source_count"] = len(ps.Sources)
			proxySummary["total_nodes"] = totalNodes
			proxySummary["has_chain"] = len(ps.Chain) > 1
			proxySummary["listener_count"] = len(ps.Listeners)
		}
	}
	if configPath != "" {
		if cfg, err := core.LoadConfig(configPath); err == nil {
			proxySummary["exit_policy_mode"] = cfg.ExitPolicy.Normalized().Mode
		}
	}
	for k, v := range safetySummary {
		proxySummary[k] = v
	}
	status["proxy"] = proxySummary

	// 3. Accounts redacted summary (counts/scheduling mode only; zero emails, labels, or IDs).
	acctSummary := map[string]any{
		"scheduling_mode":   "balanced",
		"total_count":       0,
		"enabled_count":     0,
		"ready_count":       0,
		"banned_count":      0,
		"archived_count":    0,
		"bound_exit_count":  0,
		"has_pending_login": false,
	}
	if profile != "" {
		acctPath := filepath.Join(profile, "claude-accounts.json")
		if st, err := os.Lstat(acctPath); err == nil && st.Mode().IsRegular() {
			if raw, err := os.ReadFile(acctPath); err == nil {
				var as struct {
					PendingLogin string `json:"pending_login"`
					Scheduling   struct {
						Mode string `json:"mode"`
					} `json:"scheduling"`
					Accounts []struct {
						Enabled       bool   `json:"enabled"`
						Status        string `json:"status"`
						Banned        bool   `json:"banned"`
						Archived      bool   `json:"archived"`
						BoundExitNode string `json:"bound_exit_node"`
					} `json:"accounts"`
				}
				if json.Unmarshal(raw, &as) == nil {
					if as.Scheduling.Mode != "" {
						acctSummary["scheduling_mode"] = as.Scheduling.Mode
					}
					acctSummary["total_count"] = len(as.Accounts)
					acctSummary["has_pending_login"] = strings.TrimSpace(as.PendingLogin) != ""
					enabledCount, readyCount, bannedCount, archivedCount, boundCount := 0, 0, 0, 0, 0
					for _, a := range as.Accounts {
						if a.Enabled {
							enabledCount++
						}
						if a.Status == "ready" {
							readyCount++
						}
						if a.Banned {
							bannedCount++
						}
						if a.Archived {
							archivedCount++
						}
						if strings.TrimSpace(a.BoundExitNode) != "" {
							boundCount++
						}
					}
					acctSummary["enabled_count"] = enabledCount
					acctSummary["ready_count"] = readyCount
					acctSummary["banned_count"] = bannedCount
					acctSummary["archived_count"] = archivedCount
					acctSummary["bound_exit_count"] = boundCount
				}
			}
		}
	}
	status["accounts"] = acctSummary

	raw, err := json.MarshalIndent(status, "", "  ")
	if err != nil {
		return nil
	}
	return raw
}

func validDiagnosticExportFetchSite(r *http.Request) bool {
	if r == nil {
		return true
	}
	for _, raw := range r.Header.Values("Sec-Fetch-Site") {
		site := strings.TrimSpace(raw)
		if site == "" {
			continue
		}
		if !strings.EqualFold(site, "same-origin") && !strings.EqualFold(site, "none") {
			return false
		}
	}
	return true
}

func (s *Service) handleDiagnosticExport(c *gin.Context) {
	if !validDiagnosticExportFetchSite(c.Request) {
		core.AbortErrorCode(c, http.StatusForbidden, "origin_refused", "Origin refused")
		return
	}
	if !s.diagnosticMu.TryLock() {
		core.AbortErrorCode(c, http.StatusConflict, "export_busy", "正在导出另一份诊断包，请稍候")
		return
	}
	defer s.diagnosticMu.Unlock()
	defer registerProfileProviderSecrets(s.profile)()

	guestState := "environment unavailable"
	var guest []byte
	var guestUnits map[string]string
	if s.StorageRecoveryStatus().Required {
		guestState = "environment storage recovery pending"
	} else if s.IsVMRunning() {
		ctx, cancel := context.WithTimeout(c.Request.Context(), 12*time.Second)
		defer cancel()
		rawGuest, err := s.GuestControlWithLimit(ctx, guestDiagnosticCollectScript, "", diagnosticGuestControlLimit)
		if err != nil {
			guest = nil
			guestState = "guest collection failed"
		} else {
			guest, guestUnits = parseGuestDiagnosticOutput(rawGuest)
			guestState = "collected per-service workbench/audio/guestagent logs and unit states (max 256 KiB)"
		}
	}
	envSummary := map[string]any{
		"controller_online":         true,
		"ready":                     s.IsReady(),
		"vm_running":                s.IsVMRunning(),
		"storage_recovery_required": s.StorageRecoveryStatus().Required,
		"guest_update_required":     s.IsGuestUpdateRequired(),
	}
	safetySummary := map[string]any{}
	if s.deps.Safety != nil {
		safetySummary["network_paused"] = s.deps.Safety.NetworkPaused()
		safetySummary["proxy_network_lost"] = s.deps.Safety.ProxyNetworkLost()
	}
	var extras map[string]any
	if s.deps.DiagnosticRuntimeExtras != nil {
		extras = s.deps.DiagnosticRuntimeExtras()
	}
	runtimeStatus := buildRedactedRuntimeStatus(s.profile, s.configPath, guestUnits, envSummary, safetySummary, extras)
	var bundle bytes.Buffer
	if err := s.store().ExportWithOptions(&bundle, version.Version, diagnostics.ExportOptions{
		GuestLogs:     guest,
		GuestState:    guestState,
		RuntimeStatus: runtimeStatus,
	}); err != nil {
		if s.log != nil {
			s.log.Error("export diagnostics archive failed", slog.Any("err", err))
		}
		core.AbortError(c, http.StatusInternalServerError, "诊断包生成失败，请检查存储权限和剩余空间")
		return
	}
	c.Header("Content-Disposition", `attachment; filename="ladybox-diagnostics.zip"`)
	c.Data(http.StatusOK, "application/zip", bundle.Bytes())
}

// ExportDiagnostics works without a running controller. A reachable
// controller authenticates through the native launch ticket; offline recovery
// exports host logs only. No raw configuration is exported.
func ExportDiagnostics(configPath, destination string) error {
	return ExportDiagnosticsForConnection(configPath, "", destination)
}

// ExportDiagnosticsForConnection exports diagnostics for a specific desktop connection ID.
func ExportDiagnosticsForConnection(configPath, connectionID, destination string) error {
	return exportDiagnostics(configPath, connectionID, destination)
}

func exportDiagnostics(configPath, connectionID, destination string) error {
	if !filepath.IsAbs(destination) {
		return errors.New("请选择本机绝对保存路径")
	}
	profile := filepath.Dir(configPath)
	cleanProfile := filepath.Clean(profile)
	isDesktopEntry := filepath.Base(cleanProfile) == "desktop-entry"
	workloadProfile := profile
	workloadConfigPath := configPath
	if isDesktopEntry {
		workloadProfile = filepath.Dir(cleanProfile)
		workloadConfigPath = filepath.Join(workloadProfile, "config.json")
	}
	isLocalDesktopConnection := isDesktopEntry
	if !isLocalDesktopConnection && core.IsValidRemoteInstanceID(connectionID) {
		if st, statErr := os.Stat(filepath.Join(profile, "desktop-entry")); statErr == nil && st.IsDir() {
			isLocalDesktopConnection = true
		}
	}
	defer registerProfileProviderSecrets(profile)()
	store := diagnostics.New(workloadProfile)
	dir := filepath.Dir(destination)
	f, err := os.CreateTemp(dir, ".cage-diagnostics-*.zip")
	if err != nil {
		return err
	}
	temp := f.Name()
	defer func() { _ = os.Remove(temp) }()
	if err = host.ProtectFile(temp); err != nil {
		_ = f.Close()
		return err
	}
	shouldMergeDesktop := true
	export := func() error {
		c, e := core.ConnectController(profile)
		if e != nil {
			if connectionID != "" && connectionID != "local" && !isLocalDesktopConnection {
				return errors.New("远程连接不可用，无法导出云端诊断包")
			}
			if e := store.ImportLegacy(workloadProfile); e != nil {
				return e
			}
			envSummary := map[string]any{
				"controller_online": false,
				"ready":             false,
				"vm_running":        false,
			}
			guestState := "controller unavailable or invalid; host logs only"
			if isLocalDesktopConnection {
				envSummary["desktop_gateway_unavailable"] = true
				guestState = "desktop gateway unavailable; host logs only"
			}
			runtimeStatus := buildRedactedRuntimeStatus(workloadProfile, workloadConfigPath, nil, envSummary, nil, nil)
			return store.ExportWithOptions(f, version.Version, diagnostics.ExportOptions{
				GuestState:    guestState,
				RuntimeStatus: runtimeStatus,
			})
		}
		defer c.Close()
		if isDesktopEntry {
			// Online serve-desktop responses already embed desktop/ logs via AddDesktopDiagnosticResponse.
			shouldMergeDesktop = false
		}
		parsed, e := url.Parse(c.Launch.URL)
		if e != nil {
			return e
		}
		ticket := parsed.Fragment
		code, e := c.Call(http.MethodPost, "/api/session", map[string]string{"token": ticket}, nil)
		if e != nil || code != http.StatusOK {
			return errors.New("无法创建诊断导出会话，请重新打开 LadyBox")
		}
		if _, err := c.BindConnection(connectionID); err != nil {
			return err
		}
		c.Client.Timeout = 30 * time.Second
		req, err := http.NewRequest(http.MethodGet, c.Origin+"/api/diagnostics/export", nil)
		if err != nil {
			return err
		}
		response, e := c.Client.Do(req)
		if e != nil {
			return e
		}
		defer func() { _ = response.Body.Close() }()
		if response.StatusCode != http.StatusOK {
			return errors.New("诊断包导出未完成，请重新打开 LadyBox 后重试")
		}
		if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(response.Header.Get("Content-Type"))), "application/zip") {
			return errors.New("当前后台尚不支持诊断导出，请重启应用")
		}
		n, e := io.Copy(f, io.LimitReader(response.Body, MaxDiagnosticBundle+1))
		if n > MaxDiagnosticBundle {
			return errors.New("诊断包超过允许大小")
		}
		return e
	}
	err = export()
	if err == nil && shouldMergeDesktop {
		err = addDesktopDiagnosticFile(f, workloadProfile)
	}
	if err == nil {
		err = f.Sync()
	}
	err = errors.Join(err, f.Close())
	if err != nil {
		return err
	}
	archive, err := zip.OpenReader(temp)
	if err != nil {
		return errors.New("诊断包未完整生成，请重新导出")
	}
	_ = archive.Close()
	// Never follow a destination symlink or replace a directory.
	if st, e := os.Lstat(destination); e == nil && !st.Mode().IsRegular() {
		return errors.New("请选择普通文件作为保存位置")
	}
	return os.Rename(temp, destination)
}

// DiagnosticResponse preserves streaming and WebSocket hijacking while recording status codes.
type DiagnosticResponse struct {
	http.ResponseWriter
	Status int
}

// Unwrap exposes the underlying ResponseWriter for standard net/http controllers.
func (w *DiagnosticResponse) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// WriteHeader captures the HTTP status code on first write.
func (w *DiagnosticResponse) WriteHeader(status int) {
	if w.Status == 0 {
		w.Status = status
	}
	w.ResponseWriter.WriteHeader(status)
}

// Write records a default 200 status if WriteHeader was not called explicitly.
func (w *DiagnosticResponse) Write(b []byte) (int, error) {
	if w.Status == 0 {
		w.Status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

// Flush flushes buffered response data to the client.
func (w *DiagnosticResponse) Flush() { _ = http.NewResponseController(w.ResponseWriter).Flush() }

// Hijack transfers the underlying network connection for WebSocket upgrades.
func (w *DiagnosticResponse) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return http.NewResponseController(w.ResponseWriter).Hijack()
}
