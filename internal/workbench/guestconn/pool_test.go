package guestconn

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"golang.org/x/crypto/ssh"
)

func startMockSSHServerWithListener(t *testing.T, targetAddr string) (addr string, keyPath string, handshakes *atomic.Int32, ln net.Listener) {
	t.Helper()

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sshPub, err := ssh.NewPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	privBlock, err := ssh.MarshalPrivateKey(priv, "")
	if err != nil {
		t.Fatal(err)
	}
	keyPath = filepath.Join(t.TempDir(), "id_ed25519")
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(privBlock), 0o600); err != nil {
		t.Fatal(err)
	}

	_, hostPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	hostSigner, err := ssh.NewSignerFromKey(hostPriv)
	if err != nil {
		t.Fatal(err)
	}

	cfg := &ssh.ServerConfig{
		PublicKeyCallback: func(c ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if string(key.Marshal()) == string(sshPub.Marshal()) && c.User() == "devuser" {
				return &ssh.Permissions{}, nil
			}
			return nil, fmt.Errorf("unauthorized")
		},
	}
	cfg.AddHostKey(hostSigner)

	ln, err = net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	handshakes = new(atomic.Int32)
	go func() {
		for {
			raw, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_, chans, reqs, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				handshakes.Add(1)
				go ssh.DiscardRequests(reqs)
				for nc := range chans {
					if nc.ChannelType() != "direct-tcpip" {
						_ = nc.Reject(ssh.UnknownChannelType, "unsupported")
						continue
					}
					var payload struct {
						DestAddr string
						DestPort uint32
						OrigAddr string
						OrigPort uint32
					}
					if err := ssh.Unmarshal(nc.ExtraData(), &payload); err != nil {
						_ = nc.Reject(ssh.Prohibited, "bad payload")
						continue
					}
					upstream, err := net.DialTimeout("tcp", targetAddr, time.Second)
					if err != nil {
						_ = nc.Reject(ssh.ConnectionFailed, err.Error())
						continue
					}
					ch, chReqs, err := nc.Accept()
					if err != nil {
						_ = upstream.Close()
						continue
					}
					go ssh.DiscardRequests(chReqs)
					go func() {
						defer ch.Close()
						defer upstream.Close()
						_, _ = io.Copy(upstream, ch)
					}()
					go func() {
						defer ch.Close()
						defer upstream.Close()
						_, _ = io.Copy(ch, upstream)
					}()
				}
			}(raw)
		}
	}()
	return ln.Addr().String(), keyPath, handshakes, ln
}

func startMockSSHServer(t *testing.T, targetAddr string) (addr string, keyPath string, handshakes *atomic.Int32) {
	addr, keyPath, handshakes, _ = startMockSSHServerWithListener(t, targetAddr)
	return addr, keyPath, handshakes
}

