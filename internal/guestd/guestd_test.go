package guestd

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestGuestDRPCConcurrentCallsAndHandlers(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	clientConn, serverConn := net.Pipe()
	defer clientConn.Close()
	defer serverConn.Close()

	go func() {
		_ = ServeStream(ctx, serverConn, serverConn)
	}()

	client := NewClient(clientConn, clientConn, clientConn)
	defer client.Close()

	// 1. Ping
	var ping PingResult
	if err := client.Call(ctx, "ping", nil, &ping); err != nil {
		t.Fatalf("ping failed: %v", err)
	}
	if ping.Protocol != ProtocolVersion || ping.PID <= 0 {
		t.Fatalf("unexpected ping reply: %+v", ping)
	}

	// 2. Exec
	var execRes ExecResult
	if err := client.Call(ctx, "exec", ExecRequest{Script: "printf 'hello-guestd'"}, &execRes); err != nil {
		t.Fatalf("exec failed: %v", err)
	}
	if execRes.Code != 0 || string(execRes.Stdout) != "hello-guestd" {
		t.Fatalf("unexpected exec result: code=%d stdout=%q", execRes.Code, string(execRes.Stdout))
	}

	// 3. Device system observation
	var sysRes DeviceSystemResult
	if err := client.Call(ctx, "device.system", nil, &sysRes); err != nil {
		t.Fatalf("device.system failed: %v", err)
	}
	if sysRes.Hostname == "" || sysRes.Username == "" {
		t.Fatalf("incomplete device.system: %+v", sysRes)
	}

	// 4. Clock check
	var clockRes ClockCheckResult
	if err := client.Call(ctx, "clock.check", nil, &clockRes); err != nil {
		t.Fatalf("clock.check failed: %v", err)
	}
	if diff := time.Now().UnixMilli() - clockRes.UnixTimeMs; diff < -5000 || diff > 5000 {
		t.Fatalf("unexpected clock drift: %dms", diff)
	}

	// 5. IDE sessions indexing
	cfgDir := t.TempDir()
	projDir := filepath.Join(t.TempDir(), "my-app")
	_ = os.MkdirAll(projDir, 0o755)
	sessDir := filepath.Join(cfgDir, "projects", "encoded-proj")
	_ = os.MkdirAll(sessDir, 0o755)
	row1, _ := json.Marshal(map[string]any{
		"type": "user",
		"cwd":  projDir,
		"message": map[string]any{
			"content": "<system-reminder>ignore</system-reminder>Build the architecture upgrade",
		},
	})
	_ = os.WriteFile(filepath.Join(sessDir, "sess-abc.jsonl"), append(row1, '\n'), 0o600)

	var sessRes IDESessionsResult
	if err := client.Call(ctx, "ide.sessions", IDESessionsRequest{
		ConfigDir:  cfgDir,
		Workspaces: []string{projDir},
	}, &sessRes); err != nil {
		t.Fatalf("ide.sessions failed: %v", err)
	}
	if len(sessRes.Sessions) != 1 || sessRes.Sessions[0].ID != "sess-abc" || sessRes.Sessions[0].Title != "Build the architecture upgrade" {
		t.Fatalf("unexpected ide.sessions result: %+v", sessRes)
	}

	// 6. IDE Unix socket RPC (keep path short for macOS UNIX_PATH_MAX=104).
	runtimeDir, err := os.MkdirTemp("/tmp", "gd-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(runtimeDir) })
	sockPath := filepath.Join(runtimeDir, "default.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		buf := make([]byte, 4096)
		_, _ = conn.Read(buf)
		_, _ = conn.Write([]byte(`{"ok":true,"result":{"pong":true}}` + "\n"))
	}()

	var rpcReply json.RawMessage
	if err := client.Call(ctx, "ide.rpc", IDERPCRequest{
		RuntimeDir: runtimeDir,
		Method:     "ping",
	}, &rpcReply); err != nil {
		t.Fatalf("ide.rpc failed: %v", err)
	}
	if string(rpcReply) != `{"ok":true,"result":{"pong":true}}` {
		t.Fatalf("unexpected ide.rpc reply: %s", string(rpcReply))
	}
}
