package env

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/guestconn"
	"golang.org/x/crypto/ssh"
)

type mockExecHandler func(cmd string, stdin []byte, ch ssh.Channel) (stdout []byte, exitCode uint32)

func startMockGuestdSSHPool(t *testing.T, onExec mockExecHandler) *guestconn.Pool {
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
	keyPath := filepath.Join(t.TempDir(), "id_ed25519")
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

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })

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
				go ssh.DiscardRequests(reqs)
				for nc := range chans {
					if nc.ChannelType() != "session" {
						_ = nc.Reject(ssh.UnknownChannelType, "unsupported")
						continue
					}
					ch, chReqs, err := nc.Accept()
					if err != nil {
						continue
					}
					go func(channel ssh.Channel, requests <-chan *ssh.Request) {
						defer channel.Close()
						for req := range requests {
							if req.Type != "exec" {
								_ = req.Reply(false, nil)
								continue
							}
							var payload struct{ Command string }
							if err := ssh.Unmarshal(req.Payload, &payload); err != nil {
								_ = req.Reply(false, nil)
								continue
							}
							_ = req.Reply(true, nil)
							var stdinBytes []byte
							if strings.Contains(payload.Command, "cat >") {
								stdinBytes, _ = io.ReadAll(channel)
							}
							out, code := onExec(payload.Command, stdinBytes, channel)
							if len(out) > 0 {
								_, _ = channel.Write(out)
							}
							_, _ = channel.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{Status: code}))
							return
						}
					}(ch, chReqs)
				}
			}(raw)
		}
	}()

	host, port, _ := net.SplitHostPort(ln.Addr().String())
	cfgPath := filepath.Join(t.TempDir(), "ssh.config")
	cfgText := fmt.Sprintf(
		"Host lima-test\n  HostName %s\n  Port %s\n  User devuser\n  IdentityFile %q\n  StrictHostKeyChecking no\n  UserKnownHostsFile /dev/null\n",
		host, port, keyPath,
	)
	if err := os.WriteFile(cfgPath, []byte(cfgText), 0o600); err != nil {
		t.Fatal(err)
	}
	pool := guestconn.NewPool(func() string { return cfgPath })
	t.Cleanup(func() { pool.Close() })
	return pool
}

func TestNormalizeGuestArch(t *testing.T) {
	cases := map[string]string{
		"x86_64":  "amd64",
		"amd64":   "amd64",
		"aarch64": "arm64",
		"arm64":   "arm64",
		"ARM64V8": "arm64",
	}
	for raw, want := range cases {
		got, err := normalizeGuestArch(raw)
		if err != nil || got != want {
			t.Fatalf("normalizeGuestArch(%q) = (%q, %v), want (%q, nil)", raw, got, err, want)
		}
	}
	if _, err := normalizeGuestArch("riscv64"); err == nil {
		t.Fatal("expected error for unsupported arch riscv64")
	}
}

