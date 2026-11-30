package providers

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// StoredProvider is the host-only persisted representation stored at 0600 in
// ~/.ladybox/claude-providers.json. APIKey never leaves the host.
type StoredProvider struct {
	ID                         string            `json:"id"`
	PresetID                   string            `json:"preset_id,omitempty"`
	IconKey                    string            `json:"icon_key,omitempty"`
	Name                       string            `json:"name"`
	BaseURL                    string            `json:"base_url"`
	APIKey                     string            `json:"api_key,omitempty"`
	AuthMode                   string            `json:"auth_mode"`
	NetworkMode                string            `json:"network_mode"`
	TargetKind                 string            `json:"target_kind"`
	DefaultModel               string            `json:"default_model,omitempty"`
	OpusModel                  string            `json:"opus_model,omitempty"`
	SonnetModel                string            `json:"sonnet_model,omitempty"`
	HaikuModel                 string            `json:"haiku_model,omitempty"`
	SmallFastModel             string            `json:"small_fast_model,omitempty"`
	DisableNonessentialTraffic bool              `json:"disable_nonessential_traffic"`
	ExtraEnv                   map[string]string `json:"extra_env,omitempty"`
	LastTestOK                 *bool             `json:"last_test_ok,omitempty"`
	LastTestLatencyMs          int64             `json:"last_test_latency_ms,omitempty"`
	LastTestMessage            string            `json:"last_test_message,omitempty"`
	LastTestedAt               string            `json:"last_tested_at,omitempty"`
	CreatedAt                  string            `json:"created_at,omitempty"`
	UpdatedAt                  string            `json:"updated_at,omitempty"`
}

// StoreState is the root JSON payload persisted to ~/.ladybox/claude-providers.json.
type StoreState struct {
	Version          int              `json:"version"`
	ActiveMode       string           `json:"active_mode"`
	ActiveProviderID string           `json:"active_provider_id,omitempty"`
	Providers        []StoredProvider `json:"providers"`
}

func defaultStoreState() StoreState {
	return StoreState{
		Version:    storeSchemaVersion,
		ActiveMode: ModeSubscription,
		Providers:  []StoredProvider{},
	}
}

func (p StoredProvider) clone() StoredProvider {
	cp := p
	if p.ExtraEnv != nil {
		cp.ExtraEnv = maps.Clone(p.ExtraEnv)
	}
	if p.LastTestOK != nil {
		v := *p.LastTestOK
		cp.LastTestOK = &v
	}
	return cp
}

// ToView converts StoredProvider to the redacted API DTO, omitting raw APIKey.
func (p StoredProvider) ToView() ProviderView {
	var extra map[string]string
	if len(p.ExtraEnv) > 0 {
		extra = maps.Clone(p.ExtraEnv)
	}
	var lastOK *bool
	if p.LastTestOK != nil {
		v := *p.LastTestOK
		lastOK = &v
	}
	return ProviderView{
		ID:                         p.ID,
		PresetID:                   p.PresetID,
		IconKey:                    p.IconKey,
		Name:                       p.Name,
		BaseURL:                    p.BaseURL,
		AuthMode:                   p.AuthMode,
		NetworkMode:                p.NetworkMode,
		TargetKind:                 p.TargetKind,
		DefaultModel:               p.DefaultModel,
		OpusModel:                  p.OpusModel,
		SonnetModel:                p.SonnetModel,
		HaikuModel:                 p.HaikuModel,
		SmallFastModel:             p.SmallFastModel,
		DisableNonessentialTraffic: p.DisableNonessentialTraffic,
		ExtraEnv:                   extra,
		HasAPIKey:                  strings.TrimSpace(p.APIKey) != "",
		APIKeyPreview:              MaskAPIKey(p.APIKey),
		LastTestOK:                 lastOK,
		LastTestLatencyMs:          p.LastTestLatencyMs,
		LastTestMessage:            p.LastTestMessage,
		LastTestedAt:               p.LastTestedAt,
		CreatedAt:                  p.CreatedAt,
		UpdatedAt:                  p.UpdatedAt,
	}
}

// EffectiveDisplayModel returns the primary model label shown in sidebars and headers.
func (p StoredProvider) EffectiveDisplayModel() string {
	for _, candidate := range []string{p.DefaultModel, p.SonnetModel, p.OpusModel, p.HaikuModel} {
		if s := strings.TrimSpace(candidate); s != "" {
			return s
		}
	}
	return ""
}

