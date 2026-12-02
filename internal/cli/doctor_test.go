package cli

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/state"
	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/vmname"
)

func TestDoctor(t *testing.T) {
	se := newStartEnv(t)
	if code := se.run("doctor"); code != 1 || !strings.Contains(se.stdout.String(), "  FAIL  no base template yet") || !strings.HasSuffix(se.stdout.String(), "warning(s).\n") {
		t.Errorf("no base:\n%s", se.out())
	}
	if se.run("doctor", "x") != 2 || !strings.Contains(se.out(), "Usage: agent-vm doctor") {
		t.Errorf("an argument: %s", se.out())
	}

	se.base()
	exec.Command("git", "-C", se.proj, "init", "-q").Run()
	exec.Command("git", "-C", se.proj, "config", "core.hooksPath", ".husky/_").Run()
	se.run("run", "true")
	out := func() string { se.run("doctor"); return se.stdout.String() }
	o := out()
	for _, want := range []string{
		"  ok    base is ready, built ",
		"  ok    " + vmname.Name(se.proj) + " exists",
		"  ok    running; the project share is enforced on the host (--readonly works)",
		"  warn  git runs hooks from .husky/_ (core.hooksPath), which the VM can write",
		"1 running, ",
		" warning(s).\n",
	} {
		if !strings.Contains(o, want) {
			t.Errorf("missing %q in:\n%s", want, o)
		}
	}
	v := se.fake.VMs[vmname.Name(se.proj)]
	// An env others can read; a leftover scratch VM; a config risk.
	os.WriteFile(se.state.Path("env"), []byte("A=1\nB=2\nA=3\n"), 0o644)
	os.Chmod(se.state.Path("env"), 0o644)
	os.WriteFile(se.state.Marker(state.ScratchOf, "x-scratch-0000aaaa"), []byte("999999999\n"), 0o644)
	exec.Command("git", "-C", se.proj, "config", "core.fsmonitor", "./mon.sh").Run()
	o = out()
	for _, want := range []string{
		"  warn  env is readable by other users on this machine (mode 644)",
		"  warn  scratch VM x-scratch-0000aaaa was left by a run that did not finish",
		"        core.fsmonitor = ./mon.sh",
	} {
		if !strings.Contains(o, want) {
			t.Errorf("missing %q in:\n%s", want, o)
		}
	}
	os.Chmod(se.state.Path("env"), 0o600)
	if o = out(); !strings.Contains(o, "  ok    env: 2 key(s), private to you (mode 600)") {
		t.Errorf("env:\n%s", o)
	}
	// A mount type the host does not enforce; doctor changes nothing.
	v.MountType = "9p"
	se.fake.Calls = nil
	if o = out(); !strings.Contains(o, "  warn  running with a share the host does not confine: ") || !strings.Contains(o, `the mount type is "9p"`) {
		t.Errorf("9p:\n%s", o)
	}
	// Broken, orphaned or not: never "stopped".
	v.Status = vm.Broken
	if o = out(); !strings.Contains(o, "  warn  Broken: cannot say whether it runs") {
		t.Errorf("Broken:\n%s", o)
	}
	v.Orphaned = true
	if o = out(); !strings.Contains(o, "  warn  running without its host agent, cut off") {
		t.Errorf("orphaned:\n%s", o)
	}
	v.Status, v.Orphaned = vm.Running, false
	if strings.Contains(se.fake.CallLog(), "edit") || strings.Contains(se.fake.CallLog(), "start") || strings.Contains(se.fake.CallLog(), "stop") {
		t.Errorf("doctor changed the VM:\n%s", se.fake.CallLog())
	}
	v.ConfigErr = errors.New("invalid vz config")
	o = out()
	for _, want := range []string{
		"  FAIL  cannot read the config of " + vmname.Name(se.proj),
		"        invalid vz config",
	} {
		if !strings.Contains(o, want) {
			t.Errorf("missing %q in:\n%s", want, o)
		}
	}
	v.ConfigErr = nil
	se.fake.Err = errors.New("broken")
	if o = out(); !strings.Contains(o, "  warn  could not query VM backend") {
		t.Errorf("broken backend:\n%s", o)
	}
}

func TestDoctorLadyBoxModeHidesUnsupportedHints(t *testing.T) {
	se := newStartEnv(t)
	cfgPath := filepath.Join(t.TempDir(), "config.json")
	t.Setenv("LADYBOX_CONFIG", cfgPath)
	se.base()
	os.Remove(se.state.Path(state.BaseBuiltBy))
	se.run("run", "true")
	name := vmname.Name(se.proj)
	v := se.fake.VMs[name]
	if err := se.state.Write(state.VersionOf+name, []byte("0\n")); err != nil {
		t.Fatal(err)
	}
	savedFree := doctorFreeGiB
	doctorFreeGiB = func(string) (int, bool) { return 12, true }
	t.Cleanup(func() { doctorFreeGiB = savedFree })
	os.WriteFile(se.state.Marker(state.ScratchOf, "x-scratch-0000bbbb"), []byte("999999999\n"), 0o644)
	se.run("doctor")
	o := se.stdout.String()
	for _, want := range []string{
		"  -     env: none\n",
		"  ok    running; the project share is enforced on the host\n",
		"A default VM disk is 24 GiB (sparse).",
		"the base template is missing its build version metadata",
	} {
		if !strings.Contains(o, want) {
			t.Errorf("missing %q in:\n%s", want, o)
		}
	}
	for _, forbidden := range []string{"env set", "--readonly", "--reset", "agent-vm 0.1.0", "agent-vm 0.2", "10 GiB", " rm ", "--scratch"} {
		if strings.Contains(o, forbidden) {
			t.Errorf("LadyBox doctor output must not suggest %q:\n%s", forbidden, o)
		}
	}
	v.ConfigErr = errors.New("invalid lima config")
	se.run("doctor")
	o = se.stdout.String()
	if strings.Contains(o, "--reset") {
		t.Errorf("LadyBox doctor config error must not suggest --reset:\n%s", o)
	}
}
