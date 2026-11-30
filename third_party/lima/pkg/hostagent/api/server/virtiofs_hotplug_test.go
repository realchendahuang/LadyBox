// SPDX-FileCopyrightText: Copyright The Lima Authors
// SPDX-License-Identifier: Apache-2.0

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/lima-vm/lima/v2/pkg/driver"
)

type fakeVirtioFSController struct {
	slots      *driver.VirtioFSSlotsStatus
	slotsErr   error
	mountTag   string
	mountErr   error
	unmountErr error
	lastPath   string
	lastRO     bool
	lastTag    string
}

func (f *fakeVirtioFSController) VirtioFSSlots(context.Context) (*driver.VirtioFSSlotsStatus, error) {
	if f.slotsErr != nil {
		return nil, f.slotsErr
	}
	return f.slots, nil
}

func (f *fakeVirtioFSController) MountVirtioFS(_ context.Context, hostPath string, readOnly bool) (string, error) {
	f.lastPath = hostPath
	f.lastRO = readOnly
	if f.mountErr != nil {
		return "", f.mountErr
	}
	return f.mountTag, nil
}

func (f *fakeVirtioFSController) UnmountVirtioFS(_ context.Context, tag, hostPath string) error {
	f.lastTag = tag
	f.lastPath = hostPath
	return f.unmountErr
}

func TestVirtioFSHotplugHTTPEndpoints(t *testing.T) {
	ctrl := &fakeVirtioFSController{
		slots: &driver.VirtioFSSlotsStatus{
			Supported: true,
			Total:     16,
			Available: 15,
			Slots: []driver.VirtioFSSlot{
				{Tag: "ladybox-hot-00", InUse: true, HostPath: "/tmp/proj"},
			},
		},
		mountTag: "ladybox-hot-01",
	}
	mux := http.NewServeMux()
	AddRoutes(mux, &Backend{virtioFS: ctrl})

	// 1. GET /v1/virtiofs/slots
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/virtiofs/slots", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("slots status=%d body=%s", rec.Code, rec.Body.String())
	}
	var slotsResp driver.VirtioFSSlotsStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &slotsResp); err != nil {
		t.Fatal(err)
	}
	if !slotsResp.Supported || slotsResp.Total != 16 || slotsResp.Available != 15 || len(slotsResp.Slots) != 1 {
		t.Fatalf("unexpected slots response: %+v", slotsResp)
	}

	// 2. Method guards return 405.
	for _, tc := range []struct {
		method string
		path   string
		allow  string
	}{
		{http.MethodPost, "/v1/virtiofs/slots", "GET"},
		{http.MethodGet, "/v1/virtiofs/mount", "POST"},
		{http.MethodGet, "/v1/virtiofs/unmount", "POST"},
	} {
		rec = httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != tc.allow {
			t.Fatalf("%s %s: status=%d allow=%q", tc.method, tc.path, rec.Code, rec.Header().Get("Allow"))
		}
	}

	// 3. POST /v1/virtiofs/mount happy path.
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/virtiofs/mount", bytes.NewBufferString(`{"host_path":"/tmp/newproj","read_only":true}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("mount status=%d body=%s", rec.Code, rec.Body.String())
	}
	var mountResp VirtioFSMountResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &mountResp); err != nil || mountResp.Tag != "ladybox-hot-01" {
		t.Fatalf("unexpected mount response: %+v err=%v", mountResp, err)
	}
	if ctrl.lastPath != "/tmp/newproj" || !ctrl.lastRO {
		t.Fatalf("mount args mismatch: path=%q ro=%v", ctrl.lastPath, ctrl.lastRO)
	}

	// 4. POST /v1/virtiofs/mount validation and error status mapping.
	for _, badBody := range []string{`{}`, `{"host_path":""}`, `{"host_path":"/tmp/x","extra":1}`, `{bad-json`} {
		rec = httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/virtiofs/mount", bytes.NewBufferString(badBody)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("mount bad body %s: status=%d want=400", badBody, rec.Code)
		}
	}

	for _, tc := range []struct {
		err  error
		want int
	}{
		{driver.ErrDriverNotVirtioFSHotplugger, http.StatusNotImplemented},
		{driver.ErrVirtioFSInvalidPath, http.StatusBadRequest},
		{driver.ErrVirtioFSNoFreeSlots, http.StatusConflict},
		{driver.ErrVirtioFSVMNotRunning, http.StatusServiceUnavailable},
		{context.DeadlineExceeded, http.StatusGatewayTimeout},
	} {
		ctrl.mountErr = tc.err
		rec = httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/virtiofs/mount", bytes.NewBufferString(`{"host_path":"/tmp/x"}`)))
		if rec.Code != tc.want {
			t.Fatalf("mount err %v: status=%d want=%d", tc.err, rec.Code, tc.want)
		}
	}
	ctrl.mountErr = nil

	// 5. POST /v1/virtiofs/unmount happy path & error mapping.
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/virtiofs/unmount", bytes.NewBufferString(`{"tag":"ladybox-hot-01"}`)))
	if rec.Code != http.StatusOK || ctrl.lastTag != "ladybox-hot-01" {
		t.Fatalf("unmount status=%d tag=%q body=%s", rec.Code, ctrl.lastTag, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/virtiofs/unmount", bytes.NewBufferString(`{}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("empty unmount status=%d want=400", rec.Code)
	}

	ctrl.unmountErr = driver.ErrVirtioFSSlotNotFound
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/virtiofs/unmount", bytes.NewBufferString(`{"tag":"missing"}`)))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unmount not found status=%d want=404", rec.Code)
	}
}

