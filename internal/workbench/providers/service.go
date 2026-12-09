package providers

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

var _ core.ProviderController = (*Service)(nil)

// Deps supplies host, guest, IDE, and optional test hooks for the providers domain service.
type Deps struct {
	Runtime         core.RuntimeContext
	Guest           core.GuestExecutor
	IDE             core.IDEProviderHost
	Events          core.EventPublisher
	Logger          *slog.Logger
	WorkbenchOrigin string
	IDEOrigin       string
	NetworkPaused   func() bool
	EgressGateCheck EgressGateCheck

	// Optional test hooks & cross-domain callbacks.
	OnProviderSessionSwitch func(activeMode, activeProviderID string)
	ProxyResolver           ProxyResolver
	IPLookup                IPLookupFunc
	TLSConfig               *tls.Config
	TunnelStarter           TunnelStarter
	Now                     func() time.Time
}

// Service manages custom Claude Code provider profiles, host-side single-origin
// credential-injecting reverse proxy bridging, connectivity/model probing, and guest sync.
type Service struct {
	deps       Deps
	logger     *slog.Logger
	bridge     *HostBridge
	proxyCache *proxyResolveCache

	opMu sync.Mutex // Serializes bridge/guest activate, deactivate, and ensure transitions.

	mu                        sync.Mutex
	secretSourceID            string
	state                     StoreState
	workbenchOrigin           string
	ideOrigin                 string
	guestSyncedID             string
	guestSyncedToken          string
	guestSyncedDigest         string
	lastBridgeTokenByProvider map[string]string
	lastGuestDigestByProvider map[string]string
	subscriptionReconciled    bool
	closed                    bool
}

func (s *Service) syncDiagnosticSecretsLocked() {
	if s.secretSourceID == "" {
		return
	}
	secrets := make([]string, 0, len(s.state.Providers))
	for _, p := range s.state.Providers {
		if k := strings.TrimSpace(p.APIKey); len(k) >= 8 {
			secrets = append(secrets, k)
		}
	}
	diagnostics.RegisterSecretSource(s.secretSourceID, secrets)
}

// New constructs a providers domain Service and loads persisted profiles from ~/.ladybox/claude-providers.json.
func New(deps Deps) *Service {
	logger := deps.Logger
	if logger == nil {
		logger = core.NewDomainLogger(nil, "providers")
	}
	wbOrigin := strings.TrimSpace(deps.WorkbenchOrigin)
	if wbOrigin == "" && deps.Runtime != nil {
		wbOrigin = strings.TrimSpace(deps.Runtime.Origin())
	}

	s := &Service{
		deps:                      deps,
		logger:                    logger,
		proxyCache:                &proxyResolveCache{},
		secretSourceID:            "providers:" + core.RandomToken()[:16],
		workbenchOrigin:           wbOrigin,
		ideOrigin:                 strings.TrimSpace(deps.IDEOrigin),
		lastBridgeTokenByProvider: make(map[string]string),
		lastGuestDigestByProvider: make(map[string]string),
	}
	s.state = loadStoreStateWithLogger(s.profile(), logger)
	s.syncDiagnosticSecretsLocked()

	proxyResolver := deps.ProxyResolver
	useHASockEgress := false
	if proxyResolver == nil {
		useHASockEgress = true
		proxyResolver = func(ctx context.Context) (*url.URL, bool, error) {
			return s.proxyCache.Resolve(ctx, s.profile(), s.configPath(), deps.NetworkPaused, deps.EgressGateCheck)
		}
	}

	s.bridge = newHostBridge(hostBridgeOptions{
		Logger:          logger,
		Guest:           deps.Guest,
		Runtime:         deps.Runtime,
		ProxyResolver:   proxyResolver,
		UseHASockEgress: useHASockEgress,
		NetworkPaused:   deps.NetworkPaused,
		EgressGateCheck: deps.EgressGateCheck,
		IPLookup:        deps.IPLookup,
		TLSConfig:       deps.TLSConfig,
		TunnelStarter:   deps.TunnelStarter,
		ForbiddenPorts:  s.forbiddenLoopbackPorts,
	})
	return s
}

// Close permanently stops the host bridge and SSH reverse tunnel.
func (s *Service) Close() error {
	s.opMu.Lock()
	defer s.opMu.Unlock()
	s.mu.Lock()
	s.closed = true
	s.guestSyncedID = ""
	s.guestSyncedToken = ""
	s.guestSyncedDigest = ""
	clear(s.lastBridgeTokenByProvider)
	clear(s.lastGuestDigestByProvider)
	secretID := s.secretSourceID
	s.mu.Unlock()
	s.proxyCache.Invalidate()
	diagnostics.UnregisterSecretSource(secretID)
	if s.bridge != nil {
		return s.bridge.Close()
	}
	return nil
}

// StopBridgeAndResetSync tears down the active host bridge listener and SSH reverse
// tunnel and resets guest sync state when the VM stops or restarts.
// It intentionally retains in-memory lastBridgeTokenByProvider so a fast VM suspend/resume
// can re-bind the same token without restarting guest ws-ide or breaking surviving terminals.
func (s *Service) StopBridgeAndResetSync() {
	s.opMu.Lock()
	defer s.opMu.Unlock()
	s.proxyCache.Invalidate()
	if s.bridge != nil {
		s.bridge.Stop()
	}
	s.mu.Lock()
	s.guestSyncedID = ""
	s.guestSyncedToken = ""
	s.guestSyncedDigest = ""
	s.subscriptionReconciled = false
	s.mu.Unlock()
}

// CloseIdleConnections drops pooled upstream HTTP connections (e.g. after exit-node switch)
// and invalidates the short-TTL managed proxy resolution cache.
func (s *Service) CloseIdleConnections() {
	s.proxyCache.Invalidate()
	if s.bridge != nil {
		s.bridge.CloseIdleConnections()
	}
}

// SetWorkbenchOrigin updates the workbench controller origin so loopback self-dial guards stay current.
func (s *Service) SetWorkbenchOrigin(origin string) {
	s.mu.Lock()
	s.workbenchOrigin = strings.TrimSpace(origin)
	s.mu.Unlock()
}

// SetIDEOrigin updates the IDE loopback origin for self-dial protection.
func (s *Service) SetIDEOrigin(origin string) {
	s.mu.Lock()
	s.ideOrigin = strings.TrimSpace(origin)
	s.mu.Unlock()
}

// Bridge returns the underlying HostBridge (primarily for tests and diagnostics).
func (s *Service) Bridge() *HostBridge {
	return s.bridge
}

func (s *Service) now() time.Time {
	if s.deps.Now != nil {
		return s.deps.Now()
	}
	return time.Now()
}

func (s *Service) profile() string {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.Profile()
	}
	return ""
}

func (s *Service) configPath() string {
	if s.deps.Runtime != nil {
		return s.deps.Runtime.ConfigPath()
	}
	return ""
}

func (s *Service) vmRunning() bool {
	if s.deps.Runtime == nil {
		return s.deps.Guest != nil
	}
	return s.deps.Runtime.IsVMRunning()
}

