package remote

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type gatewayLocalFixture struct {
	endpoint              *httptest.Server
	connections, commands atomic.Int32
	connectErr            error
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

func (f *gatewayLocalFixture) Connect(ctx context.Context) (*Session, error) {
	f.connections.Add(1)
	if f.connectErr != nil {
		return nil, f.connectErr
	}
	return &Session{
		Origin:    f.endpoint.URL,
		Client:    f.endpoint.Client(),
		Transport: f.endpoint.Client().Transport,
		Context:   ctx,
		Manifest:  core.PublicManifest{Platform: "linux", InstanceID: strings.Repeat("a", 64)},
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

func TestDesktopLocalGatewayLifecycleAndStaleIDs(t *testing.T) {
	h, f := gatewayFixture(t)
	d := h.service.Gateway()
	none := d.Context().ConnectionID
	if c := d.Context(); c.Mode != "none" || c.ConnectionID == "" || f.connections.Load() != 0 {
		t.Fatal("cold shell started a local controller", c)
	}
	if got := gatewayRequest(h, "/api/settings", none); got.Code != http.StatusConflict {
		t.Fatal("unselected view exposed a local business API", got.Code)
	}
	if _, err := d.Prepare(SwitchRequest{ConnectionID: none, Mode: "remote"}); err == nil {
		t.Fatal("gateway accepted unsupported remote mode")
	}
	local := chooseLocal(t, d, none)
	if got := gatewayRequest(h, "/api/status", local); got.Code != http.StatusOK || !strings.Contains(got.Body.String(), "local-controller") {
		t.Fatal("selected view did not go to the local controller", got.Code, got.Body.String())
	}
	if err := d.Disconnect(context.Background(), SwitchRequest{ConnectionID: local}); err != nil {
		t.Fatal(err)
	}
	second := chooseLocal(t, d, d.Context().ConnectionID)
	if second == local {
		t.Fatal("local reconnection reused a generation")
	}
	for _, stale := range []string{"", none, "local", local} {
		if got := gatewayRequest(h, "/api/status", stale); got.Code != http.StatusConflict {
			t.Fatalf("obsolete ID %q reached local runtime, code %d", stale, got.Code)
		}
	}
	if got := gatewayRequest(h, "/api/status", second); got.Code != http.StatusOK {
		t.Fatal("current connection rejected", got.Code)
	}
}

func TestDesktopLocalCandidateFailurePreservesGenerationGuard(t *testing.T) {
	h, f := gatewayFixture(t)
	d := h.service.Gateway()
	none := d.Context().ConnectionID
	f.connectErr = errors.New("controller unavailable")
	failed, err := d.Prepare(SwitchRequest{ConnectionID: none, Mode: "local"})
	if err != nil {
		t.Fatal(err)
	}
	candidateState(t, d, "failed")
	if got := gatewayRequest(h, "/api/status", failed.ID); got.Code != http.StatusConflict {
		t.Fatal("uncommitted candidate dispatched a business API", got.Code)
	}
	if err = d.Commit(context.Background(), SwitchRequest{ConnectionID: none, CandidateID: failed.ID}); err == nil {
		t.Fatal("failed candidate committed")
	}
	if err = d.CancelCandidate(SwitchRequest{ConnectionID: none, CandidateID: failed.ID}); err != nil {
		t.Fatal(err)
	}
	f.connectErr = nil
	local := chooseLocal(t, d, d.Context().ConnectionID)
	f.status = DesktopLocalStatus{Available: true, Known: true, ServiceRunning: true, ControllerID: "current-controller"}
	if err = d.StopLocalCard(context.Background(), SwitchRequest{ConnectionID: local, LocalControllerID: "wrong-id"}); err == nil {
		t.Fatal("wrong controller ID stopped local controller")
	}
	stopped := false
	f.release = func(observed DesktopLocalStatus, stop bool) error {
		stopped = stop && observed.ControllerID == "current-controller"
		return nil
	}
	if err = d.StopLocalCard(context.Background(), SwitchRequest{ConnectionID: local, LocalControllerID: "current-controller"}); err != nil {
		t.Fatal(err)
	}
	if !stopped || d.Context().Mode != "none" || d.Context().ConnectionID == local {
		t.Fatalf("stop local card left stale active view: stopped=%v ctx=%+v", stopped, d.Context())
	}
}
