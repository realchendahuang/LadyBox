// SPDX-FileCopyrightText: Copyright The Lima Authors
// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/lima-vm/lima/v2/pkg/driver"
	"github.com/lima-vm/lima/v2/pkg/hostagent"
	"github.com/lima-vm/lima/v2/pkg/httputil"
	"github.com/lima-vm/lima/v2/pkg/limatype/dirnames"
)

type virtioFSController interface {
	VirtioFSSlots(context.Context) (*driver.VirtioFSSlotsStatus, error)
	MountVirtioFS(context.Context, string, bool) (string, error)
	UnmountVirtioFS(context.Context, string, string) error
}

// VirtioFSMountRequest is the JSON request body for POST /v1/virtiofs/mount.
type VirtioFSMountRequest struct {
	HostPath string `json:"host_path"`
	ReadOnly bool   `json:"read_only"`
}

// VirtioFSMountResponse is the JSON response body for POST /v1/virtiofs/mount.
type VirtioFSMountResponse struct {
	Tag string `json:"tag"`
}

// VirtioFSUnmountRequest is the JSON request body for POST /v1/virtiofs/unmount.
type VirtioFSUnmountRequest struct {
	Tag      string `json:"tag,omitempty"`
	HostPath string `json:"host_path,omitempty"`
}

// VirtioFSUnmountResponse is the JSON response body for POST /v1/virtiofs/unmount.
type VirtioFSUnmountResponse struct {
	OK bool `json:"ok"`
}

type Backend struct {
	Agent       *hostagent.HostAgent
	InstanceDir string
	virtioFS    virtioFSController
}

func (b *Backend) virtioFSController() virtioFSController {
	if b.virtioFS != nil {
		return b.virtioFS
	}
	return b.Agent
}

func (b *Backend) onError(w http.ResponseWriter, err error, ec int) {
	// Set headers before WriteHeader — calling WriteHeader flushes headers.
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(ec)
	// err may potentially contain credential info (in a future version),
	// but it is safe to return the err to the client, because we do not expose the socket to the internet
	e := httputil.ErrorJSON{
		Message: err.Error(),
	}
	_ = json.NewEncoder(w).Encode(e)
}

// GetInfo is the handler for GET /v1/info.
func (b *Backend) GetInfo(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}

	ctx := r.Context()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	info, err := b.Agent.Info(ctx)
	if err != nil {
		b.onError(w, err, http.StatusInternalServerError)
		return
	}
	m, err := json.Marshal(info)
	if err != nil {
		b.onError(w, err, http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(m)
}

// GetScreenshot is the handler for GET /v1/screenshot.
func (b *Backend) GetScreenshot(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	ctx := r.Context()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	format := strings.ToLower(r.URL.Query().Get("format"))
	if format == "" {
		format = "png"
	}
	if format != "png" && format != "bmp" {
		b.onError(w, fmt.Errorf("unsupported format %q: must be png or bmp", format), http.StatusBadRequest)
		return
	}
	data, err := b.Agent.Screenshot(ctx, format)
	if err != nil {
		ec := http.StatusInternalServerError
		switch {
		case errors.Is(err, driver.ErrDriverNotScreenshotter):
			ec = http.StatusNotImplemented
		case errors.Is(err, driver.ErrNoDisplay):
			ec = http.StatusUnprocessableEntity
		}
		b.onError(w, err, ec)
		return
	}
	ct := "image/png"
	if format == "bmp" {
		ct = "image/bmp"
	}
	w.Header().Set("Content-Type", ct)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func virtioFSErrorStatus(err error) int {
	switch {
	case errors.Is(err, driver.ErrDriverNotVirtioFSHotplugger):
		return http.StatusNotImplemented
	case errors.Is(err, driver.ErrVirtioFSInvalidPath):
		return http.StatusBadRequest
	case errors.Is(err, driver.ErrVirtioFSSlotNotFound):
		return http.StatusNotFound
	case errors.Is(err, driver.ErrVirtioFSNoFreeSlots):
		return http.StatusConflict
	case errors.Is(err, driver.ErrVirtioFSVMNotRunning):
		return http.StatusServiceUnavailable
	case errors.Is(err, context.DeadlineExceeded):
		return http.StatusGatewayTimeout
	default:
		return http.StatusInternalServerError
	}
}

func resolvePathBestEffort(raw string) string {
	cleaned := filepath.Clean(raw)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		return filepath.Clean(resolved)
	}
	cur := cleaned
	var tail []string
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return cleaned
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			parts := make([]string, 0, 1+len(tail))
			parts = append(parts, filepath.Clean(resolved))
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Clean(filepath.Join(parts...))
		}
	}
}

