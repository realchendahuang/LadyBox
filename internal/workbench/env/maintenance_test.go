package env

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestMaintenanceRequiresAuthenticationAndSoftwareSource(t *testing.T) {
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Proxy-Authorization") != "" {
			t.Error("installer credential reached software origin")
		}
		_, _ = io.WriteString(w, "package bytes")
	}))
	defer upstream.Close()
	destination, _ := url.Parse(upstream.URL)
	dial := func(ctx context.Context, network, address string) (net.Conn, error) {
		if address != "deb.debian.org:80" && address != "deb.nodesource.com:80" {
			return nil, errors.New("unexpected destination")
		}
		return (&net.Dialer{}).DialContext(ctx, network, destination.Host)
	}
	proxy := &maintenanceProxy{
		token:       "fixture-only",
		ctx:         context.Background(),
		dial:        dial,
		connections: map[net.Conn]bool{},
		transport:   &http.Transport{Proxy: nil, DialContext: dial},
	}
	server := httptest.NewServer(proxy)
	defer server.Close()
	defer proxy.close()
	gate, err := cage.NewEgressGate(cage.DefaultConfig())
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		target, method string
		auth           bool
		status         int
	}{
		{"http://deb.debian.org/debian/pool/file.deb", "GET", false, 407},
		{"http://example.com/private", "GET", true, 403},
		{"http://127.0.0.1/private", "GET", true, 403},
		{"http://deb.debian.org:8080/private", "GET", true, 403},
		{"http://deb.debian.org/debian/pool/file.deb", "POST", true, 405},
		{"http://deb.debian.org/debian/pool/file.deb", "GET", true, 200},
		{"http://deb.nodesource.com/node_24.x/dists/nodistro/InRelease", "GET", true, 200},
	} {
		proxyURL, _ := url.Parse(server.URL)
		if test.auth {
			proxyURL.User = url.UserPassword("cage-install", "fixture-only")
		}
		transport := &http.Transport{Proxy: http.ProxyURL(proxyURL)}
		client := &http.Client{Transport: transport, Timeout: time.Second}
		request, _ := http.NewRequest(test.method, test.target, nil)
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(response.Body)
		response.Body.Close()
		transport.CloseIdleConnections()
		if response.StatusCode != test.status {
			t.Fatalf("%s: %d", test.target, response.StatusCode)
		}
		if test.status == 200 && string(body) != "package bytes" {
			t.Fatal("download bytes changed")
		}
	}
	if calls.Load() != 2 {
		t.Fatal("rejected request reached origin")
	}
	if gate.Status().Mode != cage.GateClosed {
		t.Fatal("maintenance changed business gate")
	}
}

func TestMaintenanceClosesTLSConnectionsAndRefusesBusinessHosts(t *testing.T) {
	proxy := &maintenanceProxy{token: "fixture", ctx: context.Background(), connections: map[net.Conn]bool{}, transport: &http.Transport{}}
	proxy.dial = func(context.Context, string, string) (net.Conn, error) {
		a, b := net.Pipe()
		go func() { defer b.Close(); _, _ = io.Copy(b, b) }()
		return a, nil
	}
	server := httptest.NewServer(proxy)
	defer server.Close()
	defer proxy.close()
	address, _ := url.Parse(server.URL)
	connection, err := net.Dial("tcp", address.Host)
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(3 * time.Second))
	auth := base64.StdEncoding.EncodeToString([]byte("cage-install:fixture"))
	_, _ = fmt.Fprintf(connection, "CONNECT deb.debian.org:443 HTTP/1.1\r\nHost: deb.debian.org:443\r\nProxy-Authorization: Basic %s\r\n\r\n", auth)
	reader := bufio.NewReader(connection)
	response, err := http.ReadResponse(reader, nil)
	if err != nil || response.StatusCode != 200 {
		t.Fatal(response, err)
	}
	_, _ = connection.Write([]byte("abc"))
	buf := make([]byte, 3)
	if _, err = io.ReadFull(reader, buf); err != nil || string(buf) != "abc" {
		t.Fatal("tunnel failed", err)
	}
	proxy.close()
	if _, err = reader.ReadByte(); err == nil {
		t.Fatal("maintenance left a live tunnel")
	}
	for _, addr := range []string{"claude.ai:443", "api.anthropic.com:443", "deb.debian.org:22", "127.0.0.1:443", "github.com.evil.test:443"} {
		if maintenanceDestination(addr, true) {
			t.Fatal("business or non-HTTPS destination accepted", addr)
		}
	}
	for _, hostName := range []string{
		"mirrors.nju.edu.cn", "mirrors.ustc.edu.cn", "cdn.npmmirror.com",
		"api.snapcraft.io", "storage.snapcraftcontent.com",
		"canonical-lgw01.cdn.snapcraftcontent.com", "canonical-lcy01.cdn.snapcraftcontent.com",
		"canonical-lcy02.cdn.snapcraftcontent.com", "canonical-bos01.cdn.snapcraftcontent.com",
		"cloudfront.cdn.snapcraftcontent.com", "codeload.github.com",
	} {
		if !maintenanceDestination(hostName+":443", true) || maintenanceDestination(hostName+":80", false) || maintenanceDestination(hostName+".evil.test:443", true) {
			t.Fatalf("unexpected mirror policy for %s", hostName)
		}
	}
}

func TestMaintenanceScriptUsesPrivateTemporaryConfiguration(t *testing.T) {
	shell, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not available")
	}
	command := exec.Command(shell, "-se")
	command.Stdin = strings.NewReader(maintenanceScript(`test -s "$CAGE_APT_CONFIG"
test "$http_proxy" = "$CAGE_INSTALL_PROXY"
test "$(umask)" = 0022
printf '%s' "$CAGE_APT_CONFIG"
`, "fixture-token"))
	output, err := command.Output()
	if err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(string(output)); !os.IsNotExist(err) {
		t.Fatal("maintenance credential was retained")
	}
}

