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
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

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
}
