package cage

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/host"
)

func TestIsCorruptJSONAndQuarantine(t *testing.T) {
	if IsCorruptJSON(nil) {
		t.Fatal("nil must not be corrupt JSON")
	}
	if IsCorruptJSON(os.ErrNotExist) {
		t.Fatal("ErrNotExist must not be corrupt JSON")
	}
	for _, err := range []error{ErrCorruptJSON, io.EOF, io.ErrUnexpectedEOF} {
		if !IsCorruptJSON(err) {
			t.Fatalf("expected IsCorruptJSON(%v) = true", err)
		}
	}
	var dst map[string]any
	if err := json.Unmarshal([]byte(`{"a":`), &dst); !IsCorruptJSON(err) {
		t.Fatalf("syntax error not detected as corrupt JSON: %v", err)
	}
	var typed struct {
		PID int `json:"pid"`
	}
	if err := json.Unmarshal([]byte(`{"pid":"invalid"}`), &typed); err == nil || IsCorruptJSON(err) {
		t.Fatalf("type error should remain semantic error, not syntax corrupt: err=%v", err)
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "sample.json")
	if err := os.WriteFile(path, []byte(`{"broken":`), 0o600); err != nil {
		t.Fatal(err)
	}
	backup, err := QuarantineCorruptJSON(path)
	if err != nil {
		t.Fatalf("QuarantineCorruptJSON failed: %v", err)
	}
	if !strings.HasPrefix(filepath.Base(backup), "sample.json.corrupt.") {
		t.Fatalf("unexpected backup name: %q", backup)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("original corrupt file still present: %v", err)
	}
	preserved, err := os.ReadFile(backup)
	if err != nil || string(preserved) != `{"broken":` {
		t.Fatalf("backup did not preserve original bytes: %q (%v)", preserved, err)
	}
	// Missing path is a safe no-op.
	if b2, err := QuarantineCorruptJSON(path); err != nil || b2 != "" {
		t.Fatalf("missing path quarantine = (%q, %v), want empty nil", b2, err)
	}
	// Directory occupying a JSON path must never be renamed.
	dirPath := filepath.Join(dir, "dir.json")
	if err := os.Mkdir(dirPath, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := QuarantineCorruptJSON(dirPath); err == nil {
		t.Fatal("directory path was quarantined")
	}
	// Quarantined backup must carry private permissions.
	if err := host.CheckPrivateFile(backup); err != nil {
		t.Fatalf("quarantined backup lost private permissions: %v", err)
	}
	// Symbolic link must never be quarantined and its target must remain untouched.
	if runtime.GOOS != "windows" {
		symTarget := filepath.Join(dir, "real-target.json")
		if err := os.WriteFile(symTarget, []byte(`{"ok":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		symPath := filepath.Join(dir, "link.json")
		if err := os.Symlink(symTarget, symPath); err != nil {
			t.Fatal(err)
		}
		if _, err := QuarantineCorruptJSON(symPath); err == nil {
			t.Fatal("symlink path was quarantined")
		}
		if _, err := os.Lstat(symPath); err != nil {
			t.Fatalf("symlink was unexpectedly removed: %v", err)
		}
		if raw, err := os.ReadFile(symTarget); err != nil || string(raw) != `{"ok":true}` {
			t.Fatalf("symlink target was altered: %q %v", raw, err)
		}
	}
	// QuarantineCorruptJSONFile must not clobber a newly written replacement file (SameFile guard).
	racePath := filepath.Join(dir, "race.json")
	if err := os.WriteFile(racePath, []byte(`{"broken":`), 0o600); err != nil {
		t.Fatal(err)
	}
	oldInfo, err := os.Lstat(racePath)
	if err != nil {
		t.Fatal(err)
	}
	freshTmp := filepath.Join(dir, ".race-new.tmp")
	if err := os.WriteFile(freshTmp, []byte(`{"valid":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(freshTmp, racePath); err != nil {
		t.Fatal(err)
	}
	if b, err := QuarantineCorruptJSONFile(racePath, oldInfo); err != nil || b != "" {
		t.Fatalf("SameFile mismatch should be a safe no-op, got (%q, %v)", b, err)
	}
	if raw, err := os.ReadFile(racePath); err != nil || string(raw) != `{"valid":true}` {
		t.Fatalf("newly replaced valid file was clobbered: %q %v", raw, err)
	}
}

func TestConfigLoadClassifiesCorruptAndZeroByteJSON(t *testing.T) {
	for _, tc := range []struct {
		name        string
		body        string
		wantCorrupt bool
	}{
		{"zero_bytes", "", true},
		{"whitespace_only", "   \n\t ", true},
		{"truncated_object", `{"proxy_url":"socks5://127.0.0.1:17896"`, true},
		{"garbage", `not-json`, true},
		{"trailing_object", `{"proxy_url":"socks5://127.0.0.1:17896","dns_url":"https://1.1.1.1/dns-query","timezone":"Etc/UTC","locale":"en_US.UTF-8","browser_language":"en-US"}{}`, true},
		{"unknown_field", `{"unknown_field":true}`, false},
		{"invalid_timezone", `{"proxy_url":"socks5://127.0.0.1:17896","dns_url":"https://1.1.1.1/dns-query","timezone":"Local","locale":"en_US.UTF-8","browser_language":"en-US"}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config.json")
			if err := os.WriteFile(path, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			_, err := Load(path)
			if err == nil {
				t.Fatalf("Load(%s) unexpectedly succeeded", tc.name)
			}
			if got := IsCorruptJSON(err); got != tc.wantCorrupt {
				t.Fatalf("IsCorruptJSON(%v) = %v, want %v", err, got, tc.wantCorrupt)
			}
		})
	}
}

func TestLoadEnvironmentRecordAndResourceLimitsQuarantineCorruptJSON(t *testing.T) {
	for _, body := range []string{"", "   \n", `{"directory":"/tmp/x"`} {
		profile := t.TempDir()
		envPath := filepath.Join(profile, "environment.json")
		if err := os.WriteFile(envPath, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		rec, err := LoadEnvironmentRecord(profile)
		if err != nil || rec != (EnvironmentRecord{}) {
			t.Fatalf("LoadEnvironmentRecord(%q) = (%+v, %v), want empty nil", body, rec, err)
		}
		matches, _ := filepath.Glob(envPath + ".corrupt.*")
		if len(matches) != 1 {
			t.Fatalf("expected 1 quarantined environment.json backup, got %v", matches)
		}

		resPath := filepath.Join(profile, "resource-limits.json")
		if err := os.WriteFile(resPath, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		alloc, err := LoadResourceAllocation(filepath.Join(profile, "config.json"))
		if err != nil || !alloc.Automatic {
			t.Fatalf("LoadResourceAllocation(%q) = (%+v, %v), want Automatic=true", body, alloc, err)
		}
		resMatches, _ := filepath.Glob(resPath + ".corrupt.*")
		if len(resMatches) != 1 {
			t.Fatalf("expected 1 quarantined resource-limits.json backup, got %v", resMatches)
		}
	}

	// Valid JSON with invalid relative path must remain an error and not be quarantined.
	profile := t.TempDir()
	envPath := filepath.Join(profile, "environment.json")
	if err := os.WriteFile(envPath, []byte(`{"directory":"relative/path"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadEnvironmentRecord(profile); err == nil {
		t.Fatal("relative directory in environment.json was accepted")
	}
	if _, err := os.Stat(envPath); err != nil {
		t.Fatalf("valid-JSON environment.json was unexpectedly quarantined: %v", err)
	}

	// Corrupt/0-byte environment.json when state/lima/ is non-empty MUST NOT silently
	// reset (which would orphan the existing VM disk under a new InstanceName).
	for _, body := range []string{"", `{"directory":"/old"`} {
		existingProfile := t.TempDir()
		existingVM := filepath.Join(existingProfile, "state", "lima", "ladybox-existing")
		if err := os.MkdirAll(existingVM, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(existingVM, "lima.yaml"), []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		corruptEnv := filepath.Join(existingProfile, "environment.json")
		if err := os.WriteFile(corruptEnv, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		for call := 1; call <= 2; call++ {
			if _, err := LoadEnvironmentRecord(existingProfile); err == nil || !IsCorruptJSON(err) {
				t.Fatalf("call %d: expected fail-closed corrupt recovery error when state/lima non-empty (body=%q), got: %v", call, body, err)
			}
			// Original corrupt file must remain in place so retries never fall through to ErrNotExist.
			if _, statErr := os.Lstat(corruptEnv); statErr != nil {
				t.Fatalf("call %d: corrupt environment.json was removed while state/lima existed: %v", call, statErr)
			}
		}
	}
}

func TestStoppedStorageQuarantinesCorruptRunningRecordAndRejectsTypeMismatch(t *testing.T) {
	for _, body := range []string{"", `{"pid": 123`} {
		root := t.TempDir()
		instDir := filepath.Join(root, "lima", "guest")
		if err := os.MkdirAll(instDir, 0o700); err != nil {
			t.Fatal(err)
		}
		recPath := filepath.Join(instDir, "cage-running.json")
		if err := os.WriteFile(recPath, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := stoppedStorage(root); err != nil {
			t.Fatalf("stoppedStorage failed on corrupt/0-byte cage-running.json (%q): %v", body, err)
		}
		matches, _ := filepath.Glob(recPath + ".corrupt.*")
		if len(matches) != 1 {
			t.Fatalf("expected quarantined cage-running.json backup, got %v", matches)
		}
	}

	// Semantic type error must still fail safe.
	root := t.TempDir()
	instDir := filepath.Join(root, "lima", "guest")
	if err := os.MkdirAll(instDir, 0o700); err != nil {
		t.Fatal(err)
	}
	recPath := filepath.Join(instDir, "cage-running.json")
	if err := os.WriteFile(recPath, []byte(`{"pid":"invalid"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := stoppedStorage(root); err == nil {
		t.Fatal("stoppedStorage accepted malformed string pid")
	}
}

func TestGuestStartHardeningDisplayUpgradeAndAtomicJSONRecovery(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	extract := func(marker string) string {
		t.Helper()
		head := "<<'" + marker + "'\n"
		s := strings.Index(guestStart, head)
		if s < 0 {
			t.Fatalf("missing heredoc %s", marker)
		}
		rest := guestStart[s+len(head):]
		e := strings.Index(rest, "\n"+marker)
		if e < 0 {
			t.Fatalf("unterminated heredoc %s", marker)
		}
		return rest[:e]
	}

	t.Run("ws-display_upgrade_handles_continuations_and_eol_noWebsocket", func(t *testing.T) {
		script := extract("PYDISPLAY_UPGRADE")
		dir := t.TempDir()
		unit := filepath.Join(dir, "ws-display.service")
		initial := "[Unit]\nDescription=Display\n[Service]\nExecStart=/usr/local/bin/ws-log-run \\\n  /usr/bin/Xkasmvnc :77 -hw3d -geometry 1440x900 \\\n  # comment inside continuation\n  -noWebsocket\nRestart=always\n"
		if err := os.WriteFile(unit, []byte(initial), 0o644); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("python3", "-c", script)
		cmd.Env = append(os.Environ(), "CAGE_DISPLAY_UNIT="+unit)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("PYDISPLAY_UPGRADE failed: %v\n%s", err, out)
		}
		got, err := os.ReadFile(unit)
		if err != nil {
			t.Fatal(err)
		}
		text := string(got)
		for _, want := range []string{"-hw3d", "-geometry 1440x900", "-noWebsocket", "-DisableBasicAuth", "-SendCutText=0", "Restart=always"} {
			if !strings.Contains(text, want) {
				t.Fatalf("upgraded unit missing %q:\n%s", want, text)
			}
		}
		// Second run must be idempotent.
		cmd2 := exec.Command("python3", "-c", script)
		cmd2.Env = append(os.Environ(), "CAGE_DISPLAY_UNIT="+unit)
		if out, err := cmd2.CombinedOutput(); err != nil {
			t.Fatalf("second PYDISPLAY_UPGRADE failed: %v\n%s", err, out)
		}
		got2, _ := os.ReadFile(unit)
		if string(got2) != text {
			t.Fatalf("PYDISPLAY_UPGRADE is not idempotent:\nfirst:\n%s\nsecond:\n%s", text, got2)
		}
		if tmps, _ := filepath.Glob(filepath.Join(dir, ".*.tmp")); len(tmps) != 0 {
			t.Fatalf("leftover temp files: %v", tmps)
		}
	})

	t.Run("ws-display_lock_resolution_preserves_hw3d_and_handles_shlex_value_error", func(t *testing.T) {
		script := extract("PYDISPLAY_UPGRADE")
		dir := t.TempDir()
		unit := filepath.Join(dir, "ws-display.service")
		dropin := filepath.Join(dir, "ws-display.service.d", "10-standard-res.conf")

		// 1. VirGL unit with -hw3d -drinode must preserve both flags in 10-standard-res.conf.
		virglUnit := "[Unit]\nDescription=Display\n[Service]\nExecStart=/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -hw3d -drinode /dev/dri/renderD128 -geometry 1440x900 -depth 24 -noWebsocket -PasswordFile /home/custom/.vnc/passwd\n"
		if err := os.WriteFile(unit, []byte(virglUnit), 0o644); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("python3", "-c", script)
		cmd.Env = append(os.Environ(),
			"CAGE_DISPLAY_UNIT="+unit,
			"CAGE_DISPLAY_DROPIN="+dropin,
			"CAGE_LOCK_STANDARD_RESOLUTION=1",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("PYDISPLAY_UPGRADE lock_std failed: %v\n%s", err, out)
		}
		dropinRaw, err := os.ReadFile(dropin)
		if err != nil {
			t.Fatalf("missing lock-resolution drop-in: %v", err)
		}
		dropinText := string(dropinRaw)
		for _, want := range []string{"-hw3d", "-drinode", "/dev/dri/renderD128", "-geometry 1920x1080", "-DisableBasicAuth", "-SendCutText=0", "/home/custom/.vnc/passwd"} {
			if !strings.Contains(dropinText, want) {
				t.Fatalf("lock-resolution drop-in missing %q:\n%s", want, dropinText)
			}
		}
		if strings.Contains(dropinText, "1440x900") {
			t.Fatalf("lock-resolution drop-in retained old geometry:\n%s", dropinText)
		}

		// 2. Unmatched quote triggering shlex.split ValueError must degrade safely without crashing.
		brokenUnit := "[Service]\nExecStart=/usr/local/bin/ws-log-run /usr/bin/Xkasmvnc :77 -PasswordFile \"/home/unterminated\n"
		if err := os.WriteFile(unit, []byte(brokenUnit), 0o644); err != nil {
			t.Fatal(err)
		}
		_ = os.Remove(dropin)
		cmd2 := exec.Command("python3", "-c", script)
		cmd2.Env = append(os.Environ(),
			"CAGE_DISPLAY_UNIT="+unit,
			"CAGE_DISPLAY_DROPIN="+dropin,
			"CAGE_LOCK_STANDARD_RESOLUTION=1",
		)
		if out, err := cmd2.CombinedOutput(); err != nil {
			t.Fatalf("PYDISPLAY_UPGRADE crashed on shlex ValueError: %v\n%s", err, out)
		}
		fallbackRaw, err := os.ReadFile(dropin)
		if err != nil {
			t.Fatalf("fallback drop-in not written after shlex ValueError: %v", err)
		}
		if !strings.Contains(string(fallbackRaw), "-geometry 1920x1080") || !strings.Contains(string(fallbackRaw), "-DisableBasicAuth") {
			t.Fatalf("unexpected fallback drop-in after ValueError:\n%s", fallbackRaw)
		}
	})

	t.Run("browser_control_recovers_from_zero_byte_and_truncated_json", func(t *testing.T) {
		script := extract("PYCONTROL")
		for _, bad := range []string{"", "{broken", "[]", `{"token":""}`} {
			dir := t.TempDir()
			ctrl := filepath.Join(dir, "browser-control.json")
			scale := filepath.Join(dir, "display-scale")
			if err := os.WriteFile(ctrl, []byte(bad), 0o640); err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command("python3", "-c", script)
			cmd.Env = append(os.Environ(),
				"CAGE_DISPLAY_SCALE=1.5",
				"CAGE_LOCK_STANDARD_RESOLUTION=1",
				"CAGE_WORKSPACE=/home/devuser/Workspace",
				"CAGE_BROWSER_CONTROL_PATH="+ctrl,
				"CAGE_DISPLAY_SCALE_PATH="+scale,
				"CAGE_SKIP_CHOWN=1",
			)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("PYCONTROL(%q) failed: %v\n%s", bad, err, out)
			}
			raw, err := os.ReadFile(ctrl)
			if err != nil {
				t.Fatal(err)
			}
			var parsed map[string]any
			if err := json.Unmarshal(raw, &parsed); err != nil {
				t.Fatalf("invalid browser-control.json after recovery: %v\n%s", err, raw)
			}
			tok, _ := parsed["token"].(string)
			if len(tok) != 64 {
				t.Fatalf("expected freshly generated 64-hex token, got %q", tok)
			}
			if parsed["display_scale"] != 1.5 || parsed["lock_standard_resolution"] != true {
				t.Fatalf("unexpected browser-control fields: %+v", parsed)
			}
			// Re-run preserves existing valid token.
			cmd2 := exec.Command("python3", "-c", script)
			cmd2.Env = cmd.Env
			if out, err := cmd2.CombinedOutput(); err != nil {
				t.Fatalf("second PYCONTROL failed: %v\n%s", err, out)
			}
			raw2, _ := os.ReadFile(ctrl)
			var parsed2 map[string]any
			_ = json.Unmarshal(raw2, &parsed2)
			if parsed2["token"] != tok {
				t.Fatalf("valid token was overwritten: %q -> %q", tok, parsed2["token"])
			}
			if tmps, _ := filepath.Glob(filepath.Join(dir, ".*.tmp")); len(tmps) != 0 {
				t.Fatalf("leftover temp files: %v", tmps)
			}
		}
	})

	t.Run("chromium_preferences_recovers_from_zero_byte_and_truncated_json", func(t *testing.T) {
		script := strings.ReplaceAll(extract("PYCODE"), "Path.home()", `Path(os.environ["FIXTURE"])`)
		for _, bad := range []string{"", `{"intl":`, `[]`, `{"intl":"not-a-dict","translate":123,"profile":null}`} {
			dir := t.TempDir()
			prefs := filepath.Join(dir, "profiles", "default", "Default", "Preferences")
			if err := os.MkdirAll(filepath.Dir(prefs), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(prefs, []byte(bad), 0o600); err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command("python3", "-c", script)
			cmd.Env = append(os.Environ(), "FIXTURE="+dir, "WS_LANGUAGE=zh-CN")
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("PYCODE(%q) failed: %v\n%s", bad, err, out)
			}
			raw, err := os.ReadFile(prefs)
			if err != nil {
				t.Fatal(err)
			}
			var parsed map[string]any
			if err := json.Unmarshal(raw, &parsed); err != nil {
				t.Fatalf("invalid Preferences JSON after recovery: %v\n%s", err, raw)
			}
			intl, _ := parsed["intl"].(map[string]any)
			if intl["accept_languages"] != "zh-CN,zh,en-US,en" {
				t.Fatalf("unexpected intl after recovery: %+v", intl)
			}
			if tmps, _ := filepath.Glob(filepath.Join(filepath.Dir(prefs), ".*.tmp")); len(tmps) != 0 {
				t.Fatalf("leftover temp files: %v", tmps)
			}
		}
	})
}
