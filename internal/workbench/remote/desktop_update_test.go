package remote

import (
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestUpdaterTrustedStop(t *testing.T) {
	for _, tc := range []struct {
		name         string
		configure    func(*core.ControllerClient, *testHarness)
		wantProof    bool
		stopStatus   int
		wantOK       bool
		switchRemote bool
		replaceJob   bool
	}{
		{name: "trusted unlocked", wantProof: true, stopStatus: http.StatusOK, wantOK: true},
		{name: "changed stop job", replaceJob: true, wantProof: true, stopStatus: http.StatusOK},
		{name: "switch to remote after context", switchRemote: true, wantProof: true, stopStatus: http.StatusConflict},
		{name: "different profile", configure: func(c *core.ControllerClient, _ *testHarness) {
			c.Launch.ConfigPath = filepath.Join(c.Profile, "other", "config.json")
		}, stopStatus: http.StatusOK, wantOK: true},
		{name: "stale generation proof", configure: func(c *core.ControllerClient, _ *testHarness) {
			c.Record.Token = core.RandomToken()
		}, wantProof: true, stopStatus: http.StatusOK},
		{name: "gateway", configure: func(c *core.ControllerClient, _ *testHarness) {
			c.Launch.DesktopGateway = true
		}, stopStatus: http.StatusOK, wantOK: true},
		{name: "client only", configure: func(c *core.ControllerClient, _ *testHarness) {
			c.Launch.ClientOnly = true
		}, stopStatus: http.StatusOK, wantOK: true},
		{name: "legacy", configure: func(c *core.ControllerClient, _ *testHarness) {
			c.Launch.Controller.Protocol = 0
		}},
		{name: "bad ticket", configure: func(c *core.ControllerClient, _ *testHarness) {
			u, _ := url.Parse(c.Launch.URL)
			u.Fragment = "invalid"
			c.Launch.URL = u.String()
		}},
		{name: "expired ticket", configure: func(c *core.ControllerClient, h *testHarness) {
			u, _ := url.Parse(c.Launch.URL)
			h.auth.expireTicket(u.Fragment)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newTestHarness(t, nil, nil)
			id := core.ControllerIdentity{Protocol: core.ControlProtocol, PID: os.Getpid(), Build: "previous-version"}
			h.service.SetIdentity(id)

			lock, err := core.OpenControllerLock(h.profile, os.O_CREATE|os.O_RDWR)
			if err != nil {
				t.Fatal(err)
			}
			defer lock.Close()
			if err := core.LockController(lock); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = core.UnlockController(lock) }()

			var requestMu sync.Mutex
			var stopStatus, statusReads int
			var stopProof, handedOff bool
			var origin string
			server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requestMu.Lock()
				defer requestMu.Unlock()
				switch r.URL.Path {
				case "/api/client/context":
					h.engine.ServeHTTP(w, r)
					if tc.switchRemote {
						h.service.SetRemote(true)
					}
				case "/api/stop", "/api/status":
					// Apply the real HTTP session and connection guards without starting a VM.
					check := httptest.NewRecorder()
					guarded := r.Clone(r.Context())
					guarded.Method = http.MethodGet
					guarded.URL.Path = "/api/terminals"
					h.engine.ServeHTTP(check, guarded)
					if r.URL.Path == "/api/stop" {
						stopStatus = check.Code
						_, err := r.Cookie(core.SessionCookieName(origin) + "-desktop")
						stopProof = err == nil
						if tc.switchRemote && core.RequestConnection(r) != "local" {
							t.Error("updater stop did not pin the local connection")
						}
					}
					if check.Code != http.StatusOK {
						w.WriteHeader(check.Code)
						return
					}
					job := core.Job{ID: "stop-job", Running: true}
					if r.URL.Path == "/api/stop" {
						writeJSON(w, http.StatusOK, job)
						return
					}
					statusReads++
					job.Running = statusReads == 1
					if tc.replaceJob {
						job.ID = "replacement-job"
					}
					writeJSON(w, http.StatusOK, gin.H{"job": job, "vm_running": job.Running})
				case "/api/handoff":
					var in struct {
						Token string `json:"token"`
					}
					if !decodeStrictJSON(w, r, &in) || !core.EqualSecret(in.Token, h.token) {
						http.Error(w, "Launcher refused", http.StatusUnauthorized)
						return
					}
					handedOff = true
					if statusReads != 2 {
						t.Error("handoff preceded completion of the stop job")
					}
					if err := core.UnlockController(lock); err != nil {
						t.Error("release fixture controller lock:", err)
					}
					writeJSON(w, http.StatusOK, struct{}{})
				default:
					h.engine.ServeHTTP(w, r)
				}
			}))
			defer server.Close()
			port := server.Listener.Addr().(*net.TCPAddr).Port
			origin = "http://localhost:" + strconv.Itoa(port)
			h.setOrigin(origin)
			server.Start()
			record := core.ControlFile{Port: port, Token: h.token, PID: os.Getpid(), Controller: id}
			if err := core.WritePrivate(filepath.Join(h.profile, "control.json"), record); err != nil {
				t.Fatal(err)
			}
			c, err := core.ConnectController(h.profile)
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			if tc.configure != nil {
				tc.configure(c, h)
			}
			err = stopAndHandoff(c)
			if tc.stopStatus == 0 {
				parsedOrigin, _ := url.Parse(c.Origin)
				for _, cookie := range c.Client.Jar.Cookies(parsedOrigin) {
					if cookie.Name == core.SessionCookieName(origin)+"-desktop" {
						t.Error("updater minted proof without completing the session")
					}
				}
			}
			server.Close()
			requestMu.Lock()
			defer requestMu.Unlock()
			if (err == nil) != tc.wantOK || handedOff != tc.wantOK || stopStatus != tc.stopStatus || stopProof != tc.wantProof {
				t.Fatalf("err=%v handoff=%t stop HTTP=%d proof present=%t", err, handedOff, stopStatus, stopProof)
			}
		})
	}
}

func TestUpdaterProofWithoutSession(t *testing.T) {
	h := newTestHarness(t, nil, func(r *gin.Engine) {
		r.POST("/api/stop", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"ok": true}) })
	})
	r := httptest.NewRequest(http.MethodPost, h.origin+"/api/stop", http.NoBody)
	r.Header.Set("Origin", h.origin)
	r.AddCookie(&http.Cookie{Name: core.SessionCookieName(h.origin) + "-desktop", Value: core.TrustedViewProof(h.token)})
	w := httptest.NewRecorder()
	h.engine.ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized || h.jobs.Snapshot().ID != "" {
		t.Fatal("desktop proof bypassed ordinary session validation", w.Code)
	}
}

func expireNow() time.Time { return time.Now().Add(-time.Second) }
