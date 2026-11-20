package env

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestEnvironmentUpgradeSeparatesPrivateLegacyWorkspaceFromVMIdentity(t *testing.T) {
	h := newTestHarness(t)
	legacy := filepath.Join(h.svc.profile, "workspace")
	if err := os.MkdirAll(legacy, 0700); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(legacy, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.SaveWorkspace(legacy); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.PrepareEnvironment(); err != nil {
		t.Fatal(err)
	}
	envDir := h.svc.EnvironmentDir()
	if envDir == legacy {
		t.Fatalf("environment workspace should stay distinct from private legacy dir %q", legacy)
	}
	if _, err := os.Stat(envDir); err != nil {
		t.Fatalf("environment dir not created: %v", err)
	}
	data, err := os.ReadFile(sentinel)
	if err != nil || string(data) != "keep" {
		t.Fatalf("legacy workspace modified: %v %q", err, data)
	}
	if cage.InstanceName(h.svc.profile, envDir) == cage.InstanceName(h.svc.profile, legacy) {
		t.Fatal("VM instance identity collided with legacy private workspace")
	}
}

func TestEnvironmentIdentityDoesNotFollowLastProject(t *testing.T) {
	h := newTestHarness(t)
	p1 := t.TempDir()
	p2 := t.TempDir()
	if err := h.svc.SaveWorkspace(p1); err != nil {
		t.Fatal(err)
	}
	target1 := h.svc.SSHTarget()
	env1 := h.svc.EnvironmentDir()
	if err := h.svc.SaveWorkspace(p2); err != nil {
		t.Fatal(err)
	}
	if got := h.svc.SSHTarget(); got != target1 {
		t.Fatalf("SSH target followed project change: %q -> %q", target1, got)
	}
	if got := h.svc.EnvironmentDir(); got != env1 {
		t.Fatalf("environment dir followed project change: %q -> %q", env1, got)
	}
}

func TestFreshEnvironmentHasNoProjectGrantAcrossRestarts(t *testing.T) {
	h := newTestHarness(t)
	if got := h.svc.GetPreferences().Workspace; got != "" {
		t.Fatalf("fresh workspace = %q, want empty", got)
	}
	restarted := New(Deps{
		Profile:    h.svc.profile,
		ConfigPath: h.svc.configPath,
		Origin:     h.svc.origin,
	})
	defer func() { _ = restarted.Close() }()
	if got := restarted.GetPreferences().Workspace; got != "" {
		t.Fatalf("restarted fresh workspace = %q, want empty", got)
	}
}

func TestEnvironmentEntryPreservesLiveProject(t *testing.T) {
	h := newTestHarness(t)
	project := t.TempDir()
	if err := h.svc.SaveWorkspace(project); err != nil {
		t.Fatal(err)
	}
	restarted := New(Deps{
		Profile:    h.svc.profile,
		ConfigPath: h.svc.configPath,
		Origin:     h.svc.origin,
	})
	defer func() { _ = restarted.Close() }()
	if got := restarted.GetPreferences().Workspace; got != project {
		t.Fatalf("restarted workspace = %q, want %q", got, project)
	}
}

func TestBrowserHomeValidationAndDefault(t *testing.T) {
	p := core.Preferences{}
	if got := p.EffectiveBrowserHomeURL(); got != core.DefaultBrowserHomeURL {
		t.Fatalf("default browser home = %q, want %q", got, core.DefaultBrowserHomeURL)
	}
	if _, err := core.ValidateBrowserHome("https://example.com/home"); err != nil {
		t.Fatalf("valid HTTPS home rejected: %v", err)
	}
	if _, err := core.ValidateBrowserHome("javascript:alert(1)"); err == nil {
		t.Fatal("javascript URI accepted as browser home")
	}
	if _, err := core.ValidateBrowserHome("file:///etc/passwd"); err == nil {
		t.Fatal("file URI accepted as browser home")
	}
}

func TestBrowserHomeSavesWithoutRestartAndRoutesNewPages(t *testing.T) {
	h := newTestHarness(t)
	cfg, err := core.LoadConfig(h.svc.configPath)
	if err != nil {
		t.Fatal(err)
	}
	h.svc.mu.Lock()
	h.svc.ready = true
	h.svc.mu.Unlock()

	prefs := h.svc.GetPreferences()
	prefs.BrowserHomeURL = "https://docs.example.com/start"
	profile := core.SavedProfile{
		Config:      cfg,
		Preferences: prefs,
	}
	if err := h.svc.Apply(profile, false); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if h.browser.setHomeCalls != 1 || h.browser.setHomeURL != "https://docs.example.com/start" {
		t.Fatalf("SetBrowserHome calls=%d url=%q", h.browser.setHomeCalls, h.browser.setHomeURL)
	}
	if got := h.svc.BrowserHomeURL(); got != "https://docs.example.com/start" {
		t.Fatalf("BrowserHomeURL = %q", got)
	}
	if got := h.svc.GetPreferences().BrowserHomeURL; got != "https://docs.example.com/start" {
		t.Fatalf("preferences BrowserHomeURL = %q", got)
	}
}
