package env

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestNativeStatusExposesMaintenanceFailureAndRestoreRoute(t *testing.T) {
	for _, system := range []string{guestos.MacOS, guestos.Windows11} {
		t.Run(system, func(t *testing.T) {
			h := newTestHarness(t, func(d *Deps) {
				if system == guestos.MacOS {
					d.MacOSGuest = &guestos.MacOSProfile{Instance: "mac"}
				} else {
					d.WindowsGuest = &guestos.WindowsProfile{}
				}
			})
			cfg, err := core.LoadConfig(h.svc.configPath)
			if err != nil {
				t.Fatal(err)
			}
			previous := core.SavedProfile{Config: cfg, Preferences: h.svc.GetPreferences()}
			previous.Preferences.Keyboard = "native"
			if err := core.WritePrivate(filepath.Join(h.svc.profile, "previous-profile.json"), previous); err != nil {
				t.Fatal(err)
			}
			h.svc.mu.Lock()
			h.svc.guestUpdateRequired = true
			h.svc.guestUpdateError = "同步未完成，可保留原环境重试"
			h.svc.mu.Unlock()

			response := h.req(http.MethodGet, "/api/status", h.svc.origin, "", true, true)
			var state struct {
				System         string `json:"guest_system"`
				CanRestore     bool   `json:"can_restore"`
				UpdateRequired bool   `json:"environment_update_required"`
				UpdateError    string `json:"environment_update_error"`
				LocalStorage   bool   `json:"local_vm_storage"`
			}
			if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &state) != nil {
				t.Fatal(response.Code, response.Body.String())
			}
			if state.System != system || !state.CanRestore || !state.UpdateRequired || state.UpdateError != h.svc.guestUpdateError || !state.LocalStorage {
				t.Fatalf("native state diverged from executable operations: %+v", state)
			}
			if storage := h.req(http.MethodGet, "/api/environment/storage", h.svc.origin, "", true, true); storage.Code != http.StatusOK {
				t.Fatal("advertised storage operation rejected by route", storage.Code, storage.Body.String())
			}
			response = h.req(http.MethodPost, "/api/restore", h.svc.origin, `{}`, true, true)
			if response.Code != http.StatusOK {
				t.Fatal("advertised restore rejected by native route", response.Code, response.Body.String())
			}
			job := awaitJobIdle(t, &h.svc.jobs)
			if job.Kind != "restore" {
				t.Fatal("restore did not use the common operation", job)
			}
			var restored core.Preferences
			data, err := os.ReadFile(filepath.Join(h.svc.profile, "workbench.json"))
			if err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(data, &restored); err != nil {
				t.Fatal(err)
			}
			if restored.Keyboard != "native" {
				t.Fatal("normal restore route did not persist the prior preference")
			}
		})
	}
}
