package remote

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/remotehost"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type gatewayLocalFixture struct {
	endpoint              *httptest.Server
	connections, commands atomic.Int32
	status                DesktopLocalStatus
	release               func(DesktopLocalStatus, bool) error
	owned                 bool
}

func gatewayFixture(t *testing.T) (*testHarness, *gatewayLocalFixture) {
	t.Helper()
	f := &gatewayLocalFixture{status: DesktopLocalStatus{Known: true, Available: true}}
	f.endpoint = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		f.commands.Add(1)
		_, _ = w.Write([]byte(`{"upstream":"local-controller"}`))
	}))
	t.Cleanup(f.endpoint.Close)
	h := newTestHarness(t, func(deps *Deps) {
		deps.Local = f
	}, func(r *gin.Engine) {
		r.GET("/api/status", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"ok": true}) })
		r.GET("/api/settings", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"ok": true}) })
	})
	return h, f
}

func (f *gatewayLocalFixture) Connect(ctx context.Context) (*remotehost.Session, error) {
	f.connections.Add(1)
	return &remotehost.Session{
		Origin:    f.endpoint.URL,
		Client:    f.endpoint.Client(),
		Transport: f.endpoint.Client().Transport,
		Context:   ctx,
		Manifest:  remotehost.PublicManifest{Platform: "linux", InstanceID: strings.Repeat("a", 64)},
	}, nil
}

func (f *gatewayLocalFixture) Status(context.Context) (DesktopLocalStatus, error) {
	return f.status, nil
}

func (f *gatewayLocalFixture) Release(_ context.Context, expected DesktopLocalStatus, stop bool) error {
	if f.release == nil {
		return errors.New("unexpected release")
	}
	return f.release(expected, stop)
}

func (f *gatewayLocalFixture) ReleaseOwnedIdle(context.Context, DesktopLocalStatus) (bool, error) {
	return f.owned, nil
}

func candidateState(t *testing.T, d *DesktopGateway, want string) *core.DesktopCandidate {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		c := d.Context().Candidate
		if c != nil && c.Connection.State == want {
			return c
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("candidate did not reach %s: %+v", want, d.Context().Candidate)
	return nil
}

func gatewayRequest(h *testHarness, path, generation string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, h.origin+path, nil)
	r.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
	if generation != "" {
		r.Header.Set(core.ConnectionHeader, generation)
	}
	w := httptest.NewRecorder()
	h.engine.ServeHTTP(w, r)
	return w
}

func chooseLocal(t *testing.T, d *DesktopGateway, id string) string {
	t.Helper()
	c, e := d.Prepare(SwitchRequest{ConnectionID: id, Mode: "local"})
	if e != nil {
		t.Fatal(e)
	}
	candidateState(t, d, "connected")
	if e = d.Commit(context.Background(), SwitchRequest{ConnectionID: id, CandidateID: c.ID}); e != nil {
		t.Fatal(e)
	}
	return c.ID
}