// providerGuestDigest hashes only fields that affect guest-side settings.json / ide-account.env.
// Changes to host-only fields (Name, BaseURL within same Anthropic/non-Anthropic class, APIKey,
// NetworkMode, IconKey, CachedModels) keep this digest identical and can hot-swap in 0ms without
// restarting guest ws-ide.
func providerGuestDigest(p StoredProvider) string {
	h := sha256.New()
	writeField := func(k, v string) {
		_, _ = h.Write([]byte(k))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write([]byte(v))
		_, _ = h.Write([]byte{0})
	}
	writeField("id", p.ID)
	writeField("auth_mode", p.AuthMode)
	writeField("is_anthropic_official", strconv.FormatBool(IsAnthropicOfficialHost(p.BaseURL)))
	writeField("default_model", p.DefaultModel)
	writeField("opus_model", p.OpusModel)
	writeField("sonnet_model", p.SonnetModel)
	writeField("haiku_model", p.HaikuModel)
	writeField("small_fast_model", p.SmallFastModel)
	writeField("disable_nonessential", strconv.FormatBool(p.DisableNonessentialTraffic))
	if len(p.ExtraEnv) > 0 {
		keys := make([]string, 0, len(p.ExtraEnv))
		for k := range p.ExtraEnv {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			writeField("env:"+k, p.ExtraEnv[k])
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

func providerSyncDigest(p StoredProvider) string {
	h := sha256.New()
	writeField := func(k, v string) {
		_, _ = h.Write([]byte(k))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write([]byte(v))
		_, _ = h.Write([]byte{0})
	}
	writeField("id", p.ID)
	writeField("base_url", p.BaseURL)
	writeField("auth_mode", p.AuthMode)
	writeField("network_mode", p.NetworkMode)
	writeField("target_kind", p.TargetKind)
	writeField("api_key", p.APIKey)
	writeField("default_model", p.DefaultModel)
	writeField("opus_model", p.OpusModel)
	writeField("sonnet_model", p.SonnetModel)
	writeField("haiku_model", p.HaikuModel)
	writeField("small_fast_model", p.SmallFastModel)
	writeField("disable_nonessential", strconv.FormatBool(p.DisableNonessentialTraffic))
	if len(p.ExtraEnv) > 0 {
		keys := make([]string, 0, len(p.ExtraEnv))
		for k := range p.ExtraEnv {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			writeField("env:"+k, p.ExtraEnv[k])
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

func readBoundedFile(path string, maxBytes int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, maxBytes))
}

func readControlFilePorts(controlJSONPath string, addPort func(int)) {
	raw, err := readBoundedFile(controlJSONPath, 64<<10)
	if err != nil {
		return
	}
	var cf core.ControlFile
	if json.Unmarshal(raw, &cf) != nil {
		return
	}
	addPort(cf.Port)
	addPort(cf.IDEPort)
	addPort(parseOriginPort(cf.IDEOrigin))
}

func readInstanceSSHPorts(instDir string, addPort func(int)) {
	if strings.TrimSpace(instDir) == "" {
		return
	}
	if raw, err := readBoundedFile(filepath.Join(instDir, "ssh.config"), 64<<10); err == nil {
		scanner := bufio.NewScanner(bytes.NewReader(raw))
		for scanner.Scan() {
			fields := strings.Fields(scanner.Text())
			if len(fields) == 2 && strings.EqualFold(fields[0], "Port") {
				if p, convErr := strconv.Atoi(fields[1]); convErr == nil {
					addPort(p)
				}
			}
		}
	}
	if raw, err := readBoundedFile(filepath.Join(instDir, "vz.json"), 256<<10); err == nil {
		var vzCfg struct {
			SSHLocalPort int `json:"ssh_local_port"`
		}
		if json.Unmarshal(raw, &vzCfg) == nil {
			addPort(vzCfg.SSHLocalPort)
		}
	}
	if raw, err := readBoundedFile(filepath.Join(instDir, "lima.yaml"), 256<<10); err == nil {
		scanner := bufio.NewScanner(bytes.NewReader(raw))
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if rest, ok := strings.CutPrefix(line, "localPort:"); ok {
				rest = strings.TrimSpace(strings.Split(rest, "#")[0])
				if p, convErr := strconv.Atoi(rest); convErr == nil {
					addPort(p)
				}
			}
		}
	}
}

func (s *Service) forbiddenLoopbackPorts() []int {
	s.mu.Lock()
	wb := s.workbenchOrigin
	ide := s.ideOrigin
	s.mu.Unlock()
	if wb == "" && s.deps.Runtime != nil {
		wb = s.deps.Runtime.Origin()
	}
	seen := make(map[int]bool, 16)
	var ports []int
	addPort := func(p int) {
		if p > 0 && p <= 65535 && !seen[p] {
			seen[p] = true
			ports = append(ports, p)
		}
	}
	addPort(GuestBridgePort)
	addPort(parseOriginPort(wb))
	addPort(parseOriginPort(ide))
	if s.bridge != nil {
		addPort(s.bridge.HostPort())
	}
	prof := strings.TrimSpace(s.profile())
	cfgPath := strings.TrimSpace(s.configPath())
	if prof != "" {
		readControlFilePorts(filepath.Join(prof, "control.json"), addPort)
		if filepath.Base(prof) == "desktop-entry" {
			parentProf := filepath.Dir(prof)
			readControlFilePorts(filepath.Join(parentProf, "control.json"), addPort)
			if store, err := managedproxy.Load(parentProf); err == nil {
				addPort(store.Port)
				for _, l := range store.Listeners {
					addPort(l.Port)
				}
			}
		} else {
			readControlFilePorts(filepath.Join(prof, "desktop-entry", "control.json"), addPort)
		}
		if store, err := managedproxy.Load(prof); err == nil {
			addPort(store.Port)
			for _, l := range store.Listeners {
				addPort(l.Port)
			}
		}
		if entries, err := os.ReadDir(filepath.Join(prof, "state", "lima")); err == nil {
			for _, ent := range entries {
				if ent.IsDir() && !strings.HasPrefix(ent.Name(), "_") {
					readInstanceSSHPorts(filepath.Join(prof, "state", "lima", ent.Name()), addPort)
				}
			}
		}
	}
	if cfgPath != "" {
		desktopControl := filepath.Join(filepath.Dir(core.DesktopConfigPath(cfgPath)), "control.json")
		readControlFilePorts(desktopControl, addPort)
		if cfg, err := core.LoadConfig(cfgPath); err == nil && strings.TrimSpace(cfg.ProxyURL) != "" {
			addPort(parseOriginPort(cfg.ProxyURL))
		}
	}
	if s.deps.Guest != nil {
		readInstanceSSHPorts(s.deps.Guest.InstanceDir(), addPort)
	}
	return ports
}

func (s *Service) proxyResolver() ProxyResolver {
	if s.deps.ProxyResolver != nil {
		return s.deps.ProxyResolver
	}
	return func(ctx context.Context) (*url.URL, bool, error) {
		return s.proxyCache.Resolve(ctx, s.profile(), s.configPath(), s.deps.NetworkPaused, s.deps.EgressGateCheck)
	}
}

func (s *Service) notifyProviderSessionSwitch(activeMode, activeProviderID string) {
	if s.deps.OnProviderSessionSwitch != nil {
		s.deps.OnProviderSessionSwitch(activeMode, activeProviderID)
	}
}

func (s *Service) findProviderLocked(id string) (int, StoredProvider, bool) {
	for i, p := range s.state.Providers {
		if p.ID == id {
			return i, p.clone(), true
		}
	}
	return -1, StoredProvider{}, false
}

// List returns the redacted provider catalog, built-in presets, active mode, and bridge status.
func (s *Service) List() ProvidersListResponse {
	s.mu.Lock()
	mode := s.state.ActiveMode
	activeID := s.state.ActiveProviderID
	views := make([]ProviderView, 0, len(s.state.Providers))
	for _, p := range s.state.Providers {
		views = append(views, p.ToView())
	}
	s.mu.Unlock()

	if mode != ModeProvider || activeID == "" {
		mode = ModeSubscription
		activeID = ""
	}
	running, bridgeErr := s.bridge.Status()
	return ProvidersListResponse{
		ActiveMode:       mode,
		ActiveProviderID: activeID,
		BridgeRunning:    running,
		BridgeError:      bridgeErr,
		Providers:        views,
		Presets:          BuiltinPresets(),
	}
}

// ActiveProvider implements core.ProviderController, returning sanitized runtime info
// for the currently active custom provider (never exposing the raw upstream API key).
func (s *Service) ActiveProvider() core.ActiveProviderInfo {
	s.mu.Lock()
	if s.state.ActiveMode != ModeProvider || s.state.ActiveProviderID == "" {
		s.mu.Unlock()
		return core.ActiveProviderInfo{}
	}
	_, p, ok := s.findProviderLocked(s.state.ActiveProviderID)
	s.mu.Unlock()
	if !ok {
		return core.ActiveProviderInfo{}
	}
	running, _ := s.bridge.Status()
	tok := s.bridge.ActiveToken()
	var envMap map[string]string
	if tok != "" {
		envMap = p.BuildGuestEnv(tok)
	}
	return core.ActiveProviderInfo{
		Active:         true,
		ID:             p.ID,
		Name:           p.Name,
		Model:          p.EffectiveDisplayModel(),
		GuestConfigDir: p.GuestConfigSubdir(),
		BridgeBaseURL:  GuestBridgeBaseURL,
		Env:            envMap,
		BridgeRunning:  running,
	}
}

func (s *Service) validateUpsertRequest(req ProviderUpsertRequest, existing *StoredProvider) (StoredProvider, ParsedTarget, error) {
	name := strings.TrimSpace(req.Name)
	if name == "" {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: "请填写供应商名称"}
	}
	if len([]rune(name)) > 64 {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: "供应商名称不能超过 64 个字符"}
	}
	if strings.ContainsAny(name, "\r\n\x00") {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: "供应商名称包含非法控制字符"}
	}

	target, err := ParseAndValidateBaseURL(req.BaseURL, s.forbiddenLoopbackPorts()...)
	if err != nil {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}
	authMode, err := NormalizeAuthMode(req.AuthMode)
	if err != nil {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}
	rawNetworkMode := strings.TrimSpace(req.NetworkMode)
	presetID := strings.TrimSpace(req.PresetID)
	var matchedPreset ProviderPreset
	hasMatchedPreset := false
	if presetID != "" {
		matchedPreset, hasMatchedPreset = presetByID(presetID)
	}
	if rawNetworkMode == "" && existing == nil && hasMatchedPreset && matchedPreset.DefaultNetworkMode != "" {
		rawNetworkMode = matchedPreset.DefaultNetworkMode
	}
	networkMode, err := NormalizeNetworkMode(rawNetworkMode)
	if err != nil {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}
	if target.Kind == TargetKindLoopback {
		networkMode = NetworkModeDirect
	}

	defModel, err := ValidateModelField("默认模型", req.DefaultModel)
	if err != nil {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}
	opusModel, err := ValidateModelField("Opus 模型", req.OpusModel)
	if err != nil {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}
	sonnetModel, err := ValidateModelField("Sonnet 模型", req.SonnetModel)
	if err != nil {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}
	haikuModel, err := ValidateModelField("Haiku 模型", req.HaikuModel)
	if err != nil {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}
	smallFastModel, err := ValidateModelField("轻量快速模型", req.SmallFastModel)
	if err != nil {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}
	var extraEnv map[string]string
	if existing != nil && req.ExtraEnv == nil {
		extraEnv = maps.Clone(existing.ExtraEnv)
	} else if existing == nil && req.ExtraEnv == nil && hasMatchedPreset && len(matchedPreset.DefaultExtraEnv) > 0 {
		extraEnv = maps.Clone(matchedPreset.DefaultExtraEnv)
	} else {
		extraEnv, err = ValidateExtraEnv(req.ExtraEnv)
		if err != nil {
			return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: err.Error()}
		}
	}

	rawKey := strings.TrimSpace(req.APIKey)
	if strings.ContainsAny(rawKey, "\r\n\x00") {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: "API Key 不能包含换行或控制字符"}
	}
	if len(rawKey) > 4096 {
		return StoredProvider{}, ParsedTarget{}, httpError{status: http.StatusBadRequest, message: "API Key 长度超出限制"}
	}

	iconKey := strings.TrimSpace(req.IconKey)
	if iconKey == "" && hasMatchedPreset {
		iconKey = matchedPreset.IconKey
	}
	if iconKey == "" {
		if target.Kind == TargetKindLoopback {
			iconKey = "local"
		} else {
			iconKey = "custom"
		}
	}

	nowStr := s.now().UTC().Format(time.RFC3339)
	out := StoredProvider{
		PresetID:                   presetID,
		IconKey:                    iconKey,
		Name:                       name,
		BaseURL:                    target.NormalizedURL,
		AuthMode:                   authMode,
		NetworkMode:                networkMode,
		TargetKind:                 target.Kind,
		DefaultModel:               defModel,
		OpusModel:                  opusModel,
		SonnetModel:                sonnetModel,
		HaikuModel:                 haikuModel,
		SmallFastModel:             smallFastModel,
		DisableNonessentialTraffic: true,
		ExtraEnv:                   extraEnv,
		CachedModels:               sanitizeCachedModels(req.CachedModels),
		CreatedAt:                  nowStr,
		UpdatedAt:                  nowStr,
	}

	if existing != nil {
		out.ID = existing.ID
		out.CreatedAt = existing.CreatedAt
		if out.CreatedAt == "" {
			out.CreatedAt = nowStr
		}
		if out.PresetID == "" {
			out.PresetID = existing.PresetID
		}
		if req.IconKey == "" && existing.IconKey != "" {
			out.IconKey = existing.IconKey
		}
		if req.ClearAPIKey {
			out.APIKey = ""
		} else if rawKey != "" {
			out.APIKey = rawKey
		} else {
			out.APIKey = existing.APIKey
		}
		if req.DisableNonessentialTraffic != nil {
			out.DisableNonessentialTraffic = *req.DisableNonessentialTraffic
		} else {
			out.DisableNonessentialTraffic = existing.DisableNonessentialTraffic
		}
		// Keep last test evidence and discovered model list only if connection parameters did not change.
		if existing.BaseURL == out.BaseURL &&
			existing.AuthMode == out.AuthMode &&
			existing.NetworkMode == out.NetworkMode &&
			existing.APIKey == out.APIKey {
			if existing.LastTestOK != nil {
				v := *existing.LastTestOK
				out.LastTestOK = &v
			}
			out.LastTestLatencyMs = existing.LastTestLatencyMs
			out.LastTestMessage = existing.LastTestMessage
			out.LastTestedAt = existing.LastTestedAt
			if req.CachedModels == nil && len(existing.CachedModels) > 0 {
				out.CachedModels = append([]string(nil), existing.CachedModels...)
			}
		}
	} else {
		out.APIKey = rawKey
		if req.DisableNonessentialTraffic != nil {
			out.DisableNonessentialTraffic = *req.DisableNonessentialTraffic
		}
	}
	return out, target, nil
}

