package cage

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/sylvinus/agent-vm/internal/cowdisk"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
)

// IsolatedProfileOptions configures provisioning a dedicated per-account
// isolated profile with its own random OS/browser identity, Fake-IP DNS,
// dedicated Mihomo listener port, and optional CoW base-image clone.
type IsolatedProfileOptions struct {
	PrimaryProfileDir string
	TargetProfileDir  string
	ListenerID        string
	Label             string
	NodeID            string
	PreferredPort     int
	Timezone          string
	Locale            string
	BrowserLanguage   string
	ExitPolicy        ExitPolicy
	BaseImageSrc      string
	BaseImageDstName  string
}

// IsolatedProfileResult summarizes the newly provisioned isolated profile.
type IsolatedProfileResult struct {
	ProfileDir   string                         `json:"profile_dir"`
	ConfigPath   string                         `json:"config_path"`
	Listener     managedproxy.DedicatedListener `json:"listener"`
	GuestProfile *guestprofile.Profile          `json:"guest_profile"`
	BaseImage    *cowdisk.CloneResult           `json:"base_image,omitempty"`
}

// ProvisionIsolatedProfile creates a fully decoupled profile directory for a
// single Claude account:
//   - Allocates a dedicated loopback mixed listener on the primary profile's
//     single Mihomo core bound exclusively to opts.NodeID.
//   - Generates an independent random guestprofile (hostname, Linux users,
//     display/browser dimensions, USB audio label, unpacked extension ID).
//   - Writes an isolated config.json bound to the dedicated proxy URL (real DNS + SNI peeking).
//   - Optionally clones a pre-baked base disk image via filesystem CoW without
//     copying any existing userdata disk.
func ProvisionIsolatedProfile(opts IsolatedProfileOptions) (*IsolatedProfileResult, error) {
	if strings.TrimSpace(opts.PrimaryProfileDir) == "" || strings.TrimSpace(opts.TargetProfileDir) == "" {
		return nil, errors.New("主配置目录与目标隔离目录均不能为空")
	}
	if filepath.Clean(opts.PrimaryProfileDir) == filepath.Clean(opts.TargetProfileDir) {
		return nil, errors.New("独立账号隔离目录不能与主配置目录相同")
	}
	if err := host.EnsurePrivateDir(opts.TargetProfileDir); err != nil {
		return nil, err
	}

	store, err := managedproxy.Load(opts.PrimaryProfileDir)
	if err != nil {
		return nil, err
	}
	listener, err := store.EnsureDedicatedListener(opts.ListenerID, opts.Label, opts.NodeID, opts.PreferredPort)
	if err != nil {
		return nil, err
	}
	if err := store.Save(opts.PrimaryProfileDir); err != nil {
		return nil, err
	}

	gp, err := guestprofile.Create(opts.TargetProfileDir, guestprofile.Options{})
	if err != nil {
		return nil, err
	}

	cfg := DefaultConfig()
	cfg.ProxyURL = listener.Endpoint()
	cfg.ProxyRevision = store.Revision
	if opts.Timezone != "" {
		cfg.Timezone = opts.Timezone
	}
	if opts.Locale != "" {
		cfg.Locale = opts.Locale
	}
	if opts.BrowserLanguage != "" {
		cfg.BrowserLanguage = opts.BrowserLanguage
	}
	cfg.ExitPolicy = opts.ExitPolicy.Normalized()
	if err := cfg.Validate(); err != nil {
		return nil, err
	}

	cfgPath := filepath.Join(opts.TargetProfileDir, "config.json")
	rawCfg, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := writePrivateFileAtomic(cfgPath, append(rawCfg, '\n')); err != nil {
		return nil, err
	}

	res := &IsolatedProfileResult{
		ProfileDir:   opts.TargetProfileDir,
		ConfigPath:   cfgPath,
		Listener:     listener,
		GuestProfile: gp,
	}

	if opts.BaseImageSrc != "" {
		dstName := opts.BaseImageDstName
		if dstName == "" {
			dstName = filepath.Base(opts.BaseImageSrc)
		}
		dstPath := filepath.Join(opts.TargetProfileDir, "state", "images", dstName)
		cloned, err := cowdisk.CloneDiskCoW(opts.BaseImageSrc, dstPath)
		if err != nil {
			return nil, err
		}
		res.BaseImage = &cloned
	}

	return res, nil
}

func writePrivateFileAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := host.EnsurePrivateDir(dir); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".config-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := host.ProtectFile(tmpPath); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}
