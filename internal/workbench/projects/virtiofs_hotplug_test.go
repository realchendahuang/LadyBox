package projects

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func isVerifyVirtioFSCmd(cmd string) bool {
	return strings.Contains(cmd, "findmnt -n -o FSTYPE,SOURCE --mountpoint")
}

func isAtomicBindMountCmd(cmd string) bool {
	return strings.Contains(cmd, "mount --move") && strings.Contains(cmd, " _ bind ")
}

func isAtomicHotplugMountCmd(cmd string) bool {
	return strings.Contains(cmd, "mount --move") && strings.Contains(cmd, " _ hotplug ")
}

func isProtectGitCmd(cmd string) bool {
	return strings.Contains(cmd, "protect_git_tree") && !strings.Contains(cmd, "mount --move")
}

func isUnmountTreeCmd(cmd string) bool {
	return strings.Contains(cmd, "unmount_tree") && !strings.Contains(cmd, "mount --move")
}

type fakeHotplugClient struct {
	mu          sync.Mutex
	slots       []virtioFSSlotInfo
	mountCalls  []string
	unmountTags []string
	mountErr    error
	unmountErr  error
}

func newFakeHotplugClient(count int) *fakeHotplugClient {
	slots := make([]virtioFSSlotInfo, count)
	for i := range count {
		slots[i] = virtioFSSlotInfo{Tag: fmt.Sprintf("ladybox-hot-%02d", i)}
	}
	return &fakeHotplugClient{slots: slots}
}

func (f *fakeHotplugClient) Slots(context.Context) (*virtioFSSlotsResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	avail := 0
	cp := make([]virtioFSSlotInfo, len(f.slots))
	for i, s := range f.slots {
		cp[i] = s
		if !s.InUse {
			avail++
		}
	}
	return &virtioFSSlotsResponse{
		Supported: true,
		Total:     len(f.slots),
		Available: avail,
		Slots:     cp,
	}, nil
}

func (f *fakeHotplugClient) Mount(_ context.Context, hostPath string, readOnly bool) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.mountCalls = append(f.mountCalls, hostPath)
	if f.mountErr != nil {
		return "", f.mountErr
	}
	canonical := hostPath
	if r, err := filepath.EvalSymlinks(hostPath); err == nil {
		canonical = filepath.Clean(r)
	}
	for i := range f.slots {
		if f.slots[i].InUse && f.slots[i].HostPath == canonical {
			f.slots[i].ReadOnly = readOnly
			return f.slots[i].Tag, nil
		}
	}
	for i := range f.slots {
		if !f.slots[i].InUse {
			f.slots[i].InUse = true
			f.slots[i].HostPath = canonical
			f.slots[i].ReadOnly = readOnly
			return f.slots[i].Tag, nil
		}
	}
	return "", errHotplugNoFreeSlots
}

func (f *fakeHotplugClient) Unmount(_ context.Context, tag, hostPath string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.unmountTags = append(f.unmountTags, tag)
	if f.unmountErr != nil {
		return f.unmountErr
	}
	for i := range f.slots {
		if (tag != "" && f.slots[i].Tag == tag) || (tag == "" && hostPath != "" && f.slots[i].InUse && f.slots[i].HostPath == hostPath) {
			f.slots[i].InUse = false
			f.slots[i].HostPath = ""
			f.slots[i].ReadOnly = false
			return nil
		}
	}
	return errHotplugSlotNotFound
}

func (f *fakeHotplugClient) available() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, s := range f.slots {
		if !s.InUse {
			n++
		}
	}
	return n
}

func TestStrictRelativeSubpathSecurity(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	parent := filepath.Join(base, "code")
	child := filepath.Join(parent, "app")
	grandchild := filepath.Join(child, "pkg")
	siblingPrefix := filepath.Join(base, "code-other")
	outside := filepath.Join(base, "outside")
	for _, dir := range []string{grandchild, siblingPrefix, outside} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	escapeLink := filepath.Join(parent, "escape")
	if err := os.Symlink(outside, escapeLink); err != nil {
		t.Fatal(err)
	}
	internalLink := filepath.Join(parent, "alias-pkg")
	if err := os.Symlink(grandchild, internalLink); err != nil {
		t.Fatal(err)
	}

	if rel, ok := strictRelativeSubpath(parent, child); !ok || rel != "app" {
		t.Fatalf("expected direct child 'app', got rel=%q ok=%v", rel, ok)
	}
	if rel, ok := strictRelativeSubpath(parent, grandchild); !ok || rel != "app/pkg" {
		t.Fatalf("expected nested child 'app/pkg', got rel=%q ok=%v", rel, ok)
	}
	if rel, ok := strictRelativeSubpath(parent, internalLink); !ok || rel != "app/pkg" {
		t.Fatalf("expected in-tree symlink normalized to 'app/pkg', got rel=%q ok=%v", rel, ok)
	}

	rejected := []struct {
		name   string
		parent string
		target string
	}{
		{"identical", parent, parent},
		{"sibling-prefix", parent, siblingPrefix},
		{"outside", parent, outside},
		{"dotdot-traversal", parent, filepath.Join(parent, "..", "outside")},
		{"symlink-escape", parent, escapeLink},
		{"relative-parent", "code", child},
		{"relative-target", parent, "app"},
		{"nul-byte", parent, parent + "/a\x00b"},
	}
	for _, tc := range rejected {
		if rel, ok := strictRelativeSubpath(tc.parent, tc.target); ok {
			t.Fatalf("%s should be rejected, got rel=%q", tc.name, rel)
		}
	}
}

