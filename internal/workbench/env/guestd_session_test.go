package env

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/vzengine"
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
	for _, unsupported := range []string{"x86_64", "amd64", "riscv64"} {
		if _, err := normalizeGuestArch(unsupported); err == nil {
			t.Fatalf("expected error for unsupported arch %s", unsupported)
		}
	}
}

func TestEnsureGuestdBinaryUsesRemoteArchAndClearsHashOnClose(t *testing.T) {
	var mu sync.Mutex
	remoteArch := "aarch64"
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
	arm64Bin := []byte("ELF-FAKE-ARM64-BINARY")
	sess := &guestdSession{
		binaryLoader: func(arch string) ([]byte, error) {
			requestedArches = append(requestedArches, arch)
			if arch == "arm64" {
				return arm64Bin, nil
			}
			return nil, fmt.Errorf("missing %s", arch)
		},
	}

	// 1. Remote is aarch64: must pick arm64 binary and upload it.
	if err := sess.ensureGuestdBinary(context.Background(), pool); err != nil {
		t.Fatalf("first ensureGuestdBinary failed: %v", err)
	}
	if len(requestedArches) != 1 || requestedArches[0] != "arm64" {
		t.Fatalf("expected binaryLoader called with arm64, got %+v", requestedArches)
	}
	mu.Lock()
	if len(uploaded) != 1 || !bytes.Equal(uploaded[0], arm64Bin) {
		mu.Unlock()
		t.Fatalf("expected arm64 binary uploaded, got %d uploads", len(uploaded))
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
	remoteArch = "arm64"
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

func TestHasVsockGuestdCapabilityAndGuestControlExecV2FastPath(t *testing.T) {
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skip("bash unavailable")
	}
	curUser, err := user.Current()
	if err != nil || curUser == nil || curUser.Username == "" {
		t.Skip("current OS user unavailable")
	}

	// Use short /tmp profile root so <instDir>/ha.sock stays well under macOS 104-byte sun_path limit.
	shortProfile, err := os.MkdirTemp("/tmp", "lb-gd-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortProfile) })

	store := diagnostics.New(shortProfile)
	svc := New(Deps{
		Profile:    shortProfile,
		ConfigPath: filepath.Join(shortProfile, "config.json"),
		Origin:     "http://localhost:17777",
		Store:      store,
	})
	t.Cleanup(func() { _ = svc.Close() })

	instDir := svc.InstanceDir()
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	vzJSON, _ := json.Marshal(map[string]any{
		"mount_type": "virtiofs",
		"work_user":  curUser.Username,
	})
	if err := os.WriteFile(filepath.Join(instDir, "vz.json"), vzJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	var (
		vsockConnects  atomic.Int32
		dropNextExec   atomic.Bool
		seenExecUsers  sync.Map
		vsockExecCount atomic.Int32
	)

	haSock := filepath.Join(instDir, vzengine.HostAgentSock)
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/vsock/connect", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("port") != fmt.Sprintf("%d", vzengine.VsockPortRPC) {
			http.Error(w, "unexpected port", http.StatusBadRequest)
			return
		}
		vsockConnects.Add(1)
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", http.StatusInternalServerError)
			return
		}
		conn, bufRW, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = bufRW.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ladybox-vsock\r\n\r\n")
		if err := bufRW.Flush(); err != nil {
			return
		}

		// Intercept stream to observe exec requests and optionally simulate mid-RPC disconnect,
		// forwarding normal frames to real guestd.ServeStream.
		guestInR, guestInW := io.Pipe()
		defer guestInW.Close()
		var srvWG sync.WaitGroup
		srvWG.Add(1)
		go func() {
			defer srvWG.Done()
			_ = guestd.ServeStream(r.Context(), guestInR, conn)
		}()

		var reader io.Reader = conn
		if bufRW.Reader.Buffered() > 0 {
			reader = io.MultiReader(bufRW.Reader, conn)
		}
		sc := bufio.NewScanner(reader)
		sc.Buffer(make([]byte, 64<<10), 4<<20)
		for sc.Scan() {
			line := append([]byte(nil), sc.Bytes()...)
			var rq guestd.Request
			if json.Unmarshal(line, &rq) == nil && rq.Method == "exec" {
				vsockExecCount.Add(1)
				var er guestd.ExecRequest
				if json.Unmarshal(rq.Params, &er) == nil {
					seenExecUsers.Store("last", er.User)
				}
				if dropNextExec.CompareAndSwap(true, false) {
					_ = guestInW.Close()
					_ = conn.Close()
					break
				}
			}
			if _, wErr := guestInW.Write(append(line, '\n')); wErr != nil {
				break
			}
		}
		_ = guestInW.Close()
		srvWG.Wait()
	})

	haLn, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatalf("listen ha.sock (%s): %v", haSock, err)
	}
	haSrv := &http.Server{Handler: mux}
	go func() { _ = haSrv.Serve(haLn) }()
	t.Cleanup(func() { _ = haSrv.Close() })

	// Configure a mock SSH server in ssh.config to prove SSH is NEVER dialed on Vsock hits,
	// and IS dialed only on explicit fallback cases.
	var sshExecCalls atomic.Int32
	sshPool := startMockGuestdSSHPool(t, func(cmd string, _ []byte, _ ssh.Channel) ([]byte, uint32) {
		sshExecCalls.Add(1)
		return []byte("from-ssh-fallback\n"), 0
	})
	// Copy mock ssh.config into instDir ONLY when testing real OpenSSH fallback below;
	// first keep instDir without ssh.config so any accidental SSHCommand fails loudly if invoked!

	ctx := context.Background()

	// 1. Capability caching over native Vsock (1 stream connect, 0 SSH calls).
	if !svc.HasVsockGuestdCapability(ctx, guestd.CapExecV2) {
		t.Fatal("expected HasVsockGuestdCapability(exec_v2) == true")
	}
	if !svc.HasVsockGuestdCapability(ctx, guestd.CapMaintBridge) {
		t.Fatal("expected HasVsockGuestdCapability(maintbridge) == true")
	}
	if svc.HasVsockGuestdCapability(ctx, "unknown_cap") {
		t.Fatal("unexpected true for unknown capability")
	}
	if vsockConnects.Load() != 1 {
		t.Fatalf("expected cached Vsock stream across capability checks, got %d connects", vsockConnects.Load())
	}

	// 2. Guest / GuestControl runs via Vsock exec_v2 with exact bash quoting, User, and stderr diagnostics.
	out, err := svc.GuestControl(ctx, "printf '%s|%s\\n' \"quote 'ok'\" 'literal $HOME'; echo diag-warn-line >&2", "vsock-ctrl-test")
	if err != nil {
		t.Fatalf("GuestControl via Vsock failed: %v", err)
	}
	if string(out) != "quote 'ok'|literal $HOME\n" {
		t.Fatalf("unexpected GuestControl stdout: %q", string(out))
	}
	if u, _ := seenExecUsers.Load("last"); u != curUser.Username {
		t.Fatalf("expected ExecRequest.User = %q, got %v", curUser.Username, u)
	}
	if vsockConnects.Load() != 1 || vsockExecCount.Load() != 1 {
		t.Fatalf("expected reused Vsock stream (connects=1, execs=1), got connects=%d execs=%d", vsockConnects.Load(), vsockExecCount.Load())
	}
	foundDiag := false
	_ = filepath.WalkDir(shortProfile, func(p string, d os.DirEntry, wErr error) error {
		if wErr != nil || d.IsDir() {
			return nil //nolint:nilerr // Skip unreadable entries during test diagnostic scan.
		}
		if b, rErr := os.ReadFile(p); rErr == nil && strings.Contains(string(b), "vsock-ctrl-test") && strings.Contains(string(b), "diag-warn-line") {
			foundDiag = true
		}
		return nil
	})
	if !foundDiag {
		t.Fatal("expected GuestControl stderr recorded in diagnostics store")
	}

	// 3. MaxStdout byte ceiling enforced identically to runBoundedCommandOutput.
	smallOut, err := svc.GuestControlWithLimit(ctx, "head -c 64 /dev/zero | tr '\\0' 'a'", "", 64)
	if err != nil || len(smallOut) != 64 {
		t.Fatalf("expected 64B output within limit, got len=%d err=%v", len(smallOut), err)
	}
	if _, err := svc.GuestControlWithLimit(ctx, "head -c 65 /dev/zero | tr '\\0' 'a'", "", 64); err == nil || !strings.Contains(err.Error(), "exceeded its limit") {
		t.Fatalf("expected stdout ceiling error at 65B > 64B, got %v", err)
	}

	// 4. Non-zero exit code MUST return exit error directly and NEVER re-run a second time via SSHCommand!
	markerFile := filepath.Join(t.TempDir(), "runs.txt")
	beforeExecs := vsockExecCount.Load()
	failScript := fmt.Sprintf("printf 'x\\n' >> %q; printf 'partial-out'; exit 42", markerFile)
	failOut, failErr := svc.Guest(ctx, failScript)
	if failErr == nil {
		t.Fatal("expected non-zero exit error from Guest")
	}
	if failOut != nil {
		t.Fatalf("expected nil stdout on non-zero exit, got %q", string(failOut))
	}
	var exitCoder interface{ ExitCode() int }
	if !errors.As(failErr, &exitCoder) || exitCoder.ExitCode() != 42 {
		t.Fatalf("expected ExitCode() == 42, got err=%T (%v)", failErr, failErr)
	}
	if failErr.Error() != "exit status 42" {
		t.Fatalf("expected error message 'exit status 42', got %q", failErr.Error())
	}
	if vsockExecCount.Load() != beforeExecs+1 {
		t.Fatalf("expected failing script executed once over Vsock, execs went %d -> %d", beforeExecs, vsockExecCount.Load())
	}
	markerBytes, _ := os.ReadFile(markerFile)
	if strings.Count(string(markerBytes), "x\n") != 1 {
		t.Fatalf("expected failing script side effect to run exactly once, got %q", string(markerBytes))
	}

	// 5. Custom SSHRunner / fake runner bypass: MUST disable HasVsockGuestdCapability and run mock runner 100%!
	var fakeRunnerCalls atomic.Int32
	svc.sshRunner = func(c context.Context, _ bool, args ...string) *exec.Cmd {
		fakeRunnerCalls.Add(1)
		return exec.CommandContext(c, "/bin/sh", "-c", "printf 'mock-ssh-runner-ok'")
	}
	if svc.HasVsockGuestdCapability(ctx, guestd.CapExecV2) {
		t.Fatal("HasVsockGuestdCapability must return false when custom sshRunner is injected")
	}
	beforeVsockExecs := vsockExecCount.Load()
	mockOut, err := svc.Guest(ctx, "printf 'should-not-hit-vsock'")
	if err != nil || string(mockOut) != "mock-ssh-runner-ok" {
		t.Fatalf("expected mock sshRunner output, got %q err=%v", string(mockOut), err)
	}
	if fakeRunnerCalls.Load() != 1 || vsockExecCount.Load() != beforeVsockExecs {
		t.Fatalf("expected 1 fakeRunner call and 0 Vsock exec calls, got fake=%d vsockDelta=%d", fakeRunnerCalls.Load(), vsockExecCount.Load()-beforeVsockExecs)
	}

	// 6. Empty / root workUser safety gate refuses Vsock exec, never escalating to root.
	svc.sshRunner = nil
	emptyUser := ""
	svc.workUserOverride = &emptyUser
	if _, handled, _ := svc.tryGuestControlViaVsock(ctx, "", "id -u", "", 4096); handled {
		t.Fatal("tryGuestControlViaVsock must refuse empty workUser")
	}
	if _, handled, _ := svc.tryGuestControlViaVsock(ctx, "root", "id -u", "", 4096); handled {
		t.Fatal("tryGuestControlViaVsock must refuse root workUser")
	}
	svc.workUserOverride = nil

	// 7. SSH-backed guestdSession (!isVsock) MUST report HasVsockGuestdCapability == false.
	sshBackedSvc := New(Deps{
		Profile:    t.TempDir(),
		ConfigPath: filepath.Join(t.TempDir(), "config.json"),
		Origin:     "http://localhost:17777",
	})
	t.Cleanup(func() { _ = sshBackedSvc.Close() })
	sshBackedSvc.sshPool = sshPool
	if sshBackedSvc.HasVsockGuestdCapability(ctx, guestd.CapExecV2) {
		t.Fatal("expected HasVsockGuestdCapability == false when no ha.sock exists (SSH-only pool)")
	}
	if sshExecCalls.Load() != 0 {
		t.Fatalf("HasVsockGuestdCapability must not dial SSH when ha.sock is absent, got %d ssh calls", sshExecCalls.Load())
	}

	// 8. Transport disconnect mid-RPC evicts broken Vsock client and falls back cleanly to SSHCommand!
	if _, statErr := os.Stat("/usr/bin/ssh"); statErr == nil {
		// Start a lightweight local SSH server to receive the fallback SSHCommand.
		sshLn, sErr := net.Listen("tcp", "127.0.0.1:0")
		if sErr == nil {
			t.Cleanup(func() { _ = sshLn.Close() })
			_, hostKey, _ := ed25519.GenerateKey(rand.Reader)
			signer, _ := ssh.NewSignerFromKey(hostKey)
			sshCfg := &ssh.ServerConfig{NoClientAuth: true}
			sshCfg.AddHostKey(signer)
			var realSSHFallbackHits atomic.Int32
			go func() {
				for {
					c, aErr := sshLn.Accept()
					if aErr != nil {
						return
					}
					sc, chans, reqs, hErr := ssh.NewServerConn(c, sshCfg)
					if hErr != nil {
						_ = c.Close()
						continue
					}
					go ssh.DiscardRequests(reqs)
					for chReq := range chans {
						ch, creqs, _ := chReq.Accept()
						for r := range creqs {
							if r.Type == "exec" {
								realSSHFallbackHits.Add(1)
								_ = r.Reply(true, nil)
								_, _ = io.WriteString(ch, "recovered-via-ssh")
								_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
								break
							}
						}
						_ = ch.Close()
					}
					_ = sc.Close()
				}
			}()
			clientCfg := fmt.Sprintf(
				"Host *\n HostName 127.0.0.1\n Port %d\n User %s\n StrictHostKeyChecking no\n UserKnownHostsFile /dev/null\n",
				sshLn.Addr().(*net.TCPAddr).Port,
				curUser.Username,
			)
			if wErr := os.WriteFile(filepath.Join(instDir, "ssh.config"), []byte(clientCfg), 0o600); wErr == nil {
				dropNextExec.Store(true)
				fbOut, fbErr := svc.Guest(ctx, "printf 'will-drop-vsock'")
				if fbErr != nil || string(fbOut) != "recovered-via-ssh" {
					t.Fatalf("expected seamless SSH fallback on Vsock stream disconnect, got out=%q err=%v", string(fbOut), fbErr)
				}
				if realSSHFallbackHits.Load() != 1 {
					t.Fatalf("expected exactly 1 SSH fallback execution on Vsock disconnect, got %d", realSSHFallbackHits.Load())
				}

				// Also verify end-to-end Guest fallback when workUser is empty (refusing root Vsock exec).
				svc.workUserOverride = &emptyUser
				emptyFbOut, emptyFbErr := svc.Guest(ctx, "printf 'empty-user'")
				svc.workUserOverride = nil
				if emptyFbErr != nil || string(emptyFbOut) != "recovered-via-ssh" {
					t.Fatalf("expected SSH fallback when workUser is empty, got out=%q err=%v", string(emptyFbOut), emptyFbErr)
				}
				if realSSHFallbackHits.Load() != 2 {
					t.Fatalf("expected 2nd SSH fallback execution when workUser is empty, got %d", realSSHFallbackHits.Load())
				}
			}
		}
	}
}