func TestPoolMultiplexesMultipleTCPStreamsOverSingleSSHConnection(t *testing.T) {
	echoLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echoLn.Close()
	go func() {
		for {
			c, err := echoLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	sshAddr, keyPath, handshakes := startMockSSHServer(t, echoLn.Addr().String())
	host, port, _ := net.SplitHostPort(sshAddr)

	cfgPath := filepath.Join(t.TempDir(), "ssh.config")
	cfgText := fmt.Sprintf("Host lima-test\n  HostName %s\n  Port %s\n  User devuser\n  IdentityFile %q\n  StrictHostKeyChecking no\n  UserKnownHostsFile /dev/null\n", host, port, keyPath)
	if err := os.WriteFile(cfgPath, []byte(cfgText), 0o600); err != nil {
		t.Fatal(err)
	}

	pool := NewPool(func() string { return cfgPath })
	defer pool.Close()

	// Open 5 sequential/concurrent TCP streams and verify only ONE SSH handshake occurred.
	for i := 0; i < 5; i++ {
		conn, err := pool.DialTCP(context.Background(), "127.0.0.1:18500")
		if err != nil {
			t.Fatalf("dial %d failed: %v", i, err)
		}
		msg := fmt.Sprintf("stream-%d", i)
		if _, err := io.WriteString(conn, msg); err != nil {
			t.Fatal(err)
		}
		buf := make([]byte, len(msg))
		if _, err := io.ReadFull(conn, buf); err != nil {
			t.Fatal(err)
		}
		if string(buf) != msg {
			t.Fatalf("echo mismatch: got %q want %q", string(buf), msg)
		}
		_ = conn.Close()
	}

	if got := handshakes.Load(); got != 1 {
		t.Fatalf("expected 1 multiplexed SSH handshake across 5 streams, got %d", got)
	}
}

func TestPoolDialVsockPTYViaHASock(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "lb-gcpty-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	haSock := filepath.Join(dir, vzengine.HostAgentSock)
	ln, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/vsock/connect" || r.URL.Query().Get("port") != fmt.Sprintf("%d", vzengine.VsockPortPTY) {
				http.Error(w, "unexpected endpoint", http.StatusBadRequest)
				return
			}
			hj, ok := w.(http.Hijacker)
			if !ok {
				http.Error(w, "no hijack", http.StatusInternalServerError)
				return
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				return
			}
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ladybox-vsock\r\n\r\n")
			if err := rw.Flush(); err != nil {
				_ = conn.Close()
				return
			}
			go func() {
				_ = guestd.ServePTYConn(context.Background(), conn)
			}()
		}),
	}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	cfgPath := filepath.Join(dir, vzengine.SSHConfig)
	pool := NewPool(func() string { return cfgPath })
	defer pool.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	ptyConn, err := pool.DialVsockPTY(ctx, guestd.PTYStartRequest{
		Command: []string{"/bin/sh", "-c", "printf 'hello-vsock-pty\\n'; exit 0"},
		Cols:    100,
		Rows:    30,
	})
	if err != nil {
		t.Fatalf("DialVsockPTY failed: %v", err)
	}
	defer ptyConn.Close()

	out, err := io.ReadAll(ptyConn)
	if err != nil {
		t.Fatalf("read pty output: %v", err)
	}
	if !strings.Contains(string(out), "hello-vsock-pty") {
		t.Fatalf("unexpected pty output: %q", string(out))
	}
	code, err := ptyConn.Wait()
	if err != nil || code != 0 {
		t.Fatalf("pty Wait() = (%d, %v), want (0, nil)", code, err)
	}
}

func TestPoolDialTCPDoesNotFallbackToSSHOnGuestVsockTargetRefused(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "lb-gcvsock-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	echoLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echoLn.Close()
	go func() {
		for {
			c, err := echoLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	sshAddr, keyPath, handshakes := startMockSSHServer(t, echoLn.Addr().String())
	host, port, _ := net.SplitHostPort(sshAddr)
	cfgPath := filepath.Join(dir, vzengine.SSHConfig)
	cfgText := fmt.Sprintf("Host lima-test\n  HostName %s\n  Port %s\n  User devuser\n  IdentityFile %q\n  StrictHostKeyChecking no\n  UserKnownHostsFile /dev/null\n", host, port, keyPath)
	if err := os.WriteFile(cfgPath, []byte(cfgText), 0o600); err != nil {
		t.Fatal(err)
	}

	var rejectPort9002 atomic.Bool
	haSock := filepath.Join(dir, vzengine.HostAgentSock)
	ln, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/vsock/connect" || r.URL.Query().Get("port") != fmt.Sprintf("%d", vzengine.VsockPortDial) {
				http.Error(w, "unexpected endpoint", http.StatusBadRequest)
				return
			}
			if rejectPort9002.Load() {
				http.Error(w, "vsock listener unavailable", http.StatusBadGateway)
				return
			}
			hj, ok := w.(http.Hijacker)
			if !ok {
				http.Error(w, "no hijack", http.StatusInternalServerError)
				return
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				return
			}
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ladybox-vsock\r\n\r\n")
			_ = rw.Flush()
			go func() {
				defer conn.Close()
				br := bufio.NewReader(conn)
				target, _ := br.ReadString('\n')
				target = strings.TrimSpace(target)
				_, _ = io.WriteString(conn, fmt.Sprintf("ERR dial tcp %s: connect: connection refused\n", target))
			}()
		}),
	}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	pool := NewPool(func() string { return cfgPath })
	defer pool.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	// 1. Guest ws-sessiond answered over AF_VSOCK:9002 with "ERR ... connection refused":
	//    DialTCP MUST fail fast without dialing multiplexed SSH or starting runKeepalive.
	_, err = pool.DialTCP(ctx, "127.0.0.1:18443")
	if err == nil || !strings.Contains(err.Error(), "guest vsock dial 127.0.0.1:18443 failed: ERR ") {
		t.Fatalf("expected guest vsock target refusal error, got %v", err)
	}
	if got := handshakes.Load(); got != 0 {
		t.Fatalf("expected 0 SSH handshakes when AF_VSOCK:9002 reported target ECONNREFUSED, got %d", got)
	}

	// 2. When AF_VSOCK:9002 itself is unavailable (502), DialTCP still falls back cleanly to SSH.
	rejectPort9002.Store(true)
	conn, err := pool.DialTCP(ctx, "127.0.0.1:18500")
	if err != nil {
		t.Fatalf("expected SSH fallback when vsock port 9002 is unavailable, got %v", err)
	}
	_ = conn.Close()
	if got := handshakes.Load(); got != 1 {
		t.Fatalf("expected 1 SSH handshake on vsock-unavailable fallback, got %d", got)
	}
}