func TestVirtioFSMountRejectsSensitiveHostPaths(t *testing.T) {
	fakeHome := t.TempDir()
	t.Setenv("HOME", fakeHome)
	limaHome := t.TempDir()
	t.Setenv("LIMA_HOME", limaHome)
	instDir := t.TempDir()

	sshDir := filepath.Join(fakeHome, ".ssh")
	if err := os.MkdirAll(sshDir, 0o700); err != nil {
		t.Fatal(err)
	}
	safeDir := filepath.Join(fakeHome, "code", "demo")
	if err := os.MkdirAll(safeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	symlinkToSSH := filepath.Join(safeDir, "escape")
	if err := os.Symlink(sshDir, symlinkToSSH); err != nil {
		t.Fatal(err)
	}

	ctrl := &fakeVirtioFSController{mountTag: "ladybox-hot-00"}
	mux := http.NewServeMux()
	AddRoutes(mux, &Backend{virtioFS: ctrl, InstanceDir: instDir})

	blocked := []string{
		"/",
		fakeHome,
		filepath.Dir(fakeHome),
		filepath.Join(fakeHome, ".ssh"),
		filepath.Join(fakeHome, ".ssh", "keys"),
		filepath.Join(fakeHome, ".ladybox"),
		filepath.Join(fakeHome, ".ladybox", "state"),
		filepath.Join(fakeHome, ".aws"),
		filepath.Join(fakeHome, ".gnupg"),
		filepath.Join(fakeHome, ".kube"),
		filepath.Join(fakeHome, "Library"),
		filepath.Join(fakeHome, "Library", "Keychains"),
		filepath.Join(fakeHome, ".lima"),
		limaHome,
		filepath.Join(limaHome, "inst"),
		instDir,
		filepath.Join(instDir, "sub"),
		symlinkToSSH,
		filepath.Join(symlinkToSSH, "sub"),
	}
	for _, p := range blocked {
		ctrl.lastPath = ""
		body, _ := json.Marshal(VirtioFSMountRequest{HostPath: p})
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/virtiofs/mount", bytes.NewReader(body)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for sensitive path %q, got %d body=%s", p, rec.Code, rec.Body.String())
		}
		if ctrl.lastPath != "" {
			t.Fatalf("controller should not be invoked for blocked path %q", p)
		}
	}

	// Safe directory under $HOME/code/demo succeeds.
	body, _ := json.Marshal(VirtioFSMountRequest{HostPath: safeDir})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/virtiofs/mount", bytes.NewReader(body)))
	if rec.Code != http.StatusOK || ctrl.lastPath != safeDir {
		t.Fatalf("expected 200 for safe path %q, got %d body=%s", safeDir, rec.Code, rec.Body.String())
	}
}
