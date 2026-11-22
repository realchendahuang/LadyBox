package guestconn

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func startMockSSHServer(t *testing.T, targetAddr string) (addr string, keyPath string, handshakes *atomic.Int32) {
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

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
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
	return ln.Addr().String(), keyPath, handshakes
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
