package cli

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/state"
)

func TestEnv(t *testing.T) {
	proj, _ := filepath.EvalSymlinks(t.TempDir())
	st, _ := filepath.EvalSymlinks(t.TempDir())
	t.Chdir(proj)
	t.Setenv("PWD", proj)
	runCmd := func(stdin string, args ...string) (int, string, string) {
		te := newTestEnv(t, nil)
		te.state = state.Dir(st)
		te.io.Stdin = strings.NewReader(stdin)
		code := te.main(context.Background(), args)
		return code, te.stdout.String(), te.stderr.String()
	}
	if code, out, _ := runCmd("piped\n", "env", "set", "A"); code != 0 || out != "" {
		t.Fatalf("env set A: %d %q", code, out)
	}
	if code, out, _ := runCmd("multi\nline\n", "env", "set", "B"); code != 0 || out != "" {
		t.Fatalf("env set B: %d %q", code, out)
	}
	if code, out, _ := runCmd("", "env", "get", "B"); code != 0 || out != "multi\nline\n" {
		t.Fatalf("env get B: %d %q", code, out)
	}
	if code, _, _ := runCmd("", "env", "has", "A"); code != 0 {
		t.Fatalf("env has A: %d", code)
	}
	if code, out, _ := runCmd("", "env", "list"); code != 0 || out != "A\nB\n" {
		t.Fatalf("env list: %d %q", code, out)
	}
	if code, _, _ := runCmd("", "env", "unset", "A"); code != 0 {
		t.Fatalf("env unset A: %d", code)
	}
	if code, out, _ := runCmd("", "env", "list"); code != 0 || out != "B\n" {
		t.Fatalf("env list after unset: %d %q", code, out)
	}
	for _, bad := range [][]string{{"env", "set"}, {"env", "set", "1A", "x"}, {"env", "set", "A", "b", "c"}, {"env", "frob"}, {"env", "get", "A", "B"}, {"env", "list", "x"}} {
		if code, _, _ := runCmd("", bad...); code == 0 {
			t.Errorf("invalid args %q succeeded", bad)
		}
	}
	if code, _, _ := runCmd("", "project-env", "set", "K", "v"); code != 0 {
		t.Fatalf("project-env set: %d", code)
	}
	if code, out, _ := runCmd("", "project-env", "get", "K"); code != 0 || out != "v\n" {
		t.Fatalf("project-env get: %d %q", code, out)
	}
	for _, f := range []string{filepath.Join(st, "env"), filepath.Join(proj, ".agent-vm.env")} {
		fi, err := os.Stat(f)
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("%s: err=%v mode=%v", f, err, fi)
		}
	}
}

func TestProjectEnvGit(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	for _, tracked := range []bool{false, true} {
		gproj, _ := filepath.EvalSymlinks(t.TempDir())
		sub := filepath.Join(gproj, "sub")
		os.MkdirAll(sub, 0o755)
		exec.Command("git", "-C", gproj, "init", "-q").Run()
		if tracked {
			os.WriteFile(filepath.Join(sub, ".agent-vm.env"), []byte("X=1\n"), 0o600)
			exec.Command("git", "-C", gproj, "add", "sub/.agent-vm.env").Run()
		}
		te := newTestEnv(t, nil)
		t.Chdir(sub)
		t.Setenv("PWD", sub)
		code := te.main(context.Background(), []string{"project-env", "set", "K", "v"})
		if code != 0 || te.stderr.String() == "" {
			t.Errorf("tracked %v: code=%d stderr=%q", tracked, code, te.stderr.String())
		}
	}
}

// A repository the VM planted in the project (a bare one made a work tree,
// its config naming a command): the warning after a set runs nothing of it,
// whatever the user's safe.bareRepository.
func TestProjectEnvPlantedRepo(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	proj, marker := t.TempDir(), filepath.Join(t.TempDir(), "ran")
	cmd := filepath.Join(t.TempDir(), "fsm.sh")
	os.WriteFile(cmd, []byte("#!/bin/sh\necho ran >> "+marker+"\n"), 0o755)
	exec.Command("git", "init", "-q", "--bare", proj).Run()
	for _, kv := range [][2]string{{"core.bare", "false"}, {"core.worktree", proj}, {"core.fsmonitor", cmd}, {"core.pager", cmd}} {
		exec.Command("git", "-C", proj, "config", kv[0], kv[1]).Run()
	}
	te := newTestEnv(t, nil)
	t.Chdir(proj)
	t.Setenv("PWD", proj)
	if code := te.main(context.Background(), []string{"project-env", "set", "K", "v"}); code != 0 {
		t.Fatalf("set: %d %s", code, te.out())
	}
	if _, err := os.Stat(marker); err == nil {
		t.Error("ran the planted repository's command")
	}
}

// A project env file that is a symlink is never followed.
func TestProjectEnvSymlink(t *testing.T) {
	proj := t.TempDir()
	secret := filepath.Join(t.TempDir(), "secret")
	os.WriteFile(secret, []byte("TOPSECRET=1\n"), 0o600)
	os.Symlink(secret, filepath.Join(proj, ".agent-vm.env"))
	t.Chdir(proj)
	t.Setenv("PWD", proj)
	for _, args := range [][]string{{"project-env", "get", "TOPSECRET"}, {"project-env", "list"}, {"project-env", "set", "K", "v"}, {"project-env", "unset", "TOPSECRET"}} {
		te := newTestEnv(t, nil)
		if code := te.main(context.Background(), args); code != 2 || !strings.Contains(te.stderr.String(), "is a symlink") || strings.Contains(te.stdout.String(), "TOPSECRET") {
			t.Errorf("%q: %d %s %s", args, code, te.stdout.String(), te.stderr.String())
		}
	}
	if b, _ := os.ReadFile(secret); string(b) != "TOPSECRET=1\n" {
		t.Error("the target changed")
	}
}
