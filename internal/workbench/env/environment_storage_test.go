package env

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestStorageFirstSelectionAndMigrationThroughWorkbench(t *testing.T) {
	h := newTestHarness(t)
	const endpoint = "/api/environment/storage"
	query := func() cage.StorageLocation {
		t.Helper()
		r := h.req("GET", endpoint, h.svc.origin, "", true, false)
		var loc cage.StorageLocation
		if r.Code != 200 || json.Unmarshal(r.Body.Bytes(), &loc) != nil {
			t.Fatalf("%d %s", r.Code, r.Body.String())
		}
		return loc
	}
	previous := query()
	if previous.HasEnvironment {
		t.Fatal("fresh profile reported an environment")
	}
	target := filepath.Join(t.TempDir(), "Cage 空间")
	write := func(target string, prior cage.StorageLocation) Job {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"directory": target, "previous": prior.Directory, "migrate": prior.HasEnvironment})
		r := h.req("POST", endpoint, h.svc.origin, string(body), true, false)
		if r.Code != http.StatusOK {
			t.Fatal(r.Code, r.Body.String())
		}
		return awaitJobIdle(t, &h.svc.jobs)
	}
	if job := write(target, previous); job.Error != "" {
		t.Fatal(job)
	}
	location := query()
	realDir, err := filepath.EvalSymlinks(target)
	if err != nil || location.Directory != realDir || !location.Custom {
		t.Fatal(location, realDir, err)
	}
	for _, path := range []string{target, filepath.Dir(target), filepath.Join(target, "state")} {
		if _, err := core.ValidateWorkspace(path, h.svc.profile); err == nil {
			t.Fatal("environment storage exposed as project", path)
		}
	}
	project := t.TempDir()
	h.projects.mu.Lock()
	h.projects.paths = append(h.projects.paths, project)
	h.projects.mu.Unlock()
	if job := write(filepath.Join(project, "private-disks"), location); job.Error == "" {
		t.Fatal("saved project accepted as environment storage")
	}
	staleTarget := filepath.Join(t.TempDir(), "old-window")
	if job := write(staleTarget, previous); job.Error == "" {
		t.Fatal("stale window redirected the active environment", job)
	}
	if _, err := os.Stat(staleTarget); !os.IsNotExist(err) {
		t.Fatal("stale request created a destination", err)
	}
	relativeDisk := filepath.Join("state", "lima", "fixture", "diffdisk")
	if err := os.MkdirAll(filepath.Dir(filepath.Join(target, relativeDisk)), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(target, relativeDisk), []byte("isolated VM disk"), 0o600); err != nil {
		t.Fatal(err)
	}
	second := filepath.Join(t.TempDir(), "Cage 环境")
	if job := write(second, location); job.Error == "" {
		t.Fatal("unconfirmed migration was accepted")
	}
	from := query()
	if !from.HasEnvironment {
		t.Fatal("disk was not discovered")
	}
	if job := write(second, from); job.Error != "" {
		t.Fatal(job)
	}
	moved := query()
	if !moved.HasEnvironment || moved.Backup != from.Directory {
		t.Fatal(moved)
	}
	for _, root := range []string{moved.Backup, moved.Directory} {
		data, err := os.ReadFile(filepath.Join(root, relativeDisk))
		if err != nil || string(data) != "isolated VM disk" {
			t.Fatal(root, err)
		}
	}
}

func TestStorageChangeRequiresLocalVMStorage(t *testing.T) {
	h := newTestHarness(t, func(d *Deps) { d.DesktopEntry = true })
	if r := h.req("POST", "/api/environment/storage", h.svc.origin, "{}", true, false); r.Code != http.StatusConflict {
		t.Fatalf("desktop gateway accepted local storage request: %d", r.Code)
	}
}
