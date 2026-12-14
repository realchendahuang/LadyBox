//go:build darwin

package vzengine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/creack/pty"
	"golang.org/x/term"

	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/mounts/spec"
	"github.com/sylvinus/agent-vm/internal/netguard"
)

func TestLegacyLimaYAMLMigrationPreservesExistingInstance(t *testing.T) {
	dir := t.TempDir()
	instDir := filepath.Join(dir, "ladybox-test")
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	legacyYAML := `arch: aarch64
cpus: 6
memory: 8GiB
disk: 100GiB
mountType: virtiofs
timezone: America/Los_Angeles
ssh:
  localPort: 54321
user:
  name: devuser
  home: /home/devuser
mounts:
  - location: /tmp/project-a
    mountPoint: /home/devuser/Projects/project-a
    writable: true
additionalDisks:
  - name: userdata-1234abcd
guestIdentity:
  hostname: LAT5450-A7K2M9
  uuid: 11111111-2222-3333-4444-555555555555
  macAddress: 02:11:22:33:44:55
  gatewayMacAddress: 02:aa:bb:cc:dd:ee
`
	if err := os.WriteFile(filepath.Join(instDir, LegacyLimaYAML), []byte(legacyYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := LoadInstanceConfig(instDir)
	if err != nil {
		t.Fatalf("LoadInstanceConfig legacy migration failed: %v", err)
	}
	if cfg.CPUs != 6 || cfg.MemoryBytes != 8<<30 || cfg.DiskBytes != 100<<30 {
		t.Fatalf("unexpected migrated resources: cpus=%d mem=%d disk=%d", cfg.CPUs, cfg.MemoryBytes, cfg.DiskBytes)
	}
	if cfg.WorkUser != "devuser" || cfg.WorkHome != "/home/devuser" || cfg.Timezone != "America/Los_Angeles" {
		t.Fatalf("unexpected migrated user/tz: %+v", cfg)
	}
	if len(cfg.Mounts) != 1 || cfg.Mounts[0].Location != "/tmp/project-a" || !cfg.Mounts[0].Writable {
		t.Fatalf("unexpected migrated mounts: %+v", cfg.Mounts)
	}
	if len(cfg.AdditionalDisks) != 1 || cfg.AdditionalDisks[0] != "userdata-1234abcd" {
		t.Fatalf("unexpected migrated additionalDisks: %+v", cfg.AdditionalDisks)
	}
	if cfg.GuestIdentity == nil || cfg.GuestIdentity.Hostname != "LAT5450-A7K2M9" || cfg.GuestIdentity.MACAddress != "02:11:22:33:44:55" {
		t.Fatalf("unexpected migrated guest identity: %+v", cfg.GuestIdentity)
	}
	if !cfg.Rosetta || !cfg.FastSuspend || !cfg.DirectKernel {
		t.Fatalf("expected macOS native optimizations enabled by default after migration")
	}
	// Verify vz.json was written cleanly.
	if _, err := os.Stat(filepath.Join(instDir, ConfigFile)); err != nil {
		t.Fatalf("expected vz.json created during migration: %v", err)
	}
}

func TestCIDataISOAndSSHKeyGeneration(t *testing.T) {
	home := t.TempDir()
	instDir := filepath.Join(home, "inst1")
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := &InstanceConfig{
		Name:            "inst1",
		WorkUser:        "dev",
		WorkHome:        "/home/dev",
		Timezone:        "America/New_York",
		AdditionalDisks: []string{"userdata-deadbeef"},
		Rosetta:         true,
		FastSuspend:     true,
		DirectKernel:    true,
	}
	cfg.normalize("inst1")

	if err := BuildCIDataISO(instDir, home, cfg, ""); err != nil {
		t.Fatalf("BuildCIDataISO failed: %v", err)
	}
	isoInfo, err := os.Stat(filepath.Join(instDir, CIDataISO))
	if err != nil || isoInfo.Size() == 0 {
		t.Fatalf("expected non-empty cidata.iso, got err=%v", err)
	}
	sshCfg, err := WriteSSHConfig(instDir, home, "dev", 22222)
	if err != nil {
		t.Fatalf("WriteSSHConfig failed: %v", err)
	}
	raw, err := os.ReadFile(sshCfg)
	if err != nil || !strings.Contains(string(raw), "Port 22222") {
		t.Fatalf("unexpected ssh.config: %s", string(raw))
	}
}

func TestMountTagCompatibility(t *testing.T) {
	tag := MountTag("/Users/test/project", "/home/dev/Projects/project")
	if !strings.HasPrefix(tag, "lima-") || len(tag) != len("lima-")+16 {
		t.Fatalf("unexpected mount tag %q", tag)
	}
}

func TestAccountGuestIPAllocation(t *testing.T) {
	ip0, err := AccountGuestIP(0)
	if err != nil || ip0.String() != "192.168.105.100" {
		t.Fatalf("slot 0: %v %v", ip0, err)
	}
	ip5, err := AccountGuestIP(5)
	if err != nil || ip5.String() != "192.168.105.105" {
		t.Fatalf("slot 5: %v %v", ip5, err)
	}
	if _, err := AccountGuestIP(200); err == nil {
		t.Fatalf("expected out-of-range slot error")
	}
}

func TestEngineListAndInspect(t *testing.T) {
	home := t.TempDir()
	eng := NewEngine(home, home)
	instDir := filepath.Join(home, "vm-a")
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := SaveInstanceConfig(instDir, &InstanceConfig{Name: "vm-a", CPUs: 4, MemoryBytes: 4 << 30}); err != nil {
		t.Fatal(err)
	}
	list, err := eng.List(context.Background())
	if err != nil || len(list) != 1 || list[0].Name != "vm-a" || list[0].Status != "Stopped" {
		t.Fatalf("unexpected List result: %+v err=%v", list, err)
	}
}

func TestResolveImageCacheDir(t *testing.T) {
	home := filepath.Join(t.TempDir(), "lima")

	t.Run("default_ignores_legacy_lima_cache_home", func(t *testing.T) {
		t.Setenv("LADYBOX_IMAGE_CACHE_DIR", "")
		t.Setenv("CAGE_LIMA_CACHE_DIR", "")
		t.Setenv("LIMA_CACHE_HOME", "/should/not/be/used")
		if got, want := resolveImageCacheDir(home), filepath.Join(home, "_cache"); got != want {
			t.Fatalf("resolveImageCacheDir = %q, want %q", got, want)
		}
	})

	t.Run("falls_back_to_cage_lima_cache_dir", func(t *testing.T) {
		t.Setenv("LADYBOX_IMAGE_CACHE_DIR", "")
		t.Setenv("CAGE_LIMA_CACHE_DIR", " /custom/legacy-cache ")
		if got, want := resolveImageCacheDir(home), "/custom/legacy-cache"; got != want {
			t.Fatalf("resolveImageCacheDir = %q, want %q", got, want)
		}
	})

	t.Run("ladybox_image_cache_dir_takes_precedence", func(t *testing.T) {
		t.Setenv("LADYBOX_IMAGE_CACHE_DIR", " /custom/ladybox-cache ")
		t.Setenv("CAGE_LIMA_CACHE_DIR", "/custom/legacy-cache")
		if got, want := resolveImageCacheDir(home), "/custom/ladybox-cache"; got != want {
			t.Fatalf("resolveImageCacheDir = %q, want %q", got, want)
		}
	})
}

func startMockVsockPTYAgent(t *testing.T, instDir string, vsockConnectHits *atomic.Int32) func() {
	t.Helper()
	haSock := filepath.Join(instDir, HostAgentSock)
	_ = os.Remove(haSock)
	ln, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatalf("listen mock ha.sock: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/vz/status", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"instance":"vm1","pid":1,"running":true,"ssh_local_port":22222,"vsock_ready":true}`))
	})
	mux.HandleFunc("/v1/vsock/connect", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("port") != "9003" {
			http.Error(w, "unexpected port", http.StatusBadGateway)
			return
		}
		if vsockConnectHits != nil {
			vsockConnectHits.Add(1)
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", http.StatusInternalServerError)
			return
		}
		conn, bufRW, err := hj.Hijack()
		if err != nil {
			return
		}
		_, _ = bufRW.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ladybox-vsock\r\n\r\n")
		_ = bufRW.Flush()
		_ = guestd.ServePTYConn(r.Context(), conn)
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	return func() {
		_ = srv.Close()
		_ = ln.Close()
		_ = os.Remove(haSock)
	}
}

func TestEngineShellPrefersNativeVsockPTYAndRestoresRawTTY(t *testing.T) {
	// Short /tmp root so macOS Unix domain socket path stays well below 104 bytes.
	shortHome, err := os.MkdirTemp("/tmp", "vzshell-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortHome) })

	curUser, err := user.Current()
	if err != nil || curUser == nil || curUser.Username == "" {
		t.Skip("current OS user unavailable")
	}

	instDir := filepath.Join(shortHome, "vm1")
	workDir := filepath.Join(shortHome, "work dir")
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		t.Fatal(err)
	}
	realWorkDir, _ := filepath.EvalSymlinks(workDir)
	if realWorkDir == "" {
		realWorkDir = workDir
	}

	if err := SaveInstanceConfig(instDir, &InstanceConfig{
		Name:         "vm1",
		CPUs:         2,
		MemoryBytes:  2 << 30,
		WorkUser:     curUser.Username,
		WorkHome:     curUser.HomeDir,
		SSHLocalPort: 22222,
	}); err != nil {
		t.Fatal(err)
	}
	if err := WritePIDFile(filepath.Join(instDir, HostAgentPID), os.Getpid()); err != nil {
		t.Fatal(err)
	}

	var hits atomic.Int32
	stopMock := startMockVsockPTYAgent(t, instDir, &hits)
	defer stopMock()

	t.Setenv("COLORTERM", "truecolor-test")

	ptmx, tty, err := pty.Open()
	if err != nil {
		t.Fatalf("pty.Open: %v", err)
	}
	defer ptmx.Close()
	defer tty.Close()
	_ = pty.Setsize(ptmx, &pty.Winsize{Cols: 132, Rows: 43})

	beforeTermState, err := term.GetState(int(tty.Fd()))
	if err != nil {
		t.Fatalf("term.GetState before Shell: %v", err)
	}

	outBuf := &bytes.Buffer{}
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		buf := make([]byte, 4096)
		for {
			n, rerr := ptmx.Read(buf)
			if n > 0 {
				outBuf.Write(buf[:n])
			}
			if rerr != nil {
				return
			}
		}
	}()

	eng := NewEngine(shortHome, shortHome)
	code, err := eng.Shell(context.Background(), "vm1", ShellRequest{
		Workdir:     realWorkDir,
		Args:        []string{"sh", "-c", `printf 'WD=%s|CT=%s|SZ=%s\n' "$(pwd -P)" "$COLORTERM" "$(stty size)"; exit 7`},
		Stdin:       tty,
		Stdout:      tty,
		Interactive: true,
	})
	if err != nil {
		t.Fatalf("Engine.Shell via vsock PTY failed: %v", err)
	}
	if code != 7 {
		t.Fatalf("exit code = %d, want 7", code)
	}
	if hits.Load() != 1 {
		t.Fatalf("vsock PTY connect hits = %d, want 1", hits.Load())
	}

	// Verify terminal state was restored out of raw mode after Shell returned.
	afterTermState, err := term.GetState(int(tty.Fd()))
	if err != nil {
		t.Fatalf("term.GetState after Shell: %v", err)
	}
	if *afterTermState != *beforeTermState {
		t.Fatalf("terminal state was not restored after raw mode")
	}

	_ = tty.Close()
	_ = ptmx.Close()
	<-readDone

	gotOut := outBuf.String()
	if !strings.Contains(gotOut, "WD="+realWorkDir) || !strings.Contains(gotOut, "CT=truecolor-test") || !strings.Contains(gotOut, "SZ=43 132") {
		t.Fatalf("unexpected vsock PTY shell output: %q", gotOut)
	}
}

func TestEngineShellEmptyUserGuardAndSSHFallbacks(t *testing.T) {
	shortHome, err := os.MkdirTemp("/tmp", "vzfb-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortHome) })

	instDir := filepath.Join(shortHome, "vm-fb")
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := SaveInstanceConfig(instDir, &InstanceConfig{
		Name:         "vm-fb",
		WorkUser:     "devuser",
		WorkHome:     "/home/devuser",
		SSHLocalPort: 23456,
	}); err != nil {
		t.Fatal(err)
	}
	if err := WritePIDFile(filepath.Join(instDir, HostAgentPID), os.Getpid()); err != nil {
		t.Fatal(err)
	}

	// 1. Empty user MUST NEVER dial vsock PTY (prevents root shell).
	var vsockHits atomic.Int32
	stopMock := startMockVsockPTYAgent(t, instDir, &vsockHits)
	haSock := filepath.Join(instDir, HostAgentSock)
	if _, handled, _ := tryShellViaVsockPTY(context.Background(), haSock, "   ", "true", ShellRequest{Interactive: true}); handled {
		t.Fatalf("expected tryShellViaVsockPTY to refuse empty workUser")
	}
	if vsockHits.Load() != 0 {
		t.Fatalf("expected 0 vsock hits when workUser is empty, got %d", vsockHits.Load())
	}
	stopMock()

	// Install fake ssh binary earlier in PATH to verify seamless fallback.
	binDir := filepath.Join(shortHome, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fakeSSH := filepath.Join(binDir, "ssh")
	sshScript := "#!/bin/sh\nprintf 'FAKE_SSH:%s\\n' \"$*\"\nexit 42\n"
	if err := os.WriteFile(fakeSSH, []byte(sshScript), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	eng := NewEngine(shortHome, shortHome)

	// 2. Fallback to ssh when ha.sock is unavailable / vsock dial fails.
	var out1 bytes.Buffer
	code1, err := eng.Shell(context.Background(), "vm-fb", ShellRequest{
		Workdir:     "/workspace/app",
		Args:        []string{"echo", "hello world"},
		Stdout:      &out1,
		Interactive: true,
	})
	if err != nil || code1 != 42 {
		t.Fatalf("fallback ssh when ha.sock absent: code=%d err=%v", code1, err)
	}
	if !strings.Contains(out1.String(), "FAKE_SSH:") || !strings.Contains(out1.String(), "devuser@127.0.0.1") {
		t.Fatalf("unexpected fake ssh output: %q", out1.String())
	}

	// 3. Fallback to ssh when MakeRaw fails on interactive TTY.
	stopMock2 := startMockVsockPTYAgent(t, instDir, &vsockHits)
	defer stopMock2()

	ptmx, tty, err := pty.Open()
	if err != nil {
		t.Fatalf("pty.Open: %v", err)
	}
	defer ptmx.Close()
	defer tty.Close()

	origMakeRaw := termMakeRaw
	termMakeRaw = func(fd int) (*term.State, error) {
		return nil, errors.New("simulated MakeRaw failure")
	}
	defer func() { termMakeRaw = origMakeRaw }()

	var out2 bytes.Buffer
	code2, err := eng.Shell(context.Background(), "vm-fb", ShellRequest{
		Args:        []string{"id"},
		Stdin:       tty,
		Stdout:      &out2,
		Interactive: true,
	})
	if err != nil || code2 != 42 || !strings.Contains(out2.String(), "FAKE_SSH:") {
		t.Fatalf("expected MakeRaw failure to fall back to ssh: code=%d err=%v out=%q", code2, err, out2.String())
	}
	if vsockHits.Load() != 0 {
		t.Fatalf("expected MakeRaw failure to fall back before vsock dial, hits=%d", vsockHits.Load())
	}

	// 4. Non-TTY piped Stdin (e.g. `sudo tic -x -` or `bash -s`) uses ssh pipe path directly.
	var out3 bytes.Buffer
	code3, err := eng.Shell(context.Background(), "vm-fb", ShellRequest{
		Args:        []string{"cat"},
		Stdin:       strings.NewReader("piped-payload\n"),
		Stdout:      &out3,
		Stderr:      &out3,
		Interactive: false,
	})
	if err != nil || code3 != 42 || vsockHits.Load() != 0 {
		t.Fatalf("expected piped non-TTY stdin to use ssh pipe path: code=%d err=%v hits=%d", code3, err, vsockHits.Load())
	}

	// 5. Live SIGWINCH propagates ptyConn.Resize to remote PTY.
	termMakeRaw = origMakeRaw
	curUser, uErr := user.Current()
	if uErr == nil && curUser != nil && curUser.Username != "" {
		_ = SaveInstanceConfig(instDir, &InstanceConfig{
			Name:     "vm-fb",
			WorkUser: curUser.Username,
			WorkHome: curUser.HomeDir,
		})
		ptmxW, ttyW, pErr := pty.Open()
		if pErr == nil {
			defer ptmxW.Close()
			defer ttyW.Close()
			_ = pty.Setsize(ptmxW, &pty.Winsize{Cols: 90, Rows: 25})

			var winchOut bytes.Buffer
			readyOnce := make(chan struct{})
			var signaled atomic.Bool
			drainDone := make(chan struct{})
			go func() {
				defer close(drainDone)
				buf := make([]byte, 2048)
				for {
					n, rerr := ptmxW.Read(buf)
					if n > 0 {
						winchOut.Write(buf[:n])
						if !signaled.Load() && strings.Contains(winchOut.String(), "READY_WINCH") {
							if signaled.CompareAndSwap(false, true) {
								close(readyOnce)
							}
						}
					}
					if rerr != nil {
						return
					}
				}
			}()

			stopWinch := make(chan struct{})
			winchDone := make(chan struct{})
			go func() {
				defer close(winchDone)
				select {
				case <-readyOnce:
				case <-stopWinch:
					return
				case <-time.After(2 * time.Second):
				}
				select {
				case <-stopWinch:
					return
				default:
				}
				_ = pty.Setsize(ptmxW, &pty.Winsize{Cols: 148, Rows: 52})
				_ = syscall.Kill(os.Getpid(), syscall.SIGWINCH)
			}()

			codeW, wErr := eng.Shell(context.Background(), "vm-fb", ShellRequest{
				Args: []string{"sh", "-c", `
printf 'READY_WINCH\n'
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  sz=$(stty size 2>/dev/null || true)
  case "$sz" in
    *"52 148"*) printf 'RESIZED=%s\n' "$sz"; exit 0 ;;
  esac
  sleep 0.05
done
printf 'TIMEOUT_SZ=%s\n' "$(stty size 2>/dev/null || true)"
exit 9
`},
				Stdin:       ttyW,
				Stdout:      ttyW,
				Interactive: true,
			})
			close(stopWinch)
			<-winchDone
			_ = ttyW.Close()
			_ = ptmxW.Close()
			<-drainDone
			if wErr != nil || codeW != 0 || !strings.Contains(winchOut.String(), "RESIZED=52 148") {
				t.Fatalf("SIGWINCH resize propagation failed: code=%d err=%v out=%q", codeW, wErr, winchOut.String())
			}
		}
	}
}

func TestEngineShellNonTTYExecV2FastPathAndLegacyFallback(t *testing.T) {
	shortHome, err := os.MkdirTemp("/tmp", "vzx2-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortHome) })

	curUser, err := user.Current()
	if err != nil || curUser == nil || curUser.Username == "" {
		t.Skip("current OS user unavailable")
	}

	instDir := filepath.Join(shortHome, "vm-x2")
	workDir := filepath.Join(shortHome, "proj")
	_ = os.MkdirAll(instDir, 0o700)
	_ = os.MkdirAll(workDir, 0o755)
	realWorkDir, _ := filepath.EvalSymlinks(workDir)
	if realWorkDir == "" {
		realWorkDir = workDir
	}

	if err := SaveInstanceConfig(instDir, &InstanceConfig{
		Name:         "vm-x2",
		WorkUser:     curUser.Username,
		WorkHome:     curUser.HomeDir,
		SSHLocalPort: 24567,
	}); err != nil {
		t.Fatal(err)
	}
	if err := WritePIDFile(filepath.Join(instDir, HostAgentPID), os.Getpid()); err != nil {
		t.Fatal(err)
	}

	// Fake ssh in PATH: must NOT be called when exec_v2 is supported, MUST be called on legacy fallback.
	binDir := filepath.Join(shortHome, "bin")
	_ = os.MkdirAll(binDir, 0o755)
	var sshMarkerPath = filepath.Join(shortHome, "ssh-called.txt")
	fakeSSH := filepath.Join(binDir, "ssh")
	sshScript := "#!/bin/sh\ncat > " + sshMarkerPath + "\nprintf 'LEGACY_SSH_FALLBACK'\nexit 19\n"
	if err := os.WriteFile(fakeSSH, []byte(sshScript), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	// Start mock ha.sock serving live guestd.ServeStream over SCM_RIGHTS on port 9001.
	var advertiseExecV2 atomic.Bool
	advertiseExecV2.Store(true)
	var rpcHits atomic.Int32

	bridge := NewVsockBridge(nil, nil)
	defer bridge.Close()
	bridge.dialFDFn = func(ctx context.Context, port uint32) (int, error) {
		if port != VsockPortRPC {
			return -1, errors.New("unexpected vsock port")
		}
		rpcHits.Add(1)
		sp, spErr := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
		if spErr != nil {
			return -1, spErr
		}
		syscall.CloseOnExec(sp[0])
		syscall.CloseOnExec(sp[1])
		srvFile := os.NewFile(uintptr(sp[1]), "srv")
		srvConn, fcErr := net.FileConn(srvFile)
		_ = srvFile.Close()
		if fcErr != nil {
			_ = syscall.Close(sp[0])
			return -1, fcErr
		}
		if advertiseExecV2.Load() {
			go func() {
				defer srvConn.Close()
				_ = guestd.ServeStream(context.Background(), srvConn, srvConn)
			}()
		} else {
			go serveMockGuestdNDJSON(srvConn, func(req guestd.Request) (any, error) {
				if req.Method == "ping" {
					// Legacy ws-sessiond without Capabilities ("exec_v2")
					return guestd.PingResult{Protocol: 1, Version: "0.1.0-legacy", PID: 99}, nil
				}
				return nil, errors.New("unexpected method")
			})
		}
		return sp[0], nil
	}

	haSock := filepath.Join(instDir, HostAgentSock)
	ln, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/vz/status", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"instance":"vm-x2","pid":1,"running":true,"ssh_local_port":24567,"vsock_ready":true}`))
	})
	mux.HandleFunc("/v1/vsock/connect", bridge.HandleConnectHTTP)
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	eng := NewEngine(shortHome, shortHome)

	// 1. Modern ws-sessiond (exec_v2): piped Stdin + Stdout + Stderr + Workdir executes via AF_VSOCK:9001 with ZERO ssh fork!
	var stdout, stderr bytes.Buffer
	code, err := eng.Shell(context.Background(), "vm-x2", ShellRequest{
		Workdir: realWorkDir,
		Args:    []string{"sh", "-c", `in=$(cat); printf 'OUT:%s:%s' "$(pwd -P)" "$in"; printf 'ERR_MSG' >&2; exit 5`},
		Stdin:   strings.NewReader("probe-payload"),
		Stdout:  &stdout,
		Stderr:  &stderr,
	})
	if err != nil || code != 5 {
		t.Fatalf("exec_v2 Shell = (code=%d, err=%v), want (5, nil)", code, err)
	}
	if stdout.String() != "OUT:"+realWorkDir+":probe-payload" || stderr.String() != "ERR_MSG" {
		t.Fatalf("exec_v2 output mismatch: stdout=%q stderr=%q", stdout.String(), stderr.String())
	}
	if _, statErr := os.Stat(sshMarkerPath); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected external ssh NOT to be invoked when exec_v2 is supported")
	}

	// 2. Legacy ws-sessiond (no exec_v2 capability): seamlessly falls back to ssh with intact Stdin!
	advertiseExecV2.Store(false)
	var fbOut bytes.Buffer
	codeFB, errFB := eng.Shell(context.Background(), "vm-x2", ShellRequest{
		Args:   []string{"cat"},
		Stdin:  strings.NewReader("preserved-stdin-for-ssh"),
		Stdout: &fbOut,
		Stderr: &fbOut,
	})
	if errFB != nil || codeFB != 19 || fbOut.String() != "LEGACY_SSH_FALLBACK" {
		t.Fatalf("legacy fallback failed: code=%d err=%v out=%q", codeFB, errFB, fbOut.String())
	}
	gotSSHStdin, _ := os.ReadFile(sshMarkerPath)
	if string(gotSSHStdin) != "preserved-stdin-for-ssh" {
		t.Fatalf("expected full Stdin preserved on ssh fallback, got %q", string(gotSSHStdin))
	}
}

