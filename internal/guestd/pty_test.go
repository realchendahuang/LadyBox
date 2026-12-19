//go:build unix

package guestd

import (
	"bytes"
	"context"
	"io"
	"net"
	"os/user"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestVsockPTYInteractiveIOResizeAndExitCode(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	clientConn, serverConn := net.Pipe()
	serverDone := make(chan error, 1)
	go func() {
		serverDone <- ServePTYConn(ctx, serverConn)
	}()

	workDir := t.TempDir()
	script := `
printf 'ENV=%s\n' "$LADYBOX_PTY_TEST"
printf 'INIT_SIZE=%s\n' "$(stty size)"
printf 'READY\n'
IFS= read -r line
printf 'ECHO=%s\n' "$line"
IFS= read -r cmd
printf 'RESIZED_SIZE=%s\n' "$(stty size)"
exit 42
`
	dialCtx, dialCancel := context.WithTimeout(ctx, 5*time.Second)
	ptyConn, err := DialVsockPTY(dialCtx, clientConn, PTYStartRequest{
		Workdir: workDir,
		Command: []string{"/bin/sh", "-c", script},
		Env:     []string{"LADYBOX_PTY_TEST=hello-env", "TERM=xterm-256color"},
		Cols:    80,
		Rows:    24,
	})
	dialCancel() // Cancelling dial context after handshake must NOT close the live PTY!
	if err != nil {
		t.Fatalf("DialVsockPTY failed: %v", err)
	}
	defer ptyConn.Close()

	// Continuously drain ptyConn in a single reader so readUntil never races across goroutines.
	outCh := make(chan string, 64)
	readErrCh := make(chan error, 1)
	go func() {
		buf := make([]byte, 4096)
		for {
			n, rerr := ptyConn.Read(buf)
			if n > 0 {
				outCh <- string(buf[:n])
			}
			if rerr != nil {
				readErrCh <- rerr
				return
			}
		}
	}()

	var transcript strings.Builder
	waitFor := func(needle string) {
		t.Helper()
		timer := time.NewTimer(5 * time.Second)
		defer timer.Stop()
		for !strings.Contains(transcript.String(), needle) {
			select {
			case s := <-outCh:
				transcript.WriteString(s)
			case rerr := <-readErrCh:
				if !strings.Contains(transcript.String(), needle) {
					t.Fatalf("PTY closed (%v) before %q; transcript:\n%s", rerr, needle, transcript.String())
				}
				return
			case <-timer.C:
				t.Fatalf("timeout waiting for %q; transcript:\n%s", needle, transcript.String())
			}
		}
	}

	waitFor("READY")
	if !strings.Contains(transcript.String(), "ENV=hello-env") {
		t.Fatalf("missing custom env in transcript:\n%s", transcript.String())
	}
	if !strings.Contains(transcript.String(), "INIT_SIZE=24 80") {
		t.Fatalf("expected initial stty size 24 80, transcript:\n%s", transcript.String())
	}

	// Interactive write -> echo read
	if _, err := io.WriteString(ptyConn, "ping-vsock-pty\n"); err != nil {
		t.Fatalf("pty Write failed: %v", err)
	}
	waitFor("ECHO=ping-vsock-pty")

	// Live TIOCSWINSZ resize
	if err := ptyConn.Resize(132, 41); err != nil {
		t.Fatalf("pty Resize failed: %v", err)
	}
	// Give kernel ioctl a brief moment before querying stty size
	time.Sleep(50 * time.Millisecond)
	if _, err := io.WriteString(ptyConn, "go\n"); err != nil {
		t.Fatalf("pty second Write failed: %v", err)
	}
	waitFor("RESIZED_SIZE=41 132")

	// Wait must report exact non-zero exit code 42.
	code, err := ptyConn.Wait()
	if err != nil {
		t.Fatalf("pty Wait failed: %v", err)
	}
	if code != 42 {
		t.Fatalf("expected exit code 42, got %d", code)
	}

	select {
	case srvErr := <-serverDone:
		if srvErr != nil {
			t.Fatalf("ServePTYConn returned error: %v", srvErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("ServePTYConn did not exit cleanly after child exit")
	}
}

func TestVsockPTYSignalDelivery(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	clientConn, serverConn := net.Pipe()
	serverDone := make(chan error, 1)
	go func() {
		serverDone <- ServePTYConn(ctx, serverConn)
	}()

	ptyConn, err := DialVsockPTY(ctx, clientConn, PTYStartRequest{
		Command: []string{"/bin/sh", "-c", `trap 'printf "CAUGHT_TERM\n"; exit 17' TERM; printf "READY\n"; while true; do sleep 0.05; done`},
		Cols:    80,
		Rows:    24,
	})
	if err != nil {
		t.Fatalf("DialVsockPTY failed: %v", err)
	}
	defer ptyConn.Close()

	// Drain in background so Signal + Wait can verify both output and exit code.
	var outBuf bytes.Buffer
	outDone := make(chan struct{})
	readyCh := make(chan struct{}, 1)
	go func() {
		defer close(outDone)
		buf := make([]byte, 1024)
		signaledReady := false
		for {
			n, rerr := ptyConn.Read(buf)
			if n > 0 {
				outBuf.Write(buf[:n])
				if !signaledReady && strings.Contains(outBuf.String(), "READY") {
					signaledReady = true
					readyCh <- struct{}{}
				}
			}
			if rerr != nil {
				return
			}
		}
	}()

	select {
	case <-readyCh:
	case <-time.After(5 * time.Second):
		t.Fatalf("timeout waiting for READY; got %q", outBuf.String())
	}

	if err := ptyConn.Signal(int(syscall.SIGTERM)); err != nil {
		t.Fatalf("pty Signal(SIGTERM) failed: %v", err)
	}

	code, err := ptyConn.Wait()
	if err != nil {
		t.Fatalf("pty Wait failed: %v", err)
	}
	if code != 17 {
		t.Fatalf("expected trapped exit code 17, got %d", code)
	}
	<-outDone
	if !strings.Contains(outBuf.String(), "CAUGHT_TERM") {
		t.Fatalf("expected CAUGHT_TERM in output, got %q", outBuf.String())
	}
	<-serverDone
}

func TestVsockPTYClientCloseTerminatesServerAndChild(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	clientConn, serverConn := net.Pipe()
	serverDone := make(chan error, 1)
	go func() {
		serverDone <- ServePTYConn(ctx, serverConn)
	}()

	ptyConn, err := DialVsockPTY(ctx, clientConn, PTYStartRequest{
		Command: []string{"/bin/sh", "-c", "sleep 30"},
	})
	if err != nil {
		t.Fatalf("DialVsockPTY failed: %v", err)
	}

	start := time.Now()
	_ = ptyConn.Close()

	// Wait must unblock promptly after Close.
	_, waitErr := ptyConn.Wait()
	if waitErr == nil {
		t.Fatal("expected Wait error after client Close")
	}

	select {
	case <-serverDone:
		if elapsed := time.Since(start); elapsed > 3*time.Second {
			t.Fatalf("ServePTYConn took too long to clean up after client Close: %v", elapsed)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("ServePTYConn hung after client Close")
	}
}

func TestVsockPTYHandshakeRejectsInvalidUserAndSanitizesSwitchEnv(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	clientConn, serverConn := net.Pipe()
	go func() {
		_ = ServePTYConn(ctx, serverConn)
	}()

	_, err := DialVsockPTY(ctx, clientConn, PTYStartRequest{
		User:    "nonexistent_ladybox_user_999999",
		Command: []string{"/bin/sh", "-c", "echo nope"},
	})
	if err == nil {
		t.Fatal("expected handshake failure for nonexistent user")
	}

	// Verify buildPTYEnv isolates switched user environment without leaking root vars.
	t.Setenv("HOME", "/root")
	t.Setenv("USER", "root")
	t.Setenv("SECRET_ROOT_VAR", "must-not-leak")
	t.Setenv("TZ", "America/Los_Angeles")

	env := buildPTYEnv(
		&user.User{Username: "dev", HomeDir: "/home/dev"},
		"/bin/bash",
		true,
		[]string{"TERM=screen-256color", "CUSTOM_KEY=val123"},
	)
	envMap := map[string]string{}
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if ok {
			envMap[k] = v
		}
	}
	if envMap["HOME"] != "/home/dev" || envMap["USER"] != "dev" || envMap["LOGNAME"] != "dev" || envMap["SHELL"] != "/bin/bash" {
		t.Fatalf("switched user env missing identity fields: %+v", envMap)
	}
	if envMap["TERM"] != "screen-256color" || envMap["CUSTOM_KEY"] != "val123" || envMap["TZ"] != "America/Los_Angeles" {
		t.Fatalf("switched user env overrides/TZ mismatch: %+v", envMap)
	}
	if _, leaked := envMap["SECRET_ROOT_VAR"]; leaked {
		t.Fatalf("root environment variable leaked into switched user env: %+v", envMap)
	}
	if !strings.HasPrefix(envMap["PATH"], "/home/dev/.local/bin:") {
		t.Fatalf("unexpected switched user PATH: %q", envMap["PATH"])
	}
}

func TestBuildUserEnvStripsAgentSocketsAndUncontrolledProxyVars(t *testing.T) {
	t.Setenv("SSH_AUTH_SOCK", "/tmp/ssh-agent.sock")
	t.Setenv("GPG_AGENT_INFO", "/tmp/gpg-agent:0:1")
	t.Setenv("HTTP_PROXY", "http://10.0.0.1:8080")
	t.Setenv("HTTPS_PROXY", "http://10.0.0.1:8080")
	t.Setenv("ALL_PROXY", "socks5://10.0.0.1:1080")
	t.Setenv("NO_PROXY", "*")
	t.Setenv("NODE_USE_ENV_PROXY", "1")
	t.Setenv("http_proxy", "http://10.0.0.1:8080")
	t.Setenv("no_proxy", "anthropic.com")

	for _, switching := range []bool{false, true} {
		extra := []string{
			"SSH_AUTH_SOCK=/tmp/injected.sock",
			"GPG_AGENT_INFO=/tmp/injected-gpg",
			"HTTP_PROXY=http://evil.example:3128",
			"https_proxy=http://127.0.0.1:7890",
			"ALL_PROXY=socks5://127.0.0.1:1080",
			"NO_PROXY=api.anthropic.com",
			"NODE_USE_ENV_PROXY=1",
			"SAFE_VAR=ok",
		}
		env := buildUserEnv(&user.User{Username: "dev", HomeDir: "/home/dev"}, "/bin/bash", switching, false, extra)
		got := map[string]string{}
		for _, kv := range env {
			if k, v, ok := strings.Cut(kv, "="); ok {
				got[k] = v
			}
		}
		if got["SAFE_VAR"] != "ok" {
			t.Fatalf("switching=%v missing SAFE_VAR: %+v", switching, got)
		}
		for _, banned := range []string{
			"SSH_AUTH_SOCK", "GPG_AGENT_INFO",
			"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY",
			"http_proxy", "https_proxy", "no_proxy",
		} {
			if _, exists := got[banned]; exists {
				t.Fatalf("switching=%v leaked blocked env var %s=%q", switching, banned, got[banned])
			}
		}
	}

	// Explicit scoped maintenance bridge (http://cage-install:<token>@127.0.0.1:<port>)
	// passed via extra remains permitted, while NO_PROXY / ALL_PROXY stay stripped.
	bridgeURL := "http://cage-install:secret123@127.0.0.1:18961"
	env := buildUserEnv(&user.User{Username: "dev", HomeDir: "/home/dev"}, "/bin/bash", true, false, []string{
		"HTTP_PROXY=" + bridgeURL,
		"HTTPS_PROXY=" + bridgeURL,
		"NO_PROXY=*",
	})
	got := map[string]string{}
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			got[k] = v
		}
	}
	if got["HTTP_PROXY"] != bridgeURL || got["HTTPS_PROXY"] != bridgeURL {
		t.Fatalf("explicit maintenance bridge proxy was unexpectedly stripped: %+v", got)
	}
	if _, exists := got["NO_PROXY"]; exists {
		t.Fatalf("NO_PROXY should remain stripped even with maintenance bridge: %+v", got)
	}
}