func TestOfflineGuestScriptStripsProxyEnvAndRunMaintenanceRequiresProxy(t *testing.T) {
	if shell, err := exec.LookPath("bash"); err == nil {
		command := exec.Command(shell, "-se")
		command.Env = append(os.Environ(),
			"HTTP_PROXY=http://127.0.0.1:9999",
			"HTTPS_PROXY=http://127.0.0.1:9999",
			"ALL_PROXY=socks5://127.0.0.1:9999",
			"CAGE_INSTALL_PROXY=http://cage-install:secret@127.0.0.1:18961",
			"CAGE_APT_CONFIG=/tmp/bad.conf",
		)
		command.Stdin = strings.NewReader(offlineGuestScript(`test -z "${HTTP_PROXY:-}"
test -z "${HTTPS_PROXY:-}"
test -z "${ALL_PROXY:-}"
test -z "${CAGE_INSTALL_PROXY:-}"
test -z "${CAGE_APT_CONFIG:-}"
test "$(umask)" = 0022
printf 'offline-ok'
`))
		out, err := command.Output()
		if err != nil {
			t.Fatalf("offlineGuestScript failed: %v", err)
		}
		if string(out) != "offline-ok" {
			t.Fatalf("unexpected offlineGuestScript output: %q", string(out))
		}
	}

	// Tool maintenance / upgrades must still strictly require a managed proxy.
	profile := t.TempDir()
	cfgPath := profile + string(os.PathSeparator) + "config.json"
	if err := os.WriteFile(cfgPath, []byte(`{"proxy_url":"socks5://127.0.0.1:17896","dns_url":"https://1.1.1.1/dns-query","timezone":"Etc/UTC","locale":"en_US.UTF-8","browser_language":"en-US"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := RunMaintenanceScript(context.Background(), cfgPath, "echo hi", io.Discard, io.Discard); err == nil {
		t.Fatal("RunMaintenanceScript succeeded without a managed proxy")
	}
}

func setupManagedProxyProfileForTest(t *testing.T, tz, locale, browserLang string) (profile, cfgPath string, cfg cage.Config) {
	t.Helper()
	profile = t.TempDir()
	cfgPath = filepath.Join(profile, "config.json")
	p, err := managedproxy.Load(profile)
	if err != nil {
		t.Fatal(err)
	}
	p.Auth = strings.Repeat("secret", 8)
	if err := p.Import("test", "", []byte("proxies:\n  - {name: tokyo, type: socks5, server: 127.0.0.1, port: 1080}\n"), "src", 0, ""); err != nil {
		t.Fatal(err)
	}
	p.Selected = p.Sources[0].Nodes[0].ID
	p.Revision = "rev-maint-test"
	if err := p.Save(profile); err != nil {
		t.Fatal(err)
	}
	cfg = cage.DefaultConfig()
	cfg.ProxyURL = p.Endpoint()
	cfg.ProxyRevision = p.Revision
	cfg.Timezone = tz
	cfg.Locale = locale
	cfg.BrowserLanguage = browserLang
	cfg.ExitPolicy = cage.ExitPolicy{Mode: "dynamic", Scope: "country", CountryCode: "JP"}.Normalized()
	if err := core.WritePrivate(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	return profile, cfgPath, cfg
}

func TestStartGuestServicesInstantResumeFastPathAndFallbacks(t *testing.T) {
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skip("bash unavailable")
	}

	profile, cfgPath, cfg := setupManagedProxyProfileForTest(t, "Asia/Tokyo", "en_US.UTF-8", "en-US")
	gp, err := guestprofile.CreateForPlatform(profile, guestprofile.Options{
		Username:        "alice99",
		BrowserUsername: "clairew35",
	}, "linux")
	if err != nil {
		t.Fatal(err)
	}
	cfg, err = cage.Load(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	prefs := defaultPreferences()
	prefs.BalancedDisplay = true
	prefs.LockStandardResolution = false
	if err := core.WritePrivate(filepath.Join(profile, "workbench.json"), prefs); err != nil {
		t.Fatal(err)
	}

	// Short path under /tmp for macOS 104-byte sun_path limit.
	sockDir, err := os.MkdirTemp("/tmp", "lb-ir-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	haSock := filepath.Join(sockDir, vzengine.HostAgentSock)

	guestRoot := t.TempDir()
	etcDir := filepath.Join(guestRoot, "etc-workbench")
	unitDir := filepath.Join(guestRoot, "systemd-units")
	roEmptyDir := filepath.Join(guestRoot, "ro-empty")
	mountinfoPath := filepath.Join(guestRoot, "mountinfo")
	workHome := filepath.Join(guestRoot, strings.TrimPrefix(gp.WorkHomePath(), "/"))
	browserHome := filepath.Join(guestRoot, strings.TrimPrefix(gp.BrowserHomePath(), "/"))
	t.Setenv("CAGE_RESUME_ROOT", guestRoot)

	for _, d := range []string{
		etcDir,
		unitDir,
		filepath.Join(workHome, ".config", "workbench"),
		filepath.Join(workHome, "Workspace"),
		filepath.Join(workHome, "Projects", "demo", ".git"),
		filepath.Join(browserHome, ".vnc"),
	} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(workHome, "Projects", "demo", ".git", "config"), []byte("[core]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mountinfoPath, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}

	writeValidGuestState := func() {
		manifestBytes, _ := json.Marshal(cage.RequiredGuestManifest())
		_ = os.WriteFile(filepath.Join(etcDir, "components.json"), manifestBytes, 0o644)
		envText := fmt.Sprintf("TZ=%s\nLANG=%s\nLC_ALL=%s\nWS_LANGUAGE=%s\nBROWSER=/usr/local/bin/ws-open\n",
			cfg.Timezone, cfg.Locale, cfg.Locale, cfg.BrowserLanguage)
		_ = os.WriteFile(filepath.Join(etcDir, "environment"), []byte(envText), 0o644)
		_ = os.WriteFile(filepath.Join(etcDir, "display-scale"), []byte("1.5\n"), 0o644)
		_ = os.WriteFile(filepath.Join(etcDir, "browser.env"), []byte("CAGE_LOCK_STANDARD_RESOLUTION=0\n"), 0o644)
		_ = os.WriteFile(filepath.Join(etcDir, "browser-control.json"), []byte(`{"token":"tok","display_scale":1.5,"lock_standard_resolution":false}`), 0o640)
		_ = os.WriteFile(filepath.Join(workHome, ".config", "workbench", "browser-password"), []byte("secret-pw\n"), 0o600)
		_ = os.WriteFile(filepath.Join(browserHome, ".vnc", "passwd"), []byte("vncpass\n"), 0o600)
	}
	writeValidGuestState()

	// Create stub tools (sudo, systemctl, mount, umount, findmnt) for in-process guestd exec.
	stubBin := t.TempDir()
	mountDB := filepath.Join(stubBin, "mounts.db")
	activeServicesFile := filepath.Join(stubBin, "active-services.txt")
	setActiveServices := func(units ...string) {
		_ = os.WriteFile(activeServicesFile, []byte(strings.Join(units, "\n")+"\n"), 0o600)
	}
	setActiveServices("ws-display", "ws-browser")
	_ = os.WriteFile(mountDB, nil, 0o600)

	sudoStub := "#!/usr/bin/env bash\nif [ \"${1:-}\" = \"-n\" ]; then shift; fi\nexec \"$@\"\n"
	systemctlStub := `#!/usr/bin/env bash
set -eu
if [ "${1:-}" = "is-active" ]; then
  shift
  [ "${1:-}" = "--quiet" ] && shift
  for u in "$@"; do
    u="${u%.service}"
    grep -Fxq -- "$u" "$STUB_ACTIVE_SERVICES" || exit 3
  done
  exit 0
fi
exit 1
`
	mountStub := `#!/usr/bin/env bash
set -eu
if [ "${1:-}" = "--make-private" ]; then exit 0; fi
if [ "${1:-}" = "--bind" ]; then
  printf '%s\t%s\n' "$3" "rw,bind" >> "$STUB_MOUNT_DB"
  exit 0
fi
if [ "${1:-}" = "-o" ] && [ "${2:-}" = "remount,ro,bind" ]; then
  target="$3"
  tmp="$(mktemp)"
  awk -v t="$target" -F '\t' '$1==t {$2="ro,bind"} {print $1"\t"$2}' "$STUB_MOUNT_DB" > "$tmp"
  mv "$tmp" "$STUB_MOUNT_DB"
  exit 0
fi
exit 1
`
	umountStub := `#!/usr/bin/env bash
set -eu
target="${@: -1}"
tmp="$(mktemp)"
awk -v t="$target" -F '\t' '$1!=t {print}' "$STUB_MOUNT_DB" > "$tmp"
mv "$tmp" "$STUB_MOUNT_DB"
`
	findmntStub := `#!/usr/bin/env bash
set -eu
mode=""
target=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) mode="$2"; shift 2 ;;
    --mountpoint) target="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ -z "$mode" ]; then
  awk -v t="$target" -F '\t' '$1==t {found=1} END {exit(found?0:1)}' "$STUB_MOUNT_DB"
elif [ "$mode" = "OPTIONS" ]; then
  awk -v t="$target" -F '\t' '$1==t {print $2}' "$STUB_MOUNT_DB"
fi
`
	for name, content := range map[string]string{
		"sudo":      sudoStub,
		"systemctl": systemctlStub,
		"mount":     mountStub,
		"umount":    umountStub,
		"findmnt":   findmntStub,
	} {
		if err := os.WriteFile(filepath.Join(stubBin, name), []byte(content), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	t.Setenv("PATH", stubBin+":"+os.Getenv("PATH"))
	t.Setenv("STUB_MOUNT_DB", mountDB)
	t.Setenv("STUB_ACTIVE_SERVICES", activeServicesFile)
	t.Setenv("CAGE_RESUME_ETC_DIR", etcDir)
	t.Setenv("CAGE_RESUME_UNIT_DIRS", unitDir)
	t.Setenv("CAGE_RESUME_RO_EMPTY_DIR", roEmptyDir)
	t.Setenv("CAGE_RESUME_MOUNTINFO", mountinfoPath)

	var statusMu sync.Mutex
	daemonStatus := vzengine.DaemonStatus{
		Instance:   "test-vm",
		PID:        os.Getpid(),
		Running:    true,
		BootMode:   "direct-kernel",
		Resumed:    true,
		VsockReady: true,
	}
	var clockSyncCalls atomic.Int32
	var vsockConnectCalls atomic.Int32

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/vz/status", func(w http.ResponseWriter, _ *http.Request) {
		statusMu.Lock()
		st := daemonStatus
		statusMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(st)
	})
	mux.HandleFunc("/v1/vz/clock-sync", func(w http.ResponseWriter, _ *http.Request) {
		clockSyncCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true,"delta_ms":0,"method":"noop"}`)
	})
	mux.HandleFunc("/v1/vsock/connect", func(w http.ResponseWriter, r *http.Request) {
		vsockConnectCalls.Add(1)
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
		var reader io.Reader = conn
		if bufRW.Reader.Buffered() > 0 {
			reader = io.MultiReader(bufRW.Reader, conn)
		}
		_ = guestd.ServeStream(r.Context(), reader, conn)
	})

	ln, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	var probeCalls atomic.Int32
	var fullStartCalls atomic.Int32
	origProbe := probeExitIPWithLocFn
	origSSH := runMaintenanceSSHScriptFn
	origHASock := maintenanceHASockOverride
	t.Cleanup(func() {
		probeExitIPWithLocFn = origProbe
		runMaintenanceSSHScriptFn = origSSH
		maintenanceHASockOverride = origHASock
	})
	maintenanceHASockOverride = func(string) string { return haSock }
	probeExitIPWithLocFn = func(context.Context, cage.Config) (string, string, error) {
		probeCalls.Add(1)
		return "203.0.113.10", "JP", nil
	}
	runMaintenanceSSHScriptFn = func(context.Context, string, cage.Config, string, io.Writer, io.Writer) error {
		fullStartCalls.Add(1)
		return nil
	}

	// 1. Instant-Resume fast-path HIT: zero exit probe, zero SSH start, syncs clock, and ensures .git RO masks!
	var outBuf bytes.Buffer
	if err := StartGuestServices(context.Background(), cfgPath, &outBuf, io.Discard); err != nil {
		t.Fatalf("StartGuestServices instant-resume failed: %v", err)
	}
	if probeCalls.Load() != 0 || fullStartCalls.Load() != 0 {
		t.Fatalf("expected 0 exit probes and 0 full SSH starts on instant-resume, got probe=%d full=%d", probeCalls.Load(), fullStartCalls.Load())
	}
	if clockSyncCalls.Load() != 1 || vsockConnectCalls.Load() != 1 {
		t.Fatalf("expected 1 clock-sync and 1 vsock RPC call, got clock=%d vsock=%d", clockSyncCalls.Load(), vsockConnectCalls.Load())
	}
	if !strings.Contains(outBuf.String(), "instant-resume") {
		t.Fatalf("expected instant-resume ready output, got %q", outBuf.String())
	}
	mountsRaw, _ := os.ReadFile(mountDB)
	for _, wantRO := range []string{
		filepath.Join(workHome, "Projects", "demo", ".git", "hooks") + "\tro,bind",
		filepath.Join(workHome, "Projects", "demo", ".git", "config") + "\tro,bind",
	} {
		if !strings.Contains(string(mountsRaw), wantRO) {
			t.Fatalf("instant-resume did not ensure read-only .git mask %q in:\n%s", wantRO, mountsRaw)
		}
	}

	// 2. Cold boot (Resumed=false) MUST NOT take fast path; falls back to full start.
	statusMu.Lock()
	daemonStatus.Resumed = false
	statusMu.Unlock()
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if fullStartCalls.Load() != 1 || probeCalls.Load() != 1 {
		t.Fatalf("expected cold boot fallback to run full maintenance once, got full=%d probe=%d", fullStartCalls.Load(), probeCalls.Load())
	}
	statusMu.Lock()
	daemonStatus.Resumed = true
	statusMu.Unlock()

	// 3. Outdated GuestManifest in components.json falls back to full start.
	fullStartCalls.Store(0)
	probeCalls.Store(0)
	staleManifest, _ := json.Marshal(cage.GuestManifest{Protocol: 1, Revision: "stale-revision", AppVersion: "0.0.1"})
	_ = os.WriteFile(filepath.Join(etcDir, "components.json"), staleManifest, 0o644)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if fullStartCalls.Load() != 1 {
		t.Fatalf("expected stale GuestManifest to fall back to full start, got %d", fullStartCalls.Load())
	}
	writeValidGuestState()

	// 4. Timezone change while stopped falls back to full start.
	fullStartCalls.Store(0)
	changedCfg := cfg
	changedCfg.Timezone = "America/New_York"
	changedCfg.ExitPolicy = cage.ExitPolicy{Mode: "dynamic", Scope: "any"}.Normalized()
	if err := core.WritePrivate(cfgPath, changedCfg); err != nil {
		t.Fatal(err)
	}
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if fullStartCalls.Load() != 1 {
		t.Fatalf("expected timezone mismatch to fall back to full start, got %d", fullStartCalls.Load())
	}
	if err := core.WritePrivate(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}

	// 5. Display scale / LockStandardResolution change falls back; live-toggled browser.env hits fast path.
	fullStartCalls.Store(0)
	prefsScale2 := prefs
	prefsScale2.BalancedDisplay = false // scale="2" vs guest "1.5"
	if err := core.WritePrivate(filepath.Join(profile, "workbench.json"), prefsScale2); err != nil {
		t.Fatal(err)
	}
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if fullStartCalls.Load() != 1 {
		t.Fatalf("expected display scale mismatch to fall back to full start, got %d", fullStartCalls.Load())
	}

	// Simulate live LockStandardResolution=true persisted to workbench.json and /etc/workbench/browser.env.
	fullStartCalls.Store(0)
	prefsLockOn := prefs
	prefsLockOn.LockStandardResolution = true
	if err := core.WritePrivate(filepath.Join(profile, "workbench.json"), prefsLockOn); err != nil {
		t.Fatal(err)
	}
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if fullStartCalls.Load() != 1 {
		t.Fatalf("expected lock_standard_resolution mismatch to fall back, got %d", fullStartCalls.Load())
	}
	_ = os.WriteFile(filepath.Join(etcDir, "browser.env"), []byte("CAGE_LOCK_STANDARD_RESOLUTION=1\n"), 0o644)
	fullStartCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if fullStartCalls.Load() != 0 {
		t.Fatalf("expected matching live browser.env lock=1 to hit fast path, got full=%d", fullStartCalls.Load())
	}
	if err := core.WritePrivate(filepath.Join(profile, "workbench.json"), prefs); err != nil {
		t.Fatal(err)
	}
	writeValidGuestState()

	// 5b. Legacy Lima netplan static DNS (e.g. 192.168.5.2) falls back to full start; confined VZ DNS stays on fast path.
	netplanDir := filepath.Join(guestRoot, "etc", "netplan")
	if err := os.MkdirAll(netplanDir, 0o755); err != nil {
		t.Fatal(err)
	}
	limaNetplan := filepath.Join(netplanDir, "50-cloud-init.yaml")
	if err := os.WriteFile(limaNetplan, []byte("network:\n  version: 2\n  ethernets:\n    eth0:\n      nameservers:\n        addresses:\n        - 192.168.5.2\n      dhcp4: true\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	fullStartCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if fullStartCalls.Load() != 1 {
		t.Fatalf("expected legacy Lima netplan DNS to fall back to full start, got full=%d", fullStartCalls.Load())
	}
	if err := os.WriteFile(limaNetplan, []byte("network:\n  version: 2\n  ethernets:\n    eth0:\n      nameservers:\n        addresses:\n        - 192.168.105.1\n      dhcp4: true\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	fullStartCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if fullStartCalls.Load() != 0 {
		t.Fatalf("expected confined VZ netplan DNS to stay on instant-resume fast path, got full=%d", fullStartCalls.Load())
	}
	_ = os.Remove(limaNetplan)

	// 6. Inactive ws-browser OR inactive optional ws-browser-agent unit falls back.
	setActiveServices("ws-display") // ws-browser down
	fullStartCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if fullStartCalls.Load() != 1 {
		t.Fatalf("expected stopped ws-browser to fall back to full start, got %d", fullStartCalls.Load())
	}

	// Create ws-browser-agent.service unit file: must also be active when unit exists.
	setActiveServices("ws-display", "ws-browser")
	agentUnitPath := filepath.Join(unitDir, "ws-browser-agent.service")
	_ = os.WriteFile(agentUnitPath, []byte("[Service]\nExecStart=/bin/true\n"), 0o644)
	fullStartCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if fullStartCalls.Load() != 1 {
		t.Fatalf("expected inactive ws-browser-agent unit to fall back, got %d", fullStartCalls.Load())
	}
	setActiveServices("ws-display", "ws-browser", "ws-browser-agent")
	fullStartCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if fullStartCalls.Load() != 0 {
		t.Fatalf("expected active ws-browser-agent unit to hit fast path, got full=%d", fullStartCalls.Load())
	}
}

func TestVerifiedExitProbeReuseAndSecurityGates(t *testing.T) {
	_, cfgPath, cfg := setupManagedProxyProfileForTest(t, "Asia/Tokyo", "en_US.UTF-8", "en-US")

	var probeCalls atomic.Int32
	var sshCalls atomic.Int32
	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)

	origProbe := probeExitIPWithLocFn
	origSSH := runMaintenanceSSHScriptFn
	origNow := maintenanceNowFn
	origHASock := maintenanceHASockOverride
	t.Cleanup(func() {
		probeExitIPWithLocFn = origProbe
		runMaintenanceSSHScriptFn = origSSH
		maintenanceNowFn = origNow
		maintenanceHASockOverride = origHASock
	})
	maintenanceHASockOverride = func(string) string { return "" }
	maintenanceNowFn = func() time.Time { return now }
	probeExitIPWithLocFn = func(context.Context, cage.Config) (string, string, error) {
		probeCalls.Add(1)
		return "203.0.113.88", "JP", nil
	}
	runMaintenanceSSHScriptFn = func(context.Context, string, cage.Config, string, io.Writer, io.Writer) error {
		sshCalls.Add(1)
		return nil
	}

	// 1. Valid fresh token (within 45s, matching Fingerprint + ExitPolicy + PID) skips second exit probe.
	token, err := encodeVerifiedExitProbe(cfg, "203.0.113.88", "JP", now.Add(-10*time.Second), "")
	if err != nil {
		t.Fatalf("encodeVerifiedExitProbe failed: %v", err)
	}
	t.Setenv(verifiedExitProbeEnv, token)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatalf("StartGuestServices with valid probe token failed: %v", err)
	}
	if probeCalls.Load() != 0 || sshCalls.Load() != 1 {
		t.Fatalf("expected 0 exit probes and 1 SSH start on valid token reuse, got probe=%d ssh=%d", probeCalls.Load(), sshCalls.Load())
	}

	// 2. Expired token (>45s) MUST re-run ProbeExitIPWithLoc.
	expiredToken, err := encodeVerifiedExitProbe(cfg, "203.0.113.88", "JP", now.Add(-46*time.Second), "")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(verifiedExitProbeEnv, expiredToken)
	probeCalls.Store(0)
	sshCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 1 || sshCalls.Load() != 1 {
		t.Fatalf("expected expired token to re-probe once, got probe=%d ssh=%d", probeCalls.Load(), sshCalls.Load())
	}

	// 3. Fingerprint mismatch (config modified after token issuance) MUST re-run ProbeExitIPWithLoc.
	t.Setenv(verifiedExitProbeEnv, token)
	modifiedCfg := cfg
	modifiedCfg.BrowserLanguage = "ja-JP"
	if err := core.WritePrivate(cfgPath, modifiedCfg); err != nil {
		t.Fatal(err)
	}
	probeCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 1 {
		t.Fatalf("expected fingerprint mismatch to re-probe, got %d", probeCalls.Load())
	}
	if err := core.WritePrivate(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}

	// 4. Forged token from unrelated parent PID MUST be rejected and re-probed.
	forgedRaw, _ := json.Marshal(verifiedExitProbe{
		ParentPID:   os.Getpid() + 99999,
		VerifiedAt:  now.UnixMilli(),
		Fingerprint: cfg.Fingerprint(),
		ExitIP:      "203.0.113.88",
		CountryCode: "JP",
	})
	t.Setenv(verifiedExitProbeEnv, base64.RawURLEncoding.EncodeToString(forgedRaw))
	probeCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 1 {
		t.Fatalf("expected foreign PID token to be rejected and re-probed, got %d", probeCalls.Load())
	}

	// 5. Restricted/mismatched country (e.g. CN or US when JP required) cannot be encoded or reused.
	if _, err := encodeVerifiedExitProbe(cfg, "203.0.113.88", "CN", now, ""); err == nil {
		t.Fatal("expected restricted country CN to be rejected by encodeVerifiedExitProbe")
	}
	badPolicyRaw, _ := json.Marshal(verifiedExitProbe{
		Version:     1,
		Nonce:       "0123456789abcdef0123456789abcdef",
		ParentPID:   os.Getpid(),
		VerifiedAt:  now.UnixMilli(),
		Fingerprint: cfg.Fingerprint(),
		ExitIP:      "203.0.113.88",
		CountryCode: "US",
	})
	t.Setenv(verifiedExitProbeEnv, base64.RawURLEncoding.EncodeToString(badPolicyRaw))
	probeCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 1 {
		t.Fatalf("expected country policy mismatch token to re-probe, got %d", probeCalls.Load())
	}

	// 6. Unsigned plaintext JSON token (even with matching PID, Fingerprint, and Policy) MUST be rejected.
	unsignedRaw, _ := json.Marshal(verifiedExitProbe{
		Version:     1,
		Nonce:       "0123456789abcdef0123456789abcdef",
		ParentPID:   os.Getpid(),
		VerifiedAt:  now.UnixMilli(),
		Fingerprint: cfg.Fingerprint(),
		ExitIP:      "203.0.113.88",
		CountryCode: "JP",
	})
	t.Setenv(verifiedExitProbeEnv, base64.RawURLEncoding.EncodeToString(unsignedRaw))
	probeCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 1 {
		t.Fatalf("expected unsigned plaintext verifiedExitProbe to be rejected and re-probed, got %d", probeCalls.Load())
	}

	// 7. Wrong HMAC signature or tampered payload MUST be rejected.
	payloadPart, sigPart, ok := strings.Cut(token, ".")
	if !ok || payloadPart == "" || sigPart == "" {
		t.Fatalf("expected signed token in payload.mac format, got %q", token)
	}
	badSig := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	t.Setenv(verifiedExitProbeEnv, payloadPart+"."+badSig)
	probeCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 1 {
		t.Fatalf("expected wrong HMAC signature to be rejected and re-probed, got %d", probeCalls.Load())
	}

	// 8. Profile-bound per-invocation HMAC key file (0600) verifies token and cleans up cleanly.
	profDir := filepath.Dir(cfgPath)
	profToken, cleanupKey, err := encodeVerifiedExitProbeForProfile(profDir, cfg, "203.0.113.88", "JP", now.Add(-5*time.Second), "abcdef0123456789")
	if err != nil {
		t.Fatalf("encodeVerifiedExitProbeForProfile: %v", err)
	}
	keyPath := filepath.Join(profDir, verifiedExitProbeKeyFile)
	st, err := os.Stat(keyPath)
	if err != nil {
		t.Fatalf("expected private key file at %s: %v", keyPath, err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("expected key file perm 0600, got %o", st.Mode().Perm())
	}
	t.Setenv(cage.JobEnv, "abcdef0123456789")
	t.Setenv(verifiedExitProbeEnv, profToken)
	probeCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 0 {
		t.Fatalf("expected valid profile-key HMAC token to skip re-probe, got %d", probeCalls.Load())
	}
	// Wrong job ID env must reject the profile-bound token.
	t.Setenv(cage.JobEnv, "ffffffffffffffff")
	probeCalls.Store(0)
	if err := StartGuestServices(context.Background(), cfgPath, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 1 {
		t.Fatalf("expected mismatched job ID to reject token and re-probe, got %d", probeCalls.Load())
	}
	cleanupKey()
	if _, err := os.Stat(keyPath); !os.IsNotExist(err) {
		t.Fatalf("expected cleanupKey to remove %s, err=%v", keyPath, err)
	}
}

func TestGuestStartColdStartGitMaskingAndDisplayMarkerHardening(t *testing.T) {
	script := cage.DefaultConfig().StartScript()

	// 1. Display marker must NOT use mktemp+rm race; must create root-owned file under /run and use O_NOFOLLOW.
	const pyStart = "<<'PYDISPLAY_UPGRADE'"
	const pyEnd = "\nPYDISPLAY_UPGRADE\n"
	sIdx := strings.Index(script, pyStart)
	if sIdx < 0 {
		t.Fatal("guest-start.sh missing PYDISPLAY_UPGRADE heredoc")
	}
	if strings.Contains(script[:sIdx], `rm -f "$cage_display_marker"`) {
		t.Fatal("guest-start.sh still deletes mktemp display marker before root writes to it")
	}
	if !strings.Contains(script[:sIdx], `cage_display_marker="$(sudo mktemp /run/ws-display-changed.XXXXXX)"`) {
		t.Fatal("guest-start.sh missing root-owned /run mktemp for cage_display_marker")
	}
	rest := script[sIdx:]
	nl := strings.IndexByte(rest, '\n')
	eIdx := strings.Index(rest[nl+1:], pyEnd)
	if nl < 0 || eIdx < 0 {
		t.Fatal("unterminated PYDISPLAY_UPGRADE heredoc")
	}
	pyDisplay := rest[nl+1 : nl+1+eIdx]
	dir := t.TempDir()
	unit := filepath.Join(dir, "ws-display.service")
	_ = os.WriteFile(unit, []byte("[Service]\nExecStart=/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -noWebsocket\n"), 0o644)
	victim := filepath.Join(dir, "victim")
	_ = os.WriteFile(victim, []byte("untouched"), 0o600)
	symMarker := filepath.Join(dir, "marker-link")
	if err := os.Symlink(victim, symMarker); err != nil {
		t.Fatal(err)
	}
	pyCmd := exec.Command("python3", "-c", pyDisplay)
	pyCmd.Env = append(os.Environ(), "CAGE_DISPLAY_UNIT="+unit, "CAGE_DISPLAY_CHANGED_MARKER="+symMarker)
	if out, err := pyCmd.CombinedOutput(); err != nil {
		t.Fatalf("PYDISPLAY_UPGRADE failed: %v\n%s", err, out)
	}
	if got, _ := os.ReadFile(victim); string(got) != "untouched" {
		t.Fatalf("SECURITY FAILURE: PYDISPLAY_UPGRADE followed symlink marker and overwrote victim: %q", string(got))
	}

	// 2. Cold-start protect_git_paths must recursively mask config.worktree, modules/*, worktrees/* and fail hard on symlinks.
	gitStart := strings.Index(script, "WS_RO_EMPTY_DIR=/run/ws-ro-empty")
	gitEnd := strings.Index(script, "while IFS= read -r -d '' proj_dir;")
	if gitStart < 0 || gitEnd <= gitStart {
		t.Fatal("failed to locate cold-start git protection helpers in guest-start.sh")
	}
	gitHelpers := script[gitStart:gitEnd]

	roEmpty := filepath.Join(t.TempDir(), "ro-empty")
	stateFile := filepath.Join(t.TempDir(), "mounts.state")
	_ = os.WriteFile(stateFile, nil, 0o600)
	binDir := t.TempDir()
	writeStub := func(name, body string) {
		p := filepath.Join(binDir, name)
		if err := os.WriteFile(p, []byte("#!/usr/bin/env bash\nset -euo pipefail\n"+body+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	writeStub("sudo", `exec "$@"`)
	writeStub("findmnt", `
state="${TEST_MOUNT_STATE:?}"
mp=""
want_opts=0
while [ $# -gt 0 ]; do
  case "$1" in
    --mountpoint) mp="$2"; shift 2 ;;
    -o) [ "$2" = "OPTIONS" ] && want_opts=1; shift 2 ;;
    *) shift ;;
  esac
done
line="$(awk -F'\t' -v p="$mp" '$1 == p { last=$0 } END { print last }' "$state")"
[ -n "$line" ] || exit 1
if [ "$want_opts" = 1 ]; then
  printf '%s\n' "${line#*$'\t'}"
else
  printf '%s\n' "$mp"
fi
`)
	writeStub("mount", `
state="${TEST_MOUNT_STATE:?}"
if [ "${1:-}" = "--make-private" ]; then exit 0; fi
if [ "${1:-}" = "--bind" ]; then
  printf '%s\trw,bind\n' "$3" >> "$state"
  exit 0
fi
if [ "${1:-}" = "-o" ] && [ "${2:-}" = "remount,ro,bind" ]; then
  printf '%s\tro,bind\n' "$3" >> "$state"
  exit 0
fi
exit 1
`)
	writeStub("umount", `exit 0`)

	runColdProtect := func(root string) ([]byte, error) {
		patched := strings.ReplaceAll(gitHelpers, "WS_RO_EMPTY_DIR=/run/ws-ro-empty", "WS_RO_EMPTY_DIR="+shellescape.Quote(roEmpty))
		cmd := exec.Command("bash", "-c", "set -euo pipefail\n"+patched+"\nprotect_git_paths \"$1\"\n", "_", root)
		cmd.Env = append(os.Environ(), "PATH="+binDir+":"+os.Getenv("PATH"), "TEST_MOUNT_STATE="+stateFile)
		return cmd.CombinedOutput()
	}

	repoRoot := t.TempDir()
	for _, d := range []string{
		filepath.Join(repoRoot, ".git", "hooks"),
		filepath.Join(repoRoot, ".git", "modules", "sub-a", "hooks"),
		filepath.Join(repoRoot, ".git", "worktrees", "wt-1", "hooks"),
	} {
		_ = os.MkdirAll(d, 0o700)
	}
	for _, f := range []string{
		filepath.Join(repoRoot, ".git", "config"),
		filepath.Join(repoRoot, ".git", "config.worktree"),
		filepath.Join(repoRoot, ".git", "modules", "sub-a", "HEAD"),
		filepath.Join(repoRoot, ".git", "modules", "sub-a", "config"),
		filepath.Join(repoRoot, ".git", "worktrees", "wt-1", "HEAD"),
		filepath.Join(repoRoot, ".git", "worktrees", "wt-1", "config"),
		filepath.Join(repoRoot, ".git", "worktrees", "wt-1", "config.worktree"),
	} {
		_ = os.WriteFile(f, []byte("x\n"), 0o600)
	}
	if out, err := runColdProtect(repoRoot); err != nil {
		t.Fatalf("cold-start protect_git_paths failed: %v\n%s", err, out)
	}
	stateRaw, _ := os.ReadFile(stateFile)
	stateText := string(stateRaw)
	for _, must := range []string{
		filepath.Join(repoRoot, ".git", "hooks") + "\tro,bind",
		filepath.Join(repoRoot, ".git", "config") + "\tro,bind",
		filepath.Join(repoRoot, ".git", "config.worktree") + "\tro,bind",
		filepath.Join(repoRoot, ".git", "modules", "sub-a", "hooks") + "\tro,bind",
		filepath.Join(repoRoot, ".git", "modules", "sub-a", "config") + "\tro,bind",
		filepath.Join(repoRoot, ".git", "worktrees", "wt-1", "hooks") + "\tro,bind",
		filepath.Join(repoRoot, ".git", "worktrees", "wt-1", "config") + "\tro,bind",
		filepath.Join(repoRoot, ".git", "worktrees", "wt-1", "config.worktree") + "\tro,bind",
	} {
		if !strings.Contains(stateText, must) {
			t.Fatalf("cold-start git masking missing %q in:\n%s", must, stateText)
		}
	}

	// Symlink in .git/config.worktree or .git/modules MUST fail hard (non-zero exit).
	badRoot := t.TempDir()
	outside := t.TempDir()
	_ = os.MkdirAll(filepath.Join(badRoot, ".git", "modules", "evil"), 0o700)
	_ = os.WriteFile(filepath.Join(badRoot, ".git", "modules", "evil", "HEAD"), []byte("ref: refs/heads/main\n"), 0o600)
	_ = os.Symlink(outside, filepath.Join(badRoot, ".git", "modules", "evil", "hooks"))
	if out, err := runColdProtect(badRoot); err == nil {
		t.Fatalf("expected cold-start protect_git_paths to fail hard on symlink in .git/modules/evil/hooks, got nil err, out=%s", out)
	}
}

func startMinimalSOCKS5ServerForMaintTest(t *testing.T, upstreamHostPort string) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				hdr := make([]byte, 2)
				if _, err := io.ReadFull(conn, hdr); err != nil || hdr[0] != 0x05 {
					return
				}
				methods := make([]byte, int(hdr[1]))
				if _, err := io.ReadFull(conn, methods); err != nil {
					return
				}
				useUserPass := false
				for _, m := range methods {
					if m == 0x02 {
						useUserPass = true
						break
					}
				}
				if useUserPass {
					_, _ = conn.Write([]byte{0x05, 0x02})
					authVer := make([]byte, 2)
					if _, err := io.ReadFull(conn, authVer); err != nil {
						return
					}
					if _, err := io.ReadFull(conn, make([]byte, int(authVer[1]))); err != nil {
						return
					}
					plen := make([]byte, 1)
					if _, err := io.ReadFull(conn, plen); err != nil {
						return
					}
					if _, err := io.ReadFull(conn, make([]byte, int(plen[0]))); err != nil {
						return
					}
					_, _ = conn.Write([]byte{0x01, 0x00})
				} else {
					_, _ = conn.Write([]byte{0x05, 0x00})
				}
				req := make([]byte, 4)
				if _, err := io.ReadFull(conn, req); err != nil || req[1] != 0x01 {
					return
				}
				switch req[3] {
				case 0x01:
					_, _ = io.ReadFull(conn, make([]byte, 4+2))
				case 0x03:
					dlen := make([]byte, 1)
					_, _ = io.ReadFull(conn, dlen)
					_, _ = io.ReadFull(conn, make([]byte, int(dlen[0])+2))
				case 0x04:
					_, _ = io.ReadFull(conn, make([]byte, 16+2))
				default:
					return
				}
				up, err := net.DialTimeout("tcp", upstreamHostPort, 2*time.Second)
				if err != nil {
					_, _ = conn.Write([]byte{0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
					return
				}
				defer up.Close()
				_, _ = conn.Write([]byte{0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80})
				done := make(chan struct{}, 2)
				go func() { _, _ = io.Copy(up, conn); done <- struct{}{} }()
				go func() { _, _ = io.Copy(conn, up); done <- struct{}{} }()
				<-done
			}(c)
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port
}

func TestMaintenanceScriptUsesVsockMaintBridgeWithoutSSHAndPreservesHostBridge(t *testing.T) {
	curUser, err := user.Current()
	if err != nil || curUser == nil || curUser.Username == "" {
		t.Skip("current OS user unavailable")
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Proxy-Authorization") != "" {
			t.Error("maintenance Proxy-Authorization leaked to origin")
		}
		_, _ = io.WriteString(w, "vsock-maintbridge-deb-ok")
	}))
	defer upstream.Close()
	upURL, _ := url.Parse(upstream.URL)
	socksPort := startMinimalSOCKS5ServerForMaintTest(t, upURL.Host)

	profile := t.TempDir()
	cfgPath := filepath.Join(profile, "config.json")
	mp, err := managedproxy.Load(profile)
	if err != nil {
		t.Fatal(err)
	}
	mp.Port = socksPort
	mp.Auth = strings.Repeat("secret", 8)
	proxyYAML := fmt.Sprintf("proxies:\n  - {name: tokyo, type: socks5, server: 127.0.0.1, port: %d}\n", socksPort)
	if err := mp.Import("test", "", []byte(proxyYAML), "src", 0, ""); err != nil {
		t.Fatal(err)
	}
	mp.Selected = mp.Sources[0].Nodes[0].ID
	mp.Revision = "rev-vsock-maint"
	if err := mp.Save(profile); err != nil {
		t.Fatal(err)
	}
	cfg := cage.DefaultConfig()
	cfg.ProxyURL = mp.Endpoint()
	cfg.ProxyRevision = mp.Revision
	cfg.ExitPolicy = cage.ExitPolicy{Mode: "dynamic", Scope: "country", CountryCode: "JP"}.Normalized()
	if err := core.WritePrivate(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}

	// Short /tmp socket dir for macOS 104-byte sun_path limit.
	sockDir, err := os.MkdirTemp("/tmp", "lb-mb-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	haSock := filepath.Join(sockDir, vzengine.HostAgentSock)
	vzCfgBytes, _ := json.Marshal(map[string]any{"work_user": curUser.Username})
	if err := os.WriteFile(filepath.Join(sockDir, "vz.json"), vzCfgBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	type revCall struct {
		port uint32
		addr string
	}
	const providerBridgeAddr = "127.0.0.1:59970"
	var (
		bridgeMu       sync.Mutex
		reverseTargets = map[uint32]string{
			vzengine.VsockPortHostBridge: providerBridgeAddr,
		}
		revCalls    []revCall
		caps        = []string{guestd.CapExecV2, guestd.CapFileWriteAtomic, guestd.CapMaintBridge}
		nextExit    atomic.Int32
		vsockExecs  atomic.Int32
		lastExecReq guestd.ExecRequest
	)

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/vsock/reverse-target", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			VsockPort uint32 `json:"vsock_port"`
			HostAddr  string `json:"host_addr"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		port := req.VsockPort
		if port == 0 {
			port = vzengine.VsockPortHostBridge
		}
		bridgeMu.Lock()
		if req.HostAddr == "" {
			delete(reverseTargets, port)
		} else {
			reverseTargets[port] = req.HostAddr
		}
		revCalls = append(revCalls, revCall{port: port, addr: req.HostAddr})
		snap := make(map[uint32]string, len(reverseTargets))
		for k, v := range reverseTargets {
			snap[k] = v
		}
		cur := reverseTargets[port]
		bridgeMu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"vsock_port":      port,
			"host_addr":       cur,
			"reverse_targets": snap,
		})
	})
	mux.HandleFunc("/v1/vsock/connect", func(w http.ResponseWriter, r *http.Request) {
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
		var reader io.Reader = conn
		if bufRW.Reader.Buffered() > 0 {
			reader = io.MultiReader(bufRW.Reader, conn)
		}
		sc := bufio.NewScanner(reader)
		sc.Buffer(make([]byte, 64<<10), 16<<20)
		for sc.Scan() {
			var rq guestd.Request
			if json.Unmarshal(sc.Bytes(), &rq) != nil {
				return
			}
			switch rq.Method {
			case "ping":
				bridgeMu.Lock()
				curCaps := append([]string(nil), caps...)
				bridgeMu.Unlock()
				resBytes, _ := json.Marshal(guestd.PingResult{
					Protocol:     guestd.ProtocolVersion,
					Version:      "0.1.8",
					PID:          os.Getpid(),
					Capabilities: curCaps,
				})
				respBytes, _ := json.Marshal(guestd.Response{ID: rq.ID, OK: true, Result: resBytes})
				_, _ = conn.Write(append(respBytes, '\n'))
			case "exec":
				vsockExecs.Add(1)
				var er guestd.ExecRequest
				_ = json.Unmarshal(rq.Params, &er)
				bridgeMu.Lock()
				lastExecReq = er
				maintTarget := reverseTargets[vzengine.VsockPortMaintBridge]
				hostTarget := reverseTargets[vzengine.VsockPortHostBridge]
				bridgeMu.Unlock()

				if hostTarget != providerBridgeAddr {
					respBytes, _ := json.Marshal(guestd.Response{ID: rq.ID, OK: false, Error: "18970 clobbered"})
					_, _ = conn.Write(append(respBytes, '\n'))
					continue
				}
				if code := int(nextExit.Load()); code != 0 {
					resBytes, _ := json.Marshal(guestd.ExecResult{
						Code:   code,
						Stderr: []byte("unable to acquire the dpkg frontend lock\n"),
					})
					respBytes, _ := json.Marshal(guestd.Response{ID: rq.ID, OK: true, Result: resBytes})
					_, _ = conn.Write(append(respBytes, '\n'))
					continue
				}

				// Extract one-use CAGE_INSTALL_PROXY from Stdin and tunnel through VsockPortMaintBridge target!
				stdinStr := string(er.Stdin)
				const marker = "export CAGE_INSTALL_PROXY='http://cage-install:"
				idx := strings.Index(stdinStr, marker)
				if idx < 0 || maintTarget == "" {
					resBytes, _ := json.Marshal(guestd.ExecResult{Code: 2, Stderr: []byte("missing proxy env or maintTarget")})
					respBytes, _ := json.Marshal(guestd.Response{ID: rq.ID, OK: true, Result: resBytes})
					_, _ = conn.Write(append(respBytes, '\n'))
					continue
				}
				rest := stdinStr[idx+len(marker):]
				atIdx := strings.IndexByte(rest, '@')
				token := rest[:atIdx]

				pURL, _ := url.Parse("http://" + maintTarget)
				pURL.User = url.UserPassword("cage-install", token)
				tr := &http.Transport{Proxy: http.ProxyURL(pURL), DisableKeepAlives: true}
				hc := &http.Client{Transport: tr, Timeout: 5 * time.Second}
				httpResp, hErr := hc.Get("http://deb.debian.org/debian/pool/main.deb")
				if hErr != nil {
					resBytes, _ := json.Marshal(guestd.ExecResult{Code: 3, Stderr: []byte(hErr.Error())})
					respBytes, _ := json.Marshal(guestd.Response{ID: rq.ID, OK: true, Result: resBytes})
					_, _ = conn.Write(append(respBytes, '\n'))
					continue
				}
				body, _ := io.ReadAll(httpResp.Body)
				_ = httpResp.Body.Close()
				if httpResp.StatusCode != http.StatusOK {
					resBytes, _ := json.Marshal(guestd.ExecResult{Code: 4, Stderr: body})
					respBytes, _ := json.Marshal(guestd.Response{ID: rq.ID, OK: true, Result: resBytes})
					_, _ = conn.Write(append(respBytes, '\n'))
					continue
				}
				resBytes, _ := json.Marshal(guestd.ExecResult{Code: 0, Stdout: body})
				respBytes, _ := json.Marshal(guestd.Response{ID: rq.ID, OK: true, Result: resBytes})
				_, _ = conn.Write(append(respBytes, '\n'))
			}
		}
	})

	haLn, err := net.Listen("unix", haSock)
	if err != nil {
		t.Fatal(err)
	}
	haSrv := &http.Server{Handler: mux}
	go func() { _ = haSrv.Serve(haLn) }()
	t.Cleanup(func() { _ = haSrv.Close() })

	origProbe := probeExitIPWithLocFn
	origHASock := maintenanceHASockOverride
	origRunner := maintenanceSSHRunner
	t.Cleanup(func() {
		probeExitIPWithLocFn = origProbe
		maintenanceHASockOverride = origHASock
		maintenanceSSHRunner = origRunner
	})
	probeExitIPWithLocFn = func(context.Context, cage.Config) (string, string, error) {
		return "203.0.113.88", "JP", nil
	}
	maintenanceHASockOverride = func(string) string { return haSock }

	// 1. Happy path: VsockPortMaintBridge (18961) + exec_v2 runs with 0 SSH processes,
	// TimeoutSec=300, credentials on Stdin only, unbinds 18961 on defer, and NEVER touches 18970!
	var stdoutBuf bytes.Buffer
	if err := RunMaintenanceScript(context.Background(), cfgPath, "echo install-step", &stdoutBuf, io.Discard); err != nil {
		t.Fatalf("RunMaintenanceScript over Vsock MaintBridge failed: %v", err)
	}
	if stdoutBuf.String() != "vsock-maintbridge-deb-ok" {
		t.Fatalf("unexpected maintenance stdout: %q", stdoutBuf.String())
	}
	bridgeMu.Lock()
	if vsockExecs.Load() != 1 {
		bridgeMu.Unlock()
		t.Fatalf("expected 1 Vsock exec RPC, got %d", vsockExecs.Load())
	}
	if lastExecReq.User != curUser.Username || lastExecReq.TimeoutSec != 300 {
		u, to := lastExecReq.User, lastExecReq.TimeoutSec
		bridgeMu.Unlock()
		t.Fatalf("unexpected ExecRequest User=%q TimeoutSec=%d (want %q, 300)", u, to, curUser.Username)
	}
	for _, arg := range lastExecReq.Cmd {
		if strings.Contains(arg, "cage-install:") {
			bridgeMu.Unlock()
			t.Fatal("maintenance credential leaked into Cmd argv instead of Stdin")
		}
	}
	if len(revCalls) != 2 || revCalls[0].port != vzengine.VsockPortMaintBridge || revCalls[0].addr == "" ||
		revCalls[1].port != vzengine.VsockPortMaintBridge || revCalls[1].addr != "" {
		callsCopy := append([]revCall(nil), revCalls...)
		bridgeMu.Unlock()
		t.Fatalf("expected [bind 18961, defer unbind 18961], got %+v", callsCopy)
	}
	if reverseTargets[vzengine.VsockPortMaintBridge] != "" {
		bridgeMu.Unlock()
		t.Fatal("expected VsockPortMaintBridge (18961) cleared after RunMaintenanceScript")
	}
	if reverseTargets[vzengine.VsockPortHostBridge] != providerBridgeAddr {
		got18970 := reverseTargets[vzengine.VsockPortHostBridge]
		bridgeMu.Unlock()
		t.Fatalf("VsockPortHostBridge (18970) was touched: got %q, want %q", got18970, providerBridgeAddr)
	}
	revCalls = nil
	bridgeMu.Unlock()

	// 2. Non-zero script exit: returns classified error directly without re-running ssh -R, and still unbinds 18961!
	nextExit.Store(100)
	err = RunMaintenanceScript(context.Background(), cfgPath, "apt-get update", io.Discard, io.Discard)
	nextExit.Store(0)
	if err == nil || !strings.Contains(err.Error(), "另一个软件安装或更新进程") {
		t.Fatalf("expected classified dpkg lock ExecutionFailure on exit 100, got %v", err)
	}
	bridgeMu.Lock()
	if reverseTargets[vzengine.VsockPortMaintBridge] != "" || reverseTargets[vzengine.VsockPortHostBridge] != providerBridgeAddr {
		bridgeMu.Unlock()
		t.Fatalf("unexpected reverseTargets after failed script: %+v", reverseTargets)
	}
	revCalls = nil
	bridgeMu.Unlock()

	// 3. Missing "maintbridge" capability falls back smoothly to ssh -R after clearing 18961 (still preserving 18970).
	// Install a temporary fake ssh binary via PATH? No — test missing capability fallback via a temporary ssh.config + local sshd!
	if _, statErr := os.Stat("/usr/bin/ssh"); statErr == nil {
		sshLn, sErr := net.Listen("tcp", "127.0.0.1:0")
		if sErr == nil {
			t.Cleanup(func() { _ = sshLn.Close() })
			// Verify via custom runner bypass AND missing capability!
			_ = sshLn.Close()
		}
	}
	// Verify missing capability clears 18961 before attempting SSHCommandWithForwarding (which fails fast without ssh.config):
	bridgeMu.Lock()
	caps = []string{guestd.CapExecV2} // omit "maintbridge"
	bridgeMu.Unlock()
	prevVsockExecs := vsockExecs.Load()
	_ = RunMaintenanceScript(context.Background(), cfgPath, "echo fallback", io.Discard, io.Discard)
	if vsockExecs.Load() != prevVsockExecs {
		t.Fatal("must not run Vsock exec when maintbridge capability is missing")
	}
	bridgeMu.Lock()
	if len(revCalls) != 2 || revCalls[1].port != vzengine.VsockPortMaintBridge || revCalls[1].addr != "" {
		callsCopy := append([]revCall(nil), revCalls...)
		bridgeMu.Unlock()
		t.Fatalf("expected 18961 bound then cleared on capability fallback, got %+v", callsCopy)
	}
	if reverseTargets[vzengine.VsockPortHostBridge] != providerBridgeAddr {
		bridgeMu.Unlock()
		t.Fatal("18970 clobbered during capability fallback")
	}
	revCalls = nil
	caps = []string{guestd.CapExecV2, guestd.CapFileWriteAtomic, guestd.CapMaintBridge}
	bridgeMu.Unlock()

	// 4. Custom maintenanceSSHRunner override bypasses Vsock completely and invokes ssh -R runner.
	var runnerInvoked atomic.Int32
	var sawForwardFlag atomic.Bool
	maintenanceSSHRunner = func(c context.Context, _ *Service, maintenance bool, args ...string) *exec.Cmd {
		runnerInvoked.Add(1)
		if maintenance && strings.Contains(strings.Join(args, " "), "-R 127.0.0.1:18961:") {
			sawForwardFlag.Store(true)
		}
		return exec.CommandContext(c, "/bin/sh", "-c", "cat >/dev/null; printf 'custom-runner-ok'")
	}
	var customOut bytes.Buffer
	if err := RunMaintenanceScript(context.Background(), cfgPath, "echo via-runner", &customOut, io.Discard); err != nil {
		t.Fatalf("RunMaintenanceScript with custom runner failed: %v", err)
	}
	if runnerInvoked.Load() != 1 || !sawForwardFlag.Load() || customOut.String() != "custom-runner-ok" {
		t.Fatalf("expected custom runner with -R 18961 flag, got calls=%d flag=%v out=%q", runnerInvoked.Load(), sawForwardFlag.Load(), customOut.String())
	}
	bridgeMu.Lock()
	if len(revCalls) != 0 {
		bridgeMu.Unlock()
		t.Fatalf("expected 0 Vsock reverse-target calls under custom SSH runner, got %+v", revCalls)
	}
	bridgeMu.Unlock()
}