func TestEnsureProjectShareReusesParentVirtioFSBindAndProtectsGit(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	hp := newFakeHotplugClient(16)
	h.service.hotplugClientOverride = hp

	parent, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(parent, "AgyMate")
	if err := os.MkdirAll(filepath.Join(child, ".git", "hooks"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(child, ".git", "config"), []byte("[core]\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	parentGuest := h.service.CLIWorkspace(parent)
	childGuest := h.service.CLIWorkspace(child)
	h.service.projectShares = map[string]*projectShare{
		parent: {virtiofs: true, guestDir: parentGuest, done: make(chan struct{})},
	}

	mounted := map[string]bool{parentGuest: true}
	var bindSeen bool

	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		switch {
		case isAtomicBindMountCmd(cmd) && strings.Contains(cmd, childGuest):
			if !strings.Contains(cmd, parentGuest+"/AgyMate") {
				t.Fatalf("bind command did not reference parent subpath: %s", cmd)
			}
			// Atomic script must protect parent subpath AND stage before mount --move (no TOCTOU).
			if !strings.Contains(cmd, `protect_git_tree "$src_or_tag"`) || !strings.Contains(cmd, `protect_git_tree "$stage"`) || !strings.Contains(cmd, `mount --make-private "$STAGE_BASE"`) {
				t.Fatalf("atomic bind script missing private stage or parent/stage git protection: %s", cmd)
			}
			// Verify probe challenge is passed into the atomic script.
			entries, err := os.ReadDir(child)
			if err != nil {
				t.Fatal(err)
			}
			var probeContent string
			for _, e := range entries {
				if strings.HasPrefix(e.Name(), ".ws-mount-probe-") {
					raw, err := os.ReadFile(filepath.Join(child, e.Name()))
					if err != nil {
						t.Fatal(err)
					}
					probeContent = string(raw)
				}
			}
			if probeContent == "" || !strings.Contains(cmd, probeContent) {
				t.Fatalf("atomic bind script missing live probe challenge: %s", cmd)
			}
			bindSeen = true
			mounted[childGuest] = true
			return nil, nil
		case isVerifyVirtioFSCmd(cmd):
			if !mounted[childGuest] {
				return nil, nil
			}
			return []byte("virtiofs mount0[/AgyMate]\n"), nil
		default:
			t.Fatalf("unexpected guest command: %s", cmd)
			return nil, nil
		}
	}

	if err := h.service.EnsureProjectShare(child); err != nil {
		t.Fatalf("EnsureProjectShare child bind failed: %v", err)
	}
	if !bindSeen {
		t.Fatal("expected Layer 1 atomic parent virtiofs bind mount to run")
	}
	if len(hp.mountCalls) != 0 {
		t.Fatalf("Layer 1 parent reuse must consume 0 hotplug slots, got calls=%v", hp.mountCalls)
	}
	share := h.service.projectShares[child]
	if share == nil || !share.virtiofs || share.parentBindFrom != parent || share.hotplugTag != "" {
		t.Fatalf("unexpected child share metadata: %+v", share)
	}
	modes := h.service.ProjectMountModes()
	if modes[parent] != "virtiofs" || modes[child] != "virtiofs" {
		t.Fatalf("expected both parent and child to report virtiofs mode: %+v", modes)
	}
}

func TestEnsureProjectShareRejectsSymlinkEscapeFromParentVirtioFS(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	hp := newFakeHotplugClient(4)
	h.service.hotplugClientOverride = hp

	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	parent := filepath.Join(root, "parent")
	outside := filepath.Join(root, "outside")
	if err := os.MkdirAll(parent, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o700); err != nil {
		t.Fatal(err)
	}
	escape := filepath.Join(parent, "escape")
	if err := os.Symlink(outside, escape); err != nil {
		t.Fatal(err)
	}

	h.service.projectShares = map[string]*projectShare{
		parent: {virtiofs: true, guestDir: h.service.CLIWorkspace(parent), done: make(chan struct{})},
	}

	mounted := false
	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		if isAtomicBindMountCmd(cmd) {
			t.Fatalf("symlink escape must NOT bind-mount under parent virtiofs: %s", cmd)
		}
		if isAtomicHotplugMountCmd(cmd) {
			mounted = true
			return nil, nil
		}
		if isVerifyVirtioFSCmd(cmd) && mounted {
			return []byte("virtiofs ladybox-hot-00\n"), nil
		}
		return nil, nil
	}

	// EnsureProjectShare normalizes symlink escape to outside; it must bypass Layer 1 and use Layer 2 hotplug.
	if err := h.service.EnsureProjectShare(escape); err != nil {
		t.Fatalf("EnsureProjectShare failed: %v", err)
	}
	share := h.service.projectShares[outside]
	if share == nil || share.parentBindFrom != "" || share.hotplugTag != "ladybox-hot-00" {
		t.Fatalf("expected outside target to use dedicated hotplug slot, got %+v", share)
	}
}

func TestRemoveParentProjectCleansUpAndRemountsDependentBindChild(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	hp := newFakeHotplugClient(4)
	h.service.hotplugClientOverride = hp

	parent, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(parent, "sub-repo")
	if err := os.MkdirAll(child, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{parent, child} {
		if err := h.service.rememberSharedProject(p); err != nil {
			t.Fatal(err)
		}
	}

	// Simulate parent mounted via hotplug slot 0 and child bind-mounted from parent.
	parentTag, err := hp.Mount(context.Background(), parent, false)
	if err != nil {
		t.Fatal(err)
	}
	parentGuest := h.service.CLIWorkspace(parent)
	childGuest := h.service.CLIWorkspace(child)
	h.service.projectShares = map[string]*projectShare{
		parent: {virtiofs: true, guestDir: parentGuest, hotplugTag: parentTag, done: make(chan struct{})},
		child:  {virtiofs: true, guestDir: childGuest, parentBindFrom: parent, done: make(chan struct{})},
	}

	var events []string
	childRemounted := false
	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		switch {
		case isAtomicHotplugMountCmd(cmd) && strings.Contains(cmd, childGuest):
			events = append(events, "hotplug-mount-child")
			childRemounted = true
			return nil, nil
		case isVerifyVirtioFSCmd(cmd) && strings.Contains(cmd, childGuest):
			if childRemounted {
				return []byte("virtiofs ladybox-hot-01\n"), nil
			}
			return nil, nil
		case isUnmountTreeCmd(cmd) && strings.Contains(cmd, childGuest):
			events = append(events, "umount-child")
			childRemounted = false
			return nil, nil
		case isUnmountTreeCmd(cmd) && strings.Contains(cmd, parentGuest):
			events = append(events, "umount-parent")
			return nil, nil
		default:
			return nil, nil
		}
	}

	body, _ := json.Marshal(map[string]string{"workspace": parent})
	rec := h.trustedRequest(http.MethodPost, "/api/projects/remove", body)
	if rec.Code != http.StatusOK {
		t.Fatalf("remove parent status=%d body=%s", rec.Code, rec.Body.String())
	}
	var resp RemoveProjectResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.PendingRestartRevoke || len(resp.PendingRevoke) != 0 {
		t.Fatalf("hotplug parent removal must not require pending_revoke, got %+v", resp)
	}

	// Verify child bind was unmounted BEFORE parent, then re-mounted on its own hotplug slot.
	wantOrder := []string{"umount-child", "umount-parent", "hotplug-mount-child"}
	if !slices.Equal(events, wantOrder) {
		t.Fatalf("unexpected guest unmount/remount sequence: got=%v want=%v", events, wantOrder)
	}
	if h.service.projectShares[parent] != nil {
		t.Fatal("removed parent still present in projectShares")
	}
	childShare := h.service.projectShares[child]
	if childShare == nil || !childShare.virtiofs || childShare.parentBindFrom != "" || childShare.hotplugTag == "" {
		t.Fatalf("surviving child must be re-mounted independently via hotplug virtiofs, got %+v", childShare)
	}
	if hp.available() != 3 {
		t.Fatalf("expected 3 free slots (parent freed, child holds 1), got %d", hp.available())
	}
}

func TestEnsureProjectShareHotplugVirtioFSAndImmediateRevokeOverUnixSocket(t *testing.T) {
	// Use a short directory under /tmp to stay well below macOS's 104-byte sun_path limit.
	sockDir, err := os.MkdirTemp("/tmp", "lb-ha-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, vzengine.HostAgentSock)

	pool := newFakeHotplugClient(16)
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/virtiofs/slots", func(w http.ResponseWriter, r *http.Request) {
		status, err := pool.Slots(r.Context())
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(status)
	})
	mux.HandleFunc("/v1/virtiofs/mount", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			HostPath string `json:"host_path"`
			ReadOnly bool   `json:"read_only"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		tag, err := pool.Mount(r.Context(), req.HostPath, req.ReadOnly)
		if errors.Is(err, errHotplugNoFreeSlots) {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"tag": tag})
	})
	mux.HandleFunc("/v1/virtiofs/unmount", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Tag      string `json:"tag"`
			HostPath string `json:"host_path"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		err := pool.Unmount(r.Context(), req.Tag, req.HostPath)
		if errors.Is(err, errHotplugSlotNotFound) {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	h.service.hotplugClientOverride = newHASockVirtioFSClient(sockPath)

	repo, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(repo, ".git", "hooks"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".git", "config"), []byte("[core]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := h.service.rememberSharedProject(repo); err != nil {
		t.Fatal(err)
	}

	guestDir := h.service.CLIWorkspace(repo)
	mountedTag := ""
	atomicProtected := false
	guestUnmounted := false

	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		switch {
		case isAtomicHotplugMountCmd(cmd):
			if !strings.Contains(cmd, "ladybox-hot-00") || !strings.Contains(cmd, guestDir) {
				t.Fatalf("unexpected hotplug virtiofs mount cmd: %s", cmd)
			}
			if !strings.Contains(cmd, `protect_git_tree "$stage"`) || !strings.Contains(cmd, `mount --move "$stage" "$guest_dir"`) {
				t.Fatalf("atomic hotplug command missing stage git protection or move: %s", cmd)
			}
			mountedTag = "ladybox-hot-00"
			atomicProtected = true
			return nil, nil
		case isVerifyVirtioFSCmd(cmd):
			if mountedTag == "" {
				return nil, nil
			}
			return []byte("virtiofs " + mountedTag + "\n"), nil
		case isUnmountTreeCmd(cmd) && strings.Contains(cmd, guestDir):
			guestUnmounted = true
			mountedTag = ""
			return nil, nil
		default:
			t.Fatalf("unexpected guest command: %s", cmd)
			return nil, nil
		}
	}

	if err := h.service.EnsureProjectShare(repo); err != nil {
		t.Fatalf("EnsureProjectShare hotplug over ha.sock failed: %v", err)
	}
	if !atomicProtected {
		t.Fatal("expected atomic .git protection on hotplug virtiofs share")
	}
	share := h.service.projectShares[repo]
	if share == nil || !share.virtiofs || share.hotplugTag != "ladybox-hot-00" {
		t.Fatalf("unexpected hotplug share state: %+v", share)
	}
	if pool.available() != 15 {
		t.Fatalf("expected 15 available slots, got %d", pool.available())
	}
	if modes := h.service.ProjectMountModes(); modes[repo] != "virtiofs" {
		t.Fatalf("expected virtiofs mode, got %+v", modes)
	}

	// Remove project: must unmount in guest AND release hotplug slot with zero pending_revoke.
	body, _ := json.Marshal(map[string]string{"workspace": repo})
	rec := h.trustedRequest(http.MethodPost, "/api/projects/remove", body)
	if rec.Code != http.StatusOK {
		t.Fatalf("remove status=%d body=%s", rec.Code, rec.Body.String())
	}
	var resp RemoveProjectResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if !guestUnmounted {
		t.Fatal("expected guest umount when removing hotplug virtiofs share")
	}
	if resp.PendingRestartRevoke || len(resp.PendingRevoke) != 0 {
		t.Fatalf("expected immediate hotplug revoke without pending_revoke, got %+v", resp)
	}
	if pool.available() != 16 {
		t.Fatalf("expected all 16 slots freed after removal, got %d", pool.available())
	}
}

func TestEnsureProjectShareHotplugRollbackAndFullSlotErrors(t *testing.T) {
	t.Run("guest mount failure releases allocated hotplug slot and rejects without sshfs", func(t *testing.T) {
		h := newProjectsHarness(t)
		h.rt.SetReady(true)
		hp := newFakeHotplugClient(2)
		h.service.hotplugClientOverride = hp

		repo, _ := filepath.EvalSymlinks(t.TempDir())
		unmounted := false
		h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
			if isVerifyVirtioFSCmd(cmd) {
				return nil, nil
			}
			if isAtomicHotplugMountCmd(cmd) {
				return nil, errors.New("mount: special device ladybox-hot-00 does not exist")
			}
			if isUnmountTreeCmd(cmd) {
				unmounted = true
				return nil, nil
			}
			if strings.Contains(cmd, "/etc/fuse.conf") {
				t.Fatalf("must not touch /etc/fuse.conf after sshfs removal: %s", cmd)
			}
			return nil, errors.New("not mounted yet")
		}

		err := h.service.EnsureProjectShare(repo)
		if err == nil || !strings.Contains(err.Error(), "VirtioFS") {
			t.Fatalf("expected VirtioFS-only error after hotplug guest mount failure, got %v", err)
		}
		if !unmounted {
			t.Fatal("expected cleanup unmountGuestProjectDir after hotplug guest mount failure")
		}
		if hp.available() != 2 {
			t.Fatalf("hotplug slot leaked after guest mount failure: available=%d want=2", hp.available())
		}
		if !slices.Contains(hp.unmountTags, "ladybox-hot-00") {
			t.Fatalf("expected rollback unmount of ladybox-hot-00, got %v", hp.unmountTags)
		}
	})

	t.Run("atomic stage probe failure rolls back in script, releases slot, and returns error", func(t *testing.T) {
		h := newProjectsHarness(t)
		h.rt.SetReady(true)
		hp := newFakeHotplugClient(2)
		h.service.hotplugClientOverride = hp

		repo, _ := filepath.EvalSymlinks(t.TempDir())
		unmounted := false
		h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
			switch {
			case isAtomicHotplugMountCmd(cmd):
				return nil, errors.New("exit status 1") // probe mismatch inside private stage triggers trap cleanup
			case isVerifyVirtioFSCmd(cmd):
				return nil, nil
			case isUnmountTreeCmd(cmd):
				unmounted = true
				return nil, nil
			case strings.Contains(cmd, "/etc/fuse.conf"):
				t.Fatalf("must not touch /etc/fuse.conf after sshfs removal: %s", cmd)
				return nil, nil
			default:
				return nil, nil
			}
		}

		err := h.service.EnsureProjectShare(repo)
		if err == nil || !strings.Contains(err.Error(), "VirtioFS") {
			t.Fatalf("expected VirtioFS-only error after probe failure, got %v", err)
		}
		if !unmounted {
			t.Fatal("expected unified guest unmount after probe failure")
		}
		if hp.available() != 2 {
			t.Fatalf("hotplug slot leaked after probe failure: available=%d want=2", hp.available())
		}
	})

	t.Run("exhausted hotplug pool returns VirtioFS error cleanly", func(t *testing.T) {
		h := newProjectsHarness(t)
		h.rt.SetReady(true)
		hp := newFakeHotplugClient(1)
		// Occupy the single slot.
		other, _ := filepath.EvalSymlinks(t.TempDir())
		if _, err := hp.Mount(context.Background(), other, false); err != nil {
			t.Fatal(err)
		}
		h.service.hotplugClientOverride = hp

		repo, _ := filepath.EvalSymlinks(t.TempDir())
		h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
			if isAtomicHotplugMountCmd(cmd) {
				t.Fatalf("should not attempt guest virtiofs mount when pool is full: %s", cmd)
			}
			if strings.Contains(cmd, "/etc/fuse.conf") {
				t.Fatalf("must not touch /etc/fuse.conf when pool is full: %s", cmd)
			}
			return nil, nil
		}

		err := h.service.EnsureProjectShare(repo)
		if err == nil || !strings.Contains(err.Error(), "VirtioFS") {
			t.Fatalf("expected VirtioFS-only error when all hotplug slots are full, got %v", err)
		}
	})
}