// Create creates and persists a new custom provider profile.
func (s *Service) Create(req ProviderUpsertRequest) (ProviderMutationResponse, error) {
	record, _, err := s.validateUpsertRequest(req, nil)
	if err != nil {
		return ProviderMutationResponse{}, err
	}

	s.mu.Lock()
	if len(s.state.Providers) >= maxProviders {
		s.mu.Unlock()
		return ProviderMutationResponse{}, httpError{status: http.StatusBadRequest, message: fmt.Sprintf("最多支持保存 %d 个自定义供应商", maxProviders)}
	}
	existingIDs := make(map[string]bool, len(s.state.Providers))
	for _, p := range s.state.Providers {
		existingIDs[p.ID] = true
	}
	record.ID = generateProviderID(record.PresetID, record.Name, existingIDs)

	nextState := s.state
	nextState.Providers = append(append([]StoredProvider(nil), s.state.Providers...), record)
	if err := saveStoreState(s.profile(), nextState); err != nil {
		s.mu.Unlock()
		s.logger.Error("save created provider config failed", slog.Any("err", err))
		return ProviderMutationResponse{}, httpError{status: http.StatusInternalServerError, message: "保存供应商配置失败，请检查本机配置目录权限后重试"}
	}
	s.state = nextState
	s.syncDiagnosticSecretsLocked()
	mode := s.state.ActiveMode
	activeID := s.state.ActiveProviderID
	s.mu.Unlock()

	return ProviderMutationResponse{
		Provider:         record.ToView(),
		ActiveMode:       mode,
		ActiveProviderID: activeID,
	}, nil
}

// Update modifies an existing provider profile; if it is currently active, hot-reloads the bridge & guest config.
func (s *Service) Update(ctx context.Context, id string, req ProviderUpsertRequest) (ProviderMutationResponse, error) {
	if !ValidProviderID(id) {
		return ProviderMutationResponse{}, httpError{status: http.StatusNotFound, message: "未找到指定的供应商配置"}
	}

	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	idx, existing, ok := s.findProviderLocked(id)
	s.mu.Unlock()
	if !ok {
		return ProviderMutationResponse{}, httpError{status: http.StatusNotFound, message: "未找到指定的供应商配置"}
	}

	updated, target, err := s.validateUpsertRequest(req, &existing)
	if err != nil {
		return ProviderMutationResponse{}, err
	}

	s.mu.Lock()
	nextState := s.state
	nextProviders := append([]StoredProvider(nil), s.state.Providers...)
	nextProviders[idx] = updated
	nextState.Providers = nextProviders
	if err := saveStoreState(s.profile(), nextState); err != nil {
		s.mu.Unlock()
		s.logger.Error("save created provider config failed", slog.Any("err", err))
		return ProviderMutationResponse{}, httpError{status: http.StatusInternalServerError, message: "保存供应商配置失败，请检查本机配置目录权限后重试"}
	}
	s.state = nextState
	s.syncDiagnosticSecretsLocked()
	isActive := s.state.ActiveMode == ModeProvider && s.state.ActiveProviderID == id
	mode := s.state.ActiveMode
	activeID := s.state.ActiveProviderID
	s.mu.Unlock()

	restarted := false
	if isActive {
		if s.vmRunning() {
			s.mu.Lock()
			syncedID := s.guestSyncedID
			syncedTok := s.guestSyncedToken
			s.mu.Unlock()

			// Host-only hot-swap fast path: when only host-side fields (APIKey, BaseURL
			// within the same official/third-party class, NetworkMode, Name, IconKey,
			// CachedModels) changed, swap HostBridge atomically in 0ms without restarting ws-ide.
			if providerGuestDigest(existing) == providerGuestDigest(updated) &&
				syncedID == id && syncedTok != "" && s.bridge.ActiveProviderID() == id {
				curOverride, curPreserve := s.bridge.ActiveModelOverride()
				if cfgErr := s.bridge.ConfigureWithModelOverride(ctx, updated, target, syncedTok, curOverride, curPreserve, true); cfgErr != nil {
					s.logger.Warn("host-only hot-swap active provider failed", slog.String("provider_id", id), slog.Any("error", cfgErr))
					return ProviderMutationResponse{}, httpError{status: http.StatusBadGateway, message: "配置已保存，但热更新运行中的桥接失败：" + cfgErr.Error()}
				}
				s.mu.Lock()
				s.guestSyncedDigest = providerSyncDigest(updated)
				s.lastGuestDigestByProvider[id] = providerGuestDigest(updated)
				s.mu.Unlock()
				if s.deps.IDE != nil {
					s.deps.IDE.PublishStatus(ctx)
				}
			} else {
				if _, applyErr := s.applyActiveBridgeLocked(ctx, updated, target, true, true); applyErr != nil {
					s.logger.Warn("hot-reload active provider failed", slog.String("provider_id", id), slog.Any("error", applyErr))
					return ProviderMutationResponse{}, httpError{status: http.StatusBadGateway, message: "配置已保存，但热更新运行中的桥接失败：" + applyErr.Error()}
				}
				restarted = true
			}
		} else if s.deps.IDE != nil {
			s.deps.IDE.PublishStatus(ctx)
		}
	}

	return ProviderMutationResponse{
		Provider:         updated.ToView(),
		ActiveMode:       mode,
		ActiveProviderID: activeID,
		BridgeRestarted:  restarted,
	}, nil
}