func TestPoolReconnectFailurePreservesBothErrors(t *testing.T) {
	setupPool := func(t *testing.T) (pool *Pool, sshLn net.Listener, echoLn net.Listener) {
		t.Helper()
		echoLn, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		go func() {
			for {
				c, err := echoLn.Accept()
				if err != nil {
					return
				}
				go func(conn net.Conn) {
					defer conn.Close()
					_, _ = io.Copy(conn, conn)
				}(c)
			}
		}()

		sshAddr, keyPath, _, sshLn := startMockSSHServerWithListener(t, echoLn.Addr().String())
		host, port, _ := net.SplitHostPort(sshAddr)
		cfgPath := filepath.Join(t.TempDir(), "ssh.config")
		cfgText := fmt.Sprintf("Host lima-test\n  HostName %s\n  Port %s\n  User devuser\n  IdentityFile %q\n  StrictHostKeyChecking no\n  UserKnownHostsFile /dev/null\n", host, port, keyPath)
		if err := os.WriteFile(cfgPath, []byte(cfgText), 0o600); err != nil {
			_ = echoLn.Close()
			t.Fatal(err)
		}

		pool = NewPool(func() string { return cfgPath })
		t.Cleanup(func() {
			_ = echoLn.Close()
			_ = pool.Close()
		})

		// Prime the cached multiplexed SSH client, then stop accepting new SSH connections
		// so the cached client still runs first and the subsequent reconnect attempt fails.
		c, err := pool.DialTCP(context.Background(), "127.0.0.1:18500")
		if err != nil {
			t.Fatalf("initial DialTCP failed: %v", err)
		}
		_ = c.Close()
		return pool, sshLn, echoLn
	}

	t.Run("DialTCP", func(t *testing.T) {
		pool, sshLn, echoLn := setupPool(t)
		_ = echoLn.Close()
		_ = sshLn.Close()

		_, err := pool.DialTCP(context.Background(), "127.0.0.1:18500")
		if err == nil {
			t.Fatal("expected DialTCP error when channel and reconnect both fail")
		}
		if !strings.Contains(err.Error(), "reconnect failed:") {
			t.Fatalf("expected reconnect error to be preserved, got: %v", err)
		}
		if !strings.Contains(err.Error(), "rejected") && !strings.Contains(err.Error(), "connect failed") {
			t.Fatalf("expected original dial error to be preserved, got: %v", err)
		}
		if !errors.Is(err, syscall.ECONNREFUSED) {
			t.Fatalf("expected errors.Is(err, syscall.ECONNREFUSED) for reconnect error, got: %v", err)
		}
	})

	t.Run("NewSession", func(t *testing.T) {
		pool, sshLn, _ := setupPool(t)
		_ = sshLn.Close()

		_, err := pool.NewSession(context.Background())
		if err == nil {
			t.Fatal("expected NewSession error when session open and reconnect both fail")
		}
		if !strings.Contains(err.Error(), "reconnect failed:") {
			t.Fatalf("expected reconnect error to be preserved, got: %v", err)
		}
		if !strings.Contains(err.Error(), "unknown channel type") {
			t.Fatalf("expected original session error to be preserved, got: %v", err)
		}
		if !errors.Is(err, syscall.ECONNREFUSED) {
			t.Fatalf("expected errors.Is(err, syscall.ECONNREFUSED) for reconnect error, got: %v", err)
		}
	})
}
