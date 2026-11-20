package env

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/sylvinus/agent-vm/internal/guestos"
)

func init() {
	if os.Getenv("CAGE_TEST_WINDOWS_COMPONENT_RELAY") != "1" {
		return
	}
	if len(os.Args) != 4 || os.Args[1] != "--relay-profile" || os.Args[3] != "status" {
		os.Exit(2)
	}
	binding, err := guestos.LoadWindowsProfile(filepath.Dir(os.Args[2]))
	if err != nil || binding == nil {
		os.Exit(2)
	}
	vm := binding.VMID.String()
	if os.Getenv("CAGE_TEST_WINDOWS_COMPONENT_BAD_IDENTITY") == "1" {
		vm = uuid.NewString()
	}
	report := windowsGuestState{
		Version:      1,
		OS:           "windows",
		VMID:         vm,
		SID:          binding.GUIUserSID,
		Session:      "component-fixture",
		Available:    true,
		Capabilities: []string{"cli", "desktop", "audio"},
		Components: map[string]WindowsComponentState{
			"cli":     {Installed: false, Ready: false, Reason: "cli_tools_missing_or_invalid", Dependencies: map[string]bool{"python": false}},
			"desktop": {Installed: true, Ready: true},
			"audio":   {Supported: true, Installed: true, Ready: false, Reason: "audio_status_unavailable", Stage: "render_enumerate", NativeCode: "80004002"},
		},
	}
	_ = json.NewEncoder(os.Stdout).Encode(report)
	os.Exit(0)
}