// SwitchModel updates a provider's primary default model and, when that provider is
// currently active, hot-swaps HostBridge model rewriting in 0ms without restarting ws-ide.
func (s *Service) SwitchModel(ctx context.Context, id string, req SwitchProviderModelRequest) (SwitchProviderModelResponse, error) {
	if !ValidProviderID(id) {
		return SwitchProviderModelResponse{}, httpError{status: http.StatusNotFound, message: "未找到指定的供应商配置"}
	}
	cleanModel, err := ValidateModelField("模型", req.Model)
	if err != nil {
		return SwitchProviderModelResponse{}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}
	if cleanModel == "" {
		return SwitchProviderModelResponse{}, httpError{status: http.StatusBadRequest, message: "请填写要切换的模型名称"}
	}

	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	idx, existing, ok := s.findProviderLocked(id)
	if !ok {
		s.mu.Unlock()
		return SwitchProviderModelResponse{}, httpError{status: http.StatusNotFound, message: "未找到指定的供应商配置"}
	}
	prevDefault := strings.TrimSpace(existing.DefaultModel)
	updated := existing.clone()
	updated.DefaultModel = cleanModel
	if strings.TrimSpace(updated.SonnetModel) != "" && strings.TrimSpace(updated.SonnetModel) == prevDefault {
		updated.SonnetModel = cleanModel
	}
	updated.UpdatedAt = s.now().UTC().Format(time.RFC3339)

	nextState := s.state
	nextProviders := append([]StoredProvider(nil), s.state.Providers...)
	nextProviders[idx] = updated
	nextState.Providers = nextProviders
	if err := saveStoreState(s.profile(), nextState); err != nil {
		s.mu.Unlock()
		s.logger.Error("save switched provider model failed", slog.String("provider_id", id), slog.Any("err", err))
		return SwitchProviderModelResponse{}, httpError{status: http.StatusInternalServerError, message: "保存模型切换配置失败，请检查本机配置目录权限后重试"}
	}
	s.state = nextState
	isActive := s.state.ActiveMode == ModeProvider && s.state.ActiveProviderID == id
	mode := s.state.ActiveMode
	activeID := s.state.ActiveProviderID
	syncedID := s.guestSyncedID
	syncedTok := s.guestSyncedToken
	s.mu.Unlock()

	hotSwapped := false
	if isActive {
		if s.vmRunning() {
			target, targetErr := ParseAndValidateBaseURL(updated.BaseURL, s.forbiddenLoopbackPorts()...)
			if targetErr != nil {
				return SwitchProviderModelResponse{}, httpError{status: http.StatusBadRequest, message: targetErr.Error()}
			}
			// Preserve explicitly distinct fast/haiku helper models (e.g. glm-4.5-air or claude-haiku-4-5)
			// while rewriting main conversation requests from the running ws-ide/CLI process to cleanModel.
			preserve := map[string]bool{}
			for _, tier := range []string{existing.HaikuModel, existing.SmallFastModel} {
				t := strings.TrimSpace(tier)
				if t != "" && t != prevDefault && t != cleanModel {
					preserve[t] = true
				}
			}
			if syncedID == id && syncedTok != "" && s.bridge.ActiveProviderID() == id {
				if cfgErr := s.bridge.ConfigureWithModelOverride(ctx, updated, target, syncedTok, cleanModel, preserve, true); cfgErr != nil {
					s.logger.Warn("hot-switch provider model bridge update failed", slog.String("provider_id", id), slog.Any("error", cfgErr))
					return SwitchProviderModelResponse{}, httpError{status: http.StatusBadGateway, message: "模型已保存，但热更新运行中的桥接失败：" + cfgErr.Error()}
				}
				// Best-effort sync guest settings.json + ide-account.env WITHOUT restarting ws-ide
				// so new terminals & future restarts also use the updated default model natively.
				if s.deps.Guest != nil {
					if _, syncErr := s.syncGuestProviderConfig(ctx, updated, syncedTok, false); syncErr != nil {
						s.logger.Warn("sync guest env after hot model switch failed (bridge override remains active)",
							slog.String("provider_id", id),
							slog.Any("err", syncErr),
						)
					}
				}
				s.mu.Lock()
				s.guestSyncedDigest = providerSyncDigest(updated)
				s.lastGuestDigestByProvider[id] = providerGuestDigest(updated)
				s.mu.Unlock()
				hotSwapped = true
			} else {
				if _, applyErr := s.applyActiveBridgeLocked(ctx, updated, target, false, false); applyErr != nil {
					s.logger.Warn("ensure bridge during model switch failed", slog.String("provider_id", id), slog.Any("error", applyErr))
					return SwitchProviderModelResponse{}, httpError{status: http.StatusBadGateway, message: "模型已保存，但同步运行中的桥接失败：" + applyErr.Error()}
				}
				hotSwapped = true
			}
		}
		if s.deps.IDE != nil {
			s.deps.IDE.PublishStatus(ctx)
		}
	}

	return SwitchProviderModelResponse{
		OK:               true,
		ActiveMode:       mode,
		ActiveProviderID: activeID,
		Model:            cleanModel,
		HotSwapped:       hotSwapped,
		Provider:         updated.ToView(),
	}, nil
}

// Delete removes a provider profile. If it is currently active, safely switches back to subscription mode first.
func (s *Service) Delete(ctx context.Context, id string) (ProviderDeleteResponse, error) {
	if !ValidProviderID(id) {
		return ProviderDeleteResponse{}, httpError{status: http.StatusNotFound, message: "未找到指定的供应商配置"}
	}

	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	idx, _, ok := s.findProviderLocked(id)
	if !ok {
		s.mu.Unlock()
		return ProviderDeleteResponse{}, httpError{status: http.StatusNotFound, message: "未找到指定的供应商配置"}
	}
	wasActive := s.state.ActiveMode == ModeProvider && s.state.ActiveProviderID == id
	nextProviders := make([]StoredProvider, 0, len(s.state.Providers)-1)
	nextProviders = append(nextProviders, s.state.Providers[:idx]...)
	nextProviders = append(nextProviders, s.state.Providers[idx+1:]...)

	nextState := s.state
	nextState.Providers = nextProviders
	if wasActive {
		nextState.ActiveMode = ModeSubscription
		nextState.ActiveProviderID = ""
	}
	if err := saveStoreState(s.profile(), nextState); err != nil {
		s.mu.Unlock()
		s.logger.Error("save deleted provider config failed", slog.String("provider_id", id), slog.Any("err", err))
		return ProviderDeleteResponse{}, httpError{status: http.StatusInternalServerError, message: "删除供应商配置失败，请检查本机配置目录权限后重试"}
	}
	s.state = nextState
	s.syncDiagnosticSecretsLocked()
	if wasActive {
		s.guestSyncedID = ""
		s.guestSyncedToken = ""
		s.guestSyncedDigest = ""
		s.subscriptionReconciled = false
	}
	delete(s.lastBridgeTokenByProvider, id)
	delete(s.lastGuestDigestByProvider, id)
	mode := s.state.ActiveMode
	activeID := s.state.ActiveProviderID
	s.mu.Unlock()

	if wasActive {
		s.bridge.Stop()
		s.notifyProviderSessionSwitch(ModeSubscription, "")
		s.restoreSubscriptionGuestStateLocked(ctx)
	}
	if s.vmRunning() && s.deps.Guest != nil {
		if err := s.removeGuestProviderDir(ctx, id); err != nil {
			s.logger.Warn("remove guest provider dir failed", slog.String("provider_id", id), slog.Any("err", err))
		}
	}

	return ProviderDeleteResponse{
		OK:               true,
		Deactivated:      wasActive,
		ActiveMode:       mode,
		ActiveProviderID: activeID,
	}, nil
}