func TestColdBootInitScriptKernelCmdlineAndBaseKernelBackfill(t *testing.T) {
	// 1. Validate DirectKernel cmdline normalization & flags.
	cmd := normalizeDirectKernelCmdline("root=PARTUUID=1234 rw console=hvc0 quiet", "PARTUUID=1234")
	for _, flag := range []string{"loglevel=3", "systemd.show_status=auto", "rd.udev.log_level=3", "audit=0", "nowatchdog"} {
		if !strings.Contains(cmd, flag) {
			t.Fatalf("normalized cmdline %q missing %q", cmd, flag)
		}
	}
	// Idempotent second pass must not duplicate flags.
	if cmd2 := normalizeDirectKernelCmdline(cmd, "PARTUUID=1234"); cmd2 != cmd {
		t.Fatalf("normalizeDirectKernelCmdline not idempotent: %q != %q", cmd2, cmd)
	}

	// 2. Validate buildColdBootInstanceInitScript bash syntax, brand neutrality, and required steps.
	cfg := &InstanceConfig{
		Name:            "ws-proj",
		WorkUser:        "dev",
		WorkHome:        "/home/dev",
		BrowserUser:     "webuser",
		BrowserHome:     "/home/webuser",
		AdditionalDisks: []string{"userdata-1a2b3c4d"},
		Rosetta:         true,
	}
	script := buildColdBootInstanceInitScript(cfg)
	if strings.Contains(strings.ToLower(script), "ladybox") || strings.Contains(script, "lb-") {
		t.Fatalf("cold-boot init script leaked brand identifier:\n%s", script)
	}
	for _, must := range []string{
		"/dev/disk/by-label/lima-userdata-1a2b3c4d",
		"/dev/disk/by-id/virtio-lima-userdata-1a2b3c4d",
		"blkid -p \"$real_dev\"",
		"[ \"$probe_rc\" -eq 2 ] && [ -z \"$probe_out\" ]",
		"mkfs.ext4 -L",
		"/etc/workbench/userdata-homes.env",
		"mount --bind",
		"/mnt/rosetta",
		"/etc/cloud/cloud-init.disabled",
	} {
		if !strings.Contains(script, must) {
			t.Fatalf("cold-boot init script missing %q", must)
		}
	}
	if strings.Contains(script, "mkfs.ext4 -F") {
		t.Fatalf("cold-boot init script must never pass destructive -F to mkfs.ext4:\n%s", script)
	}
	// Verify by-label check strictly precedes by-id probing so partitioned disks with LABEL on vdb1 mount safely without probing whole disk.
	idxByLabel := strings.Index(script, "[ -b /dev/disk/by-label/lima-userdata-1a2b3c4d ]")
	idxByID := strings.Index(script, "[ -b /dev/disk/by-id/virtio-lima-userdata-1a2b3c4d ]")
	if idxByLabel < 0 || idxByID < 0 || idxByLabel >= idxByID {
		t.Fatalf("expected by-label check (%d) to strictly precede by-id fallback (%d)", idxByLabel, idxByID)
	}
	if !strings.Contains(script, "as_root mkdir -p -- /mnt/lima-userdata-1a2b3c4d") {
		t.Fatalf("expected mkdir -- for userdata mount in cold-boot script")
	}
	// Verify fstab(5) escaping on cold-boot script for mounts with spaces/tabs/backslashes.
	spaceCfg := &InstanceConfig{
		Name:     "space-vm",
		WorkUser: "dev",
		WorkHome: "/home/dev",
		Mounts: []spec.Mount{{
			Location:   "/Users/tester/My Dir",
			MountPoint: `/home/dev/Projects/My Dir\Sub` + "\t1",
			Writable:   true,
		}},
	}
	spaceScript := buildColdBootInstanceInitScript(spaceCfg)
	wantEscaped := `/home/dev/Projects/My\040Dir\134Sub\0111`
	if !strings.Contains(spaceScript, wantEscaped) {
		t.Fatalf("expected fstab(5)-escaped mount point %q in cold-boot script:\n%s", wantEscaped, spaceScript)
	}
	shCheck := exec.Command("bash", "-n")
	shCheck.Stdin = strings.NewReader(script)
	if out, err := shCheck.CombinedOutput(); err != nil {
		t.Fatalf("buildColdBootInstanceInitScript invalid bash syntax: %v\n%s", err, out)
	}

	// Behavioral verification of userdata anti-misformatting guard across all 5 disk states:
	// (a) existing by-label (e.g. partition vdb1), (b) partitioned whole disk (-part1 / PTTYPE=gpt),
	// (c) blkid error rc=4/127, (d) unlabeled ext4 whole disk, (e) verified blank raw disk (rc=2, out="").
	t.Run("userdata_disk_never_formats_partitioned_or_errored_devices", func(t *testing.T) {
		runProbeCase := func(name string, hasByLabel, hasPartNode bool, blkidRC int, blkidOut, fsType string) (mounted string, mkfsCalled, e2labelCalled bool) {
			t.Helper()
			box := t.TempDir()
			logFile := filepath.Join(box, "actions.log")
			fakeRoot := filepath.Join(box, "root")
			_ = os.MkdirAll(filepath.Join(fakeRoot, "dev/disk/by-label"), 0o755)
			_ = os.MkdirAll(filepath.Join(fakeRoot, "dev/disk/by-id"), 0o755)
			_ = os.MkdirAll(filepath.Join(fakeRoot, "etc"), 0o755)

			// Extract the exact userdata disk probe + mount block and adapt device/mount paths for host sh.
			adapted := script
			if startIdx := strings.Index(adapted, "as_root udevadm settle"); startIdx >= 0 {
				adapted = adapted[startIdx:]
			}
			adapted = strings.ReplaceAll(adapted, "/dev/disk/", fakeRoot+"/dev/disk/")
			adapted = strings.ReplaceAll(adapted, "/mnt/lima-userdata-1a2b3c4d", fakeRoot+"/mnt/lima-userdata-1a2b3c4d")
			adapted = strings.ReplaceAll(adapted, "/etc/fstab", fakeRoot+"/etc/fstab")
			adapted = strings.ReplaceAll(adapted, "[ -b ", "[ -e ")

			byIDFile := filepath.Join(fakeRoot, "dev/disk/by-id/virtio-lima-userdata-1a2b3c4d")
			_ = os.WriteFile(byIDFile, nil, 0o600)
			if hasByLabel {
				_ = os.WriteFile(filepath.Join(fakeRoot, "dev/disk/by-label/lima-userdata-1a2b3c4d"), nil, 0o600)
			}
			if hasPartNode {
				_ = os.WriteFile(byIDFile+"-part1", nil, 0o600)
			}

			fakeBin := filepath.Join(box, "bin")
			_ = os.MkdirAll(fakeBin, 0o755)
			_ = os.WriteFile(filepath.Join(fakeBin, "mkfs.ext4"), []byte("#!/bin/sh\nprintf 'MKFS:%s\\n' \"$*\" >> \"$ACTION_LOG\"\n"), 0o755)

			harness := `#!/bin/sh
set -eu
as_root() { "$@"; }
udevadm() { return 0; }
mountpoint() { return 1; }
readlink() { printf '%s\n' "$2"; }
e2label() { printf 'E2LABEL:%s\n' "$*" >> "$ACTION_LOG"; return 0; }
mount() {
  if [ "$1" = "-o" ]; then
    printf 'MOUNT:%s\n' "$3" >> "$ACTION_LOG"
  fi
  return 0
}
blkid() {
  case "$*" in
    *"-s TYPE"*) printf '%s\n' "$MOCK_FS_TYPE"; return 0 ;;
    *"-s LABEL"*) printf '\n'; return 0 ;;
    *)
      [ -z "$MOCK_BLKID_OUT" ] || printf '%s\n' "$MOCK_BLKID_OUT"
      return "$MOCK_BLKID_RC"
      ;;
  esac
}
` + adapted
			// Truncate before rosetta/userdata-homes section so we test disk probe + mount cleanly.
			if cutIdx := strings.Index(harness, "if mountpoint -q "+fakeRoot+"/mnt/lima-userdata-1a2b3c4d 2>/dev/null; then\n  ud_mnt="); cutIdx > 0 {
				harness = harness[:cutIdx]
			}
			cmd := exec.Command("/bin/sh", "-c", harness)
			cmd.Env = append(os.Environ(),
				"PATH="+fakeBin+string(os.PathListSeparator)+os.Getenv("PATH"),
				"ACTION_LOG="+logFile,
				"MOCK_BLKID_RC="+strconv.Itoa(blkidRC),
				"MOCK_BLKID_OUT="+blkidOut,
				"MOCK_FS_TYPE="+fsType,
			)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("case %s failed: %v\n%s", name, err, out)
			}
			rawActions, _ := os.ReadFile(logFile)
			for _, line := range strings.Split(strings.TrimSpace(string(rawActions)), "\n") {
				switch {
				case strings.HasPrefix(line, "MKFS:"):
					mkfsCalled = true
				case strings.HasPrefix(line, "E2LABEL:"):
					e2labelCalled = true
				case strings.HasPrefix(line, "MOUNT:"):
					mounted = strings.TrimPrefix(line, "MOUNT:")
				}
			}
			return mounted, mkfsCalled, e2labelCalled
		}

		// Case A: by-label exists (e.g. partitioned /dev/vdb1) -> mounts by-label, NEVER runs mkfs or e2label!
		mnt, mkfs, relabel := runProbeCase("existing_by_label", true, true, 0, `PTTYPE="gpt"`, "")
		if mkfs || relabel || !strings.HasSuffix(mnt, "/dev/disk/by-label/lima-userdata-1a2b3c4d") {
			t.Fatalf("existing_by_label: mnt=%q mkfs=%v relabel=%v", mnt, mkfs, relabel)
		}
		// Case B1: partition node (-part1) exists without label -> NEVER runs mkfs!
		mnt, mkfs, _ = runProbeCase("partition_node_present", false, true, 2, "", "")
		if mkfs || mnt != "" {
			t.Fatalf("partition_node_present must never format: mnt=%q mkfs=%v", mnt, mkfs)
		}
		// Case B2: whole disk has GPT partition header (blkid -p rc=0, PTTYPE=gpt, TYPE="") -> NEVER runs mkfs!
		mnt, mkfs, _ = runProbeCase("gpt_table_only", false, false, 0, `PTTYPE="gpt"`, "")
		if mkfs || mnt != "" {
			t.Fatalf("gpt_table_only must never format: mnt=%q mkfs=%v", mnt, mkfs)
		}
		// Case C: blkid fails with permission/I/O error (rc=4) -> NEVER runs mkfs!
		mnt, mkfs, _ = runProbeCase("blkid_io_error_rc4", false, false, 4, "", "")
		if mkfs || mnt != "" {
			t.Fatalf("blkid_io_error_rc4 must never format: mnt=%q mkfs=%v", mnt, mkfs)
		}
		// Case D: whole disk already ext4 without label -> runs e2label + mounts, NEVER runs mkfs!
		mnt, mkfs, relabel = runProbeCase("unlabeled_ext4", false, false, 0, `TYPE="ext4"`, "ext4")
		if mkfs || !relabel || !strings.HasSuffix(mnt, "/dev/disk/by-id/virtio-lima-userdata-1a2b3c4d") {
			t.Fatalf("unlabeled_ext4: mnt=%q mkfs=%v relabel=%v", mnt, mkfs, relabel)
		}
		// Case E: verified blank unpartitioned raw disk (rc=2, empty output) -> formats & mounts!
		mnt, mkfs, _ = runProbeCase("verified_blank_raw_disk", false, false, 2, "", "")
		if !mkfs || !strings.HasSuffix(mnt, "/dev/disk/by-id/virtio-lima-userdata-1a2b3c4d") {
			t.Fatalf("verified_blank_raw_disk: expected mkfs + mount, got mnt=%q mkfs=%v", mnt, mkfs)
		}
	})

	// 3. Validate atomic backfill of missing ../base/kernel/ from a workspace instance.
	home := t.TempDir()
	baseDir := filepath.Join(home, "base")
	wsDir := filepath.Join(home, "workspace-1")
	_ = os.MkdirAll(baseDir, 0o700)
	_ = os.MkdirAll(filepath.Join(wsDir, KernelDir), 0o700)
	_ = SaveInstanceConfig(baseDir, &InstanceConfig{Name: "base", DirectKernel: true})

	vml := bytes.Repeat([]byte("VMLINUZ"), 1024)
	ird := bytes.Repeat([]byte("INITRD"), 1024)
	_ = os.WriteFile(filepath.Join(wsDir, KernelDir, KernelVmlinuz), vml, 0o600)
	_ = os.WriteFile(filepath.Join(wsDir, KernelDir, KernelInitrd), ird, 0o600)
	vSum, _ := fileSHA256(filepath.Join(wsDir, KernelDir, KernelVmlinuz))
	iSum, _ := fileSHA256(filepath.Join(wsDir, KernelDir, KernelInitrd))
	metaRaw := `{"kernel_version":"6.12.0-arm64","root_device":"PARTUUID=abcd","cmdline":"` + formatDirectKernelCmdline("PARTUUID=abcd") + `","vmlinuz_sha256":"` + vSum + `","initrd_sha256":"` + iSum + `"}`
	_ = os.WriteFile(filepath.Join(wsDir, KernelDir, KernelMetaFile), []byte(metaRaw), 0o600)

	backfillBaseKernelIfMissing(context.Background(), home, wsDir, nil)

	gotMeta, err := loadVerifiedKernelMeta(
		filepath.Join(baseDir, KernelDir, KernelMetaFile),
		filepath.Join(baseDir, KernelDir, KernelVmlinuz),
		filepath.Join(baseDir, KernelDir, KernelInitrd),
	)
	if err != nil || gotMeta.KernelVersion != "6.12.0-arm64" {
		t.Fatalf("expected ../base/kernel/ atomically backfilled and verified, got meta=%+v err=%v", gotMeta, err)
	}
}

