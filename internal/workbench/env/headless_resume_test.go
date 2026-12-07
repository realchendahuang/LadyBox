package env

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
)

func TestHeadlessInstantResumeProbeValidationAndScript(t *testing.T) {
	cfg := cage.DefaultConfig()
	cfg.Timezone = "America/Los_Angeles"
	cfg.Locale = "en_US.UTF-8"
	cfg.BrowserLanguage = "en-US"

	manifestBytes, err := json.Marshal(cage.RequiredGuestManifest())
	if err != nil {
		t.Fatalf("marshal manifest: %v", err)
	}
	envText := fmt.Sprintf("CAGE_TZ=%s\nTZ=%s\nCAGE_LOCALE=%s\nLANG=%s\nLC_ALL=%s\nWS_LANGUAGE=%s\n",
		cfg.Timezone, cfg.Timezone, cfg.Locale, cfg.Locale, cfg.Locale, cfg.BrowserLanguage)

	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

	headlessOutput := []byte(strings.Join([]string{
		"COMPONENTS=" + b64(string(manifestBytes)),
		"ENVIRONMENT=" + b64(envText),
		"BROWSER_ENV=",
		"DISPLAY_SCALE=",
		"BROWSER_CONTROL=" + b64(`{"token":"abc"}`),
		"HOST_BROWSER_MODE=" + b64("1\n"),
	}, "\n") + "\n")

	// Headless output passes in headless mode without DISPLAY_SCALE / lock_standard_resolution.
	if !validateInstantResumeProbeOutputForMode(headlessOutput, cfg, "1.5", "0", true) {
		t.Fatal("expected valid headless probe output to pass headless validation")
	}
	// Headless snapshot must NOT pass VNC-mode instant resume validation (forces guest-start.sh to start VNC).
	if validateInstantResumeProbeOutputForMode(headlessOutput, cfg, "1.5", "0", false) {
		t.Fatal("headless snapshot must not pass VNC instant resume validation")
	}

	// VNC snapshot (no HOST_BROWSER_MODE) must NOT pass headless instant resume validation (forces guest-start.sh to stop VNC).
	vncOutput := []byte(strings.Join([]string{
		"COMPONENTS=" + b64(string(manifestBytes)),
		"ENVIRONMENT=" + b64(envText),
		"BROWSER_ENV=" + b64("CAGE_LOCK_STANDARD_RESOLUTION=0\n"),
		"DISPLAY_SCALE=" + b64("1.5\n"),
		"BROWSER_CONTROL=" + b64(`{"token":"abc","display_scale":1.5,"lock_standard_resolution":false}`),
		"HOST_BROWSER_MODE=",
	}, "\n") + "\n")
	if validateInstantResumeProbeOutputForMode(vncOutput, cfg, "1.5", "0", true) {
		t.Fatal("VNC snapshot must not pass headless instant resume validation")
	}
	if !validateInstantResumeProbeOutputForMode(vncOutput, cfg, "1.5", "0", false) {
		t.Fatal("VNC snapshot should still pass VNC instant resume validation")
	}

	// Execute the real bash instantResumeGuestProbeScript in headless mode with NO .vnc/passwd and NO ws-display/ws-browser!
	tmp := t.TempDir()
	etcDir := filepath.Join(tmp, "etc")
	workHome := filepath.Join(tmp, "home", "devuser")
	browserHome := filepath.Join(tmp, "home", "webuser")
	if err := os.MkdirAll(etcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(workHome, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(etcDir, "components.json"), manifestBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(etcDir, "environment"), []byte(envText), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(etcDir, "browser-control.json"), []byte(`{"token":"deadbeef"}`), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(etcDir, "host-browser-mode"), []byte("1\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Stub systemctl to FAIL loudly if the headless probe tries to check ws-display/ws-browser!
	binDir := filepath.Join(tmp, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(binDir, "sudo"), []byte("#!/bin/sh\nif [ \"$1\" = -n ]; then shift; fi\nexec \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(binDir, "systemctl"), []byte("#!/bin/sh\necho 'systemctl must not be called in headless mode' >&2\nexit 99\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	script := buildInstantResumeExecScriptForMode(workHome, browserHome, true)
	cmd := exec.Command("bash", "-c", script)
	cmd.Env = append(os.Environ(),
		"PATH="+binDir+":"+os.Getenv("PATH"),
		"CAGE_RESUME_ETC_DIR="+etcDir,
		"CAGE_RESUME_MOUNTINFO="+filepath.Join(tmp, "no-mountinfo"),
		"CAGE_RESUME_NETPLAN_DIR="+filepath.Join(tmp, "no-netplan"),
		"CAGE_RESUME_UNIT_DIRS="+filepath.Join(tmp, "no-units"),
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("headless instant-resume bash probe failed: %v\noutput:\n%s", err, string(out))
	}
	if !validateInstantResumeProbeOutputForMode(out, cfg, "1.5", "0", true) {
		t.Fatalf("headless bash probe output failed validation:\n%s", string(out))
	}
}
