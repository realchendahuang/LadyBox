//go:build e2e && darwin && (amd64 || arm64)

package mobile

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// Uses an existing test guest, a separate host account/session catalog and a
// new random guest conversation. No subscription credentials are required.
func TestMacOSGuestClaudeCode(t *testing.T) {
	profile := os.Getenv("CAGE_TEST_MACOS_CLI_PROFILE")
	if profile == "" {
		t.Skip("set CAGE_TEST_MACOS_CLI_PROFILE to an explicitly selected test guest")
	}
	binding, err := guestos.LoadMacOSProfile(profile)
	if err != nil || binding == nil {
		t.Fatal("test guest binding unavailable")
	}
	s := testServer(t)
	s.runtime.mu.Lock()
	s.runtime.macProfile = binding
	s.runtime.mu.Unlock()
	for _, file := range []string{"macos-known-hosts", "state/lima/_config/user", "state/lima/mac/ssh.config", "state/lima/mac/cage-running.json"} {
		dest := filepath.Join(s.profile, file)
		if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join(profile, file), dest); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.Symlink(filepath.Join(profile, "state/lima/mac/ssh.config"), filepath.Join(s.instDir, "ssh.config"))
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := core.WritePrivate(filepath.Join(s.profile, "environment.json"), map[string]string{"directory": dir}); err != nil {
		t.Fatal(err)
	}
	s.prefs.SetClientWorkspace(dir)
	s.runtime.SetReady(true)
	call := func(method, route, body string, result any) {
		t.Helper()
		req := httptest.NewRequest(method, s.runtime.Origin()+route, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", s.runtime.Origin())
		req.AddCookie(&http.Cookie{Name: s.auth.CookieName(), Value: s.auth.session})
		req.AddCookie(&http.Cookie{Name: s.auth.CookieName() + "-desktop", Value: core.TrustedViewProof(s.auth.token)})
		resp := httptest.NewRecorder()
		s.handler().ServeHTTP(resp, req)
		if resp.Code != 200 {
			t.Fatalf("%s: %d %s", route, resp.Code, resp.Body.String())
		}
		if err := json.Unmarshal(resp.Body.Bytes(), result); err != nil {
			t.Fatal(err)
		}
	}
	var tab struct {
		ID     string
		Shared string `json:"cli_session_id"`
	}
	call("POST", "/api/terminals", `{"kind":"claude","workspace":""}`, &tab)
	if tab.ID == "" || !core.ValidCLIUUID(tab.Shared) {
		t.Fatal("no shared terminal")
	}
	session := s.terminals.GetTerminal(tab.ID)
	defer func() {
		s.terminals.CloseAll()
		_ = s.svc.Close()
		s.svc.mobileCLI.mu.Lock()
		rec, err := s.svc.mobileCLI.record(s.profile, tab.Shared)
		s.svc.mobileCLI.mu.Unlock()
		if err != nil {
			t.Error("missing QA session binding")
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 16*time.Second)
		defer cancel()
		var ended struct{ OK bool }
		for !ended.OK && ctx.Err() == nil {
			err = s.svc.runCLIChannel(ctx, "purge", map[string]string{"cli_id": rec.CLIID, "config": rec.GuestConfig, "workspace": rec.GuestWorkspace, "account": "default"}, &ended)
			if !ended.OK {
				time.Sleep(250 * time.Millisecond)
			}
		}
		if !ended.OK {
			t.Errorf("could not clean up this QA conversation: %v", err)
		}
	}()
	deadline := time.Now().Add(40 * time.Second)
	for {
		output := cliStartupText(session.History())
		if strings.Contains(output, "UnabletoconnecttoAnthropic") {
			t.Fatal("the test guest needs a currently authorized network connection")
		}
		if strings.Contains(output, "ClaudeCodev") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("official native CLI did not present its interactive terminal")
		}
		time.Sleep(150 * time.Millisecond)
	}
	var index struct {
		Sessions []core.MobileSummary
		Notice   string
	}
	call("GET", "/api/cli/sessions", "", &index)
	found := false
	for _, item := range index.Sessions {
		if item.ID == tab.Shared {
			found = true
		}
	}
	if !found || index.Notice != "" {
		t.Fatalf("CLI catalog did not rediscover the active conversation: %s", index.Notice)
	}
	var reopened core.MobileSession
	call("POST", "/api/cli/sessions/"+tab.Shared+"/open", `{}`, &reopened)
	if reopened.DesktopTerminalID != tab.ID {
		t.Fatalf("reconnect created a different terminal")
	}
	if n := len(s.terminals.TerminalSnapshots()); n != 1 {
		t.Fatalf("reconnect published %d terminals", n)
	}
	t.Log("ordinary macOS account launched the official Claude Code terminal; active session rediscovered and reattached")
}
