package mobile

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/mobilelink"
	"github.com/sylvinus/agent-vm/internal/relay"
	"github.com/sylvinus/agent-vm/internal/remotelink"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func testSharedPhoneFavorites(t *testing.T, ctx context.Context, s *testHarness, phone *mobilelink.Client) {
	t.Helper()
	const path = "/api/mobile/browser/favorites"
	call := func(method, body string) core.Favorites {
		t.Helper()
		reply, err := phone.Do(ctx, method, path, []byte(body))
		if err != nil || reply.Status != 200 {
			t.Fatalf("paired favorites: %+v %v", reply, err)
		}
		var f core.Favorites
		if err := json.Unmarshal(reply.Body, &f); err != nil {
			t.Fatal(err)
		}
		return f
	}
	if w := pairedHostRequest(s, "GET", path, ""); w.Code != 403 {
		t.Fatal("unpaired connection could read favorites")
	}
	if w := pairedHostRequest(s, "POST", path, `{"action":"save_folder","title":"forbidden"}`); w.Code != 403 {
		t.Fatal("unpaired connection could write favorites")
	}
	w := pairedHostRequest(s, "POST", "/api/favorites", `{"action":"save_folder","title":"Shared"}`)
	if w.Code != 200 {
		t.Fatal(w.Code)
	}
	initial := call("GET", "")
	if len(initial.Folders) != 1 || initial.Folders[0].Title != "Shared" {
		t.Fatal("phone missed desktop folder")
	}
	f := call("POST", fmt.Sprintf(`{"action":"save","title":"Docs","url":"https://example.com/docs","folder_id":%q}`, initial.Folders[0].ID))
	var desktop core.Favorites
	w = pairedHostRequest(s, "GET", "/api/favorites", "")
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &desktop) != nil || len(desktop.Items) != 1 || len(f.Items) != 1 || f.Items[0] != desktop.Items[0] {
		t.Fatal("desktop did not see phone bookmark")
	}
	w = pairedHostRequest(s, "POST", "/api/favorites", fmt.Sprintf(`{"action":"delete","id":%q}`, f.Items[0].ID))
	if w.Code != 200 || len(call("GET", "").Items) != 0 {
		t.Fatal("desktop deletion did not reach phone")
	}
}