func TestEnsureGuestSessiondViaRPCHotUpgradeAndReconnect(t *testing.T) {
	binPayload := []byte("\x7fELF-mock-upgraded-ws-sessiond")
	unitPayload := wsSessiondServiceUnit

	var currentPID atomic.Int32
	currentPID.Store(101)
	var writtenBin atomic.Value
	var writtenUnit atomic.Value
	writtenBin.Store([]byte("stale"))
	writtenUnit.Store([]byte("stale-unit"))

	rpc := newPersistentVsockRPC(func(ctx context.Context) (net.Conn, error) {
		c, s := net.Pipe()
		pidSnap := int(currentPID.Load())
		go serveMockGuestdNDJSON(s, func(req guestd.Request) (any, error) {
			switch req.Method {
			case "ping":
				return guestd.PingResult{
					Protocol:     1,
					Version:      "0.1.8",
					PID:          pidSnap,
					Capabilities: []string{guestd.CapExecV2, guestd.CapFileWriteAtomic, guestd.CapMaintBridge},
				}, nil
			case "file.write_atomic":
				var wr guestd.FileWriteAtomicRequest
				if err := json.Unmarshal(req.Params, &wr); err != nil {
					return nil, err
				}
				switch wr.Path {
				case "/usr/local/libexec/ws-sessiond":
					writtenBin.Store(append([]byte(nil), wr.Data...))
				case "/etc/systemd/system/ws-sessiond.service":
					writtenUnit.Store(append([]byte(nil), wr.Data...))
				default:
					return nil, errors.New("unexpected atomic write path")
				}
				sum := sha256.Sum256(wr.Data)
				return guestd.FileWriteAtomicResult{
					Bytes:  len(wr.Data),
					SHA256: hex.EncodeToString(sum[:]),
				}, nil
			case "exec":
				var er guestd.ExecRequest
				_ = json.Unmarshal(req.Params, &er)
				if strings.Contains(er.Script, "sha256sum /usr/local/libexec/ws-sessiond") {
					bSum := sha256.Sum256(writtenBin.Load().([]byte))
					uSum := sha256.Sum256(writtenUnit.Load().([]byte))
					return guestd.ExecResult{
						Code:   0,
						Stdout: []byte(hex.EncodeToString(bSum[:]) + "\n" + hex.EncodeToString(uSum[:]) + "\n"),
					}, nil
				}
				if strings.Contains(er.Script, "systemctl restart ws-sessiond.service") {
					currentPID.Store(202)
					return guestd.ExecResult{Code: 0}, nil
				}
				return guestd.ExecResult{Code: 0}, nil
			default:
				return nil, errors.New("unknown method")
			}
		})
		return c, nil
	})
	defer rpc.Close()

	if err := ensureGuestSessiondViaRPC(context.Background(), rpc, binPayload, unitPayload, nil); err != nil {
		t.Fatalf("ensureGuestSessiondViaRPC failed: %v", err)
	}
	if !bytes.Equal(writtenBin.Load().([]byte), binPayload) {
		t.Fatalf("binary not updated atomically")
	}
	if string(writtenUnit.Load().([]byte)) != unitPayload {
		t.Fatalf("systemd unit not updated atomically")
	}
	var pingAfter guestd.PingResult
	if err := rpc.Call(context.Background(), "ping", nil, &pingAfter); err != nil || pingAfter.PID != 202 {
		t.Fatalf("expected rpc reconnected to restarted PID 202, got %+v (err=%v)", pingAfter, err)
	}
}

