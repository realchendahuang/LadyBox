package mobile

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// TestWindowsMobileNativePairingNoPromptE2E is a native Windows QA opt-in probe.
func TestWindowsMobileNativePairingNoPromptE2E(t *testing.T) {
	profile := os.Getenv("CAGE_WINDOWS_GUEST_QA_PROFILE")
	if runtime.GOOS != "windows" || profile == "" || os.Getenv("CAGE_TEST_WINDOWS_MOBILE_NATIVE") != "1" {
		t.Skip("requires an explicitly paired isolated native Windows guest")
	}
	binding, err := guestos.LoadWindowsProfile(profile)
	if err != nil || binding == nil {
		t.Fatalf("paired Windows QA profile: %v", err)
	}
	s := testServer(t)
	if err := guestos.BindWindowsProfile(s.profile, *binding); err != nil {
		t.Fatal(err)
	}
	s.runtime.mu.Lock()
	s.runtime.winProfile = binding
	s.runtime.winCaps = map[string]bool{"cli": true, "terminal": true, "projects": true}
	s.runtime.mu.Unlock()
	s.runtime.SetReady(true)
	defer s.terminals.CloseAll()
	ctx, cancel := context.WithTimeout(s.runtime.LifetimeContext(), 20*time.Second)
	defer cancel()
	_ = ctx
	workspace, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := core.WritePrivate(filepath.Join(s.profile, "environment.json"), map[string]string{"directory": workspace}); err != nil {
		t.Fatal(err)
	}
	client, phoneCtx := pairedWindowsPhoneForTest(t, s)
	creation := uuid.NewString()
	encoded, _ := json.Marshal(map[string]any{"id": creation, "workspace": workspace})
	reply, err := client.Do(phoneCtx, http.MethodPost, "/api/mobile/cli/sessions", encoded)
	if err != nil || reply.Status != http.StatusOK {
		t.Fatalf("real phone/native ConPTY launch: %v %#v", err, reply)
	}
	var session core.MobileSession
	if json.Unmarshal(reply.Body, &session) != nil || session.ID != creation || session.DesktopTerminalID == "" {
		t.Fatal("phone did not receive the same desktop terminal")
	}
	phoneView, err := client.Do(phoneCtx, http.MethodGet, "/api/mobile/cli/sessions/"+creation, nil)
	if err != nil || phoneView.Status != http.StatusOK {
		t.Fatalf("native phone view: %v %#v", err, phoneView)
	}
	desktopView := windowsBrowserRequestForTest(s, http.MethodGet, "/api/cli/sessions/"+creation, nil)
	var phone, desktop core.MobileSession
	if desktopView.Code != http.StatusOK || json.Unmarshal(phoneView.Body, &phone) != nil || json.Unmarshal(desktopView.Body.Bytes(), &desktop) != nil || phone.ID != desktop.ID || phone.DesktopTerminalID != desktop.DesktopTerminalID {
		t.Fatal("phone/desktop native execution identity differs")
	}
	t.Logf("actual shared execution opened; model-send readiness=%v (no prompt or login sent)", phone.CanSend != nil && *phone.CanSend)
}
