package limaembed

import (
	"bytes"
	"os"
	"strings"
	"testing"
)

// Events pass through as written; a forwarded port, or one refused because
// the host uses it, is told, once each.
func TestEventWatch(t *testing.T) {
	var out bytes.Buffer
	var told []string
	e := newEventWatch(&out, "proj-1a2b3c4d")
	e.notify = func(title, msg string) { told = append(told, title+": "+msg) }
	in := `{"status":{"running":true}}
{"status":{"portForward":{"type":"forwarding","protocol":"tcp","guestAddr":"127.0.0.1:5173","hostAddr":"127.0.0.1:5173"}}}
{"status":{"portForward":{"type":"failed","protocol":"tcp","guestAddr":"127.0.0.1:5432","hostAddr":"127.0.0.1:5432","error":"in use"}}}
{"status":{"portForward":{"type":"forwarding","hostAddr":"not an address"}}}
`
	// Split across writes, as a pipe may.
	e.Write([]byte(in[:40]))
	e.Write([]byte(in[40:]))
	if out.String() != in {
		t.Errorf("events changed: %q", out.String())
	}
	want := "agent-vm: proj-1a2b3c4d: The VM now serves 127.0.0.1:5173 on this machine.\n" +
		"agent-vm: proj-1a2b3c4d: Not forwarded: 127.0.0.1:5432 is in use on this machine."
	if strings.Join(told, "\n") != want {
		t.Errorf("told:\n%s", strings.Join(told, "\n"))
	}
}

func TestNotificationsDisabledInManagedModeByDefault(t *testing.T) {
	t.Setenv("LADYBOX_CONFIG", "/tmp/ladybox/config.json")
	t.Setenv("AGENT_VM_NOTIFY", "placeholder")
	if err := os.Unsetenv("AGENT_VM_NOTIFY"); err != nil {
		t.Fatal(err)
	}
	if !notificationsDisabled() {
		t.Fatal("managed mode should silence notifications by default when AGENT_VM_NOTIFY is unset")
	}
	t.Setenv("AGENT_VM_NOTIFY", "0")
	if !notificationsDisabled() {
		t.Fatal("explicit AGENT_VM_NOTIFY=0 must disable notifications")
	}
	t.Setenv("AGENT_VM_NOTIFY", "1")
	if notificationsDisabled() {
		t.Fatal("explicit AGENT_VM_NOTIFY=1 must keep notifications enabled")
	}
}

func TestEventWatchUsesLadyBoxTitleWhenConfigured(t *testing.T) {
	t.Setenv("LADYBOX_CONFIG", "/tmp/ladybox/config.json")
	t.Setenv("AGENT_VM_NOTIFY", "1")
	var out bytes.Buffer
	var told []string
	e := newEventWatch(&out, "workspace")
	e.notify = func(title, msg string) { told = append(told, title+": "+msg) }
	_, _ = e.Write([]byte(`{"status":{"portForward":{"type":"forwarding","protocol":"tcp","guestAddr":"127.0.0.1:5173","hostAddr":"127.0.0.1:5173"}}}` + "\n"))
	if len(told) != 1 || !strings.HasPrefix(told[0], "LadyBox: workspace:") {
		t.Fatalf("unexpected notification: %v", told)
	}
}