func TestDesktopCandidateFailurePreservesLiveViewAndStaleLocalIDs(t *testing.T) {
	h, f := gatewayFixture(t)
	d := h.service.Gateway()
	none := d.Context().ConnectionID
	if c := d.Context(); c.Mode != "none" || c.ConnectionID == "" || f.connections.Load() != 0 {
		t.Fatal("cold shell started a local controller", c)
	}
	if got := gatewayRequest(h, "/api/settings", none); got.Code != http.StatusConflict {
		t.Fatal("unselected view exposed a local business API", got.Code)
	}
	local := chooseLocal(t, d, none)
	if got := gatewayRequest(h, "/api/status", local); got.Code != http.StatusOK || !strings.Contains(got.Body.String(), "local-controller") {
		t.Fatal("selected view did not go to the local controller", got.Code, got.Body.String())
	}
	// The SSH connector fails on our nonexistent fixture key, before network access.
	host, err := h.service.Store().Upsert(remotehost.HostProfile{
		Name: "fixture",
		Host: "127.0.0.1",
		Port: 22,
		User: "cage",
		Auth: remotehost.AuthConfig{Kind: "key_file", IdentityFile: filepath.Join(t.TempDir(), "absent")},
	})
	if err != nil {
		t.Fatal(err)
	}
	remote, err := d.Prepare(SwitchRequest{ConnectionID: local, Mode: "remote", HostID: host.ID})
	if err != nil {
		t.Fatal(err)
	}
	candidateState(t, d, "failed")
	if got := gatewayRequest(h, "/api/status", remote.ID); got.Code != http.StatusConflict {
		t.Fatal("uncommitted target dispatched a business API", got.Code)
	}
	if err = d.Commit(context.Background(), SwitchRequest{ConnectionID: local, CandidateID: remote.ID, LocalAction: "stop"}); err == nil {
		t.Fatal("failed candidate could stop or replace the current view")
	}
	if got := gatewayRequest(h, "/api/status", local); got.Code != http.StatusOK || f.commands.Load() != 2 {
		t.Fatal("candidate failure affected the live view")
	}
	if err = d.CancelCandidate(SwitchRequest{ConnectionID: local, CandidateID: remote.ID}); err != nil {
		t.Fatal(err)
	}
	if err = d.Disconnect(context.Background(), SwitchRequest{ConnectionID: local}); err != nil {
		t.Fatal(err)
	}
	second := chooseLocal(t, d, d.Context().ConnectionID)
	if second == local {
		t.Fatal("local reconnection reused a generation")
	}
	for _, stale := range []string{"", none, "local", local, remote.ID} {
		if got := gatewayRequest(h, "/api/status", stale); got.Code != http.StatusConflict {
			t.Fatalf("obsolete ID %q reached local runtime, code %d", stale, got.Code)
		}
	}
	if got := gatewayRequest(h, "/api/status", second); got.Code != http.StatusOK {
		t.Fatal("current connection rejected", got.Code)
	}
}

func TestDesktopRemoteCommitRequiresDecisionBeforeReleasingObservedLocal(t *testing.T) {
	h, f := gatewayFixture(t)
	d := h.service.Gateway()
	original := chooseLocal(t, d, d.Context().ConnectionID)
	f.status = DesktopLocalStatus{Available: true, Known: true, Running: true, ServiceRunning: true, LiveTerminals: 1, ControllerID: "current-controller"}
	ctx, cancel := context.WithCancel(context.Background())
	session, err := f.Connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	candidate := &desktopTarget{id: "remote-generation", mode: "remote", ctx: ctx, cancel: cancel, session: session}
	d.mu.Lock()
	d.pending = candidate
	d.mu.Unlock()
	in := SwitchRequest{ConnectionID: original, CandidateID: candidate.id, LocalAction: "auto"}
	if err := d.Commit(context.Background(), in); err == nil {
		t.Fatal("auto released a busy local controller")
	}
	in.LocalAction = "stop"
	in.LocalControllerID = "obsolete-controller"
	if err := d.Commit(context.Background(), in); err == nil {
		t.Fatal("obsolete controller ID stopped the replacement")
	}
	in.LocalControllerID = f.status.ControllerID
	releaseErr := errors.New("simulated release error")
	f.release = func(observed DesktopLocalStatus, stop bool) error {
		if !stop || observed.ControllerID != f.status.ControllerID {
			t.Fatal("wrong stop target")
		}
		if got := gatewayRequest(h, "/api/status", original); got.Code != http.StatusConflict {
			t.Fatal("another window admitted a business request while releasing the local controller")
		}
		return releaseErr
	}
	if err := d.Commit(context.Background(), in); !errors.Is(err, releaseErr) {
		t.Fatalf("release error result %v", err)
	}
	if d.Context().ConnectionID != original {
		t.Fatal("failed stop changed current selection")
	}
	if got := gatewayRequest(h, "/api/status", original); got.Code != http.StatusOK {
		t.Fatal("failed stop left admission frozen for the retained local view")
	}
	in.LocalAction = "keep"
	if err := d.Commit(context.Background(), in); err != nil {
		t.Fatal(err)
	}
	if now := d.Context(); now.Mode != "remote" || now.ConnectionID != candidate.id || now.Candidate != nil {
		t.Fatalf("incorrect committed view: %+v", now)
	}
	if got := gatewayRequest(h, "/api/status", original); got.Code != http.StatusConflict {
		t.Fatal("old local request reached selected remote")
	}
	if err := d.Disconnect(context.Background(), SwitchRequest{ConnectionID: original}); err == nil {
		t.Fatal("stale disconnect closed remote selection")
	}
}