func TestColdBootSSHBootstrapHoldsBootstrappingGateUntilInitCompletes(t *testing.T) {
	home := t.TempDir()
	instDir := filepath.Join(home, "vm-cold-ssh")
	_ = os.MkdirAll(instDir, 0o700)
	_ = os.WriteFile(filepath.Join(instDir, SSHConfig), []byte("Host 127.0.0.1\n"), 0o600)

	// Start a mock SSH banner listener so sshReady(ctx, port) returns true while AF_VSOCK:9001 is unreachable.
	sshLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer sshLn.Close()
	go func() {
		for {
			c, aErr := sshLn.Accept()
			if aErr != nil {
				return
			}
			_, _ = c.Write([]byte("SSH-2.0-OpenSSH_9.6\r\n"))
			_ = c.Close()
		}
	}()
	sshPort := sshLn.Addr().(*net.TCPAddr).Port

	// Fake ssh records when the cold-boot init script runs and blocks until test releases the gate.
	binDir := filepath.Join(home, "bin")
	_ = os.MkdirAll(binDir, 0o755)
	enteredPath := filepath.Join(home, "ssh-init-entered")
	releasePath := filepath.Join(home, "ssh-init-release")
	donePath := filepath.Join(home, "ssh-init-done")
	fakeSSH := filepath.Join(binDir, "ssh")
	// Fail ws-sessiond binary upload (exit 1 when stdin is non-empty or args mention install) so it exercises pure SSH initScript path deterministically.
	sshScript := `#!/bin/sh
case "$*" in
  *"/tmp/.ws-sessiond."*) exit 1 ;;
esac
touch ` + enteredPath + `
while [ ! -e ` + releasePath + ` ]; do sleep 0.02; done
touch ` + donePath + `
exit 0
`
	if err := os.WriteFile(fakeSSH, []byte(sshScript), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	machine := &Machine{
		rpc: newPersistentVsockRPC(func(ctx context.Context) (net.Conn, error) {
			return nil, errors.New("vsock 9001 unreachable on raw cloud image")
		}),
		doneCh: make(chan struct{}),
	}
	defer machine.rpc.Close()
	ns := &Netstack{sshPort: sshPort}
	cfg := &InstanceConfig{
		Name:            "vm-cold-ssh",
		WorkUser:        "dev",
		WorkHome:        "/home/dev",
		AdditionalDisks: []string{"userdata-raw"},
	}

	var vsockReady atomic.Bool
	var bootstrapping atomic.Bool
	bootstrapping.Store(true) // mirrors runHostAgent cold-boot initial state
	var readyCalled atomic.Bool

	doneBootstrap := make(chan struct{})
	go func() {
		defer close(doneBootstrap)
		bootstrapColdBootGuest(context.Background(), home, instDir, cfg, machine, ns, &vsockReady, &bootstrapping, func() {
			readyCalled.Store(true)
		}, nil)
	}()

	// Wait until fake ssh enters initScript; bootstrapping MUST still be true!
	deadline := time.Now().Add(5 * time.Second)
	for !fileExists(enteredPath) && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if !fileExists(enteredPath) {
		t.Fatal("timed out waiting for SSH fallback initScript to start")
	}
	if !bootstrapping.Load() {
		t.Fatal("expected bootstrapping=true while SSH fallback mount/identity init is still running")
	}
	if readyCalled.Load() {
		t.Fatal("expected onReady not called before SSH fallback mount/identity init completes")
	}

	// Release initScript and verify bootstrapping clears to false only AFTER initScript finishes.
	_ = os.WriteFile(releasePath, []byte("ok"), 0o600)
	select {
	case <-doneBootstrap:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for bootstrapColdBootGuest to complete")
	}
	if !fileExists(donePath) {
		t.Fatal("expected SSH initScript to finish before bootstrapColdBootGuest returned")
	}
	if bootstrapping.Load() {
		t.Fatal("expected bootstrapping=false after SSH fallback init completed")
	}
	if !readyCalled.Load() {
		t.Fatal("expected onReady called after SSH fallback init completed")
	}
}

func TestBaseBuildingOfflinePolicyClonesWithoutMutatingBase(t *testing.T) {
	// 1. Nil base produces a valid policy containing the fake-IP allow rules.
	nilPolicy := baseBuildingOfflinePolicy(nil)
	if nilPolicy == nil || nilPolicy.Open {
		t.Fatalf("unexpected nil base policy: %+v", nilPolicy)
	}
	if len(nilPolicy.Allow) != len(baseBuildingFakeIPRules) {
		t.Fatalf("nil base Allow len = %d, want %d", len(nilPolicy.Allow), len(baseBuildingFakeIPRules))
	}

	// 2. Non-nil base is cloned without mutating base slices or sharing mutex/resolved state.
	origRule := netguard.Rule{Net: netip.MustParsePrefix("10.1.2.3/32"), Port: 8080}
	base := &netguard.Policy{
		Open:    false,
		Allow:   []netguard.Rule{origRule},
		Domains: []string{"example.com"},
	}
	base.Answered("example.com", []net.IP{net.ParseIP("93.184.216.34")})

	got := baseBuildingOfflinePolicy(base)
	if len(base.Allow) != 1 {
		t.Fatalf("base.Allow was mutated: len=%d, want 1", len(base.Allow))
	}
	if len(got.Allow) != 1+len(baseBuildingFakeIPRules) {
		t.Fatalf("got.Allow len = %d, want %d", len(got.Allow), 1+len(baseBuildingFakeIPRules))
	}
	if len(got.Domains) != 1 || got.Domains[0] != "example.com" {
		t.Fatalf("got.Domains = %v, want [example.com]", got.Domains)
	}
	if !got.Allows("tcp", netip.MustParseAddrPort("93.184.216.34:443")) {
		t.Fatal("expected cloned policy to preserve resolved domain addresses")
	}
}
