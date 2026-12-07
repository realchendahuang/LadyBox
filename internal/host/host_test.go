package host

import (
	"bytes"
	"strings"
	"testing"
)

// The same values and notices as _agent_vm_cap_resource, on a host of 8
// CPUs and 16 GiB.
// setHost is a host of cpus CPUs and mem GiB, until the test ends.
func setHost(t *testing.T, cpus, mem int) {
	t.Helper()
	oc, om := CPUs, MemGiB
	t.Cleanup(func() { CPUs, MemGiB = oc, om })
	CPUs = func() int { return cpus }
	MemGiB = func() int { return mem }
}

func TestCap(t *testing.T) {
	setHost(t, 8, 16)
	for _, c := range []struct {
		share, kind string
		ask, want   int
		note        string
	}{
		{"", "cpus", 4, 4, ""},
		{"", "cpus", 5, 4, "using 4."},
		{"", "memory", 8, 8, ""},
		{"", "memory", 9, 8, "using 8."},
		{"1", "cpus", 8, 8, ""},
		{"1", "cpus", 9, 8, "using 8."},
		{"4", "cpus", 3, 2, "using 2."},
		{"4", "memory", 5, 4, "using 4."},
		{"0", "cpus", 5, 4, "Warning:"},
		{"x", "cpus", 5, 4, "Warning:"},
		{"08", "cpus", 4, 4, ""},
	} {
		t.Setenv("AGENT_VM_HOST_SHARE", c.share)
		if c.share == "" {
			t.Setenv("AGENT_VM_HOST_SHARE", "")
		}
		var warn bytes.Buffer
		got := Cap(c.kind, c.ask, &warn)
		if got != c.want || (c.note != "" && !strings.Contains(warn.String(), c.note)) {
			t.Errorf("share %q, %s %d: got %d (%q), want %d (%q)", c.share, c.kind, c.ask, got, warn.String(), c.want, c.note)
		}
	}
	if Cap("cpus", 0, nil) != 0 {
		t.Error("nothing asked")
	}
	setHost(t, 0, 16)
	if Cap("cpus", 64, nil) != 64 {
		t.Error("an unknown host clamped")
	}
}