func normalizePathForCompare(p string) string {
	p = filepath.Clean(p)
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		return strings.ToLower(p)
	}
	return p
}

func pathSameOrWithin(target, base string) bool {
	if target == "" || base == "" {
		return false
	}
	t := normalizePathForCompare(target)
	b := normalizePathForCompare(base)
	if t == b {
		return true
	}
	sep := string(filepath.Separator)
	if !strings.HasSuffix(b, sep) {
		b += sep
	}
	return strings.HasPrefix(t, b)
}

func validateVirtioFSHostPath(raw string, extraBlockedTrees ...string) error {
	if raw == "" || strings.ContainsRune(raw, 0) {
		return fmt.Errorf("%w: empty or malformed path", driver.ErrVirtioFSInvalidPath)
	}
	if !filepath.IsAbs(raw) {
		return fmt.Errorf("%w: path must be absolute", driver.ErrVirtioFSInvalidPath)
	}
	candidates := []string{filepath.Clean(raw)}
	if resolved := resolvePathBestEffort(raw); resolved != candidates[0] {
		candidates = append(candidates, resolved)
	}
	for _, cand := range candidates {
		if filepath.Dir(cand) == cand {
			return fmt.Errorf("%w: refusing to mount filesystem root %q", driver.ErrVirtioFSInvalidPath, raw)
		}
	}

	var homeCandidates []string
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		hc := filepath.Clean(home)
		homeCandidates = append(homeCandidates, hc)
		if hr := resolvePathBestEffort(hc); hr != hc {
			homeCandidates = append(homeCandidates, hr)
		}
	}

	sensitiveSubdirs := []string{".ssh", ".ladybox", ".aws", ".gnupg", ".kube", "Library", ".lima"}
	var blockedTrees []string
	addBlockedTree := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		c := filepath.Clean(p)
		if filepath.Dir(c) == c {
			return
		}
		blockedTrees = append(blockedTrees, c)
		if r := resolvePathBestEffort(c); r != c && filepath.Dir(r) != r {
			blockedTrees = append(blockedTrees, r)
		}
	}

	for _, home := range homeCandidates {
		for _, cand := range candidates {
			// Refuse mounting $HOME itself or any ancestor of $HOME (e.g. /Users).
			if pathSameOrWithin(home, cand) {
				return fmt.Errorf("%w: refusing to mount home directory or its ancestor %q", driver.ErrVirtioFSInvalidPath, raw)
			}
		}
		for _, sub := range sensitiveSubdirs {
			addBlockedTree(filepath.Join(home, sub))
		}
	}

	var limaTrees []string
	addLimaTree := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		c := filepath.Clean(p)
		if filepath.Dir(c) == c {
			return
		}
		limaTrees = append(limaTrees, c)
		if r := resolvePathBestEffort(c); r != c && filepath.Dir(r) != r {
			limaTrees = append(limaTrees, r)
		}
	}
	if limaDir, err := dirnames.LimaDir(); err == nil && limaDir != "" {
		addLimaTree(limaDir)
	}
	if envLimaHome := os.Getenv("LIMA_HOME"); envLimaHome != "" {
		addLimaTree(envLimaHome)
	}
	for _, extra := range extraBlockedTrees {
		addLimaTree(extra)
	}

	for _, cand := range candidates {
		for _, blocked := range blockedTrees {
			if pathSameOrWithin(cand, blocked) {
				return fmt.Errorf("%w: refusing to mount sensitive host directory %q", driver.ErrVirtioFSInvalidPath, raw)
			}
		}
		for _, limaTree := range limaTrees {
			if pathSameOrWithin(cand, limaTree) || pathSameOrWithin(limaTree, cand) {
				return fmt.Errorf("%w: refusing to mount Lima instance directory tree %q", driver.ErrVirtioFSInvalidPath, raw)
			}
		}
	}
	return nil
}