func TestEnsureGuestdBinaryUsesRemoteArchAndClearsHashOnClose(t *testing.T) {
	var mu sync.Mutex
	remoteArch := "x86_64"
	remoteHash := ""
	var uploaded [][]byte
	var checkCalls int

	pool := startMockGuestdSSHPool(t, func(cmd string, stdin []byte, _ ssh.Channel) ([]byte, uint32) {
		mu.Lock()
		defer mu.Unlock()
		if strings.Contains(cmd, "uname -m") {
			checkCalls++
			if remoteHash != "" {
				return []byte(remoteArch + "\n" + remoteHash + "\n"), 0
			}
			return []byte(remoteArch + "\n"), 0
		}
		if strings.Contains(cmd, "cat >") {
			cp := append([]byte(nil), stdin...)
			uploaded = append(uploaded, cp)
			sum := sha256.Sum256(cp)
			remoteHash = hex.EncodeToString(sum[:])
			return nil, 0
		}
		return nil, 1
	})

	var requestedArches []string
	amd64Bin := []byte("ELF-FAKE-AMD64-BINARY")
	arm64Bin := []byte("ELF-FAKE-ARM64-BINARY")
	sess := &guestdSession{
		binaryLoader: func(arch string) ([]byte, error) {
			requestedArches = append(requestedArches, arch)
			switch arch {
			case "amd64":
				return amd64Bin, nil
			case "arm64":
				return arm64Bin, nil
			default:
				return nil, fmt.Errorf("missing %s", arch)
			}
		},
	}

	// 1. Remote is x86_64: must pick amd64 binary regardless of host runtime.GOARCH.
	if err := sess.ensureGuestdBinary(context.Background(), pool); err != nil {
		t.Fatalf("first ensureGuestdBinary failed: %v", err)
	}
	if len(requestedArches) != 1 || requestedArches[0] != "amd64" {
		t.Fatalf("expected binaryLoader called with amd64, got %+v", requestedArches)
	}
	mu.Lock()
	if len(uploaded) != 1 || !bytes.Equal(uploaded[0], amd64Bin) {
		mu.Unlock()
		t.Fatalf("expected amd64 binary uploaded, got %d uploads", len(uploaded))
	}
	firstChecks := checkCalls
	mu.Unlock()

	// 2. Second call uses cached uploadedHash (zero SSH check calls).
	if err := sess.ensureGuestdBinary(context.Background(), pool); err != nil {
		t.Fatalf("cached ensureGuestdBinary failed: %v", err)
	}
	mu.Lock()
	if checkCalls != firstChecks {
		mu.Unlock()
		t.Fatalf("expected cached uploadedHash to skip SSH probe, checks went %d -> %d", firstChecks, checkCalls)
	}
	mu.Unlock()

	// 3. close() clears uploadedHash (simulating VM rebuild to a fresh guest); next call re-checks & uploads!
	sess.close()
	mu.Lock()
	remoteArch = "aarch64"
	remoteHash = ""
	mu.Unlock()

	if err := sess.ensureGuestdBinary(context.Background(), pool); err != nil {
		t.Fatalf("post-close ensureGuestdBinary failed: %v", err)
	}
	if len(requestedArches) != 2 || requestedArches[1] != "arm64" {
		t.Fatalf("expected post-close binaryLoader called with arm64, got %+v", requestedArches)
	}
	mu.Lock()
	if len(uploaded) != 2 || !bytes.Equal(uploaded[1], arm64Bin) {
		mu.Unlock()
		t.Fatalf("expected arm64 binary uploaded after close(), got %d uploads", len(uploaded))
	}
	mu.Unlock()
}

func TestEnsureGuestdBinaryHonorsContextCancellationWithoutDeadlockingUploadLock(t *testing.T) {
	releaseHang := make(chan struct{})
	t.Cleanup(func() { close(releaseHang) })

	pool := startMockGuestdSSHPool(t, func(cmd string, _ []byte, ch ssh.Channel) ([]byte, uint32) {
		if strings.Contains(cmd, "uname -m") {
			// Hang until channel closes (from ctx cancellation) or test ends.
			go func() {
				_, _ = io.Copy(io.Discard, ch)
			}()
			select {
			case <-releaseHang:
			case <-time.After(3 * time.Second):
			}
			return nil, 1
		}
		return nil, 1
	})

	sess := &guestdSession{
		binaryLoader: func(string) ([]byte, error) {
			return []byte("ELF"), nil
		},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	err := sess.ensureGuestdBinary(ctx, pool)
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("expected context cancellation error on hanging checkSess")
	}
	if elapsed > 2*time.Second {
		t.Fatalf("ensureGuestdBinary did not cancel hanging checkSess promptly: %v", elapsed)
	}

	// Ensure upload semaphore was released cleanly and can be acquired immediately.
	sess.mu.Lock()
	sem := sess.uploadSem
	sess.mu.Unlock()
	select {
	case sem <- struct{}{}:
		<-sem
	default:
		t.Fatal("upload semaphore remained stuck after cancelled ensureGuestdBinary")
	}
}