// GuestConfigSubdir returns the guest-relative isolated Claude config path for this provider.
func (p StoredProvider) GuestConfigSubdir() string {
	return ".local/share/workbench/claude-providers/" + p.ID + "/config"
}

// BuildGuestEnv returns the sanitized environment variables written into the guest
// isolated settings.json and ide-account.env. It NEVER contains the real APIKey —
// only the ephemeral host bridge token.
func (p StoredProvider) BuildGuestEnv(bridgeToken string) map[string]string {
	env := make(map[string]string, 10+len(p.ExtraEnv))
	env["ANTHROPIC_BASE_URL"] = GuestBridgeBaseURL
	if p.AuthMode == AuthModeAPIKey {
		env["ANTHROPIC_API_KEY"] = bridgeToken
	} else {
		env["ANTHROPIC_AUTH_TOKEN"] = bridgeToken
	}
	if p.DefaultModel != "" {
		env["ANTHROPIC_MODEL"] = p.DefaultModel
	}
	if p.OpusModel != "" {
		env["ANTHROPIC_DEFAULT_OPUS_MODEL"] = p.OpusModel
	}
	if p.SonnetModel != "" {
		env["ANTHROPIC_DEFAULT_SONNET_MODEL"] = p.SonnetModel
	}
	if p.HaikuModel != "" {
		env["ANTHROPIC_DEFAULT_HAIKU_MODEL"] = p.HaikuModel
	}
	if p.SmallFastModel != "" {
		env["ANTHROPIC_SMALL_FAST_MODEL"] = p.SmallFastModel
	}
	if p.DisableNonessentialTraffic {
		env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1"
	}
	for k, v := range p.ExtraEnv {
		if allowedExtraEnvKeys[k] && v != "" {
			env[k] = v
		}
	}
	return env
}

func storePathForProfile(profile string) string {
	if strings.TrimSpace(profile) == "" {
		return ""
	}
	return filepath.Join(profile, storeFileName)
}

var storeQuarantineMu sync.Mutex

func quarantineCorruptStoreFile(path string, origInfo os.FileInfo) (string, error) {
	storeQuarantineMu.Lock()
	defer storeQuarantineMu.Unlock()

	curInfo, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !curInfo.Mode().IsRegular() {
		return "", fmt.Errorf("refusing to quarantine non-regular file %s", filepath.Base(path))
	}
	if origInfo != nil && !os.SameFile(origInfo, curInfo) {
		return "", fmt.Errorf("store file changed concurrently before quarantine: %s", filepath.Base(path))
	}

	ts := time.Now().UTC().Format("20060102T150405.000000000Z")
	base := path + ".corrupt." + ts
	for i := 0; i < 16; i++ {
		dst := base
		if i > 0 {
			dst = fmt.Sprintf("%s.%d", base, i)
		}
		if _, err := os.Lstat(dst); err == nil {
			continue
		} else if !os.IsNotExist(err) {
			return "", err
		}
		if err := os.Rename(path, dst); err != nil {
			return "", err
		}
		if err := host.ProtectFile(dst); err != nil {
			return dst, err
		}
		return dst, nil
	}
	return "", fmt.Errorf("failed to allocate quarantine backup for %s", filepath.Base(path))
}

func loadStoreState(profile string) StoreState {
	return loadStoreStateWithLogger(profile, nil)
}