func TestRemoteToRemoteSwitchHonorsBackgroundLocalDecision(t *testing.T) {
	for _, action := range []string{"keep", "stop"} {
		t.Run(action, func(t *testing.T) {
			h, local := gatewayFixture(t)
			d := h.service.Gateway()
			local.status = DesktopLocalStatus{Known: true, Available: true, ServiceRunning: true, Running: true, LiveTerminals: 1, ControllerID: "background-controller"}
			remoteView := func(id string) *desktopTarget {
				ctx, cancel := context.WithCancel(context.Background())
				session, err := local.Connect(ctx)
				if err != nil {
					t.Fatal(err)
				}
				return &desktopTarget{id: id, mode: "remote", ctx: ctx, cancel: cancel, session: session}
			}
			a, b := remoteView("remote-A"), remoteView("remote-B")
			d.mu.Lock()
			d.generation, d.active, d.pending = a.id, a, b
			d.mu.Unlock()
			request := SwitchRequest{ConnectionID: a.id, CandidateID: b.id, LocalAction: "auto"}
			if err := d.Commit(context.Background(), request); err == nil {
				t.Fatal("background local work did not require an explicit choice")
			}
			if got := gatewayRequest(h, "/api/status", a.id); got.Code != http.StatusOK {
				t.Fatal("A became unavailable while waiting for the local decision")
			}
			request.LocalAction, request.LocalControllerID = action, local.status.ControllerID
			stops := 0
			local.release = func(expected DesktopLocalStatus, stop bool) error {
				stops++
				if !stop || expected.ControllerID != local.status.ControllerID {
					t.Fatal("stopped the wrong controller")
				}
				if got := gatewayRequest(h, "/api/status", a.id); got.Code != http.StatusOK {
					t.Fatal("A was released before the local stop completed")
				}
				return nil
			}
			if err := d.Commit(context.Background(), request); err != nil {
				t.Fatal(err)
			}
			if (action == "stop" && stops != 1) || (action == "keep" && stops != 0) {
				t.Fatalf("incorrect workload action: stop count %d", stops)
			}
			if d.Context().ConnectionID != b.id || a.ctx.Err() == nil {
				t.Fatal("successful commit did not switch exclusively to B")
			}
		})
	}
}

func TestRemoteAutoLeavesExternalLocalServiceUntouched(t *testing.T) {
	for _, tc := range []struct {
		name             string
		localView, owned bool
	}{
		{"external-service-with-no-local-view", false, false},
		{"external-service-with-local-view", true, false},
		{"owned-service-with-local-view", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, f := gatewayFixture(t)
			d := h.service.Gateway()
			f.status = DesktopLocalStatus{Known: true, Available: true, ServiceRunning: true, ControllerID: "idle-service"}
			f.owned = tc.owned
			if tc.localView {
				chooseLocal(t, d, d.Context().ConnectionID)
			}
			if err := d.leaveLocal(context.Background(), SwitchRequest{LocalAction: "auto"}, d.active); err != nil {
				t.Fatalf("auto release failed: %v", err)
			}
		})
	}
}
