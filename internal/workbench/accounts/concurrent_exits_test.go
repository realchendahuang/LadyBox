package accounts

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type mockConcurrentGuest struct {
	instDir string
	guestFn func(context.Context, string) ([]byte, error)
}

func (m *mockConcurrentGuest) Guest(ctx context.Context, cmd string) ([]byte, error) {
	if m.guestFn != nil {
		return m.guestFn(ctx, cmd)
	}
	return nil, nil
}
func (m *mockConcurrentGuest) GuestQuick(ctx context.Context, cmd string) ([]byte, error) {
	return m.Guest(ctx, cmd)
}
func (m *mockConcurrentGuest) GuestControl(ctx context.Context, script, _ string) ([]byte, error) {
	return m.Guest(ctx, script)
}
func (m *mockConcurrentGuest) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (m *mockConcurrentGuest) SSHCommand(context.Context, ...string) *exec.Cmd               { return nil }
func (m *mockConcurrentGuest) SSHCommandWithForwarding(context.Context, ...string) *exec.Cmd { return nil }
func (m *mockConcurrentGuest) SSHTarget() string                                             { return "" }
func (m *mockConcurrentGuest) LinuxTemplate(string) (string, error)                          { return "", nil }
func (m *mockConcurrentGuest) LinuxPathHasPrefix(string, string) bool                        { return false }
func (m *mockConcurrentGuest) RunMaintenanceScript(context.Context, string, io.Writer, io.Writer) error {
	return nil
}
func (m *mockConcurrentGuest) InspectVMLayout() (bool, bool)        { return true, true }
func (m *mockConcurrentGuest) Credentials() core.GuestCredentials   { return core.GuestCredentials{} }
func (m *mockConcurrentGuest) EnvironmentDir() string               { return "" }
func (m *mockConcurrentGuest) InstanceDir() string                  { return m.instDir }
func (m *mockConcurrentGuest) Workspace() string                    { return "" }

func TestSyncConcurrentAccountExitsAllowsMultiAccountParallelExits(t *testing.T) {
	h := newTestHarness(t)
	profile := h.runtime.Profile()

	store := managedproxy.Store{
		Version:  1,
		Selected: "node-us",
		Port:     17890,
		Auth:     managedproxy.Token(),
		Sources: []managedproxy.Source{{
			ID:   "src-1",
			Name: "test-sub",
			Nodes: []managedproxy.Node{
				{ID: "node-us", Name: "US-Res", Type: "socks5", Config: map[string]any{"name": "US-Res", "type": "socks5", "server": "1.1.1.1", "port": 1080}},
				{ID: "node-jp", Name: "JP-Res", Type: "socks5", Config: map[string]any{"name": "JP-Res", "type": "socks5", "server": "2.2.2.2", "port": 1080}},
			},
		}},
	}
	if err := store.Save(profile); err != nil {
		t.Fatalf("save managedproxy store: %v", err)
	}

	instDir, err := os.MkdirTemp("/tmp", "lb-ce-*")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(instDir) })
	haSock := filepath.Join(instDir, vzengine.HostAgentSock)
	ln, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatalf("listen mock ha.sock: %v", err)
	}
	defer ln.Close()
	var received []cage.AccountRouteSpec
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/egress/routes", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Routes []cage.AccountRouteSpec `json:"routes"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		received = body.Routes
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"routes":[]}`))
	})
	srv := &http.Server{Handler: mux}
	go srv.Serve(ln)
	defer srv.Close()

	var guestNetnsScript string
	h.svc.deps.Guest = &mockConcurrentGuest{
		instDir: instDir,
		guestFn: func(_ context.Context, cmd string) ([]byte, error) {
			if strings.Contains(cmd, "account-netns.json") {
				guestNetnsScript = cmd
			}
			return nil, nil
		},
	}

	acctUS := ClaudeAccount{
		ID:            "aaaaaaaaaaaaaaaaaaaaaaaa",
		Source:        "managed",
		ProfileID:     "aaaaaaaaaaaaaaaaaaaaaaaa",
		Email:         "us@example.com",
		Label:         "US Account",
		Enabled:       true,
		BoundExitNode: "node-us",
	}
	acctJP := ClaudeAccount{
		ID:            "bbbbbbbbbbbbbbbbbbbbbbbb",
		Source:        "managed",
		ProfileID:     "bbbbbbbbbbbbbbbbbbbbbbbb",
		Email:         "jp@example.com",
		Label:         "JP Account",
		Enabled:       true,
		BoundExitNode: "node-jp",
	}
	if err := h.svc.saveClaudeAccounts(claudeAccountList{
		Accounts: []ClaudeAccount{acctUS, acctJP},
	}); err != nil {
		t.Fatalf("save accounts: %v", err)
	}

	// Before concurrent exit sync, acctJP (bound to non-selected node-jp) must fail closed.
	if err := h.svc.claudeExitBindingError(&acctJP); err == nil {
		t.Fatalf("expected fail-closed error for acctJP before concurrent exit sync")
	}

	routes, err := h.svc.SyncConcurrentAccountExits(context.Background())
	if err != nil {
		t.Fatalf("SyncConcurrentAccountExits: %v", err)
	}
	if len(routes) != 2 || len(received) != 2 {
		t.Fatalf("expected 2 concurrent routes pushed to ha.sock, got routes=%d received=%d", len(routes), len(received))
	}
	if routes[0].GuestIP == routes[1].GuestIP {
		t.Fatalf("concurrent accounts must receive distinct guest netns IPs: %+v", routes)
	}
	if !strings.Contains(guestNetnsScript, "192.168.105.100") || !strings.Contains(guestNetnsScript, "192.168.105.101") {
		t.Fatalf("expected guest account-netns.json sync with distinct IPs, got: %s", guestNetnsScript)
	}

	if err := h.svc.claudeExitBindingError(&acctUS); err != nil {
		t.Fatalf("acctUS failed binding check after sync: %v", err)
	}
	if err := h.svc.claudeExitBindingError(&acctJP); err != nil {
		t.Fatalf("acctJP should be allowed concurrently after sync, got: %v", err)
	}
	_ = os.Remove(haSock)
}
