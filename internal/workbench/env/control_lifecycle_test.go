package env

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestAlreadyAdmittedHandoffsShutDownOnlyOnce(t *testing.T) {
	var count atomic.Int32
	stopped := make(chan struct{}, 16)
	h := newTestHarness(t, func(d *Deps) {
		d.Shutdown = func() {
			count.Add(1)
			stopped <- struct{}{}
		}
	})
	h.router.POST("/api/handoff", h.svc.Handoff)

	var g errgroup.Group
	for range 16 {
		g.Go(func() error {
			r := httptest.NewRequest(http.MethodPost, h.svc.origin+"/api/handoff", strings.NewReader(`{"token":"`+h.svc.token+`"}`))
			r.Header.Set("Origin", h.svc.origin)
			r.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			h.router.ServeHTTP(w, r)
			if w.Code != http.StatusOK && w.Code != http.StatusConflict && w.Code != http.StatusServiceUnavailable {
				t.Errorf("unexpected handoff response: %d %s", w.Code, w.Body.String())
			}
			return nil
		})
	}
	if err := g.Wait(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("handoff did not shut down")
	}

	w := h.req(http.MethodPost, "/api/handoff", h.svc.origin, `{"token":"`+h.svc.token+`"}`, false, false)
	if w.Code != http.StatusServiceUnavailable || count.Load() != 1 {
		t.Fatalf("repeated handoff restarted shutdown: status=%d calls=%d", w.Code, count.Load())
	}
}

func TestHandoffRequiresLauncherSecretAndIdleEnvironment(t *testing.T) {
	for _, busy := range []string{"none", "job", "terminal", "vm", "operation"} {
		t.Run(busy, func(t *testing.T) {
			var stopped atomic.Bool
			h := newTestHarness(t, func(d *Deps) {
				d.Shutdown = func() { stopped.Store(true) }
			})
			h.router.POST("/api/handoff", h.svc.Handoff)

			switch busy {
			case "job":
				h.setJobForTest(Job{ID: "active", Running: true})
			case "terminal":
				h.terminals.live = true
			case "vm":
				path := filepath.Join(h.svc.profile, "state", "lima", "base-building", "cage-running.json")
				if err := core.WritePrivate(path, map[string]int{"pid": os.Getpid()}); err != nil {
					t.Fatal(err)
				}
			case "operation":
				h.svc.op.Lock()
				defer h.svc.op.Unlock()
			}

			if w := h.req(http.MethodPost, "/api/handoff", h.svc.origin, `{"token":"wrong"}`, true, false); w.Code != http.StatusUnauthorized {
				t.Fatalf("session bypassed launcher secret: %d", w.Code)
			}
			if w := h.req(http.MethodPost, "/api/handoff", "https://elsewhere.example", `{"token":"`+h.svc.token+`"}`, false, false); w.Code != http.StatusForbidden {
				t.Fatalf("cross-origin handoff: %d", w.Code)
			}

			w := h.req(http.MethodPost, "/api/handoff", h.svc.origin, `{"token":"`+h.svc.token+`"}`, false, false)
			if busy != "none" {
				if w.Code != http.StatusConflict || stopped.Load() {
					t.Fatalf("terminated busy controller: %d body=%s", w.Code, w.Body.String())
				}
				return
			}
			if w.Code != http.StatusOK {
				t.Fatalf("idle handoff failed: %d %s", w.Code, w.Body.String())
			}
			deadline := time.Now().Add(time.Second)
			for !stopped.Load() && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			if !stopped.Load() {
				t.Fatal("idle controller did not shut down")
			}

			// Starting a new background job must be rejected after handoff begins close.
			h.router.POST("/api/test-launch", func(c *gin.Context) {
				h.svc.Launch(c, "start", func() error {
					t.Error("new work started after handoff")
					return nil
				})
			})
			launchResp := h.req(http.MethodPost, "/api/test-launch", h.svc.origin, `{}`, true, false)
			if launchResp.Code != http.StatusServiceUnavailable {
				t.Fatalf("new job accepted after handoff: %d", launchResp.Code)
			}
		})
	}
}
