//go:build !windows

package env

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type disconnectedMacLoginResponse struct{ *httptest.ResponseRecorder }

func (disconnectedMacLoginResponse) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }

func TestMacOSMaintenanceHTTPBoundaryAndRunnerUpgrade(t *testing.T) {
	shortProfile, err := os.MkdirTemp("/tmp", "cage-maint-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortProfile) })

	h := newTestHarness(t, func(d *Deps) {
		d.Profile = shortProfile
		d.MacOSGuest = &guestos.MacOSProfile{Instance: "mac", User: "trial"}
	})
	h.svc.SetReady(true)
	if err := os.MkdirAll(h.svc.InstanceDir(), 0700); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("unix", filepath.Join(h.svc.InstanceDir(), "cage-login.sock"))
	if err != nil {
		t.Fatal(err)
	}
	requests := make(chan guestos.MacLoginRequest, 4)
	var legacy atomic.Bool
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			var input guestos.MacLoginRequest
			if json.NewDecoder(connection).Decode(&input) == nil {
				requests <- input
				response := guestos.MacLoginReply{MaintenanceVersion: 1, Session: "fixture-session"}
				if legacy.Load() {
					response = guestos.MacLoginReply{Closed: true}
				}
				_ = json.NewEncoder(connection).Encode(response)
			}
			_ = connection.Close()
		}
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		<-done
	})

	body := `{"action":"fill-password","maintenance":"projects","session":"fixture-session","geometry":"verified-window","password":"untrusted-input","initial_setup":true}`
	if response := h.req(http.MethodPost, "/api/macos/maintenance", h.svc.origin, body, true, false); response.Code != http.StatusNotFound {
		t.Fatalf("untrusted maintenance accepted by handler: %d", response.Code)
	}
	if response := h.req(http.MethodPost, "/api/macos/maintenance", h.svc.origin, body, true, true); response.Code != http.StatusOK {
		t.Fatalf("trusted maintenance failed: %d %s", response.Code, response.Body.String())
	}
	input := <-requests
	if input.Setup || input.Password != "" || input.Maintenance != "projects" || input.Geometry != "verified-window" || input.Action != "fill-password" {
		t.Fatalf("maintenance boundary changed: action=%s purpose=%s setup=%v", input.Action, input.Maintenance, input.Setup)
	}

	for _, badBody := range []string{
		`{"action":"open","maintenance":"desktop"}`,
		`{"action":"show-password","maintenance":"projects"}`,
		`{"action":"finish","maintenance":"projects"}`,
	} {
		if response := h.req(http.MethodPost, "/api/macos/maintenance", h.svc.origin, badBody, true, true); response.Code != http.StatusBadRequest {
			t.Fatalf("invalid maintenance request %s returned %d", badBody, response.Code)
		}
	}
	if response := h.req(http.MethodPost, "/api/macos/first-setup", h.svc.origin, `{"action":"open"}`, true, true); response.Code != http.StatusGone {
		t.Fatalf("completed initial setup was reopened: %d", response.Code)
	}

	legacy.Store(true)
	response := h.req(http.MethodPost, "/api/macos/maintenance", h.svc.origin, `{"action":"open","maintenance":"projects"}`, true, true)
	<-requests
	var result guestos.MacLoginReply
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &result) != nil || result.Recovery != "environment-restart" || !result.Closed {
		t.Fatalf("old runner did not request a safe restart: %d %s", response.Code, response.Body.String())
	}

	legacy.Store(false)
	if response := h.req(http.MethodPost, "/api/macos/maintenance", h.svc.origin, `{"action":"open","maintenance":"projects"}`, true, true); response.Code != http.StatusOK {
		t.Fatal("could not open the current maintenance runner")
	}
	<-requests

	// Disconnected HTTP reply must revoke its newly opened view immediately.
	closeReq := func() guestos.MacLoginRequest {
		request := httptest.NewRequest(http.MethodPost, h.svc.origin+"/api/macos/maintenance", strings.NewReader(`{"action":"open","maintenance":"projects"}`))
		request.Header.Set("Origin", h.svc.origin)
		request.Header.Set("Content-Type", "application/json")
		request.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.SessionToken()})
		request.AddCookie(&http.Cookie{Name: h.auth.CookieName() + "-desktop", Value: core.TrustedViewProof(h.auth.LauncherToken())})
		h.router.ServeHTTP(disconnectedMacLoginResponse{httptest.NewRecorder()}, request)
		if open := <-requests; open.Action != "open" {
			t.Fatal("disconnected response fixture did not open the maintenance view")
		}
		select {
		case c := <-requests:
			return c
		case <-time.After(3 * time.Second):
			t.Fatal("an undelivered HTTP response retained its maintenance view")
			return guestos.MacLoginRequest{}
		}
	}()
	if closeReq.Action != "close" || closeReq.Session != "fixture-session" {
		t.Fatal("a failed HTTP reply did not close its newly opened view")
	}

	if response := h.req(http.MethodPost, "/api/macos/maintenance", h.svc.origin, `{"action":"open","maintenance":"projects"}`, true, true); response.Code != http.StatusOK {
		t.Fatal("could not reopen the maintenance runner")
	}
	<-requests
	h.svc.BeginClose()
	select {
	case c := <-requests:
		if c.Action != "close" || c.Session != "fixture-session" || c.Maintenance != "projects" {
			t.Fatal("workbench close did not revoke its maintenance session")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("workbench close retained the maintenance view")
	}

	h.svc.trackMacLogin(
		guestos.MacLoginRequest{Action: "open", Maintenance: "projects"},
		guestos.MacLoginReply{Session: "late-session"},
	)
	select {
	case c := <-requests:
		if c.Action != "close" || c.Session != "late-session" {
			t.Fatal("a late open response retained a session after shutdown")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("a late open response retained its cancelled maintenance view")
	}
}