// Activate switches Claude Code to the specified custom provider, starts the host bridge
// and SSH reverse tunnel (if VM is running), writes isolated guest config, and restarts ws-ide.
func (s *Service) Activate(ctx context.Context, id string) (ProviderActivateResponse, error) {
	if !ValidProviderID(id) {
		return ProviderActivateResponse{}, httpError{status: http.StatusNotFound, message: "未找到指定的供应商配置"}
	}

	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	_, provider, ok := s.findProviderLocked(id)
	prevMode := s.state.ActiveMode
	prevProviderID := s.state.ActiveProviderID
	var prevProvider StoredProvider
	hasPrevProvider := false
	if prevMode == ModeProvider && prevProviderID != "" {
		_, prevProvider, hasPrevProvider = s.findProviderLocked(prevProviderID)
	}
	s.mu.Unlock()
	if !ok {
		return ProviderActivateResponse{}, httpError{status: http.StatusNotFound, message: "未找到指定的供应商配置"}
	}

	target, err := ParseAndValidateBaseURL(provider.BaseURL, s.forbiddenLoopbackPorts()...)
	if err != nil {
		return ProviderActivateResponse{}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}

	ideRestarted := false
	if s.vmRunning() {
		restarted, applyErr := s.applyActiveBridgeLocked(ctx, provider, target, true, false)
		if applyErr != nil {
			if prevMode != ModeProvider {
				s.bridge.Stop()
			}
			s.logger.Warn("activate provider bridge failed", slog.String("provider_id", id), slog.Any("err", applyErr))
			msg := "启用供应商桥接失败，请确认隔离环境运行正常后重试"
			if isCleanUserMessage(applyErr.Error()) {
				msg = "启用供应商桥接失败：" + applyErr.Error()
			}
			return ProviderActivateResponse{}, httpError{status: http.StatusBadGateway, message: msg}
		}
		ideRestarted = restarted
	} else {
		s.bridge.Stop()
		s.mu.Lock()
		s.guestSyncedID = ""
		s.guestSyncedToken = ""
		s.guestSyncedDigest = ""
		s.subscriptionReconciled = false
		s.mu.Unlock()
	}

	s.mu.Lock()
	nextState := s.state
	nextState.ActiveMode = ModeProvider
	nextState.ActiveProviderID = id
	if err := saveStoreState(s.profile(), nextState); err != nil {
		s.mu.Unlock()
		// Roll back bridge and guest environment so runtime does not diverge from disk state.
		if prevMode == ModeProvider && hasPrevProvider {
			if s.vmRunning() {
				if prevTarget, targetErr := ParseAndValidateBaseURL(prevProvider.BaseURL, s.forbiddenLoopbackPorts()...); targetErr == nil {
					_, _ = s.applyActiveBridgeLocked(ctx, prevProvider, prevTarget, true, false)
				} else {
					s.bridge.Stop()
				}
			} else {
				s.bridge.Stop()
			}
		} else {
			s.bridge.Stop()
			s.mu.Lock()
			s.guestSyncedID = ""
			s.guestSyncedToken = ""
			s.guestSyncedDigest = ""
			s.subscriptionReconciled = false
			s.mu.Unlock()
			s.restoreSubscriptionGuestStateLocked(ctx)
		}
		s.logger.Error("save provider activation state failed", slog.String("provider_id", id), slog.Any("err", err))
		return ProviderActivateResponse{}, httpError{status: http.StatusInternalServerError, message: "保存供应商激活状态失败，请检查本机配置目录权限后重试"}
	}
	s.state = nextState
	s.subscriptionReconciled = false
	if prevProviderID != "" && prevProviderID != id {
		delete(s.lastBridgeTokenByProvider, prevProviderID)
		delete(s.lastGuestDigestByProvider, prevProviderID)
	}
	s.mu.Unlock()

	if prevMode != ModeProvider || prevProviderID != id {
		s.notifyProviderSessionSwitch(ModeProvider, id)
	}
	if s.deps.IDE != nil {
		s.deps.IDE.InvalidateStateAfterProviderChange(ctx)
	}

	proxyOffline := false
	warning := ""
	if target.Kind == TargetKindCloud && provider.NetworkMode == NetworkModeProxy {
		paused := s.deps.NetworkPaused != nil && s.deps.NetworkPaused()
		_, proxyOK, proxyErr := s.proxyResolver()(ctx)
		if paused || !proxyOK {
			proxyOffline = true
			if paused {
				warning = "当前外网已暂停，该供应商已配置为仅经托管代理访问；恢复外网前模型请求将被拦截。"
			} else if proxyErr != nil && isCleanUserMessage(proxyErr.Error()) {
				warning = fmt.Sprintf("该供应商已配置为仅经托管代理访问，但当前不可用：%s；恢复前模型请求将被拦截。", proxyErr.Error())
			} else {
				warning = "当前处于离线模式或尚未启用托管代理，该供应商已配置为仅经托管代理访问；配置并启用代理节点前模型请求将无法连通。"
			}
		}
	}

	running, _ := s.bridge.Status()
	return ProviderActivateResponse{
		OK:               true,
		ActiveMode:       ModeProvider,
		ActiveProviderID: id,
		BridgeRunning:    running,
		IDERestarted:     ideRestarted,
		ProxyOffline:     proxyOffline,
		Warning:          warning,
		Provider:         provider.ToView(),
	}, nil
}

// Deactivate switches back from custom provider mode to official Claude subscription mode,
// stops the host bridge, restores official account env, and restarts ws-ide if active.
func (s *Service) Deactivate(ctx context.Context) (ProviderDeactivateResponse, error) {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	wasProvider := s.state.ActiveMode == ModeProvider
	if wasProvider {
		nextState := s.state
		nextState.ActiveMode = ModeSubscription
		nextState.ActiveProviderID = ""
		if err := saveStoreState(s.profile(), nextState); err != nil {
			s.mu.Unlock()
			s.logger.Error("save provider deactivation state failed", slog.Any("err", err))
			return ProviderDeactivateResponse{}, httpError{status: http.StatusInternalServerError, message: "切回官方订阅模式失败，请检查本机配置目录权限后重试"}
		}
		s.state = nextState
		s.guestSyncedID = ""
		s.guestSyncedToken = ""
		s.guestSyncedDigest = ""
		clear(s.lastBridgeTokenByProvider)
		clear(s.lastGuestDigestByProvider)
		s.subscriptionReconciled = false
	}
	s.mu.Unlock()

	s.bridge.Stop()
	ideRestarted := false
	if wasProvider {
		s.notifyProviderSessionSwitch(ModeSubscription, "")
		ideRestarted = s.restoreSubscriptionGuestStateLocked(ctx)
	}

	accountID := "default"
	if s.deps.IDE != nil {
		if id := strings.TrimSpace(s.deps.IDE.ActiveAccountID()); id != "" {
			accountID = id
		}
	}
	return ProviderDeactivateResponse{
		OK:              true,
		ActiveMode:      ModeSubscription,
		ActiveAccountID: accountID,
		IDERestarted:    ideRestarted,
	}, nil
}

// DeactivateForAccountSwitch implements core.ProviderController. Called when the user
// explicitly selects an official subscription account via /api/ide/account so provider
// mode cleanly shuts down before the official account env is written.
func (s *Service) DeactivateForAccountSwitch(ctx context.Context) error {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	if s.state.ActiveMode != ModeProvider {
		s.mu.Unlock()
		return nil
	}
	nextState := s.state
	nextState.ActiveMode = ModeSubscription
	nextState.ActiveProviderID = ""
	if err := saveStoreState(s.profile(), nextState); err != nil {
		s.mu.Unlock()
		return err
	}
	s.state = nextState
	s.guestSyncedID = ""
	s.guestSyncedToken = ""
	s.guestSyncedDigest = ""
	clear(s.lastBridgeTokenByProvider)
	clear(s.lastGuestDigestByProvider)
	s.subscriptionReconciled = false
	s.mu.Unlock()

	s.bridge.Stop()
	s.notifyProviderSessionSwitch(ModeSubscription, "")
	if s.vmRunning() && s.deps.Guest != nil {
		_ = s.clearGuestProviderIDESettings(ctx)
	}
	return nil
}

// EnsureActiveBridge implements core.ProviderController. When custom provider mode is active
// and the VM is running, it guarantees the host reverse proxy, SSH reverse tunnel, and
// isolated guest provider config are live and synchronized.
func (s *Service) EnsureActiveBridge(ctx context.Context) error {
	s.mu.Lock()
	if s.state.ActiveMode != ModeProvider || s.state.ActiveProviderID == "" {
		s.mu.Unlock()
		return nil
	}
	s.mu.Unlock()

	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	if s.closed || s.state.ActiveMode != ModeProvider || s.state.ActiveProviderID == "" {
		s.mu.Unlock()
		return nil
	}
	_, provider, ok := s.findProviderLocked(s.state.ActiveProviderID)
	syncedID := s.guestSyncedID
	syncedTok := s.guestSyncedToken
	syncedDigest := s.guestSyncedDigest
	rememberedTok := s.lastBridgeTokenByProvider[provider.ID]
	rememberedGuestDigest := s.lastGuestDigestByProvider[provider.ID]
	s.mu.Unlock()
	if !ok {
		return nil
	}
	if !s.vmRunning() {
		return errors.New("隔离环境未运行")
	}

	running, _ := s.bridge.Status()
	curTok := s.bridge.ActiveToken()
	wantDigest := providerSyncDigest(provider)
	if curTok != "" && s.bridge.ActiveProviderID() == provider.ID && syncedID == provider.ID && syncedTok == curTok && syncedDigest == wantDigest {
		// Same VM session, active token & config digest: if tunnel is already up OR actively supervised
		// for transient reconnect (e.g. host sleep/wake), never rotate bridgeToken or restart ws-ide.
		if running || s.bridge.TunnelSupervised() {
			return nil
		}
		// Supervisor exited while VM stayed alive: re-establish tunnel reusing the same token.
		if hostAddr := s.bridge.HostAddr(); hostAddr != "" {
			return s.bridge.ensureTunnel(ctx, hostAddr)
		}
	}

	target, err := ParseAndValidateBaseURL(provider.BaseURL, s.forbiddenLoopbackPorts()...)
	if err != nil {
		return err
	}

	// Fast suspend/resume token reuse: if the VM resumed with the exact same provider env
	// and token still live in /etc/workbench/ide-account.env (verified via SHA-256 without
	// passing or printing secrets), re-bind the host bridge & tunnel using the existing token
	// without restarting guest ws-ide or invalidating surviving tmux terminals.
	if syncedID == "" && rememberedTok != "" && rememberedGuestDigest == providerGuestDigest(provider) &&
		s.guestMatchesBridgeToken(ctx, provider.ID, rememberedTok) {
		if cfgErr := s.bridge.Configure(ctx, provider, target, rememberedTok, true); cfgErr == nil {
			s.mu.Lock()
			s.guestSyncedID = provider.ID
			s.guestSyncedToken = rememberedTok
			s.guestSyncedDigest = wantDigest
			s.mu.Unlock()
			if s.deps.IDE != nil {
				s.deps.IDE.PublishStatus(ctx)
			}
			return nil
		}
	}

	_, err = s.applyActiveBridgeLocked(ctx, provider, target, true, true)
	return err
}