// Drive the same management routes as the desktop settings page. Separate
// workbench instances must recover the same on-disk pairing after a restart.
func TestDesktopPhonePairingLifecycle(t *testing.T) {
	edge, err := relay.New(relay.Config{PublicRooms: true, AdminToken: strings.Repeat("x", 32)})
	if err != nil {
		t.Fatal(err)
	}
	relayHTTP := httptest.NewServer(edge)
	t.Cleanup(func() { edge.Close(); relayHTTP.Close() })
	origin := relayHTTP.URL
	s, networkGate := grantedToolUpdateServer(t)
	serve := func(s *testHarness) {
		server := httptest.NewUnstartedServer(s.handler())
		s.runtime.SetOrigin("http://" + server.Listener.Addr().String())
		server.Config.Handler = s.handler()
		server.Start()
		t.Cleanup(server.Close)
		t.Cleanup(s.svc.StopPhone)
	}
	manage := func(s *testHarness, method string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, s.runtime.Origin()+"/api/mobile-pair", strings.NewReader("{}"))
		r.Header.Set("Origin", s.runtime.Origin())
		r.Header.Set("Content-Type", "application/json")
		r.AddCookie(&http.Cookie{Name: s.auth.CookieName(), Value: s.auth.session})
		r.AddCookie(&http.Cookie{Name: s.auth.CookieName() + "-desktop", Value: core.TrustedViewProof(s.auth.token)})
		w := httptest.NewRecorder()
		s.handler().ServeHTTP(w, r)
		return w
	}
	s.prefs.mu.Lock()
	s.prefs.prefs.MobileRelay = origin
	s.prefs.mu.Unlock()
	serve(s)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	phone, err := remotelink.NewIdentity()
	if err != nil {
		t.Fatal(err)
	}
	w := manage(s, "POST")
	var code struct{ Manual, Image string }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &code) != nil || !strings.HasPrefix(code.Manual, "CAGE-") || !strings.HasPrefix(code.Image, "data:image/png;base64,") {
		t.Fatalf("desktop pairing code unavailable (HTTP %d): %s", w.Code, w.Body.String())
	}
	credentials, err := mobilelink.RedeemPair(ctx, code.Manual, origin, phone.Pin)
	if err != nil {
		t.Fatal(err)
	}
	var record mobilelink.PairedHost
	if err := json.Unmarshal([]byte(credentials), &record); err != nil {
		t.Fatal(err)
	}
	connect := func() *mobilelink.Client {
		t.Helper()
		for {
			room, err := mobilelink.LookupRoom(ctx, origin, record.Lookup)
			if err == nil {
				client, err := mobilelink.ConnectClient(ctx, origin, room.ID, room.ClientToken, phone, record.HostPin)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { client.Close() })
				return client
			}
			if !errors.Is(err, mobilelink.ErrNoInvitation) || ctx.Err() != nil {
				t.Fatal(err)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
	read := func(client *mobilelink.Client, status int) {
		t.Helper()
		reply, err := client.Do(ctx, "GET", "/api/mobile/cli/projects", nil)
		if err != nil {
			t.Fatal(err)
		}
		if reply.Status != status {
			t.Fatalf("projects: got %d, want %d", reply.Status, status)
		}
	}
	client := connect()
	read(client, 200)
	// Legacy pairings gain a model over the authenticated phone tunnel without
	// changing their key, lookup token, or the optical pairing protocol.
	if w := manage(s, "GET"); w.Code != 200 || !strings.Contains(w.Body.String(), `"device":null`) {
		t.Fatal("legacy pairing should have no invented model")
	}
	reply, err := client.Do(ctx, "POST", "/api/mobile/device", []byte(`{"platform":"android","model":"Google Pixel 9 Pro"}`))
	if err != nil || reply.Status != http.StatusOK {
		t.Fatalf("device report failed: %+v, %v", reply, err)
	}
	if w := manage(s, "GET"); w.Code != 200 || !strings.Contains(w.Body.String(), `"model":"Google Pixel 9 Pro"`) || strings.Contains(w.Body.String(), record.Lookup) || strings.Contains(w.Body.String(), phone.Pin) {
		t.Fatal("pairing status must expose model without credentials")
	}
	for _, input := range []string{`{"platform":"other","model":"Unknown"}`, `{"platform":"ios","model":""}`, `{"platform":"ios","model":"bad\nmodel"}`} {
		reply, err := client.Do(ctx, "POST", "/api/mobile/device", []byte(input))
		if err != nil || reply.Status != http.StatusBadRequest {
			t.Fatalf("invalid device report was accepted: %+v, %v", reply, err)
		}
	}
	// An authenticated desktop session is not the pinned phone tunnel.
	r := httptest.NewRequest("POST", s.runtime.Origin()+"/api/mobile/device", strings.NewReader(`{"platform":"ios","model":"other phone"}`))
	r.Header.Set("Origin", s.runtime.Origin())
	r.Header.Set("Content-Type", "application/json")
	r.AddCookie(&http.Cookie{Name: s.auth.CookieName(), Value: s.auth.session})
	w = httptest.NewRecorder()
	s.handler().ServeHTTP(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatalf("desktop session could overwrite phone model: %d", w.Code)
	}
	testSharedPhoneFavorites(t, ctx, s, client)
	testPairedBrowser(t, ctx, s, client, networkGate)
	client.Close()
	s.svc.phones.mu.Lock()
	powerCtx, powerDone := s.svc.phones.powerCtx, s.svc.phones.powerDone
	s.svc.phones.mu.Unlock()
	if powerCtx == nil || powerCtx.Err() != nil {
		t.Fatal("phone disconnect stopped standby power request")
	}
	s.svc.stopPhone()
	select {
	case <-powerDone:
	default:
		t.Fatal("host shutdown left power request running")
	}
	// Restore an old enrollment whose Desktop and browser switches were off.
	saved, err := os.ReadFile(s.svc.phoneFile())
	if err != nil {
		t.Fatal(err)
	}
	var legacy map[string]json.RawMessage
	if err := json.Unmarshal(saved, &legacy); err != nil {
		t.Fatal(err)
	}
	legacy["BrowserAllowed"] = json.RawMessage("false")
	legacy["DesktopAllowed"] = json.RawMessage("false")
	newHost, restoredGate := grantedToolUpdateServer(t)
	newHost.display.desktopVisible = func(bool) error { return nil }
	if err := core.WritePrivate(newHost.svc.phoneFile(), legacy); err != nil {
		t.Fatal(err)
	}
	serve(newHost)
	if err := newHost.svc.restorePhone(); err != nil {
		t.Fatal(err)
	}
	if w := manage(newHost, "GET"); w.Code != 200 || !strings.Contains(w.Body.String(), `"model":"Google Pixel 9 Pro"`) {
		t.Fatal("phone model was lost after restarting the host")
	}
	client = connect()
	read(client, 200)
	newHost.svc.phones.mu.Lock()
	proof := newHost.svc.phones.roomProof
	newHost.svc.phones.mu.Unlock()
	if got := request(newHost, "GET", "/api/mobile/cli/projects", "", "", false); got.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated access to mobile projects: HTTP %d", got.Code)
	}
	for _, denied := range []struct{ path, proof string }{
		{"/api/mobile/cli/projects", "old-room"},
		{"/api/settings", proof},
		{"/api/mobile-pair", proof},
	} {
		if got := windowsPhoneRequest(t, newHost, "GET", denied.path, "", denied.proof); got.Code != http.StatusForbidden {
			t.Fatalf("untrusted access to %s: HTTP %d", denied.path, got.Code)
		}
	}
	newHost.browser.SetTransport(browserTransportFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path == "/phone-browser/action" {
			restoredGate.Close("network lost before action frame returned")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}")), Header: http.Header{}}, nil
	}))
	for _, surface := range []string{"browser", "desktop"} {
		reply, err := client.Do(ctx, "POST", "/api/mobile/"+surface+"/open", []byte(`{"id":"d872e7ef-e0ef-44b7-a256-38395cc6ee16","width":390,"height":640}`))
		if err != nil || reply.Status != 200 {
			t.Fatalf("restored %s session: %+v, %v", surface, reply, err)
		}
	}
	reply, err = client.Do(ctx, "POST", "/api/mobile/browser/d872e7ef-e0ef-44b7-a256-38395cc6ee16/action",
		[]byte(`{"type":"scroll","document":"test","x":0,"y":0,"dx":0,"dy":20,"return_frame":true}`))
	if err != nil || reply.Status != http.StatusConflict {
		t.Fatalf("network change must withhold attached frame: %+v, %v", reply, err)
	}
	if w := manage(newHost, "DELETE"); w.Code != 200 {
		t.Fatalf("revoke: HTTP %d", w.Code)
	}
	newHost.svc.phones.mu.Lock()
	removedPowerDone := newHost.svc.phones.powerDone
	newHost.svc.phones.mu.Unlock()
	select {
	case <-removedPowerDone:
	case <-time.After(3 * time.Second):
		t.Fatal("unpairing left power request running")
	}
	if _, err := os.Stat(newHost.svc.phoneFile()); !os.IsNotExist(err) {
		t.Fatal("revoked credentials still on disk")
	}
	if w := manage(newHost, "GET"); !strings.Contains(w.Body.String(), `"device":null`) || strings.Contains(w.Body.String(), "Pixel") {
		t.Fatal("removed phone model remains in pairing status")
	}
	for {
		_, err := client.Do(ctx, "GET", "/api/mobile/cli/projects", nil)
		if err != nil {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("active phone retained access after revocation")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, err := mobilelink.LookupRoom(ctx, origin, record.Lookup); !errors.Is(err, mobilelink.ErrNoInvitation) {
		t.Fatalf("revoked lookup %v", err)
	}
}
