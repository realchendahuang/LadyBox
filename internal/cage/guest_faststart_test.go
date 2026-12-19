package cage

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStartScriptFastPathSkipsComponentProvisionWhenManifestCurrent(t *testing.T) {
	c := DefaultConfig()
	script := c.StartScript()

	// Verify fast-path gate checks revision and required binaries before provisioning.
	req := RequiredGuestManifest()
	for _, want := range []string{
		`"revision":"` + req.Revision + `"`,
		`[ -x /usr/bin/chromium ]`,
		`command -v Xkasmvnc`,
		`command -v openbox`,
		`[ -x /usr/local/libexec/ws-account-ns ]`,
		`[ -x /usr/local/libexec/ws-secure-browser ]`,
		`if [ "${cage_components_current:-0}" != "1" ] || [ "${cage_profile_changed:-0}" = "1" ]; then`,
	} {
		if !strings.Contains(script, want) {
			t.Fatalf("StartScript missing fast-path guard %q", want)
		}
	}

	// Verify unified zram cleanup, sysctl tuning, timer masking, and 80ms readiness backoff.
	if !strings.Contains(guestWaitServices, "time.sleep(0.08)") || strings.Contains(guestWaitServices, "time.sleep(1)") {
		t.Fatal("guest-wait-services.py did not switch to 80ms polling backoff")
	}
	if strings.Contains(guestMemory, "/sys/class/zram-control/hot_add") || !strings.Contains(guestMemory, "ws-memory.service") {
		t.Fatal("guest-memory.sh still creates competing zram1 swap instead of cleaning legacy ws-memory.service")
	}
	for _, sysctlLine := range []string{
		"net.core.rmem_max = 4194304",
		"net.core.wmem_max = 4194304",
		"net.ipv4.tcp_rmem = 4096 262144 4194304",
		"net.ipv4.tcp_wmem = 4096 262144 4194304",
		"net.core.default_qdisc = fq",
		"net.ipv4.tcp_fastopen = 3",
		"fs.inotify.max_user_watches = 524288",
		"fs.inotify.max_user_instances = 1024",
		"vm.dirty_background_ratio = 5",
		"vm.dirty_ratio = 15",
		"tcp_bbr",
	} {
		if !strings.Contains(guestStart, sysctlLine) {
			t.Fatalf("guest-start.sh missing tuning %q", sysctlLine)
		}
	}
	for _, maskedUnit := range []string{
		"apt-daily.timer",
		"apt-daily-upgrade.timer",
		"man-db.timer",
		"e2scrub_all.timer",
		"systemd-networkd-wait-online.service",
	} {
		if !strings.Contains(guestStart, maskedUnit) || !strings.Contains(guestServices, maskedUnit) {
			t.Fatalf("missing timer/service mask for %q", maskedUnit)
		}
	}
	if strings.Count(guestServices, "systemctl daemon-reload") != 1 {
		t.Fatalf("expected single consolidated daemon-reload in guest-services.sh, got %d", strings.Count(guestServices, "systemctl daemon-reload"))
	}
	if strings.Count(guestStart, "systemctl daemon-reload") != 1 {
		t.Fatalf("expected single conditional daemon-reload in guest-start.sh, got %d", strings.Count(guestStart, "systemctl daemon-reload"))
	}

	// Execute precheck snippet against matching vs stale components.json.
	preEnd := strings.Index(script, "set -euo pipefail\nsudo rm -f /etc/workbench/components.json")
	if preEnd <= 0 {
		t.Fatal("could not locate markGuestStart boundary in StartScript")
	}
	precheck := script[:preEnd]
	td := t.TempDir()
	wbDir := filepath.Join(td, "etc", "workbench")
	binDir := filepath.Join(td, "bin")
	libexecDir := filepath.Join(td, "libexec")
	libDir := filepath.Join(td, "lib")
	for _, d := range []string{wbDir, binDir, libexecDir, libDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, exe := range []string{
		filepath.Join(binDir, "chromium"),
		filepath.Join(binDir, "Xkasmvnc"),
		filepath.Join(binDir, "openbox"),
		filepath.Join(libexecDir, "ws-account-ns"),
		filepath.Join(libexecDir, "ws-secure-browser"),
	} {
		if err := os.WriteFile(exe, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, f := range []string{
		filepath.Join(libDir, "ws-browser-agent.mjs"),
		filepath.Join(libDir, "ws-wait-services.py"),
	} {
		if err := os.WriteFile(f, []byte("// ok\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	compFile := filepath.Join(wbDir, "components.json")
	patched := strings.ReplaceAll(precheck, "/etc/workbench/components.json", compFile)
	patched = strings.ReplaceAll(patched, "/usr/bin/chromium", filepath.Join(binDir, "chromium"))
	patched = strings.ReplaceAll(patched, "/usr/local/libexec/ws-account-ns", filepath.Join(libexecDir, "ws-account-ns"))
	patched = strings.ReplaceAll(patched, "/usr/local/libexec/ws-secure-browser", filepath.Join(libexecDir, "ws-secure-browser"))
	patched = strings.ReplaceAll(patched, "/usr/local/lib/ws-browser-agent.mjs", filepath.Join(libDir, "ws-browser-agent.mjs"))
	patched = strings.ReplaceAll(patched, "/usr/local/lib/ws-wait-services.py", filepath.Join(libDir, "ws-wait-services.py"))
	patched += "\nprintf '%s' \"$cage_components_current\"\n"

	runCheck := func(manifest any) string {
		t.Helper()
		if manifest != nil {
			raw, _ := json.Marshal(manifest)
			if err := os.WriteFile(compFile, raw, 0o644); err != nil {
				t.Fatal(err)
			}
		} else {
			_ = os.Remove(compFile)
		}
		cmd := exec.Command("bash", "-c", patched)
		cmd.Env = append(os.Environ(), "PATH="+binDir+":"+os.Getenv("PATH"))
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("precheck failed: %v %s", err, out)
		}
		return string(out)
	}

	if got := runCheck(nil); got != "0" {
		t.Fatalf("missing manifest should not hit fast path, got %q", got)
	}
	if got := runCheck(GuestManifest{Protocol: 1, Revision: "stale-revision", AppVersion: "0.0.1"}); got != "0" {
		t.Fatalf("stale revision should not hit fast path, got %q", got)
	}
	if got := runCheck(req); got != "1" {
		t.Fatalf("matching manifest with ready binaries should hit fast path, got %q", got)
	}
}

func TestCJKFontConfigAndEnvironmentLocaleAreIdempotent(t *testing.T) {
	// 1. Repeated Chinese startup must not rewrite 71-english-cjk-fallback.conf or bump mtime.
	start := strings.Index(guestStart, `case "${WS_LANGUAGE:-}:${CAGE_LOCALE:-}" in`)
	end := strings.Index(guestStart[start:], "\nesac\n")
	if start < 0 || end < 0 {
		t.Fatal("missing CJK fontconfig block")
	}
	dir := t.TempDir()
	conf := filepath.Join(dir, "71-english-cjk-fallback.conf")
	rejectConf := filepath.Join(dir, "71-reject-cjk-fonts.conf")
	snippet := strings.ReplaceAll(guestStart[start:start+end+5], "/etc/fonts/conf.d/71-english-cjk-fallback.conf", conf)
	snippet = strings.ReplaceAll(snippet, "/etc/fonts/conf.d/71-reject-cjk-fonts.conf", rejectConf)
	snippet = "set -euo pipefail\nsudo() { \"$@\"; }\n" + snippet

	runFont := func() {
		cmd := exec.Command("bash", "-c", snippet)
		cmd.Env = append(os.Environ(), "WS_LANGUAGE=zh-CN", "CAGE_LOCALE=zh_CN.UTF-8")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("font snippet failed: %v %s", err, out)
		}
	}
	runFont()
	oldTime := time.Now().Add(-10 * time.Second)
	if err := os.Chtimes(conf, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	st1, err := os.Stat(conf)
	if err != nil {
		t.Fatal(err)
	}
	runFont()
	st2, err := os.Stat(conf)
	if err != nil {
		t.Fatal(err)
	}
	if !st1.ModTime().Equal(st2.ModTime()) {
		t.Fatalf("unchanged CJK fontconfig overwrote file mtime: %v -> %v", st1.ModTime(), st2.ModTime())
	}

	// 2. EnvironmentScript only invokes update-locale when /etc/default/locale differs.
	envScript := DefaultConfig().EnvironmentScript()
	if !strings.Contains(envScript, "/etc/default/locale") {
		t.Fatal("EnvironmentScript missing /etc/default/locale idempotency guard")
	}
}
