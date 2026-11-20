package projects

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func holdProjectMonitorLock(t *testing.T, h *projectsHarness) func() {
	t.Helper()
	h.rt.OpLocker().Lock()
	done := make(chan struct{})
	h.rt.mu.Lock()
	h.rt.networkMonitorDone = done
	h.rt.mu.Unlock()
	return sync.OnceFunc(func() {
		h.rt.mu.Lock()
		if h.rt.networkMonitorDone != nil {
			close(h.rt.networkMonitorDone)
			h.rt.networkMonitorDone = nil
		}
		h.rt.mu.Unlock()
		h.rt.OpUnlock()
	})
}

func startProjectOperationRequest(t *testing.T, h *projectsHarness, ctx context.Context, path string, input any) <-chan *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequestWithContext(ctx, http.MethodPost, h.origin+path, bytes.NewReader(body))
	r.Header.Set("Origin", h.origin)
	r.Header.Set("Content-Type", "application/json")
	r.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin), Value: h.session})
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		w := httptest.NewRecorder()
		h.engine.ServeHTTP(w, r)
		done <- w
	}()
	return done
}

func assertProjectOperationWaiting(t *testing.T, done <-chan *httptest.ResponseRecorder) {
	t.Helper()
	synctest.Wait()
	select {
	case w := <-done:
		t.Fatalf("request did not wait for the monitor: %d %s", w.Code, w.Body.String())
	default:
	}
}

func projectOperationResponse(t *testing.T, done <-chan *httptest.ResponseRecorder) *httptest.ResponseRecorder {
	t.Helper()
	select {
	case w := <-done:
		return w
	case <-time.After(time.Second):
		t.Fatal("project request did not finish after releasing the monitor or canceling")
		return nil
	}
}

func TestProjectOperationsServeConcurrentWaiters(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h, first, second := groupFixture(t)
		releaseMonitor := holdProjectMonitorLock(t, h)
		defer releaseMonitor()
		var requests []<-chan *httptest.ResponseRecorder
		for _, folder := range []string{first, second} {
			requests = append(requests, startProjectOperationRequest(t, h, context.Background(), "/api/projects/save", core.ProjectGroup{Name: "queued", Folders: []string{folder}}))
		}
		for _, done := range requests {
			assertProjectOperationWaiting(t, done)
		}
		releaseMonitor()
		for _, done := range requests {
			if w := projectOperationResponse(t, done); w.Code != http.StatusOK {
				t.Fatalf("concurrent save: %d %s", w.Code, w.Body.String())
			}
		}
		groups, err := h.service.ProjectGroups()
		if err != nil || len(groups) != 2 {
			t.Fatalf("saved groups = %v, error = %v; want two distinct projects", groups, err)
		}
	})
}

func TestProjectOperationRetriesAfterMonitor(t *testing.T) {
	for _, scenario := range []string{"released", "timeout", "request canceled", "closing", "job started"} {
		t.Run(scenario, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h := newProjectsHarness(t)
				h.rt.SetReady(true)
				h.rt.OpLocker().Lock()
				unlock := sync.OnceFunc(h.rt.OpUnlock)
				defer unlock()
				h.rt.mu.Lock()
				h.rt.networkMonitorDone = make(chan struct{})
				h.rt.mu.Unlock()
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				done := make(chan bool, 1)
				go func() {
					acquired := h.service.LockProjectOperation(ctx)
					if acquired {
						h.rt.OpUnlock()
					}
					done <- acquired
				}()
				synctest.Wait()
				h.rt.mu.Lock()
				close(h.rt.networkMonitorDone)
				h.rt.networkMonitorDone = nil
				h.rt.mu.Unlock()
				time.Sleep(3 * projectOperationRetry)
				select {
				case acquired := <-done:
					t.Fatalf("gave up before the remaining deadline: %v", acquired)
				default:
				}
				switch scenario {
				case "released":
					unlock()
				case "timeout":
					time.Sleep(projectNetworkWait)
				case "request canceled":
					cancel()
				case "closing":
					h.rt.SetClosing(true)
				case "job started":
					h.jobs.mu.Lock()
					h.jobs.job = core.Job{Running: true}
					h.jobs.mu.Unlock()
				}
				select {
				case acquired := <-done:
					if acquired != (scenario == "released") {
						t.Fatalf("acquired = %v for %s", acquired, scenario)
					}
				case <-time.After(time.Second):
					t.Fatal("wait did not finish")
				}
				h.rt.mu.Lock()
				waiters := h.rt.waiters
				h.rt.mu.Unlock()
				if waiters != 0 {
					t.Fatalf("leaked waiters: %d", waiters)
				}
			})
		})
	}
}

func TestProjectOperationRejectsLifecycleContention(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	h.rt.OpLocker().Lock()
	defer h.rt.OpUnlock()
	if h.service.LockProjectOperation(context.Background()) {
		t.Fatal("waited for an unrelated operation without an active network monitor")
	}
}

func TestProjectOperationsWaitForNetworkMonitor(t *testing.T) {
	for _, operation := range []string{"save", "open"} {
		t.Run(operation, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h, folder, _ := groupFixture(t)
				group := core.ProjectGroup{Name: "monitor-project", Folders: []string{folder}}
				var body any = group
				if operation == "open" {
					saveGroupRequest(t, h, group, http.StatusOK)
					body = map[string]any{"workspace": folder, "add": false, "activate": true}
				}
				releaseMonitor := holdProjectMonitorLock(t, h)
				defer releaseMonitor()
				done := startProjectOperationRequest(t, h, context.Background(), "/api/projects/"+operation, body)
				assertProjectOperationWaiting(t, done)
				releaseMonitor()
				w := projectOperationResponse(t, done)
				if w.Code != http.StatusOK {
					t.Fatalf("%s after monitor released lock: %d %s", operation, w.Code, w.Body.String())
				}
				groups, err := h.service.ProjectGroups()
				if err != nil || len(groups) != 1 || groups[0].Workspace != folder {
					t.Fatalf("saved projects = %+v, error = %v; want one project for %q", groups, err, folder)
				}
				if operation == "open" && h.service.workspace() != folder {
					t.Fatalf("project was not activated: %q", h.service.workspace())
				}
			})
		})
	}
}

func TestProjectSaveAbandonsNetworkWait(t *testing.T) {
	for _, scenario := range []struct {
		name string
		stop func(*projectsHarness, context.CancelFunc)
	}{
		{"request canceled", func(_ *projectsHarness, cancel context.CancelFunc) { cancel() }},
		{"closing", func(h *projectsHarness, _ context.CancelFunc) { h.rt.Shutdown() }},
		{"timeout", func(_ *projectsHarness, _ context.CancelFunc) { time.Sleep(projectNetworkWait) }},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				h, folder, _ := groupFixture(t)
				releaseMonitor := holdProjectMonitorLock(t, h)
				defer releaseMonitor()
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				done := startProjectOperationRequest(t, h, ctx, "/api/projects/save", core.ProjectGroup{
					Name: "monitor-canceled-project", Folders: []string{folder},
				})
				assertProjectOperationWaiting(t, done)
				scenario.stop(h, cancel)
				w := projectOperationResponse(t, done)
				if w.Code != http.StatusConflict && w.Code != http.StatusServiceUnavailable {
					t.Fatalf("abandoned save returned %d: %s", w.Code, w.Body.String())
				}
				releaseMonitor()
				synctest.Wait()
				if _, err := os.Stat(filepath.Join(h.profile, "projects.json")); !os.IsNotExist(err) {
					t.Fatalf("abandoned save changed project records: %v", err)
				}
			})
		})
	}
}
