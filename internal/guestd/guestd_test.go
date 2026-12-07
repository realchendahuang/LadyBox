package guestd

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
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

func TestGuestDIDERPCStrictFolderSocketAndIDESessionsLiveness(t *testing.T) {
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

	// 1. Explicit non-empty folder must NEVER fall back to latest.sock or default.sock.
	runtimeDir, err := os.MkdirTemp("/tmp", "gd-strict-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(runtimeDir) })

	projA := "/home/dev/Projects/alpha"
	projB := "/home/dev/Projects/beta"
	sumA := sha256.Sum256([]byte(projA))
	sockA := filepath.Join(runtimeDir, "folder-"+hex.EncodeToString(sumA[:8])+".sock")
	lnA, err := net.Listen("unix", sockA)
	if err != nil {
		t.Fatal(err)
	}
	defer lnA.Close()
	if err := os.Symlink(filepath.Base(sockA), filepath.Join(runtimeDir, "latest.sock")); err != nil {
		t.Fatal(err)
	}

	var missingReply json.RawMessage
	if err := client.Call(ctx, "ide.rpc", IDERPCRequest{
		RuntimeDir: runtimeDir,
		Folder:     projB,
		Method:     "newSession",
	}, &missingReply); err != nil {
		t.Fatalf("ide.rpc for missing folder should return business JSON, got transport err: %v", err)
	}
	if !strings.Contains(string(missingReply), `"folder_socket_not_ready"`) {
		t.Fatalf("expected folder_socket_not_ready without falling back to latest.sock, got %s", string(missingReply))
	}

	// 2. Dead socket file returns business JSON ide_socket_error (rpcErr == nil so host skips SSH fallback).
	sumB := sha256.Sum256([]byte(projB))
	deadSockB := filepath.Join(runtimeDir, "folder-"+hex.EncodeToString(sumB[:8])+".sock")
	if err := os.WriteFile(deadSockB, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	var deadReply json.RawMessage
	if err := client.Call(ctx, "ide.rpc", IDERPCRequest{
		RuntimeDir: runtimeDir,
		Folder:     projB,
		Method:     "ping",
	}, &deadReply); err != nil {
		t.Fatalf("ide.rpc dead socket must return business JSON, got RPC error: %v", err)
	}
	if !strings.Contains(string(deadReply), `"ide_socket_error:`) {
		t.Fatalf("expected ide_socket_error JSON reply, got %s", string(deadReply))
	}

	// 3. ide.sessions computes Running/Active and matches spaces/dots via [^a-zA-Z0-9] -> "-".
	cfgDir := t.TempDir()
	spacedProj := filepath.Join(t.TempDir(), "my.app v2")
	_ = os.MkdirAll(spacedProj, 0o755)
	encodedKey := projectKeyNonAlnumRe.ReplaceAllString(filepath.Clean(spacedProj), "-")
	sessDir := filepath.Join(cfgDir, "projects", encodedKey)
	_ = os.MkdirAll(sessDir, 0o755)

	// Row without cwd forces fallback matching through encode_project_key.
	freshPath := filepath.Join(sessDir, "sess-fresh.jsonl")
	oldPath := filepath.Join(sessDir, "sess-old.jsonl")
	rowFresh, _ := json.Marshal(map[string]any{"type": "user", "content": "Fresh live session"})
	rowOld, _ := json.Marshal(map[string]any{"type": "user", "content": "Old idle session"})
	_ = os.WriteFile(freshPath, append(rowFresh, '\n'), 0o600)
	_ = os.WriteFile(oldPath, append(rowOld, '\n'), 0o600)
	oldTime := time.Now().Add(-2 * time.Minute)
	_ = os.Chtimes(oldPath, oldTime, oldTime)

	var sessRes IDESessionsResult
	if err := client.Call(ctx, "ide.sessions", IDESessionsRequest{
		ConfigDir:  cfgDir,
		Workspaces: []string{spacedProj},
	}, &sessRes); err != nil {
		t.Fatalf("ide.sessions failed: %v", err)
	}
	if len(sessRes.Sessions) != 2 {
		t.Fatalf("expected 2 matched sessions for spaced/dotted project, got %+v", sessRes.Sessions)
	}
	byID := map[string]IDESessionEntry{}
	for _, s := range sessRes.Sessions {
		byID[s.ID] = s
	}
	if !byID["sess-fresh"].Running || !byID["sess-fresh"].Active {
		t.Fatalf("expected fresh session Running=true Active=true, got %+v", byID["sess-fresh"])
	}
	if byID["sess-old"].Running || byID["sess-old"].Active {
		t.Fatalf("expected old session Running=false Active=false, got %+v", byID["sess-old"])
	}
}

func TestIDESessionsAITitlePriorityLargeJSONLTurnEndedAndUTF8Preview(t *testing.T) {
	cfgDir := t.TempDir()
	projDir := filepath.Join(t.TempDir(), "title-proj")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sessDir := filepath.Join(cfgDir, "projects", "title-proj")
	if err := os.MkdirAll(sessDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. 180 KiB JSONL with ai-title in middle + completed turn (end_turn + turn_duration).
	aiLines := []string{
		mustJSON(t, map[string]any{"type": "user", "cwd": projDir, "message": map[string]any{"content": "Read greet.py and add comments"}}),
		mustJSON(t, map[string]any{"type": "tool_result", "content": strings.Repeat("a", 80<<10)}),
		mustJSON(t, map[string]any{"type": "ai-title", "aiTitle": "为 greet.py 中的 greet 添加注释"}),
		mustJSON(t, map[string]any{"type": "tool_result", "content": strings.Repeat("b", 90<<10)}),
		mustJSON(t, map[string]any{"type": "assistant", "message": map[string]any{"stop_reason": "end_turn"}}),
		mustJSON(t, map[string]any{"type": "system", "subtype": "turn_duration", "durationMs": 950}),
	}
	if err := os.WriteFile(filepath.Join(sessDir, "sess-ai.jsonl"), []byte(strings.Join(aiLines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 2. custom-title overrides ai-title; tool_use keeps session Running/Active.
	customLines := []string{
		mustJSON(t, map[string]any{"type": "user", "cwd": projDir, "message": map[string]any{"content": "Fix bug"}}),
		mustJSON(t, map[string]any{"type": "ai-title", "aiTitle": "AI 生成标题"}),
		mustJSON(t, map[string]any{"type": "custom-title", "customTitle": "手动重命名标题"}),
		mustJSON(t, map[string]any{"type": "assistant", "message": map[string]any{"stop_reason": "tool_use"}}),
	}
	if err := os.WriteFile(filepath.Join(sessDir, "sess-custom.jsonl"), []byte(strings.Join(customLines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 3. Long Chinese user prompt must truncate by runes without splitting UTF-8 characters.
	longChinese := strings.Repeat("测试中文截断", 30) // 180 runes (>120)
	utf8Line := mustJSON(t, map[string]any{"type": "user", "cwd": projDir, "message": map[string]any{"content": longChinese}})
	if err := os.WriteFile(filepath.Join(sessDir, "sess-utf8.jsonl"), []byte(utf8Line+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 4. Large >2.2 MiB JSONL with oversized single line (>300 KiB) + tail ai-title.
	hugeLines := []string{
		mustJSON(t, map[string]any{"type": "user", "cwd": projDir, "message": map[string]any{"content": "Huge conversation"}}),
		mustJSON(t, map[string]any{"type": "blob", "data": strings.Repeat("x", 350<<10)}),
		mustJSON(t, map[string]any{"type": "blob", "data": strings.Repeat("y", 2<<20)}),
		mustJSON(t, map[string]any{"type": "ai-title", "aiTitle": "修复 <Modal> 尾部中文标题"}),
	}
	if err := os.WriteFile(filepath.Join(sessDir, "sess-huge.jsonl"), []byte(strings.Join(hugeLines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	res := handleIDESessions(IDESessionsRequest{
		ConfigDir:  cfgDir,
		Workspaces: []string{projDir},
	})
	byID := map[string]IDESessionEntry{}
	for _, s := range res.Sessions {
		byID[s.ID] = s
	}

	if got := byID["sess-ai"]; got.Title != "为 greet.py 中的 greet 添加注释" || got.Running || got.Active {
		t.Fatalf("expected middle ai-title and cleared turn-ended liveness, got %+v", got)
	}
	if got := byID["sess-custom"]; got.Title != "手动重命名标题" || !got.Running || !got.Active {
		t.Fatalf("expected custom-title priority and active tool_use liveness, got %+v", got)
	}
	if got := byID["sess-utf8"]; !utf8.ValidString(got.Title) || utf8.RuneCountInString(got.Title) != 120 || !strings.HasSuffix(got.Title, "...") {
		t.Fatalf("expected valid 120-rune UTF-8 truncated preview, got %q (valid=%v runes=%d)", got.Title, utf8.ValidString(got.Title), utf8.RuneCountInString(got.Title))
	}
	if got := byID["sess-huge"]; got.Title != "修复 <Modal> 尾部中文标题" {
		t.Fatalf("expected tail ai-title from >2MiB file with preserved angle brackets, got %+v", got)
	}
}

func TestServeStreamEOFCancelsInFlightExecAndKillsProcessGroup(t *testing.T) {
	clientConn, serverConn := net.Pipe()
	serveDone := make(chan error, 1)
	go func() {
		serveDone <- ServeStream(context.Background(), serverConn, serverConn)
	}()

	// Launch a long-running exec that spawns a background grandchild holding stdout open.
	reqWire := mustJSON(t, Request{
		ID:     1,
		Method: "exec",
		Params: json.RawMessage(mustJSON(t, ExecRequest{
			Script:     "sleep 30 & wait",
			TimeoutSec: 60,
		})),
	}) + "\n"
	if _, err := io.WriteString(clientConn, reqWire); err != nil {
		t.Fatal(err)
	}
	// Give bash + sleep grandchild a brief moment to start.
	time.Sleep(150 * time.Millisecond)

	// Closing clientConn delivers EOF to ServeStream; it must cancel streamCtx and kill the process group promptly.
	start := time.Now()
	_ = clientConn.Close()
	select {
	case <-serveDone:
		if elapsed := time.Since(start); elapsed > 4*time.Second {
			t.Fatalf("ServeStream took too long to cancel in-flight exec on EOF: %v", elapsed)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ServeStream blocked after EOF instead of cancelling in-flight exec process group")
	}
	_ = serverConn.Close()
}

func TestHandleExecTimeoutKillsGrandchildProcessGroup(t *testing.T) {
	start := time.Now()
	res, err := handleExec(context.Background(), ExecRequest{
		Script:     "sleep 30 & wait",
		TimeoutSec: 1,
	})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("handleExec returned unexpected error: %v", err)
	}
	if res.Code == 0 {
		t.Fatalf("expected non-zero exit code on timeout, got %d", res.Code)
	}
	if elapsed > 4*time.Second {
		t.Fatalf("handleExec timeout blocked on grandchild process: %v", elapsed)
	}
}

func TestClientCallWriteTimeoutUnblocksStalledTransport(t *testing.T) {
	// net.Pipe has zero kernel buffering: writing without a reader blocks immediately.
	clientConn, serverConn := net.Pipe()
	defer serverConn.Close()

	client := NewClient(clientConn, clientConn, clientConn)
	client.SetWriteTimeout(150 * time.Millisecond)
	defer client.Close()

	start := time.Now()
	err := client.Call(context.Background(), "ping", nil, nil)
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("expected error when transport write stalls")
	}
	if elapsed > 2*time.Second {
		t.Fatalf("Client.Call blocked too long on stalled writer: %v", elapsed)
	}
	if client.Alive() {
		t.Fatal("expected client to mark stream closed after write timeout")
	}
}

func TestSafetyProbeAndUserEnvReadWorkbenchEnvironment(t *testing.T) {
	dir := t.TempDir()
	envFile := filepath.Join(dir, "environment")
	content := "# managed by guest-env.sh\nTZ=America/Los_Angeles\nLANG=en_US.UTF-8\nLC_ALL=en_US.UTF-8\nWS_LANGUAGE=en-US\n"
	if err := os.WriteFile(envFile, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	prevPath := workbenchEnvPath
	workbenchEnvPath = envFile
	t.Cleanup(func() { workbenchEnvPath = prevPath })

	// Simulate early-boot systemd daemon whose own process env lacks TZ and LC_ALL.
	t.Setenv("TZ", "")
	t.Setenv("LC_ALL", "")
	t.Setenv("LANG", "C.UTF-8")

	res := handleSafetyProbe(context.Background(), SafetyProbeRequest{
		Stage:    "environment",
		Timezone: "America/Los_Angeles",
	})
	if res.TZ != "America/Los_Angeles" || res.Lang != "en_US.UTF-8" || res.LCAll != "en_US.UTF-8" {
		t.Fatalf("expected workbench env values, got tz=%q lang=%q lc_all=%q", res.TZ, res.Lang, res.LCAll)
	}
	if res.UTCOffsetActual == nil || res.UTCOffsetExpected == nil || *res.UTCOffsetActual != *res.UTCOffsetExpected {
		t.Fatalf("expected actual UTC offset to match expected for America/Los_Angeles, got actual=%v expected=%v", res.UTCOffsetActual, res.UTCOffsetExpected)
	}

	rawClock, err := dispatch(context.Background(), "clock.check", nil)
	if err != nil {
		t.Fatalf("clock.check failed: %v", err)
	}
	clockRes, ok := rawClock.(ClockCheckResult)
	if !ok || clockRes.Timezone != "America/Los_Angeles" {
		t.Fatalf("expected clock.check timezone from workbench env, got %+v", rawClock)
	}

	env := buildUserEnv(&user.User{Username: "dev", HomeDir: "/home/dev"}, "/bin/bash", true, false, nil)
	got := map[string]string{}
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			got[k] = v
		}
	}
	if got["TZ"] != "America/Los_Angeles" || got["LANG"] != "en_US.UTF-8" || got["LC_ALL"] != "en_US.UTF-8" {
		t.Fatalf("expected switched user env to inherit /etc/workbench/environment, got %+v", got)
	}
}

func TestObserveResolversReportsUnconfinedAddresses(t *testing.T) {
	dir := t.TempDir()
	stub := filepath.Join(dir, "stub-resolv.conf")
	upstream := filepath.Join(dir, "resolv.conf")
	if err := os.WriteFile(stub, []byte("nameserver 127.0.0.53\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(upstream, []byte("nameserver 192.168.5.2\nnameserver 192.168.105.1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	prev := resolverConfPaths
	resolverConfPaths = []string{stub, upstream}
	t.Cleanup(func() { resolverConfPaths = prev })

	obs := observeResolvers("192.168.105.1")
	if obs.Confined == nil || *obs.Confined {
		t.Fatalf("expected unconfined resolver observation, got %+v", obs)
	}
	if len(obs.Unconfined) != 1 || obs.Unconfined[0] != "192.168.5.2" {
		t.Fatalf("expected unconfined=[192.168.5.2], got %+v", obs.Unconfined)
	}

	if err := os.WriteFile(upstream, []byte("nameserver 192.168.105.1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	clean := observeResolvers("192.168.105.1")
	if clean.Confined == nil || !*clean.Confined || len(clean.Unconfined) != 0 {
		t.Fatalf("expected confined resolver observation, got %+v", clean)
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