func TestEnsureProjectShareRecoversHotplugTagAfterControlPlaneRestart(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	hp := newFakeHotplugClient(4)
	repo, _ := filepath.EvalSymlinks(t.TempDir())
	tag, err := hp.Mount(context.Background(), repo, false)
	if err != nil {
		t.Fatal(err)
	}
	h.service.hotplugClientOverride = hp
	if err := h.service.rememberSharedProject(repo); err != nil {
		t.Fatal(err)
	}

	// Simulate guest already having virtiofs mounted from before control-plane restart.
	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		if isVerifyVirtioFSCmd(cmd) {
			return []byte("virtiofs " + tag + "\n"), nil
		}
		return nil, nil
	}

	if err := h.service.EnsureProjectShare(repo); err != nil {
		t.Fatalf("EnsureProjectShare recovery failed: %v", err)
	}
	share := h.service.projectShares[repo]
	if share == nil || !share.virtiofs || share.hotplugTag != tag {
		t.Fatalf("expected recovered hotplug tag %q, got %+v", tag, share)
	}

	body, _ := json.Marshal(map[string]string{"workspace": repo})
	rec := h.trustedRequest(http.MethodPost, "/api/projects/remove", body)
	if rec.Code != http.StatusOK {
		t.Fatalf("remove after recovery failed: %d %s", rec.Code, rec.Body.String())
	}
	var resp RemoveProjectResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.PendingRestartRevoke || hp.available() != 4 {
		t.Fatalf("expected slot freed immediately after recovery removal, resp=%+v avail=%d", resp, hp.available())
	}
}

func TestRestoreProjectSharesMountsAncestorsBeforeDescendants(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	hp := newFakeHotplugClient(4)
	h.service.hotplugClientOverride = hp

	parent, _ := filepath.EvalSymlinks(t.TempDir())
	child := filepath.Join(parent, "nested")
	if err := os.MkdirAll(child, 0o700); err != nil {
		t.Fatal(err)
	}
	// Persist child BEFORE parent to test ancestor-first ordering during restore.
	if err := h.service.rememberSharedProject(child); err != nil {
		t.Fatal(err)
	}
	if err := h.service.rememberSharedProject(parent); err != nil {
		t.Fatal(err)
	}

	mountedDirs := map[string]string{}
	parentGuest := h.service.CLIWorkspace(parent)
	childGuest := h.service.CLIWorkspace(child)

	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		switch {
		case isAtomicHotplugMountCmd(cmd) && strings.Contains(cmd, parentGuest):
			mountedDirs[parentGuest] = "ladybox-hot-00"
			return nil, nil
		case isAtomicBindMountCmd(cmd) && strings.Contains(cmd, childGuest):
			mountedDirs[childGuest] = "ladybox-hot-00[/nested]"
			return nil, nil
		case isVerifyVirtioFSCmd(cmd):
			for dir, src := range mountedDirs {
				if strings.Contains(cmd, "--mountpoint "+dir+" ") || strings.Contains(cmd, "--mountpoint '"+dir+"' ") {
					return []byte("virtiofs " + src + "\n"), nil
				}
			}
			return nil, nil
		default:
			return nil, nil
		}
	}

	h.service.RestoreProjectShares()
	if errs := h.service.ProjectErrors(); len(errs) != 0 {
		t.Fatalf("unexpected restore errors: %+v", errs)
	}
	if hp.available() != 3 {
		t.Fatalf("expected only 1 hotplug slot consumed (parent hotplug + child bind), available=%d", hp.available())
	}
	if childShare := h.service.projectShares[child]; childShare == nil || !childShare.virtiofs || childShare.parentBindFrom != parent {
		t.Fatalf("expected child restored via parent bind, got %+v", childShare)
	}
}