//nolint:gosec // Embedded Python helper reads runtime env var names; contains no hardcoded credentials.
const guestCheckBridgeTokenPython = `import hashlib, shlex, sys
from pathlib import Path

env_path = Path("/etc/workbench/ide-account.env")
if not env_path.is_file() or env_path.is_symlink():
    sys.exit(0)
vals = {}
for raw in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
    line = raw.strip()
    if not line or line.startswith("#") or "=" not in line:
        continue
    k, v = line.split("=", 1)
    k = k.strip()
    try:
        parts = shlex.split(v)
        v = parts[0] if len(parts) == 1 else v.strip().strip("'\"")
    except ValueError:
        v = v.strip().strip("'\"")
    vals[k] = v
pid = vals.get("IDE_PROVIDER_ID", "")
tok = vals.get("ANTHROPIC_AUTH_TOKEN") or vals.get("ANTHROPIC_API_KEY") or ""
if pid and tok:
    digest = hashlib.sha256(tok.encode("utf-8")).hexdigest()
    print(f"PROVIDER_MATCH {pid} {digest}")
`

func (s *Service) guestMatchesBridgeToken(ctx context.Context, providerID, token string) bool {
	if s.deps.Guest == nil || providerID == "" || token == "" {
		return false
	}
	sum := sha256.Sum256([]byte(token))
	wantLine := "PROVIDER_MATCH " + providerID + " " + hex.EncodeToString(sum[:])
	qCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	out, err := s.deps.Guest.GuestQuick(qCtx, "/usr/bin/python3 -I -c "+shellescape.Quote(guestCheckBridgeTokenPython))
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(out), "\n") {
		if strings.TrimSpace(line) == wantLine {
			return true
		}
	}
	return false
}

const guestCheckStaleProviderScript = `if [ -r /etc/workbench/ide-account.env ] && grep -q '^IDE_PROVIDER_ID=' /etc/workbench/ide-account.env 2>/dev/null; then
  printf 'STALE_PROVIDER=1\n'
elif [ -r "$HOME/.local/share/code-server/User/settings.json" ] && grep -q '"claudeCode.disableLoginPrompt"[[:space:]]*:[[:space:]]*true' "$HOME/.local/share/code-server/User/settings.json" 2>/dev/null; then
  printf 'STALE_PROVIDER=1\n'
fi`