func loadStoreStateWithLogger(profile string, logger *slog.Logger) StoreState {
	path := storePathForProfile(profile)
	if path == "" {
		return defaultStoreState()
	}
	if err := host.CheckPrivateFile(path); err != nil {
		if !os.IsNotExist(err) {
			log := logger
			if log == nil {
				log = slog.Default()
			}
			log.Warn("refusing to load claude-providers.json due to unsafe file type or permissions",
				slog.String("path", path),
				slog.Any("err", err),
			)
		}
		return defaultStoreState()
	}
	origInfo, statErr := os.Lstat(path)
	if statErr != nil || !origInfo.Mode().IsRegular() {
		return defaultStoreState()
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return defaultStoreState()
	}
	var st StoreState
	if len(bytes.TrimSpace(raw)) == 0 || json.Unmarshal(raw, &st) != nil {
		log := logger
		if log == nil {
			log = slog.Default()
		}
		if backup, qErr := quarantineCorruptStoreFile(path, origInfo); qErr == nil {
			log.Warn("quarantined corrupt claude-providers.json and fell back to empty state",
				slog.String("path", path),
				slog.String("backup", backup),
			)
		} else {
			log.Warn("failed to quarantine corrupt claude-providers.json",
				slog.String("path", path),
				slog.Any("err", qErr),
			)
		}
		return defaultStoreState()
	}
	if st.Version == 0 {
		st.Version = storeSchemaVersion
	}
	if st.Providers == nil {
		st.Providers = []StoredProvider{}
	}
	// Sanitize loaded records and ensure ActiveProviderID refers to a valid record.
	validProviders := make([]StoredProvider, 0, len(st.Providers))
	seen := make(map[string]bool, len(st.Providers))
	for _, p := range st.Providers {
		if !ValidProviderID(p.ID) || seen[p.ID] {
			continue
		}
		seen[p.ID] = true
		if p.AuthMode != AuthModeAPIKey {
			p.AuthMode = AuthModeToken
		}
		if p.NetworkMode != NetworkModeDirect && p.NetworkMode != NetworkModeProxy {
			p.NetworkMode = NetworkModeAuto
		}
		if parsed, err := ParseAndValidateBaseURL(p.BaseURL); err == nil {
			p.BaseURL = parsed.NormalizedURL
			p.TargetKind = parsed.Kind
		} else if p.TargetKind != TargetKindLoopback {
			p.TargetKind = TargetKindCloud
		}
		p.DefaultModel = sanitizeLoadedModel(p.DefaultModel)
		p.OpusModel = sanitizeLoadedModel(p.OpusModel)
		p.SonnetModel = sanitizeLoadedModel(p.SonnetModel)
		p.HaikuModel = sanitizeLoadedModel(p.HaikuModel)
		p.SmallFastModel = sanitizeLoadedModel(p.SmallFastModel)
		p.ExtraEnv = sanitizeLoadedExtraEnv(p.ExtraEnv)
		validProviders = append(validProviders, p)
	}
	st.Providers = validProviders
	if st.ActiveMode != ModeProvider || !seen[st.ActiveProviderID] {
		st.ActiveMode = ModeSubscription
		st.ActiveProviderID = ""
	}
	return st
}

func sanitizeLoadedModel(val string) string {
	clean, err := ValidateModelField("模型", val)
	if err != nil {
		return ""
	}
	return clean
}

func sanitizeLoadedExtraEnv(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	if validated, err := ValidateExtraEnv(in); err == nil {
		return validated
	}
	// Salvage only entries that independently satisfy ValidateExtraEnv.
	out := make(map[string]string, min(len(in), maxExtraEnvEntries))
	for rawKey, rawVal := range in {
		if len(out) >= maxExtraEnvEntries {
			break
		}
		single, err := ValidateExtraEnv(map[string]string{rawKey: rawVal})
		if err != nil {
			continue
		}
		for k, v := range single {
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func saveStoreState(profile string, st StoreState) error {
	path := storePathForProfile(profile)
	if path == "" {
		return nil
	}
	st.Version = storeSchemaVersion
	if st.Providers == nil {
		st.Providers = []StoredProvider{}
	}
	return core.WritePrivate(path, st)
}

func generateProviderID(presetID, name string, existing map[string]bool) string {
	source := strings.ToLower(strings.TrimSpace(presetID))
	if source == "" || source == "custom" {
		source = strings.ToLower(strings.TrimSpace(name))
	}
	var b strings.Builder
	for _, r := range source {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case (r == '-' || r == '_' || r == ' ') && b.Len() > 0:
			if last := b.String()[b.Len()-1]; last != '-' {
				b.WriteByte('-')
			}
		}
		if b.Len() >= 16 {
			break
		}
	}
	slug := strings.Trim(b.String(), "-_")
	if slug == "" || (slug[0] < 'a' || slug[0] > 'z') && (slug[0] < '0' || slug[0] > '9') {
		slug = "provider"
	}
	for range 16 {
		tok := core.RandomToken()[:8]
		candidate := slug + "-" + tok
		if ValidProviderID(candidate) && !existing[candidate] {
			return candidate
		}
	}
	return "p-" + core.RandomToken()[:12]
}