func TestRestoreProjectSharesRecoversParentBindFromAfterControlPlaneRestart(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	hp := newFakeHotplugClient(4)
	h.service.hotplugClientOverride = hp

	parent, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(parent, "My App")
	if err := os.MkdirAll(filepath.Join(child, ".git", "hooks"), 0o700); err != nil {
		t.Fatal(err)
	}
	parentTag, err := hp.Mount(context.Background(), parent, false)
	if err != nil {
		t.Fatal(err)
	}
	// Persist child before parent to also confirm depth-ascending restore order.
	if err := h.service.rememberSharedProject(child); err != nil {
		t.Fatal(err)
	}
	if err := h.service.rememberSharedProject(parent); err != nil {
		t.Fatal(err)
	}

	parentGuest := h.service.CLIWorkspace(parent)
	childGuest := h.service.CLIWorkspace(child)
	var protectedTargets []string
	var events []string
	childMounted := true
	childRemounted := false

	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		switch {
		case isVerifyVirtioFSCmd(cmd):
			if strings.Contains(cmd, childGuest) {
				if !childMounted {
					return nil, nil
				}
				if childRemounted {
					return []byte("virtiofs ladybox-hot-01\n"), nil
				}
				return []byte("virtiofs " + parentTag + `[/My\040App]` + "\n"), nil
			}
			if strings.Contains(cmd, parentGuest) {
				return []byte("virtiofs " + parentTag + "\n"), nil
			}
			return nil, nil
		case isProtectGitCmd(cmd):
			if strings.Contains(cmd, childGuest) {
				protectedTargets = append(protectedTargets, "child-root")
			} else if strings.Contains(cmd, parentGuest) {
				protectedTargets = append(protectedTargets, "parent-root")
			}
			return nil, nil
		case isUnmountTreeCmd(cmd):
			if strings.Contains(cmd, childGuest) {
				events = append(events, "umount-child")
				childMounted = false
			} else if strings.Contains(cmd, parentGuest) {
				events = append(events, "umount-parent")
			}
			return nil, nil
		case isAtomicHotplugMountCmd(cmd) && strings.Contains(cmd, childGuest):
			events = append(events, "remount-child-hotplug")
			childMounted = true
			childRemounted = true
			return nil, nil
		default:
			return nil, nil
		}
	}

	h.service.RestoreProjectShares()
	if errs := h.service.ProjectErrors(); len(errs) != 0 {
		t.Fatalf("unexpected restore errors: %+v", errs)
	}
	parentShare := h.service.projectShares[parent]
	childShare := h.service.projectShares[child]
	if parentShare == nil || parentShare.hotplugTag != parentTag || parentShare.parentBindFrom != "" {
		t.Fatalf("parent share not recovered cleanly: %+v", parentShare)
	}
	if childShare == nil || !childShare.virtiofs || childShare.parentBindFrom != parent || childShare.hotplugTag != "" {
		t.Fatalf("expected child parentBindFrom=%q recovered after restart, got %+v", parent, childShare)
	}
	if !slices.Contains(protectedTargets, "parent-root") || !slices.Contains(protectedTargets, "child-root") {
		t.Fatalf("expected git protection on parent and child mounts, got %v", protectedTargets)
	}

	// Verify redacted distinct parent guestDir also protects <parentGuestDir>/<relSubpath> on recovery.
	redactedParentGuest := "/home/devuser/Projects/code-112233"
	h.service.mu.Lock()
	h.service.projectShares[parent].guestDir = redactedParentGuest
	delete(h.service.projectShares, child)
	h.service.mu.Unlock()
	var distinctProtected []string
	prevFn := h.guest.guestFn
	h.guest.guestFn = func(ctx context.Context, cmd string) ([]byte, error) {
		if isProtectGitCmd(cmd) {
			if strings.Contains(cmd, redactedParentGuest+"/My App") {
				distinctProtected = append(distinctProtected, "parent-subpath")
				return nil, nil
			}
			if strings.Contains(cmd, childGuest) {
				distinctProtected = append(distinctProtected, "child-root")
				return nil, nil
			}
		}
		return prevFn(ctx, cmd)
	}
	if err := h.service.EnsureProjectShare(child); err != nil {
		t.Fatalf("EnsureProjectShare redacted parent recovery failed: %v", err)
	}
	if !slices.Contains(distinctProtected, "parent-subpath") || !slices.Contains(distinctProtected, "child-root") {
		t.Fatalf("expected both child mount and redacted parent subpath protected, got %v", distinctProtected)
	}
	h.service.mu.Lock()
	h.service.projectShares[parent].guestDir = parentGuest
	h.service.mu.Unlock()
	h.guest.guestFn = prevFn

	// Removing parent after control-plane restart must unmount child first, free parent slot,
	// and re-mount child independently via a dedicated hotplug slot (never dangling superblock).
	body, _ := json.Marshal(map[string]string{"workspace": parent})
	rec := h.trustedRequest(http.MethodPost, "/api/projects/remove", body)
	if rec.Code != http.StatusOK {
		t.Fatalf("remove parent failed: %d %s", rec.Code, rec.Body.String())
	}
	wantEvents := []string{"umount-child", "umount-parent", "remount-child-hotplug"}
	if !slices.Equal(events, wantEvents) {
		t.Fatalf("events=%v want=%v", events, wantEvents)
	}
	rebound := h.service.projectShares[child]
	if rebound == nil || rebound.parentBindFrom != "" || rebound.hotplugTag == "" {
		t.Fatalf("expected child re-mounted with dedicated hotplug slot, got %+v", rebound)
	}
}