func (s *Service) reconcileSubscriptionGuestState(ctx context.Context) {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	if s.closed || s.state.ActiveMode != ModeSubscription || s.subscriptionReconciled {
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()

	if !s.vmRunning() || s.deps.Guest == nil {
		return
	}

	checkCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	out, err := s.deps.Guest.GuestQuick(checkCtx, guestCheckStaleProviderScript)
	cancel()
	if err != nil {
		return
	}
	if strings.Contains(string(out), "STALE_PROVIDER=1") {
		s.logger.Info("cleaning stale guest custom provider config in subscription mode")
		s.restoreSubscriptionGuestStateLocked(ctx)
	}
	s.mu.Lock()
	if s.state.ActiveMode == ModeSubscription {
		s.subscriptionReconciled = true
	}
	s.mu.Unlock()
}

// RunBridgeMonitorLoop observes VM lifecycle transitions so that after VM boot/attach,
// any persisted active custom provider automatically restores its host bridge & SSH tunnel,
// stale provider configs are cleaned when in subscription mode, and stale tunnels tear down on VM stop.
func (s *Service) RunBridgeMonitorLoop(ctx context.Context) error {
	const (
		activeInterval = 2 * time.Second
		idleInterval   = 5 * time.Second
	)
	timer := time.NewTimer(activeInterval)
	defer timer.Stop()

	for {
		nextDelay := idleInterval
		if s.deps.Runtime != nil {
			if s.deps.Runtime.IsClosing() || !s.deps.Runtime.IsVMRunning() {
				s.mu.Lock()
				hasSync := s.guestSyncedID != "" || s.guestSyncedToken != "" || s.guestSyncedDigest != "" || s.subscriptionReconciled
				s.mu.Unlock()
				if running, _ := s.bridge.Status(); running || s.bridge.HostAddr() != "" || hasSync {
					s.StopBridgeAndResetSync()
				}
			} else if s.deps.Runtime.IsReady() {
				s.mu.Lock()
				wantProvider := s.state.ActiveMode == ModeProvider && s.state.ActiveProviderID != ""
				syncedID := s.guestSyncedID
				syncedDigest := s.guestSyncedDigest
				activeID := s.state.ActiveProviderID
				activeDigest := ""
				if wantProvider {
					if _, activeProv, ok := s.findProviderLocked(activeID); ok {
						activeDigest = providerSyncDigest(activeProv)
					}
				}
				subReconciled := s.subscriptionReconciled
				s.mu.Unlock()
				if wantProvider {
					running, _ := s.bridge.Status()
					configSynced := syncedID == activeID && syncedDigest == activeDigest
					supervisedSame := configSynced && s.bridge.ActiveProviderID() == activeID && s.bridge.TunnelSupervised()
					if (!running && !supervisedSame) || !configSynced {
						nextDelay = activeInterval
						ensureCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
						if err := s.EnsureActiveBridge(ensureCtx); err != nil && ctx.Err() == nil {
							s.logger.Warn("auto-restore provider bridge failed", slog.String("provider_id", activeID), slog.Any("error", err))
						}
						cancel()
					}
				} else if !subReconciled {
					nextDelay = activeInterval
					reconcileCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
					s.reconcileSubscriptionGuestState(reconcileCtx)
					cancel()
				}
			} else {
				// VM is running and booting up; check again promptly for readiness.
				nextDelay = activeInterval
			}
		}

		timer.Reset(nextDelay)
		select {
		case <-ctx.Done():
			return nil
		case <-timer.C:
		}
	}
}

// TestSaved probes a saved provider from the host, updates its last-test telemetry, and returns models.
func (s *Service) TestSaved(ctx context.Context, id string, override *ProviderTestRequest) (ProviderTestResponse, error) {
	if !ValidProviderID(id) {
		return ProviderTestResponse{Models: []string{}}, httpError{status: http.StatusNotFound, message: "未找到指定的供应商配置"}
	}
	s.mu.Lock()
	_, p, ok := s.findProviderLocked(id)
	s.mu.Unlock()
	if !ok {
		return ProviderTestResponse{Models: []string{}}, httpError{status: http.StatusNotFound, message: "未找到指定的供应商配置"}
	}

	baseURL := p.BaseURL
	apiKey := p.APIKey
	authMode := p.AuthMode
	networkMode := p.NetworkMode
	model := p.EffectiveDisplayModel()

	isOverride := false
	if override != nil {
		if strings.TrimSpace(override.BaseURL) != "" {
			baseURL = strings.TrimSpace(override.BaseURL)
			if !SameOrigin(baseURL, p.BaseURL) {
				// Never send the saved provider's API key to a different origin during override probes.
				apiKey = ""
			}
			isOverride = true
		}
		if override.ClearAPIKey {
			apiKey = ""
			isOverride = true
		} else if strings.TrimSpace(override.APIKey) != "" {
			apiKey = strings.TrimSpace(override.APIKey)
			isOverride = true
		}
		if strings.TrimSpace(override.AuthMode) != "" {
			authMode = strings.TrimSpace(override.AuthMode)
			isOverride = true
		}
		if strings.TrimSpace(override.NetworkMode) != "" {
			networkMode = strings.TrimSpace(override.NetworkMode)
			isOverride = true
		}
		if strings.TrimSpace(override.Model) != "" {
			model = strings.TrimSpace(override.Model)
		}
	}

	res, err := runProviderProbe(ctx, probeInput{
		BaseURL:         baseURL,
		APIKey:          apiKey,
		AuthMode:        authMode,
		NetworkMode:     networkMode,
		Model:           model,
		ForbiddenPorts:  s.forbiddenLoopbackPorts(),
		ProxyResolver:   s.proxyResolver(),
		NetworkPaused:   s.deps.NetworkPaused,
		EgressGateCheck: s.deps.EgressGateCheck,
		IPLookup:        s.deps.IPLookup,
		TLSConfig:       s.deps.TLSConfig,
	})
	if err != nil {
		return res, err
	}

	// Persist last-test telemetry and discovered model list when testing the saved record as-is.
	if !isOverride {
		testedAt := s.now().UTC().Format(time.RFC3339)
		s.mu.Lock()
		if idx, cur, exists := s.findProviderLocked(id); exists {
			okVal := res.OK
			cur.LastTestOK = &okVal
			cur.LastTestLatencyMs = res.LatencyMs
			cur.LastTestMessage = res.Message
			cur.LastTestedAt = testedAt
			if res.OK && len(res.Models) > 0 {
				cur.CachedModels = sanitizeCachedModels(res.Models)
			}
			nextState := s.state
			nextProviders := append([]StoredProvider(nil), s.state.Providers...)
			nextProviders[idx] = cur
			nextState.Providers = nextProviders
			if saveErr := saveStoreState(s.profile(), nextState); saveErr == nil {
				s.state = nextState
			}
		}
		s.mu.Unlock()
	}

	return res, nil
}

// TestDraft probes an unsaved draft provider configuration from the host.
// If ProviderID is provided and APIKey is empty (edit-modal flow), reuses the stored key
// strictly when the draft BaseURL shares the exact same origin as the stored provider.
func (s *Service) TestDraft(ctx context.Context, req ProviderTestRequest) (ProviderTestResponse, error) {
	baseURL := strings.TrimSpace(req.BaseURL)
	apiKey := strings.TrimSpace(req.APIKey)
	authMode := strings.TrimSpace(req.AuthMode)
	networkMode := strings.TrimSpace(req.NetworkMode)
	model := strings.TrimSpace(req.Model)

	if pid := strings.TrimSpace(req.ProviderID); pid != "" && ValidProviderID(pid) {
		s.mu.Lock()
		_, stored, ok := s.findProviderLocked(pid)
		s.mu.Unlock()
		if ok {
			if baseURL == "" {
				baseURL = stored.BaseURL
			}
			if apiKey == "" && !req.ClearAPIKey && SameOrigin(baseURL, stored.BaseURL) {
				apiKey = stored.APIKey
			}
			if authMode == "" {
				authMode = stored.AuthMode
			}
			if networkMode == "" {
				networkMode = stored.NetworkMode
			}
			if model == "" {
				model = stored.EffectiveDisplayModel()
			}
		}
	}

	res, err := runProviderProbe(ctx, probeInput{
		BaseURL:         baseURL,
		APIKey:          apiKey,
		AuthMode:        authMode,
		NetworkMode:     networkMode,
		Model:           model,
		ForbiddenPorts:  s.forbiddenLoopbackPorts(),
		ProxyResolver:   s.proxyResolver(),
		NetworkPaused:   s.deps.NetworkPaused,
		EgressGateCheck: s.deps.EgressGateCheck,
		IPLookup:        s.deps.IPLookup,
		TLSConfig:       s.deps.TLSConfig,
	})
	if err == nil && res.OK && len(res.Models) > 0 {
		if pid := strings.TrimSpace(req.ProviderID); pid != "" && ValidProviderID(pid) {
			s.mu.Lock()
			if idx, cur, exists := s.findProviderLocked(pid); exists && SameOrigin(baseURL, cur.BaseURL) {
				cur.CachedModels = sanitizeCachedModels(res.Models)
				nextState := s.state
				nextProviders := append([]StoredProvider(nil), s.state.Providers...)
				nextProviders[idx] = cur
				nextState.Providers = nextProviders
				if saveErr := saveStoreState(s.profile(), nextState); saveErr == nil {
					s.state = nextState
				}
			}
			s.mu.Unlock()
		}
	}
	return res, err
}

func (s *Service) waitIDEHealthz(ctx context.Context, timeout time.Duration) {
	if s.deps.IDE == nil {
		return
	}
	if waiter, ok := s.deps.IDE.(interface {
		WaitForHealthz(context.Context, time.Duration) bool
	}); ok {
		waiter.WaitForHealthz(ctx, timeout)
	}
}

func (s *Service) applyActiveBridgeLocked(ctx context.Context, provider StoredProvider, target ParsedTarget, restartIDE bool, notifyIDE bool) (ideRestarted bool, err error) {
	prevSnap := s.bridge.snapshotConfig()
	s.mu.Lock()
	syncedID := s.guestSyncedID
	syncedTok := s.guestSyncedToken
	s.mu.Unlock()
	bridgeToken := ""
	if s.bridge.ActiveProviderID() == provider.ID {
		if existingTok := s.bridge.ActiveToken(); existingTok != "" {
			bridgeToken = existingTok
		}
	}
	if bridgeToken == "" && syncedID == provider.ID && syncedTok != "" {
		bridgeToken = syncedTok
	}
	if bridgeToken == "" {
		bridgeToken = core.RandomToken()
	}

	if err := s.bridge.Configure(ctx, provider, target, bridgeToken, true); err != nil {
		s.bridge.restoreConfig(prevSnap)
		s.mu.Lock()
		s.guestSyncedID = ""
		s.guestSyncedToken = ""
		s.guestSyncedDigest = ""
		s.mu.Unlock()
		return false, err
	}

	if s.deps.Guest != nil {
		restarted, syncErr := s.syncGuestProviderConfig(ctx, provider, bridgeToken, restartIDE)
		if syncErr != nil {
			s.bridge.restoreConfig(prevSnap)
			s.mu.Lock()
			s.guestSyncedID = ""
			s.guestSyncedToken = ""
			s.guestSyncedDigest = ""
			s.mu.Unlock()
			return false, syncErr
		}
		ideRestarted = restarted
	}

	if ideRestarted {
		s.waitIDEHealthz(ctx, 6*time.Second)
	}

	s.mu.Lock()
	s.guestSyncedID = provider.ID
	s.guestSyncedToken = bridgeToken
	s.guestSyncedDigest = providerSyncDigest(provider)
	s.lastBridgeTokenByProvider[provider.ID] = bridgeToken
	s.lastGuestDigestByProvider[provider.ID] = providerGuestDigest(provider)
	s.mu.Unlock()

	if notifyIDE && s.deps.IDE != nil {
		s.deps.IDE.InvalidateStateAfterProviderChange(ctx)
	}
	return ideRestarted, nil
}

func (s *Service) restoreSubscriptionGuestStateLocked(ctx context.Context) bool {
	restarted := false
	if s.vmRunning() && s.deps.Guest != nil {
		_ = s.clearGuestProviderIDESettings(ctx)
	}
	if s.deps.IDE != nil {
		if s.vmRunning() {
			if err := s.deps.IDE.RestoreAccountEnv(ctx); err != nil {
				s.logger.Warn("restore official IDE account env after provider deactivate failed", slog.Any("error", err))
			} else {
				restarted = true
			}
		} else {
			s.deps.IDE.InvalidateStateAfterProviderChange(ctx)
		}
		return restarted
	}
	if s.vmRunning() && s.deps.Guest != nil {
		qCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		out, err := s.deps.Guest.GuestControl(qCtx, "sudo rm -f /etc/workbench/ide-account.env && if sudo systemctl is-active --quiet ws-ide; then sudo systemctl restart ws-ide && printf 'IDE_RESTARTED=1\\n'; fi", "providers")
		if err == nil && strings.Contains(string(out), "IDE_RESTARTED=1") {
			restarted = true
		}
	}
	return restarted
}

const guestSyncProviderPython = `import json, os, shlex, sys, tempfile
from pathlib import Path

payload = json.loads(sys.stdin.read())
home = Path.home()
cfg_dir = home / payload["config_subdir"]
cfg_dir.mkdir(parents=True, exist_ok=True)
os.chmod(cfg_dir, 0o700)

def load_json(path):
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}

def write_atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)

def collect_trusted_dirs(base_home):
    dirs = []
    ws_dir = base_home / "Workspace"
    if ws_dir.is_dir():
        dirs.append(str(ws_dir))
    projects_root = base_home / "Projects"
    if projects_root.is_dir():
        try:
            for child in sorted(projects_root.iterdir(), key=lambda p: p.name):
                if child.is_dir():
                    dirs.append(str(child))
        except OSError:
            pass
    return dirs

def merge_trusted_dirs(cjson, dirs):
    if not dirs:
        return
    projects = cjson.get("projects")
    if not isinstance(projects, dict):
        projects = {}
        cjson["projects"] = projects
    for raw in dirs:
        if not raw:
            continue
        candidates = [os.path.normpath(raw)]
        try:
            real = os.path.realpath(raw)
            if real and real not in candidates:
                candidates.append(real)
        except OSError:
            pass
        for d in candidates:
            if not d or not d.startswith("/"):
                continue
            entry = projects.get(d)
            if not isinstance(entry, dict):
                entry = {}
                projects[d] = entry
            entry["hasTrustDialogAccepted"] = True

managed_keys = set(payload.get("managed_keys") or [])
new_env = payload.get("env") or {}

settings_path = cfg_dir / "settings.json"
settings = load_json(settings_path)
env_dict = settings.get("env")
if not isinstance(env_dict, dict):
    env_dict = {}
for k in managed_keys:
    env_dict.pop(k, None)
for k, v in new_env.items():
    env_dict[str(k)] = str(v)
settings["env"] = env_dict
write_atomic(settings_path, settings)

token = str(payload.get("bridge_token") or "")
suffix = token[-20:] if len(token) >= 20 else token
claude_json_path = cfg_dir / ".claude.json"
cjson = load_json(claude_json_path)
cjson["hasCompletedOnboarding"] = True
cjson.setdefault("theme", "dark")
resp = cjson.get("customApiKeyResponses")
if not isinstance(resp, dict):
    resp = {}
approved = resp.get("approved")
if not isinstance(approved, list):
    approved = []
if suffix and suffix not in approved:
    approved.append(suffix)
if len(approved) > 16:
    approved = approved[-16:]
resp["approved"] = approved
if not isinstance(resp.get("rejected"), list):
    resp["rejected"] = []
cjson["customApiKeyResponses"] = resp
merge_trusted_dirs(cjson, collect_trusted_dirs(home))
write_atomic(claude_json_path, cjson)

user_settings_path = home / ".local/share/code-server/User/settings.json"
user_cfg = load_json(user_settings_path)
user_cfg["claudeCode.hideOnboarding"] = True
user_cfg["claudeCode.disableLoginPrompt"] = True
write_atomic(user_settings_path, user_cfg)

env_lines = [
    f"IDE_PROVIDER_ID={shlex.quote(str(payload['provider_id']))}",
    f"CLAUDE_CONFIG_DIR={shlex.quote(str(cfg_dir))}",
]
for k in sorted(new_env.keys()):
    v = str(new_env[k]).replace("\r", "").replace("\n", "")
    if "'" in v:
        raise ValueError(f"invalid single quote in {k}")
    env_lines.append(f"{k}={shlex.quote(v)}")

env_tmp_fd, env_tmp_path = tempfile.mkstemp(prefix=".ide-provider-env-", dir="/tmp")
with os.fdopen(env_tmp_fd, "w", encoding="utf-8") as f:
    f.write("\n".join(env_lines) + "\n")
    f.flush()
    os.fsync(f.fileno())
os.chmod(env_tmp_path, 0o600)
print(env_tmp_path)
`

const guestClearProviderIDESettingsPython = `import json, os, tempfile
from pathlib import Path

path = Path.home() / ".local/share/code-server/User/settings.json"
if path.is_file():
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and "claudeCode.disableLoginPrompt" in data:
            del data["claudeCode.disableLoginPrompt"]
            fd, tmp = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2, ensure_ascii=False)
                f.write("\n")
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, path)
    except (OSError, ValueError):
        pass
`

func managedGuestEnvKeyList() []string {
	keys := []string{
		"ANTHROPIC_BASE_URL",
		"ANTHROPIC_AUTH_TOKEN",
		"ANTHROPIC_API_KEY",
		"ANTHROPIC_MODEL",
		"ANTHROPIC_DEFAULT_OPUS_MODEL",
		"ANTHROPIC_DEFAULT_SONNET_MODEL",
		"ANTHROPIC_DEFAULT_HAIKU_MODEL",
		"ANTHROPIC_SMALL_FAST_MODEL",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
	}
	for k := range allowedExtraEnvKeys {
		keys = append(keys, k)
	}
	return keys
}

func (s *Service) syncGuestProviderConfig(ctx context.Context, provider StoredProvider, bridgeToken string, restartIDE bool) (bool, error) {
	if s.deps.Guest == nil {
		return false, nil
	}
	payload := map[string]any{
		"provider_id":   provider.ID,
		"config_subdir": provider.GuestConfigSubdir(),
		"bridge_token":  bridgeToken,
		"env":           provider.BuildGuestEnv(bridgeToken),
		"managed_keys":  managedGuestEnvKeyList(),
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return false, err
	}

	restartCmd := ""
	if restartIDE {
		restartCmd = "\nif sudo systemctl is-active --quiet ws-ide </dev/null 2>/dev/null; then\n  sudo systemctl restart ws-ide </dev/null\n  printf 'IDE_RESTARTED=1\\n'\nfi\n"
	}

	// Pass the JSON payload containing bridge_token strictly over SSH stdin —
	// NEVER in host or guest command-line argv.
	// Stage into a same-directory temp file in /etc/workbench, set root:group 0640,
	// and atomically mv -f into place so concurrent readers never observe partial state.
	script := fmt.Sprintf(
		"set -euo pipefail\ntmp=\"$(/usr/bin/python3 -I -c %s)\"\nstage=\"\"\ntrap 'rm -f \"$tmp\"; if [ -n \"$stage\" ]; then sudo rm -f \"$stage\" </dev/null 2>/dev/null || true; fi' EXIT\nsudo install -d -m 755 /etc/workbench </dev/null\nstage=\"$(sudo mktemp /etc/workbench/.ide-account.env.XXXXXX </dev/null)\"\nsudo cp -- \"$tmp\" \"$stage\" </dev/null\nsudo chown \"root:$(id -g)\" \"$stage\" </dev/null\nsudo chmod 0640 \"$stage\" </dev/null\nsudo mv -f -- \"$stage\" /etc/workbench/ide-account.env </dev/null\nstage=\"\"%s",
		shellescape.Quote(guestSyncProviderPython),
		restartCmd,
	)

	syncCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	remoteCmd := "exec /bin/bash --noprofile --norc -c " + shellescape.Quote(script)
	cmd := s.deps.Guest.SSHCommand(syncCtx, "-T", s.deps.Guest.SSHTarget(), "--", remoteCmd)
	if cmd == nil {
		return false, errors.New("写入隔离环境供应商配置失败：SSH 命令通道不可用")
	}
	cmd.Stdin = bytes.NewReader(raw)
	var stderr core.FileControlStderr
	cmd.Stderr = &stderr
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		s.logger.Warn("create stdout pipe for provider guest sync failed", slog.Any("err", err))
		return false, errors.New("写入隔离环境供应商配置失败，请重试")
	}
	if err := cmd.Start(); err != nil {
		s.logger.Warn("start provider guest sync failed", slog.String("err", scrubSecret(scrubSecret(err.Error(), provider.APIKey), bridgeToken)))
		return false, errors.New("写入隔离环境供应商配置失败，请确认隔离环境运行正常后重试")
	}
	out, readErr := io.ReadAll(io.LimitReader(pipe, (64<<10)+1))
	if readErr != nil || len(out) > 64<<10 {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return false, errors.New("写入隔离环境供应商配置失败：隔离环境输出超过限制")
	}
	if err := cmd.Wait(); err != nil {
		detail := strings.TrimSpace(stderr.String())
		s.logger.Warn("provider guest sync exited with error",
			slog.String("stderr", scrubSecret(scrubSecret(detail, provider.APIKey), bridgeToken)),
			slog.String("err", scrubSecret(scrubSecret(err.Error(), provider.APIKey), bridgeToken)),
		)
		return false, errors.New("写入隔离环境供应商配置失败，请确认隔离环境运行正常后重试")
	}
	return strings.Contains(string(out), "IDE_RESTARTED=1"), nil
}