// GetVirtioFSSlots is the handler for GET /v1/virtiofs/slots.
func (b *Backend) GetVirtioFSSlots(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	ctrl := b.virtioFSController()
	if ctrl == nil {
		b.onError(w, driver.ErrDriverNotVirtioFSHotplugger, http.StatusNotImplemented)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	status, err := ctrl.VirtioFSSlots(ctx)
	if err != nil {
		b.onError(w, err, virtioFSErrorStatus(err))
		return
	}
	data, err := json.Marshal(status)
	if err != nil {
		b.onError(w, err, http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// PostVirtioFSMount is the handler for POST /v1/virtiofs/mount.
func (b *Backend) PostVirtioFSMount(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	ctrl := b.virtioFSController()
	if ctrl == nil {
		b.onError(w, driver.ErrDriverNotVirtioFSHotplugger, http.StatusNotImplemented)
		return
	}
	var req VirtioFSMountRequest
	dec := json.NewDecoder(io.LimitReader(r.Body, 64<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		b.onError(w, fmt.Errorf("%w: %v", driver.ErrVirtioFSInvalidPath, err), http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(req.HostPath) == "" {
		b.onError(w, fmt.Errorf("%w: host_path is required", driver.ErrVirtioFSInvalidPath), http.StatusBadRequest)
		return
	}
	if err := validateVirtioFSHostPath(req.HostPath, b.InstanceDir); err != nil {
		b.onError(w, err, virtioFSErrorStatus(err))
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	tag, err := ctrl.MountVirtioFS(ctx, req.HostPath, req.ReadOnly)
	if err != nil {
		b.onError(w, err, virtioFSErrorStatus(err))
		return
	}
	data, err := json.Marshal(VirtioFSMountResponse{Tag: tag})
	if err != nil {
		b.onError(w, err, http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// PostVirtioFSUnmount is the handler for POST /v1/virtiofs/unmount.
func (b *Backend) PostVirtioFSUnmount(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	ctrl := b.virtioFSController()
	if ctrl == nil {
		b.onError(w, driver.ErrDriverNotVirtioFSHotplugger, http.StatusNotImplemented)
		return
	}
	var req VirtioFSUnmountRequest
	dec := json.NewDecoder(io.LimitReader(r.Body, 64<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		b.onError(w, fmt.Errorf("%w: %v", driver.ErrVirtioFSInvalidPath, err), http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(req.Tag) == "" && strings.TrimSpace(req.HostPath) == "" {
		b.onError(w, fmt.Errorf("%w: tag or host_path is required", driver.ErrVirtioFSInvalidPath), http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	if err := ctrl.UnmountVirtioFS(ctx, req.Tag, req.HostPath); err != nil {
		b.onError(w, err, virtioFSErrorStatus(err))
		return
	}
	data, err := json.Marshal(VirtioFSUnmountResponse{OK: true})
	if err != nil {
		b.onError(w, err, http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func AddRoutes(r *http.ServeMux, b *Backend) {
	r.Handle("/v1/info", http.HandlerFunc(b.GetInfo))
	r.Handle("/v1/screenshot", http.HandlerFunc(b.GetScreenshot))
	r.Handle("/v1/virtiofs/slots", http.HandlerFunc(b.GetVirtioFSSlots))
	r.Handle("/v1/virtiofs/mount", http.HandlerFunc(b.PostVirtioFSMount))
	r.Handle("/v1/virtiofs/unmount", http.HandlerFunc(b.PostVirtioFSUnmount))
}