func TestWindowsStatusRefreshUsesFixedPairedStatusTransport(t *testing.T) {
	h := newTestHarness(t)
	binding := guestos.WindowsProfile{
		Version:           1,
		VMID:              uuid.New(),
		GUIUserSID:        "S-1-5-21-1-2-3-1001",
		GUIUser:           "Guest",
		InstanceDirectory: filepath.Join(h.svc.profile, "unused-vm"),
		PairingFile:       filepath.Join(h.svc.profile, "unused-pair"),
		RelayExecutable:   os.Args[0],
	}
	if err := guestos.BindWindowsProfile(h.svc.profile, binding); err != nil {
		t.Fatal(err)
	}
	h.svc.mu.Lock()
	h.svc.windowsGuest = &binding
	h.svc.ready = true
	h.svc.windowsState = windowsGuestState{
		Version:   1,
		OS:        "windows",
		VMID:      binding.VMID.String(),
		SID:       binding.GUIUserSID,
		Session:   "initial",
		Available: true,
	}
	h.svc.mu.Unlock()
	t.Setenv("CAGE_TEST_WINDOWS_COMPONENT_RELAY", "1")

	wait := func() {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			h.svc.mu.Lock()
			done := !h.svc.windowsState.ComponentsRefreshing && !h.svc.windowsState.ComponentsChecked.IsZero()
			h.svc.mu.Unlock()
			if done {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("fixed status refresh did not complete")
	}

	if w := h.req(http.MethodGet, "/api/status", h.svc.origin, "", true, true); w.Code != http.StatusOK {
		t.Fatalf("actual status route: %d", w.Code)
	}
	wait()
	h.svc.mu.Lock()
	caps := h.svc.windowsCapabilitiesLocked(h.svc.safetySnapshot())
	session := h.svc.windowsState.Session
	h.svc.mu.Unlock()
	if !caps.Available["claude-desktop"] || caps.Available["claude-cli"] || caps.Available["audio"] || session != "component-fixture" {
		t.Fatalf("actual fixed status transport did not replace pending component data: %+v session=%q", caps, session)
	}

	t.Setenv("CAGE_TEST_WINDOWS_COMPONENT_BAD_IDENTITY", "1")
	h.svc.mu.Lock()
	h.svc.windowsState.ComponentsChecked = time.Time{}
	h.svc.mu.Unlock()
	if w := h.req(http.MethodGet, "/api/status", h.svc.origin, "", true, true); w.Code != http.StatusOK {
		t.Fatalf("actual refresh route: %d", w.Code)
	}
	wait()
	h.svc.mu.Lock()
	defer h.svc.mu.Unlock()
	if h.svc.windowsState.VMID != binding.VMID.String() || h.svc.windowsState.Session != "component-fixture" ||
		h.svc.windowsState.Components["desktop"].Ready || h.svc.windowsState.Components["desktop"].Reason != "agent_status_unavailable" {
		t.Fatalf("wrong VM status gained readiness or replaced authenticated identity: %+v", h.svc.windowsState)
	}
}

func TestWindowsStatusSeparatesRegisteredFromReadyComponents(t *testing.T) {
	h := newTestHarness(t, func(d *Deps) {
		d.WindowsGuest = &guestos.WindowsProfile{}
	})
	h.svc.mu.Lock()
	h.svc.ready = true
	h.svc.windowsState.Available = true
	h.svc.windowsState.ComponentsChecked = time.Now()
	h.svc.windowsState.Capabilities = []string{"cli", "desktop", "audio", "terminal", "clipboard"}
	h.svc.windowsState.Components = map[string]WindowsComponentState{
		"cli":      {Installed: false, Ready: false, Reason: "cli_tools_missing_or_invalid", Dependencies: map[string]bool{"python": false, "claude": true, "git_bash": true}},
		"desktop":  {Installed: false, Ready: false, Reason: "desktop_not_installed"},
		"audio":    {Supported: true, Installed: true, Ready: false, Reason: "audio_status_unavailable", Stage: "render_activate", NativeCode: "80040154"},
		"terminal": {Installed: true, Ready: true},
		"clipboard": {Installed: true, Ready: true},
	}
	h.svc.mu.Unlock()

	w := h.req(http.MethodGet, "/api/status", h.svc.origin, "", true, true)
	var status struct {
		Capabilities WindowsCapabilitiesView `json:"guest_capabilities"`
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &status) != nil {
		t.Fatalf("actual status handler: %d %s", w.Code, w.Body.String())
	}
	for _, name := range []string{"cli", "desktop", "audio"} {
		if !status.Capabilities.Registered[name] {
			t.Fatalf("RPC registration lost: %s", name)
		}
	}
	for _, name := range []string{"claude-cli", "claude-desktop", "audio", "desktop-file-chooser", "desktop-downloads", "phone-browser", "phone-desktop", "legacy-mobile-migration"} {
		if status.Capabilities.Available[name] {
			t.Fatalf("unready component advertised: %s", name)
		}
		found := false
		for _, missing := range status.Capabilities.Unavailable {
			if missing == name {
				found = true
			}
		}
		if !found {
			t.Fatalf("missing capability omitted: %s", name)
		}
	}
	if !status.Capabilities.Installed["audio"] || status.Capabilities.Installed["claude-cli"] || status.Capabilities.Installed["claude-desktop"] {
		t.Fatalf("installed prerequisites conflated with registration: %+v", status.Capabilities.Installed)
	}
	if status.Capabilities.Components["audio"].Stage != "render_activate" || status.Capabilities.Components["audio"].NativeCode != "80040154" || status.Capabilities.Components["cli"].Dependencies["python"] {
		t.Fatalf("safe diagnostic/dependency status lost: %+v", status.Capabilities.Components)
	}

	h.svc.mu.Lock()
	h.svc.windowsState.Components["desktop"] = WindowsComponentState{Installed: true, Ready: true}
	h.svc.windowsState.Components["cli"] = WindowsComponentState{Installed: true, Ready: true}
	caps := h.svc.windowsCapabilitiesLocked(h.svc.safetySnapshot())
	if !caps.Available["claude-desktop"] || !caps.Available["claude-cli"] {
		h.svc.mu.Unlock()
		t.Fatal("verified installed components must remain usable before on-demand app start")
	}
	h.svc.windowsState.Available = false
	caps = h.svc.windowsCapabilitiesLocked(h.svc.safetySnapshot())
	if caps.Available["claude-cli"] || caps.Available["claude-desktop"] || caps.Available["terminal"] {
		h.svc.mu.Unlock()
		t.Fatal("locked GUI retained readiness")
	}
	h.svc.windowsState.Available = true
	h.svc.windowsState.Capabilities = []string{"desktop"}
	caps = h.svc.windowsCapabilitiesLocked(h.svc.safetySnapshot())
	if caps.Available["claude-cli"] || !caps.Installed["claude-cli"] {
		h.svc.mu.Unlock()
		t.Fatal("newly installed CLI without registered handler must require agent reload")
	}
	h.svc.windowsState.ComponentsChecked = time.Now().Add(-time.Minute)
	caps = h.svc.windowsCapabilitiesLocked(h.svc.safetySnapshot())
	h.svc.mu.Unlock()
	if caps.Available["claude-desktop"] {
		t.Fatal("old component cache remained ready without active status polling")
	}
}