func (s *Service) clearGuestProviderIDESettings(ctx context.Context) error {
	if s.deps.Guest == nil {
		return nil
	}
	script := "/usr/bin/python3 -I -c " + shellescape.Quote(guestClearProviderIDESettingsPython)
	cCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := s.deps.Guest.GuestControl(cCtx, script, "providers")
	return err
}

func (s *Service) removeGuestProviderDir(ctx context.Context, id string) error {
	if s.deps.Guest == nil || !ValidProviderID(id) || strings.ContainsAny(id, "/\\.\x00") {
		return nil
	}
	// Defense-in-depth against path traversal or symlink escape on the guest:
	// require strict provider ID allowlist and verify parent directories are not symlinks
	// before deleting only ~/.local/share/workbench/claude-providers/<id>.
	script := fmt.Sprintf(
		`_base="$HOME/.local/share/workbench/claude-providers"; _target="$_base/"%s; `+
			`if [ ! -L "$HOME/.local" ] && [ ! -L "$HOME/.local/share" ] && [ ! -L "$HOME/.local/share/workbench" ] && [ -d "$_base" ] && [ ! -L "$_base" ]; then `+
			`if [ -L "$_target" ]; then rm -f -- "$_target"; elif [ -e "$_target" ]; then rm -rf -- "$_target"; fi; `+
			`fi`,
		shellescape.Quote(id),
	)
	cCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err := s.deps.Guest.GuestControl(cCtx, script, "providers")
	return err
}
