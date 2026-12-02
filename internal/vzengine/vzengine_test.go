//go:build darwin

package vzengine

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/creack/pty"
	"golang.org/x/term"

	"github.com/sylvinus/agent-vm/internal/guestd"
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

			go func() {
				select {
				case <-readyOnce:
				case <-time.After(2 * time.Second):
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
			_ = ttyW.Close()
			_ = ptmxW.Close()
			<-drainDone
			if wErr != nil || codeW != 0 || !strings.Contains(winchOut.String(), "RESIZED=52 148") {
				t.Fatalf("SIGWINCH resize propagation failed: code=%d err=%v out=%q", codeW, wErr, winchOut.String())
			}
		}
	}
}
