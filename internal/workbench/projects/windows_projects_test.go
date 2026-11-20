package projects

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pkg/sftp"
	"github.com/sylvinus/agent-vm/internal/guestos"
)

func TestWindowsProjectTransportIsLiveAndConfined(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	folder := t.TempDir()
	if err := os.WriteFile(filepath.Join(folder, "hello.txt"), []byte("live"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(folder, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, ".git", "config"), []byte("protected"), 0600); err != nil {
		t.Fatal(err)
	}
	receipt := filepath.Join(t.TempDir(), "complete")
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestWindowsProjectRelayHelper$")
	cmd.Env = append(os.Environ(), "CAGE_WINDOWS_PROJECT_RPC_TEST="+receipt)
	binding := windowsProjectBinding{ID: strings.Repeat("a", 16), Grant: strings.Repeat("b", 64)}
	share, err := startWindowsProjectTransport(cmd, folder, binding)
	if err != nil {
		t.Fatal(err)
	}
	defer share.close()
	select {
	case <-share.done:
	case <-ctx.Done():
		t.Fatal("project transport did not finish")
	}
	if data, err := os.ReadFile(receipt); err != nil || string(data) != "ok" {
		t.Fatalf("SFTP guest assertions failed: %q %v", data, err)
	}
	if data, err := os.ReadFile(filepath.Join(folder, "saved.txt")); err != nil || string(data) != "atomic" {
		t.Fatalf("atomic host save failed: %q %v", data, err)
	}
	if data, err := os.ReadFile(filepath.Join(folder, ".git", "config")); err != nil || string(data) != "git-write" {
		t.Fatalf("Git metadata write did not reach host: %q %v", data, err)
	}
}

func TestWindowsProjectRelayHelper(t *testing.T) {
	receipt := os.Getenv("CAGE_WINDOWS_PROJECT_RPC_TEST")
	if receipt == "" {
		return
	}
	reader := bufio.NewReader(os.Stdin)
	line, err := reader.ReadBytes('\n')
	if err != nil {
		os.Exit(2)
	}
	var request struct {
		Action string `json:"action"`
		ID     string `json:"id"`
		Grant  string `json:"grant"`
	}
	if json.Unmarshal(line, &request) != nil || request.Action != "mount" || request.ID != strings.Repeat("a", 16) || request.Grant != strings.Repeat("b", 64) {
		os.Exit(2)
	}
	if err = json.NewEncoder(os.Stdout).Encode(map[string]any{"started": true, "id": request.ID, "path": `C:\Users\Guest\Projects\` + request.ID}); err != nil {
		os.Exit(2)
	}
	client, err := sftp.NewClientPipe(reader, os.Stdout)
	if err != nil {
		os.Exit(2)
	}
	f, err := client.Open("/hello.txt")
	if err != nil {
		os.Exit(2)
	}
	data, err := io.ReadAll(f)
	_ = f.Close()
	if err != nil || string(data) != "live" {
		os.Exit(2)
	}
	root, err := client.RealPath(".")
	if err != nil || root != "/" {
		os.Exit(2)
	}
	if err = exerciseProjectGitWrites(client, ""); err != nil {
		os.Exit(2)
	}
	if f, err = client.Open("/../../host-private"); err == nil {
		_ = f.Close()
		os.Exit(2)
	}
	f, err = client.Create("/atomic.tmp")
	if err != nil {
		os.Exit(2)
	}
	if _, err = f.Write([]byte("atomic")); err != nil {
		os.Exit(2)
	}
	_ = f.Close()
	if err = client.PosixRename("/atomic.tmp", "/saved.txt"); err != nil {
		os.Exit(2)
	}
	if err = os.WriteFile(receipt, []byte("ok"), 0600); err != nil {
		os.Exit(2)
	}
	_ = client.Close()
	os.Exit(0)
}

func TestWindowsDefaultEnvironmentRequiresLiveShare(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.mu.Lock()
	h.rt.windowsGuest = &guestos.WindowsProfile{}
	h.rt.mu.Unlock()
	envDir := h.guest.EnvironmentDir()
	if err := os.MkdirAll(envDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := h.service.rememberSharedProject(envDir); err != nil {
		t.Fatal(err)
	}
	if err := h.service.EnsureProjectShare(envDir); err == nil {
		t.Fatal("default host environment became guest home without sharing")
	}
	binding := &windowsProjectBinding{ID: strings.Repeat("a", 16), Grant: strings.Repeat("b", 64), Path: `C:\Users\Guest\Projects\` + strings.Repeat("a", 16)}
	closed := make(chan struct{})
	share := &projectShare{done: closed, windowsProject: binding}
	h.service.projectShares = map[string]*projectShare{envDir: share}
	actualID, actualPath, actualGrant, err := h.service.WindowsProjectForHost(envDir)
	if err != nil || actualID != binding.ID || actualPath != binding.Path || actualGrant != binding.Grant {
		t.Fatalf("default share mapping missing: id=%q err=%v", actualID, err)
	}
	guestID, _, _, err := h.service.WindowsProjectForGuest(strings.ToLower(binding.Path))
	if err != nil || guestID != binding.ID {
		t.Fatalf("WindowsProjectForGuest failed case-insensitive match: id=%q err=%v", guestID, err)
	}
	if !h.service.WindowsVMLayoutProjectSharesValid(envDir, []string{envDir}) {
		t.Fatal("valid Windows VM layout shares reported invalid")
	}
	h.service.windowsProjectHistory = map[string]string{binding.Path: envDir}
	if history := h.service.WindowsProjectHistory(); history[binding.Path] != envDir {
		t.Fatalf("history missing recorded guest path: %+v", history)
	}
	close(closed)
	if _, _, _, err := h.service.WindowsProjectForHost(envDir); err == nil {
		t.Fatal("revoked default grant still usable")
	}
	if h.service.WindowsVMLayoutProjectSharesValid(envDir, []string{envDir}) {
		t.Fatal("closed Windows share still reported valid")
	}
}

func TestWindowsProjectReconnectKeepsWorkspaceAndChangesGrant(t *testing.T) {
	profile, project := t.TempDir(), t.TempDir()
	first, second := windowsProjectIdentity(profile, project), windowsProjectIdentity(profile, project)
	if first.ID != second.ID || len(first.ID) != 16 || first.Grant == second.Grant || len(first.Grant) != 64 {
		t.Fatalf("reconnect changed project identity or reused grant: %#v %#v", first, second)
	}
	if other := windowsProjectIdentity(t.TempDir(), project); other.ID == first.ID {
		t.Fatal("different profile reused project identity")
	}
	if other := windowsProjectIdentity(profile, t.TempDir()); other.ID == first.ID {
		t.Fatal("different project reused project identity")
	}
}