func TestRemoveParentAndSaveGroupRejectActiveDependentChildAndRemountShallowToDeep(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	hp := newFakeHotplugClient(4)
	h.service.hotplugClientOverride = hp

	parent, _ := filepath.EvalSymlinks(t.TempDir())
	child := filepath.Join(parent, "org")
	grandchild := filepath.Join(child, "app")
	other, _ := filepath.EvalSymlinks(t.TempDir())
	if err := os.MkdirAll(grandchild, 0o700); err != nil {
		t.Fatal(err)
	}

	// Register group {other, parent} plus standalone authorized child and grandchild.
	parentTag, err := hp.Mount(context.Background(), parent, false)
	if err != nil {
		t.Fatal(err)
	}
	parentGuest := h.service.CLIWorkspace(parent)
	childGuest := h.service.CLIWorkspace(child)
	grandGuest := h.service.CLIWorkspace(grandchild)

	h.service.projectShares = map[string]*projectShare{
		other:      {done: make(chan struct{})},
		parent:     {virtiofs: true, guestDir: parentGuest, hotplugTag: parentTag, done: make(chan struct{})},
		child:      {virtiofs: true, guestDir: childGuest, parentBindFrom: parent, done: make(chan struct{})},
		grandchild: {virtiofs: true, guestDir: grandGuest, parentBindFrom: child, done: make(chan struct{})},
	}
	for _, p := range []string{other, parent, child, grandchild} {
		if err := h.service.rememberSharedProject(p); err != nil {
			t.Fatal(err)
		}
	}
	saveGroupRequest(t, h, core.ProjectGroup{Name: "grp", Folders: []string{other, parent}}, http.StatusOK)

	// 1. Active terminal in grandchild must block BOTH removing parent and unbinding parent from group.
	h.terminal.sessions = []map[string]any{{"id": "live-grand", "workspace": grandchild, "closed": false}}
	removeBody, _ := json.Marshal(map[string]string{"workspace": parent})
	if rec := h.trustedRequest(http.MethodPost, "/api/projects/remove", removeBody); rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 when grandchild has active terminal on remove, got %d %s", rec.Code, rec.Body.String())
	}
	saveGroupRequest(t, h, core.ProjectGroup{Workspace: other, Name: "grp", Folders: []string{other}}, http.StatusConflict)

	// 2. Active editor in child must also block both operations.
	h.terminal.sessions = nil
	h.browser.action = func(context.Context, string, any) ([]byte, error) {
		return json.Marshal(map[string]any{"tabs": []map[string]string{{"kind": "editor", "workspace": child}}})
	}
	if rec := h.trustedRequest(http.MethodPost, "/api/projects/remove", removeBody); rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 when child has active editor on remove, got %d %s", rec.Code, rec.Body.String())
	}
	saveGroupRequest(t, h, core.ProjectGroup{Workspace: other, Name: "grp", Folders: []string{other}}, http.StatusConflict)

	// 3. Once idle, unbinding parent from group must unmount deepest-first (grandchild -> child -> parent)
	//    and re-mount shallow-to-deep (child via 1 hotplug slot, then grandchild via Layer-1 bind of child).
	h.browser.action = func(context.Context, string, any) ([]byte, error) {
		return []byte(`{"tabs":[]}`), nil
	}
	var events []string
	var changedRemoved []string
	h.service.deps.OnProjectsChanged = func(removed []string) {
		changedRemoved = append(changedRemoved, removed...)
	}

	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		switch {
		case isUnmountTreeCmd(cmd):
			switch {
			case strings.Contains(cmd, grandGuest):
				events = append(events, "umount-grand")
			case strings.Contains(cmd, childGuest):
				events = append(events, "umount-child")
			case strings.Contains(cmd, parentGuest):
				events = append(events, "umount-parent")
			}
			return nil, nil
		case isAtomicHotplugMountCmd(cmd) && strings.Contains(cmd, childGuest):
			events = append(events, "hotplug-child")
			return nil, nil
		case isAtomicBindMountCmd(cmd) && strings.Contains(cmd, grandGuest):
			if !strings.Contains(cmd, childGuest+"/app") {
				t.Fatalf("expected grandchild to bind-mount from newly mounted child: %s", cmd)
			}
			events = append(events, "bind-grand-from-child")
			return nil, nil
		case isVerifyVirtioFSCmd(cmd):
			return nil, nil
		default:
			return nil, nil
		}
	}

	saveGroupRequest(t, h, core.ProjectGroup{Workspace: other, Name: "grp", Folders: []string{other}}, http.StatusOK)

	wantEvents := []string{"umount-grand", "umount-child", "umount-parent", "hotplug-child", "bind-grand-from-child"}
	if !slices.Equal(events, wantEvents) {
		t.Fatalf("unmount/remount order=%v want=%v", events, wantEvents)
	}
	if hp.available() != 3 {
		t.Fatalf("expected shallow-to-deep remount to consume only 1 slot total (child hotplug + grand bind), available=%d", hp.available())
	}
	if childShare := h.service.projectShares[child]; childShare == nil || childShare.hotplugTag == "" || childShare.parentBindFrom != "" {
		t.Fatalf("unexpected child share after remount: %+v", childShare)
	}
	if grandShare := h.service.projectShares[grandchild]; grandShare == nil || grandShare.parentBindFrom != child || grandShare.hotplugTag != "" {
		t.Fatalf("expected grandchild to bind from child, got %+v", grandShare)
	}
	if !slices.Equal(changedRemoved, []string{parent}) {
		t.Fatalf("OnProjectsChanged removed=%v want=[%s]", changedRemoved, parent)
	}
}

func TestEnsureProjectShareGitProtectFailureAbortsWithoutSSHFSFallback(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	hp := newFakeHotplugClient(2)
	h.service.hotplugClientOverride = hp

	repo, _ := filepath.EvalSymlinks(t.TempDir())
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}

	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		if isVerifyVirtioFSCmd(cmd) {
			return nil, nil
		}
		if isAtomicHotplugMountCmd(cmd) {
			return []byte("WS_GIT_PROTECT_ERR: refusing symlink at .git/hooks\n"), errors.New("exit status 42")
		}
		return nil, nil
	}

	err := h.service.EnsureProjectShare(repo)
	if !errors.Is(err, errGitProtectFailed) {
		t.Fatalf("expected errGitProtectFailed, got %v", err)
	}
	if hp.available() != 2 {
		t.Fatalf("hotplug slot leaked after git protection failure: available=%d", hp.available())
	}
}

func TestHotplugMountTimeoutTriggersIdempotentAsyncCleanup(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	hp := newFakeHotplugClient(2)
	repo, _ := filepath.EvalSymlinks(t.TempDir())

	// Pre-occupy slot as if hostagent completed Mount right after client timed out.
	if _, err := hp.Mount(context.Background(), repo, false); err != nil {
		t.Fatal(err)
	}
	hp.mountErr = context.DeadlineExceeded
	h.service.hotplugClientOverride = hp

	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		if isVerifyVirtioFSCmd(cmd) || isUnmountTreeCmd(cmd) {
			return nil, nil
		}
		return nil, errors.New("not mounted")
	}

	_ = h.service.EnsureProjectShare(repo)

	deadline := time.Now().Add(2 * time.Second)
	for hp.available() != 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if hp.available() != 2 {
		t.Fatalf("expected async idempotent unmount to reclaim slot after timeout, available=%d", hp.available())
	}
}

