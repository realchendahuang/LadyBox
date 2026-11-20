//go:build !windows

package workbench

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func transferMountServer(t *testing.T, stale bool, mode string) *Server {
	t.Helper()
	s := testServer(t)
	workspace := s.envSvc.EnvironmentDir()
	instanceDir := s.envSvc.InstanceDir()
	if err := os.MkdirAll(instanceDir, 0700); err != nil {
		t.Fatal(err)
	}
	if mode == "current" {
		_ = core.WritePrivate(filepath.Join(s.profile, "state", ".agent-vm-base-version"), "test")
	}
	_ = os.WriteFile(filepath.Join(instanceDir, "lima.yaml"), []byte(fmt.Sprintf("mountType: reverse-sshfs\nmounts:\n  - location: %s\n    mountPoint: %s\n    writable: true\n    sshfs:\n      sftpDriver: builtin\nnetworks: []\n", workspace, core.GuestPath(workspace))), 0600)
	_ = core.WritePrivate(filepath.Join(instanceDir, "cage-running.json"), map[string]any{"pid": os.Getpid()})
	_ = stale
	return s
}

func TestInternalEnvironmentStopKeepsProxy(t *testing.T) {
	s := transferMountServer(t, false, "current")
	bin := t.TempDir()
	args := filepath.Join(bin, "stop-args")
	t.Setenv("CAGE_TEST_STOP_ARGS", args)
	exe := filepath.Join(bin, "cage")
	s.setProfilePaths(s.profile, s.configPath, exe)
	if err := os.WriteFile(exe, []byte("#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$CAGE_TEST_STOP_ARGS\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.envSvc.StopEnvironment(); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(args)
	if err != nil || string(got) != "stop\n--keep-proxy\n" {
		t.Fatalf("internal environment stop must preserve the active proxy: %q, %v", got, err)
	}
}
