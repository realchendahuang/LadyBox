package env

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestInspectVMLayoutSupportsVirtioFSAndReverseSSHFS(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	profile := filepath.Join(base, "profile")
	if err := os.MkdirAll(profile, 0700); err != nil {
		t.Fatal(err)
	}
	svc := New(Deps{
		Profile:    profile,
		ConfigPath: filepath.Join(profile, "config.json"),
	})
	workspace := svc.EnvironmentDir()
	if err := os.MkdirAll(workspace, 0700); err != nil {
		t.Fatal(err)
	}
	projectDir := filepath.Join(base, "project-alpha")
	if err := os.MkdirAll(projectDir, 0700); err != nil {
		t.Fatal(err)
	}
	projectsJSON := fmt.Sprintf(`{"paths":[%q]}`, projectDir)
	if err := os.WriteFile(filepath.Join(profile, "projects.json"), []byte(projectsJSON), 0600); err != nil {
		t.Fatal(err)
	}

	instanceDir := svc.InstanceDir()
	if err := os.MkdirAll(instanceDir, 0700); err != nil {
		t.Fatal(err)
	}
	yamlPath := filepath.Join(instanceDir, "lima.yaml")
	guestProjectMP := guestprofile.LinuxProjectPath("/home/devuser", paths.Host(projectDir))

	// 1. Valid virtiofs layout with transfer workspace + authorized project.
	virtioYAML := fmt.Sprintf(`mountType: virtiofs
mounts:
  - location: %s
    mountPoint: %s
    writable: true
  - location: %s
    mountPoint: %s
    writable: true
networks: []
`, workspace, core.GuestPath(workspace), projectDir, guestProjectMP)
	if err := os.WriteFile(yamlPath, []byte(virtioYAML), 0600); err != nil {
		t.Fatal(err)
	}
	if shares, netOK := svc.InspectVMLayout(); !shares || !netOK {
		t.Fatalf("valid virtiofs layout failed: shares=%t netOK=%t", shares, netOK)
	}

	// 2. Unauthorized extra mount must be rejected.
	unauthorizedDir := filepath.Join(base, "unauthorized")
	if err := os.MkdirAll(unauthorizedDir, 0700); err != nil {
		t.Fatal(err)
	}
	unauthYAML := fmt.Sprintf(`mountType: virtiofs
mounts:
  - location: %s
    mountPoint: %s
    writable: true
  - location: %s
    mountPoint: %s
    writable: true
  - location: %s
    mountPoint: %s
    writable: true
networks: []
`, workspace, core.GuestPath(workspace), projectDir, guestProjectMP, unauthorizedDir, guestprofile.LinuxProjectPath("/home/devuser", paths.Host(unauthorizedDir)))
	if err := os.WriteFile(yamlPath, []byte(unauthYAML), 0600); err != nil {
		t.Fatal(err)
	}
	if shares, netOK := svc.InspectVMLayout(); shares || !netOK {
		t.Fatalf("unauthorized mount unexpectedly accepted: shares=%t netOK=%t", shares, netOK)
	}

	// 3. Forged mountPoint outside redacted guest path must be rejected.
	forgedYAML := fmt.Sprintf(`mountType: virtiofs
mounts:
  - location: %s
    mountPoint: %s
    writable: true
  - location: %s
    mountPoint: /home/devuser/.ssh
    writable: true
networks: []
`, workspace, core.GuestPath(workspace), projectDir)
	if err := os.WriteFile(yamlPath, []byte(forgedYAML), 0600); err != nil {
		t.Fatal(err)
	}
	if shares, _ := svc.InspectVMLayout(); shares {
		t.Fatal("forged mountPoint unexpectedly accepted")
	}

	// 4. Non-empty networks must report netOK=false.
	netYAML := fmt.Sprintf(`mountType: virtiofs
mounts:
  - location: %s
    mountPoint: %s
    writable: true
networks:
  - vzNAT: true
`, workspace, core.GuestPath(workspace))
	if err := os.WriteFile(yamlPath, []byte(netYAML), 0600); err != nil {
		t.Fatal(err)
	}
	if shares, netOK := svc.InspectVMLayout(); !shares || netOK {
		t.Fatalf("non-empty networks not flagged: shares=%t netOK=%t", shares, netOK)
	}

	// 5. Legacy single builtin reverse-sshfs layout remains accepted.
	revYAML := fmt.Sprintf(`mountType: reverse-sshfs
mounts:
  - location: %s
    mountPoint: %s
    writable: true
    sshfs:
      sftpDriver: builtin
networks: []
`, workspace, core.GuestPath(workspace))
	if err := os.WriteFile(yamlPath, []byte(revYAML), 0600); err != nil {
		t.Fatal(err)
	}
	if shares, netOK := svc.InspectVMLayout(); !shares || !netOK {
		t.Fatalf("legacy reverse-sshfs failed: shares=%t netOK=%t", shares, netOK)
	}

	// 6. Unsupported 9p mountType must be rejected.
	ninePYAML := fmt.Sprintf(`mountType: 9p
mounts:
  - location: %s
    mountPoint: %s
    writable: true
networks: []
`, workspace, core.GuestPath(workspace))
	if err := os.WriteFile(yamlPath, []byte(ninePYAML), 0600); err != nil {
		t.Fatal(err)
	}
	if shares, _ := svc.InspectVMLayout(); shares {
		t.Fatal("unsupported 9p mountType unexpectedly accepted")
	}

	// 7. Redacted primary mountPoint (/home/devuser/Workspace) and pending_revoke virtiofs mounts remain accepted without cutting network.
	revokedDir := filepath.Join(base, "project-removed")
	if err := os.MkdirAll(revokedDir, 0700); err != nil {
		t.Fatal(err)
	}
	projectsWithPending := fmt.Sprintf(`{"paths":[%q],"pending_revoke":[%q]}`, projectDir, revokedDir)
	if err := os.WriteFile(filepath.Join(profile, "projects.json"), []byte(projectsWithPending), 0600); err != nil {
		t.Fatal(err)
	}
	redactedYAML := fmt.Sprintf(`mountType: virtiofs
mounts:
  - location: %s
    mountPoint: /home/devuser/Workspace
    writable: true
  - location: %s
    mountPoint: %s
    writable: true
  - location: %s
    mountPoint: %s
    writable: true
networks: []
`, workspace, projectDir, guestProjectMP, revokedDir, guestprofile.LinuxProjectPath("/home/devuser", paths.Host(revokedDir)))
	if err := os.WriteFile(yamlPath, []byte(redactedYAML), 0600); err != nil {
		t.Fatal(err)
	}
	if shares, netOK := svc.InspectVMLayout(); !shares || !netOK {
		t.Fatalf("redacted primary mount + pending_revoke failed: shares=%t netOK=%t", shares, netOK)
	}

	// 8. Native vz.json layout (camelCase mountPoint from spec.Mount) must pass InspectVMLayout and GuestWorkspaceDir.
	_ = os.Remove(yamlPath)
	vzJSON := fmt.Sprintf(`{
  "schema_version": 1,
  "mount_type": "virtiofs",
  "mounts": [
    {"location": %q, "mountPoint": "/home/devuser/Workspace", "writable": true},
    {"location": %q, "mountPoint": %q, "writable": true}
  ]
}`, workspace, projectDir, guestProjectMP)
	if err := os.WriteFile(filepath.Join(instanceDir, "vz.json"), []byte(vzJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if shares, netOK := svc.InspectVMLayout(); !shares || !netOK {
		t.Fatalf("native vz.json layout failed: shares=%t netOK=%t", shares, netOK)
	}
	if got := svc.GuestWorkspaceDir(); got != "/home/devuser/Workspace" {
		t.Fatalf("GuestWorkspaceDir from vz.json = %q, want /home/devuser/Workspace", got)
	}
}