func TestAtomicGitProtectScriptBehaviorWithStubTools(t *testing.T) {
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skip("bash unavailable")
	}

	newStubEnv := func(t *testing.T, failRemount bool) (binDir, stateFile, logFile string) {
		t.Helper()
		binDir = t.TempDir()
		stateFile = filepath.Join(binDir, "mounts.db")
		logFile = filepath.Join(binDir, "ops.log")
		if err := os.WriteFile(stateFile, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		failFlag := "0"
		if failRemount {
			failFlag = "1"
		}
		mountStub := `#!/usr/bin/env bash
set -eu
echo "mount $*" >> "$STUB_LOG"
if [ "${1:-}" = "--make-private" ]; then
  exit 0
fi
if [ "${1:-}" = "-o" ] && [ "${2:-}" = "remount,ro,bind" ]; then
  if [ "$STUB_FAIL_REMOUNT" = "1" ]; then
    exit 1
  fi
  target="$3"
  tmp="$(mktemp)"
  awk -v t="$target" -F '\t' '$1==t {$3="ro,bind"} {print $1"\t"$2"\t"$3}' "$STUB_STATE" > "$tmp"
  mv "$tmp" "$STUB_STATE"
  exit 0
fi
if [ "${1:-}" = "--bind" ]; then
  src="$2"
  dst="$3"
  printf '%s\t%s\t%s\n' "$dst" "virtiofs" "rw,bind" >> "$STUB_STATE"
  exit 0
fi
if [ "${1:-}" = "--move" ]; then
  src="$2"
  dst="$3"
  # Move directory contents in test stub and rewrite mount table prefix.
  rmdir "$dst" 2>/dev/null || true
  mv "$src" "$dst"
  mkdir -p "$src"
  tmp="$(mktemp)"
  /usr/bin/python3 - "$STUB_STATE" "$src" "$dst" > "$tmp" <<'PY'
import sys
db, src, dst = sys.argv[1], sys.argv[2].rstrip('/'), sys.argv[3].rstrip('/')
with open(db) as f:
    for line in f:
        parts = line.rstrip('\n').split('\t')
        if len(parts) < 3:
            continue
        p = parts[0]
        if p == src:
            parts[0] = dst
        elif p.startswith(src + '/'):
            parts[0] = dst + p[len(src):]
        print('\t'.join(parts))
PY
  mv "$tmp" "$STUB_STATE"
  exit 0
fi
if [ "${1:-}" = "-t" ] && [ "${2:-}" = "virtiofs" ]; then
  dst="${5}"
  printf '%s\t%s\t%s\n' "$dst" "virtiofs" "rw,relatime" >> "$STUB_STATE"
  exit 0
fi
exit 1
`
		umountStub := `#!/usr/bin/env bash
set -eu
echo "umount $*" >> "$STUB_LOG"
target="${@: -1}"
tmp="$(mktemp)"
awk -v t="$target" -F '\t' '$1!=t {print}' "$STUB_STATE" > "$tmp"
mv "$tmp" "$STUB_STATE"
`
		findmntStub := `#!/usr/bin/env bash
set -eu
mode=""
target=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) mode="$2"; shift 2 ;;
    --mountpoint) target="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ -z "$mode" ]; then
  awk -v t="$target" -F '\t' '$1==t {found=1} END {exit(found?0:1)}' "$STUB_STATE"
elif [ "$mode" = "FSTYPE" ]; then
  awk -v t="$target" -F '\t' '$1==t {print $2}' "$STUB_STATE"
elif [ "$mode" = "OPTIONS" ]; then
  awk -v t="$target" -F '\t' '$1==t {print $3}' "$STUB_STATE"
fi
`
		for name, body := range map[string]string{
			"mount":   mountStub,
			"umount":  umountStub,
			"findmnt": findmntStub,
		} {
			if err := os.WriteFile(filepath.Join(binDir, name), []byte(body), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		t.Setenv("STUB_STATE", stateFile)
		t.Setenv("STUB_LOG", logFile)
		t.Setenv("STUB_FAIL_REMOUNT", failFlag)
		return binDir, stateFile, logFile
	}

	runProtect := func(t *testing.T, binDir, roEmptyDir, target string) ([]byte, error) {
		t.Helper()
		script := strings.ReplaceAll(guestProtectGitTreeScript, "RO_EMPTY_DIR=/run/ws-ro-empty", "RO_EMPTY_DIR="+roEmptyDir)
		cmd := exec.Command("bash", "-c", script, "_", target)
		cmd.Env = append(os.Environ(), "PATH="+binDir+":"+os.Getenv("PATH"))
		return cmd.CombinedOutput()
	}

	t.Run("protects missing hooks with empty ro overlay and scans nested repos up to depth 2", func(t *testing.T) {
		binDir, stateFile, _ := newStubEnv(t, false)
		roEmpty := filepath.Join(t.TempDir(), "ro-empty")
		root := t.TempDir()

		// Depth 0 repo WITHOUT .git/hooks (must be created & overlaid with empty ro dir).
		if err := os.MkdirAll(filepath.Join(root, ".git"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, ".git", "config"), []byte("[core]\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		// Depth 1 child repo.
		if err := os.MkdirAll(filepath.Join(root, "child", ".git", "hooks"), 0o700); err != nil {
			t.Fatal(err)
		}
		// Depth 2 nested repo.
		if err := os.MkdirAll(filepath.Join(root, "org", "sub", ".git", "hooks"), 0o700); err != nil {
			t.Fatal(err)
		}
		// node_modules should be skipped.
		if err := os.MkdirAll(filepath.Join(root, "node_modules", "pkg", ".git", "hooks"), 0o700); err != nil {
			t.Fatal(err)
		}

		out, err := runProtect(t, binDir, roEmpty, root)
		if err != nil {
			t.Fatalf("protect script failed: %v\n%s", err, out)
		}
		stateBytes, _ := os.ReadFile(stateFile)
		state := string(stateBytes)
		for _, mustBeRO := range []string{
			filepath.Join(root, ".git", "hooks") + "\tvirtiofs\tro,bind",
			filepath.Join(root, ".git", "config") + "\tvirtiofs\tro,bind",
			filepath.Join(root, "child", ".git", "hooks") + "\tvirtiofs\tro,bind",
			filepath.Join(root, "org", "sub", ".git", "hooks") + "\tvirtiofs\tro,bind",
		} {
			if !strings.Contains(state, mustBeRO) {
				t.Fatalf("missing ro bind mask %q in state:\n%s", mustBeRO, state)
			}
		}
		if strings.Contains(state, "node_modules") {
			t.Fatalf("node_modules should be skipped, state:\n%s", state)
		}
	})

	t.Run("protects .git/modules and .git/worktrees hooks/config and rejects symlinks inside them", func(t *testing.T) {
		binDir, stateFile, _ := newStubEnv(t, false)
		roEmpty := filepath.Join(t.TempDir(), "ro-empty")
		root := t.TempDir()

		// Root .git with submodule (direct + nested) and worktree.
		for _, dir := range []string{
			filepath.Join(root, ".git", "hooks"),
			filepath.Join(root, ".git", "modules", "sub-a", "hooks"),
			filepath.Join(root, ".git", "modules", "vendor", "sub-b"),
			filepath.Join(root, ".git", "worktrees", "wt-1", "hooks"),
			filepath.Join(root, ".git", "worktrees", "wt-2"),
		} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		for _, f := range []string{
			filepath.Join(root, ".git", "config"),
			filepath.Join(root, ".git", "modules", "sub-a", "config"),
			filepath.Join(root, ".git", "modules", "vendor", "sub-b", "HEAD"),
			filepath.Join(root, ".git", "modules", "vendor", "sub-b", "config"),
			filepath.Join(root, ".git", "worktrees", "wt-1", "HEAD"),
			filepath.Join(root, ".git", "worktrees", "wt-1", "config"),
			filepath.Join(root, ".git", "worktrees", "wt-1", "config.worktree"),
			filepath.Join(root, ".git", "worktrees", "wt-2", "HEAD"),
		} {
			if err := os.WriteFile(f, []byte("[core]\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		out, err := runProtect(t, binDir, roEmpty, root)
		if err != nil {
			t.Fatalf("protect script failed: %v\n%s", err, out)
		}
		stateBytes, _ := os.ReadFile(stateFile)
		state := string(stateBytes)
		for _, mustBeRO := range []string{
			filepath.Join(root, ".git", "hooks") + "\tvirtiofs\tro,bind",
			filepath.Join(root, ".git", "config") + "\tvirtiofs\tro,bind",
			filepath.Join(root, ".git", "modules", "sub-a", "hooks") + "\tvirtiofs\tro,bind",
			filepath.Join(root, ".git", "modules", "sub-a", "config") + "\tvirtiofs\tro,bind",
			filepath.Join(root, ".git", "modules", "vendor", "sub-b", "hooks") + "\tvirtiofs\tro,bind",
			filepath.Join(root, ".git", "modules", "vendor", "sub-b", "config") + "\tvirtiofs\tro,bind",
			filepath.Join(root, ".git", "worktrees", "wt-1", "hooks") + "\tvirtiofs\tro,bind",
			filepath.Join(root, ".git", "worktrees", "wt-1", "config") + "\tvirtiofs\tro,bind",
			filepath.Join(root, ".git", "worktrees", "wt-1", "config.worktree") + "\tvirtiofs\tro,bind",
			filepath.Join(root, ".git", "worktrees", "wt-2", "hooks") + "\tvirtiofs\tro,bind",
		} {
			if !strings.Contains(state, mustBeRO) {
				t.Fatalf("missing ro bind mask %q in state:\n%s", mustBeRO, state)
			}
		}

		// Symlink inside .git/modules must fail closed with exit 42.
		badRoot := t.TempDir()
		outside := t.TempDir()
		_ = os.MkdirAll(filepath.Join(badRoot, ".git", "modules", "sub-evil"), 0o700)
		_ = os.WriteFile(filepath.Join(badRoot, ".git", "modules", "sub-evil", "HEAD"), []byte("ref: refs/heads/main\n"), 0o600)
		if err := os.Symlink(outside, filepath.Join(badRoot, ".git", "modules", "sub-evil", "hooks")); err != nil {
			t.Fatal(err)
		}
		if badOut, badErr := runProtect(t, binDir, roEmpty, badRoot); !isGitProtectFailure(badOut, badErr) {
			t.Fatalf("expected exit 42 for symlink inside .git/modules/sub-evil/hooks, got err=%v out=%s", badErr, badOut)
		}
	})

	t.Run("rejects symlink at .git/hooks with exit 42", func(t *testing.T) {
		binDir, _, _ := newStubEnv(t, false)
		roEmpty := filepath.Join(t.TempDir(), "ro-empty")
		root := t.TempDir()
		outside := t.TempDir()
		if err := os.MkdirAll(filepath.Join(root, ".git"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(root, ".git", "hooks")); err != nil {
			t.Fatal(err)
		}
		out, err := runProtect(t, binDir, roEmpty, root)
		if !isGitProtectFailure(out, err) {
			t.Fatalf("expected exit 42 git protect failure for symlink hooks, got err=%v out=%s", err, out)
		}
	})

	t.Run("rejects symlink at .git itself with exit 42", func(t *testing.T) {
		binDir, _, _ := newStubEnv(t, false)
		roEmpty := filepath.Join(t.TempDir(), "ro-empty")
		root := t.TempDir()
		outside := t.TempDir()
		if err := os.Symlink(outside, filepath.Join(root, ".git")); err != nil {
			t.Fatal(err)
		}
		out, err := runProtect(t, binDir, roEmpty, root)
		if !isGitProtectFailure(out, err) {
			t.Fatalf("expected exit 42 git protect failure for symlink .git, got err=%v out=%s", err, out)
		}
	})

	t.Run("rolls back rw bind when remount ro fails", func(t *testing.T) {
		binDir, stateFile, logFile := newStubEnv(t, true)
		roEmpty := filepath.Join(t.TempDir(), "ro-empty")
		root := t.TempDir()
		if err := os.MkdirAll(filepath.Join(root, ".git", "hooks"), 0o700); err != nil {
			t.Fatal(err)
		}
		out, err := runProtect(t, binDir, roEmpty, root)
		if !isGitProtectFailure(out, err) {
			t.Fatalf("expected exit 42 when remount ro fails, got err=%v out=%s", err, out)
		}
		stateBytes, _ := os.ReadFile(stateFile)
		if strings.TrimSpace(string(stateBytes)) != "" {
			t.Fatalf("expected rw bind to be rolled back on remount failure, residual state:\n%s", stateBytes)
		}
		logBytes, _ := os.ReadFile(logFile)
		if !strings.Contains(string(logBytes), "umount ") {
			t.Fatalf("expected umount rollback in log:\n%s", logBytes)
		}
	})

	t.Run("atomic bind script protects parent subpath and stage before mount --move", func(t *testing.T) {
		binDir, stateFile, logFile := newStubEnv(t, false)
		stageBase := filepath.Join(t.TempDir(), "stage-base")
		roEmpty := filepath.Join(t.TempDir(), "ro-empty")
		parentGuest := filepath.Join(t.TempDir(), "parent-guest")
		srcGuest := filepath.Join(parentGuest, "My Repo")
		guestDir := filepath.Join(t.TempDir(), "child-guest")

		if err := os.MkdirAll(filepath.Join(srcGuest, ".git"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(srcGuest, ".git", "config"), []byte("[core]\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(srcGuest, ".ws-mount-probe-1"), []byte("tok-ok"), 0o600); err != nil {
			t.Fatal(err)
		}
		// Seed parentGuest as an active virtiofs mount in stub DB.
		if err := os.WriteFile(stateFile, []byte(parentGuest+"\tvirtiofs\trw,relatime\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		// Enhance stub mount --bind to copy src dir into stage when binding srcGuest -> stage.
		mountPath := filepath.Join(binDir, "mount")
		origMount, err := os.ReadFile(mountPath)
		if err != nil {
			t.Fatal(err)
		}
		patchedMount := strings.Replace(string(origMount),
			`printf '%s\t%s\t%s\n' "$dst" "virtiofs" "rw,bind" >> "$STUB_STATE"`,
			`if [ "$src" != "$dst" ] && [ -d "$src" ] && [ "$src" != "`+roEmpty+`" ]; then cp -a "$src/." "$dst/"; fi; printf '%s\t%s\t%s\n' "$dst" "virtiofs" "rw,bind" >> "$STUB_STATE"`,
			1,
		)
		if err := os.WriteFile(mountPath, []byte(patchedMount), 0o755); err != nil {
			t.Fatal(err)
		}
		// Stub chown as no-op for non-root test execution.
		if err := os.WriteFile(filepath.Join(binDir, "chown"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatal(err)
		}

		script := strings.ReplaceAll(guestAtomicVirtioFSMountScript, "RO_EMPTY_DIR=/run/ws-ro-empty", "RO_EMPTY_DIR="+roEmpty)
		script = strings.ReplaceAll(script, "STAGE_BASE=/run/ws-mount-stage", "STAGE_BASE="+stageBase)
		cmd := exec.Command("bash", "-c", script, "_", "bind", "1000", "1000", guestDir, ".ws-mount-probe-1", "tok-ok", srcGuest, parentGuest)
		cmd.Env = append(os.Environ(), "PATH="+binDir+":"+os.Getenv("PATH"))
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("atomic bind script failed: %v\n%s", err, out)
		}
		stateBytes, _ := os.ReadFile(stateFile)
		state := string(stateBytes)
		for _, want := range []string{
			srcGuest + "/.git/hooks\tvirtiofs\tro,bind",
			srcGuest + "/.git/config\tvirtiofs\tro,bind",
			guestDir + "/.git/hooks\tvirtiofs\tro,bind",
			guestDir + "/.git/config\tvirtiofs\tro,bind",
		} {
			if !strings.Contains(state, want) {
				t.Fatalf("missing expected ro mask %q in state:\n%s", want, state)
			}
		}
		logBytes, _ := os.ReadFile(logFile)
		if !strings.Contains(string(logBytes), "mount --move ") {
			t.Fatalf("expected atomic mount --move in log:\n%s", logBytes)
		}
	})
}

func TestUnescapeMountOctalAndBindSourceParsing(t *testing.T) {
	if got := unescapeMountOctal(`/My\040Drive/tab\011name/back\134slash/lit\134040end/nl\012x`); got != "/My Drive/tab\tname/back\\slash/lit\\040end/nl\nx" {
		t.Fatalf("unescapeMountOctal mismatch: %q", got)
	}
	if got := unescapeMountOctal(`/plain/foo\nbar\t\c`); got != `/plain/foo\nbar\t\c` {
		t.Fatalf("unescapeMountOctal must not interpret non-octal escapes: %q", got)
	}
	tag, rel, isBind := parseVirtioFSBindSource(`ladybox-hot-00[/My\040App/sub\134dir]`)
	if !isBind || tag != "ladybox-hot-00" || rel != `My App/sub\dir` {
		t.Fatalf("parseVirtioFSBindSource got tag=%q rel=%q isBind=%v", tag, rel, isBind)
	}
	tag, rel, isBind = parseVirtioFSBindSource("mount0")
	if isBind || tag != "mount0" || rel != "" {
		t.Fatalf("direct source misparsed: tag=%q rel=%q isBind=%v", tag, rel, isBind)
	}
}

func TestOnProjectsChangedCallbackFiredOnRemoveAndSave(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	a, _ := filepath.EvalSymlinks(t.TempDir())
	b, _ := filepath.EvalSymlinks(t.TempDir())
	h.service.projectShares = map[string]*projectShare{
		a: {done: make(chan struct{})},
		b: {done: make(chan struct{})},
	}
	var calls [][]string
	h.service.deps.OnProjectsChanged = func(removed []string) {
		calls = append(calls, removed)
	}
	saveGroupRequest(t, h, core.ProjectGroup{Name: "grp", Folders: []string{a, b}}, http.StatusOK)
	if len(calls) != 1 || len(calls[0]) != 0 {
		t.Fatalf("expected OnProjectsChanged([]) on group create, got %v", calls)
	}
	removeProjectRequest(t, h, a, http.StatusOK)
	if len(calls) != 2 || !slices.Equal(calls[1], []string{a, b}) {
		t.Fatalf("expected OnProjectsChanged([a b]) on group remove, got %v", calls)
	}
}

type customInstDirGuest struct {
	*fakeGuest
	instDir string
}

func (g *customInstDirGuest) InstanceDir() string {
	return g.instDir
}

func TestHotplugAndParentBindPreferVsockRPCAndFallbackToSSH(t *testing.T) {
	sockDir, err := os.MkdirTemp("/tmp", "lb-hpv-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, vzengine.HostAgentSock)

	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	// Create a guestprofile so resolveGuestWorkUser() resolves a custom work username ("alice99").
	if _, err := guestprofile.CreateForPlatform(h.profile, guestprofile.Options{
		Username:        "alice99",
		BrowserUsername: "clairew35",
	}, "linux"); err != nil {
		t.Fatal(err)
	}
	// Do NOT set hotplugClientOverride: exercise the real production ha.sock + AF_VSOCK RPC path!
	h.service.deps.Guest = &customInstDirGuest{fakeGuest: h.guest, instDir: sockDir}

	pool := newFakeHotplugClient(16)
	var vsockEnabled atomic.Bool
	vsockEnabled.Store(true)
	var failGitProtect atomic.Bool

	var mu sync.Mutex
	mountedDirs := map[string]string{}
	var vsockScripts []string
	var sshMountOrUmountCalls int

	parent, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(parent, "sub-app")
	for _, dir := range []string{
		filepath.Join(parent, ".git", "hooks"),
		filepath.Join(child, ".git", "hooks"),
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	parentGuest := h.service.CLIWorkspace(parent)
	childGuest := h.service.CLIWorkspace(child)

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/virtiofs/slots", func(w http.ResponseWriter, r *http.Request) {
		st, _ := pool.Slots(r.Context())
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(st)
	})
	mux.HandleFunc("/v1/virtiofs/mount", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			HostPath string `json:"host_path"`
			ReadOnly bool   `json:"read_only"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		tag, err := pool.Mount(r.Context(), req.HostPath, req.ReadOnly)
		if err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"tag": tag})
	})
	mux.HandleFunc("/v1/virtiofs/unmount", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Tag      string `json:"tag"`
			HostPath string `json:"host_path"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if err := pool.Unmount(r.Context(), req.Tag, req.HostPath); err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	})
	mux.HandleFunc("/v1/vsock/connect", func(w http.ResponseWriter, r *http.Request) {
		if !vsockEnabled.Load() {
			http.Error(w, "vsock unavailable", http.StatusBadGateway)
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", http.StatusInternalServerError)
			return
		}
		conn, bufRW, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = bufRW.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ladybox-vsock\r\n\r\n")
		if err := bufRW.Flush(); err != nil {
			return
		}
		// Serve one NDJSON RPC stream inspecting the incoming "exec" request.
		dec := json.NewDecoder(io.MultiReader(bufRW.Reader, conn))
		enc := json.NewEncoder(conn)
		for {
			var rpcReq guestd.Request
			if err := dec.Decode(&rpcReq); err != nil {
				return
			}
			var execReq guestd.ExecRequest
			_ = json.Unmarshal(rpcReq.Params, &execReq)
			script := execReq.Script

			mu.Lock()
			vsockScripts = append(vsockScripts, script)
			var res guestd.ExecResult
			switch {
			case failGitProtect.Load():
				res = guestd.ExecResult{
					Code:   42,
					Stderr: []byte("WS_GIT_PROTECT_ERR: refusing symlink at .git/hooks\n"),
				}
			case strings.Contains(script, " _ hotplug ") && strings.Contains(script, parentGuest):
				mountedDirs[parentGuest] = "ladybox-hot-00"
			case strings.Contains(script, " _ bind ") && strings.Contains(script, childGuest):
				mountedDirs[childGuest] = "ladybox-hot-00[/sub-app]"
			case strings.Contains(script, "unmount_tree") && !strings.Contains(script, "mount --move"):
				if strings.Contains(script, childGuest) {
					delete(mountedDirs, childGuest)
				}
				if strings.Contains(script, parentGuest) {
					delete(mountedDirs, parentGuest)
				}
			}
			mu.Unlock()

			rawRes, _ := json.Marshal(res)
			_ = enc.Encode(guestd.Response{ID: rpcReq.ID, OK: true, Result: rawRes})
		}
	})

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	h.guest.guestFn = func(_ context.Context, cmd string) ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		if isAtomicHotplugMountCmd(cmd) || isAtomicBindMountCmd(cmd) || isUnmountTreeCmd(cmd) {
			sshMountOrUmountCalls++
			switch {
			case isAtomicHotplugMountCmd(cmd) && strings.Contains(cmd, parentGuest):
				mountedDirs[parentGuest] = "ladybox-hot-00"
			case isUnmountTreeCmd(cmd) && strings.Contains(cmd, parentGuest):
				delete(mountedDirs, parentGuest)
			}
			return nil, nil
		}
		if isVerifyVirtioFSCmd(cmd) {
			for dir, src := range mountedDirs {
				if strings.Contains(cmd, "--mountpoint "+dir+" ") || strings.Contains(cmd, "--mountpoint '"+dir+"' ") {
					return []byte("virtiofs " + src + "\n"), nil
				}
			}
			return nil, nil
		}
		return nil, nil
	}

	// 1. Hotplug mount + child bind mount + remove unmount ALL execute via AF_VSOCK RPC (0 SSH mount/unmount calls).
	for _, p := range []string{parent, child} {
		if err := h.service.rememberSharedProject(p); err != nil {
			t.Fatal(err)
		}
	}
	if err := h.service.EnsureProjectShare(parent); err != nil {
		t.Fatalf("EnsureProjectShare(parent) over vsock failed: %v", err)
	}
	if err := h.service.EnsureProjectShare(child); err != nil {
		t.Fatalf("EnsureProjectShare(child) bind over vsock failed: %v", err)
	}

	mu.Lock()
	if sshMountOrUmountCalls != 0 {
		t.Fatalf("expected 0 SSH mount/unmount calls when AF_VSOCK is ready, got %d", sshMountOrUmountCalls)
	}
	if len(vsockScripts) != 2 || !strings.Contains(vsockScripts[0], "alice99") {
		t.Fatalf("expected 2 vsock exec scripts resolving custom work user alice99, got %d scripts", len(vsockScripts))
	}
	mu.Unlock()

	// Remove child then parent: unmountGuestProjectDir must also use AF_VSOCK RPC.
	removeProjectRequest(t, h, child, http.StatusOK)
	removeProjectRequest(t, h, parent, http.StatusOK)
	mu.Lock()
	if sshMountOrUmountCalls != 0 {
		t.Fatalf("expected 0 SSH unmount calls on remove when AF_VSOCK is ready, got %d", sshMountOrUmountCalls)
	}
	if len(vsockScripts) < 4 {
		t.Fatalf("expected vsock unmount scripts to run on project removal, got %d total vsock calls", len(vsockScripts))
	}
	mu.Unlock()

	// 2. Git protection failure (exit 42) over AF_VSOCK aborts closed immediately and releases slot without SSH retry.
	failGitProtect.Store(true)
	if err := h.service.EnsureProjectShare(parent); !errors.Is(err, errGitProtectFailed) {
		t.Fatalf("expected errGitProtectFailed from vsock exit 42, got %v", err)
	}
	if pool.available() != 16 {
		t.Fatalf("expected hotplug slot released after vsock git protect failure, available=%d", pool.available())
	}
	mu.Lock()
	if sshMountOrUmountCalls != 0 {
		t.Fatalf("git protect failure over vsock must NOT retry over SSH, got %d SSH calls", sshMountOrUmountCalls)
	}
	mu.Unlock()
	failGitProtect.Store(false)

	// 3. When AF_VSOCK is unavailable, hotplug mount and unmount seamlessly fall back to SSH!
	vsockEnabled.Store(false)
	if err := h.service.rememberSharedProject(parent); err != nil {
		t.Fatal(err)
	}
	if err := h.service.EnsureProjectShare(parent); err != nil {
		t.Fatalf("EnsureProjectShare SSH fallback failed: %v", err)
	}
	removeProjectRequest(t, h, parent, http.StatusOK)
	mu.Lock()
	fallbackCalls := sshMountOrUmountCalls
	mu.Unlock()
	if fallbackCalls < 2 {
		t.Fatalf("expected SSH fallback for both mount and unmount when vsock is down, got %d calls", fallbackCalls)
	}
}

type mockExitCodeError struct {
	code int
}

func (e *mockExitCodeError) Error() string {
	return fmt.Sprintf("exit status %d", e.code)
}

func (e *mockExitCodeError) ExitCode() int {
	return e.code
}

func TestIsGitProtectFailureRecognizesExitCoderInterface(t *testing.T) {
	if !isGitProtectFailure(nil, &mockExitCodeError{code: 42}) {
		t.Fatal("expected isGitProtectFailure to recognize ExitCode() == 42")
	}
	if !isGitProtectFailure(nil, fmt.Errorf("wrapped: %w", &mockExitCodeError{code: 42})) {
		t.Fatal("expected isGitProtectFailure to recognize wrapped ExitCode() == 42")
	}
	if isGitProtectFailure(nil, &mockExitCodeError{code: 1}) {
		t.Fatal("unexpected true for ExitCode() == 1 without WS_GIT_PROTECT_ERR marker")
	}
}
