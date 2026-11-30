package cage

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestBrowserLanguagePackageMigration(t *testing.T) {
	start := strings.Index(guestStart, "if ! dpkg-query")
	if start < 0 {
		t.Fatal("existing guests have no language package migration")
	}
	end := strings.Index(guestStart[start:], "\nfi\n")
	if end < 0 {
		t.Fatal("unterminated migration")
	}
	script := "set -euo pipefail\n" + guestStart[start:start+end+4] + "\nprintf continued\n"
	script = strings.ReplaceAll(script, "/var/lib/apt/lists", `"$FIXTURE/lists"`)
	for _, mode := range []string{"installed", "missing", "update-failure", "install-failure"} {
		t.Run(mode, func(t *testing.T) {
			dir := t.TempDir()
			lists := filepath.Join(dir, "lists")
			if err := os.Mkdir(lists, 0700); err != nil {
				t.Fatal(err)
			}
			for name, contents := range map[string]string{
				"security_Packages.lz4": "",
				"archive_Packages":      "package index",
				"lock":                  "",
			} {
				if err := os.WriteFile(filepath.Join(lists, name), []byte(contents), 0600); err != nil {
					t.Fatal(err)
				}
			}
			commands := map[string]string{
				"dpkg-query": "#!/bin/sh\nif [ \"$MODE\" = installed ] || [ -f \"$FIXTURE/installed\" ]; then printf 'install ok installed'; else exit 1; fi\n",
				"sudo":       "#!/bin/sh\nexec \"$@\"\n",
				"apt-get": `#!/bin/sh
set -eu
[ "$DEBIAN_FRONTEND" = noninteractive ]
[ "$APT_CONFIG" = "$FIXTURE/apt.conf" ]
printf '%s\n' "$*" >> "$FIXTURE/requests"
case "$1" in
 -o)
  [ "$#" = 5 ]
  case "$2" in
   APT::Update::Pre-Invoke::=*) sh -ec "${2#*=}";;
   *) exit 92;;
  esac
  [ ! -e "$FIXTURE/lists/security_Packages.lz4" ]
  [ -s "$FIXTURE/lists/archive_Packages" ]
  [ -f "$FIXTURE/lists/lock" ]
  [ "$3" = -o ]
  [ "$4" = 'APT::Update::Error-Mode=any' ]
  [ "$5" = update ]
  [ "$MODE" != update-failure ];;
 install)
  [ "$MODE" != install-failure ] || exit 100
  [ "$*" = 'install -y --no-install-recommends --no-remove chromium-l10n' ]
  touch "$FIXTURE/installed";;
 *) exit 91;;
esac
`,
			}
			for name, body := range commands {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0755); err != nil {
					t.Fatal(err)
				}
			}
			run := func() ([]byte, error) {
				cmd := exec.Command("bash", "-c", script)
				cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"), "FIXTURE="+dir, "MODE="+mode, "CAGE_APT_CONFIG="+filepath.Join(dir, "apt.conf"))
				return cmd.CombinedOutput()
			}
			out, err := run()
			failed := strings.HasSuffix(mode, "failure")
			if (err != nil) != failed || strings.Contains(string(out), "continued") == failed {
				t.Fatalf("migration %s: %v %s", mode, err, out)
			}
			requests, _ := os.ReadFile(filepath.Join(dir, "requests"))
			if mode == "installed" && len(requests) != 0 {
				t.Fatal("installed language package triggered network access")
			}
			if mode == "update-failure" && strings.Contains(string(requests), "install") {
				t.Fatal("installation continued after failed package index update")
			}
			if mode == "missing" {
				if out, err := run(); err != nil {
					t.Fatalf("second startup: %v %s", err, out)
				}
				again, _ := os.ReadFile(filepath.Join(dir, "requests"))
				if string(again) != string(requests) {
					t.Fatal("second startup reinstalled language package")
				}
			}
		})
	}
}

func TestBrowserLanguagePreferencesReplaceStaleSelection(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("guest Python interpreter unavailable")
	}
	start := strings.Index(guestStart, "import json, os, re\nfrom pathlib import Path\nacct = \"default\"")
	if start < 0 {
		t.Fatal("browser preference writer not found")
	}
	end := strings.Index(guestStart[start:], "\nPYCODE")
	script := strings.ReplaceAll(guestStart[start:start+end], "Path.home()", `Path(os.environ["FIXTURE"])`)
	dir := t.TempDir()
	profile := filepath.Join(dir, "profiles", "default", "Default")
	if err := os.MkdirAll(profile, 0700); err != nil {
		t.Fatal(err)
	}
	prefs := filepath.Join(profile, "Preferences")
	if err := os.WriteFile(prefs, []byte(`{"intl":{"accept_languages":"en-US","selected_languages":"en-US"},"unrelated":{"keep":true}}`), 0600); err != nil {
		t.Fatal(err)
	}
	for language, want := range map[string]string{
		"zh-TW": "zh-TW,zh,en-US,en",
		"fr-FR": "fr-FR,fr,en-US,en",
		"en-US": "en-US,en",
	} {
		cmd := exec.Command("python3", "-c", script)
		cmd.Env = append(os.Environ(), "FIXTURE="+dir, "WS_LANGUAGE="+language)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v %s", err, out)
		}
		data, err := os.ReadFile(prefs)
		if err != nil {
			t.Fatal(err)
		}
		var settings struct {
			Intl      map[string]string `json:"intl"`
			Unrelated map[string]bool   `json:"unrelated"`
		}
		if err := json.Unmarshal(data, &settings); err != nil {
			t.Fatal(err)
		}
		if settings.Intl["accept_languages"] != want || settings.Intl["selected_languages"] != want || !settings.Unrelated["keep"] {
			t.Fatalf("preference update lost language chain or unrelated settings: %s (want %s)", data, want)
		}
	}
}

func TestCJKFallbackFontConfigOnlyAppliesToChineseLocales(t *testing.T) {
	start := strings.Index(guestStart, `case "${WS_LANGUAGE:-}:${CAGE_LOCALE:-}" in`)
	if start < 0 {
		t.Fatal("locale-gated CJK fontconfig block missing")
	}
	end := strings.Index(guestStart[start:], "\nesac\n")
	if end < 0 {
		t.Fatal("unterminated fontconfig case block")
	}
	dir := t.TempDir()
	conf := filepath.Join(dir, "71-english-cjk-fallback.conf")
	rejectConf := filepath.Join(dir, "71-reject-cjk-fonts.conf")
	snippet := strings.ReplaceAll(guestStart[start:start+end+5], "/etc/fonts/conf.d/71-english-cjk-fallback.conf", conf)
	snippet = strings.ReplaceAll(snippet, "/etc/fonts/conf.d/71-reject-cjk-fonts.conf", rejectConf)
	snippet = "set -euo pipefail\nsudo() { \"$@\"; }\n" + snippet

	run := func(lang, locale string) {
		cmd := exec.Command("bash", "-c", snippet)
		cmd.Env = append(os.Environ(), "WS_LANGUAGE="+lang, "CAGE_LOCALE="+locale)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s/%s failed: %v %s", lang, locale, err, out)
		}
	}
	run("zh-CN", "zh_CN.UTF-8")
	data, err := os.ReadFile(conf)
	if err != nil || !strings.Contains(string(data), "Noto Sans CJK SC") {
		t.Fatalf("expected SC fallback in zh-CN: %v %s", err, data)
	}
	if _, err := os.Stat(rejectConf); !os.IsNotExist(err) {
		t.Fatal("zh-CN locale should not retain CJK rejection fontconfig")
	}
	run("zh-TW", "zh_TW.UTF-8")
	data, err = os.ReadFile(conf)
	if err != nil || !strings.Contains(string(data), "Noto Sans CJK TC") {
		t.Fatalf("expected TC fallback in zh-TW: %v %s", err, data)
	}
	run("en-US", "en_US.UTF-8")
	if _, err := os.Stat(conf); !os.IsNotExist(err) {
		t.Fatal("non-Chinese locale retained CJK fallback fontconfig")
	}
	if _, err := os.Stat(rejectConf); !os.IsNotExist(err) {
		t.Fatal("en-US locale should not reject installed multi-language CJK fonts")
	}
	run("ja-JP", "ja_JP.UTF-8")
	if _, err := os.Stat(conf); !os.IsNotExist(err) {
		t.Fatal("ja-JP locale retained Chinese fallback fontconfig")
	}
	if _, err := os.Stat(rejectConf); !os.IsNotExist(err) {
		t.Fatal("ja-JP locale retained CJK rejection fontconfig")
	}
}

func TestBrowserLanguagePackageMigrationSkipsOffline(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("bash test runs on POSIX")
	}
	start := strings.Index(guestStart, "if ! dpkg-query")
	if start < 0 {
		t.Fatal("language package migration block missing")
	}
	end := strings.Index(guestStart[start:], "\nfi\n")
	if end < 0 {
		t.Fatal("unterminated migration block")
	}
	script := "set -euo pipefail\n" + guestStart[start:start+end+4] + "\nprintf continued\n"
	for _, tc := range []struct {
		name string
		env  []string
	}{
		{name: "explicit_offline_flag", env: []string{"CAGE_OFFLINE=1", "CAGE_APT_CONFIG=/tmp/apt.conf"}},
		{name: "unset_apt_config", env: []string{"CAGE_OFFLINE=0", "CAGE_APT_CONFIG="}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			for name, body := range map[string]string{
				"dpkg-query": "#!/bin/sh\nexit 1\n",
				"sudo":       "#!/bin/sh\nexec \"$@\"\n",
				"apt-get":    "#!/bin/sh\necho UNEXPECTED_APT_CALL >&2\nexit 99\n",
			} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			cmd := exec.Command("bash", "-c", script)
			cmd.Env = append(append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH")), tc.env...)
			out, err := cmd.CombinedOutput()
			if err != nil || !strings.Contains(string(out), "continued") || strings.Contains(string(out), "UNEXPECTED_APT_CALL") {
				t.Fatalf("offline case %s failed: err=%v out=%s", tc.name, err, out)
			}
		})
	}
}

func TestGuestStartHardensUserDataPropagationAndFiltersMirrors(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX guest script test")
	}
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	if strings.Contains(guestStart, "printf '%b'") {
		t.Fatalf("guest-start.sh must not use %s to decode mount paths", "printf '%b'")
	}
	for _, must := range []string{
		`sudo chmod 0700 "$ud_mp"`,
		`sudo mount --make-rprivate "$ud_mp"`,
		`sudo mount --make-rprivate "$HOME"`,
		`sudo mount --make-private "$proj_dir"`,
		`sudo mount --make-private "$dst"`,
		`/mnt/lima-userdata /mnt/lima-userdata-*`,
	} {
		if !strings.Contains(guestStart, must) {
			t.Fatalf("guest-start.sh missing userdata propagation hardening %q", must)
		}
	}

	extractHeredoc := func(marker string) string {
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

	t.Run("detach_userdata_mirrors_makes_private_before_unmount", func(t *testing.T) {
		detachPy := extractHeredoc("PY_DETACH_UD_MIRRORS")
		td := t.TempDir()
		fakeMI := filepath.Join(td, "mountinfo")
		miContent := strings.Join([]string{
			`10 1 253:1 / /mnt/lima-userdata-abc rw,relatime shared:1 - ext4 /dev/vdb1 rw`,
			`11 10 0:42 / /mnt/lima-userdata-abc/work/Projects/My\040App rw,relatime shared:2 - virtiofs tag0 rw`,
			`12 11 0:42 /.git/hooks /mnt/lima-userdata-abc/work/Projects/My\040App/.git/hooks rw,relatime shared:3 - virtiofs tag0 rw`,
			`13 1 0:42 / /home/u/Projects/My\040App rw,relatime shared:2 - virtiofs tag0 rw`,
		}, "\n") + "\n"
		if err := os.WriteFile(fakeMI, []byte(miContent), 0o600); err != nil {
			t.Fatal(err)
		}
		logPath := filepath.Join(td, "ops.log")
		for _, tool := range []string{"mount", "umount"} {
			stub := "#!/bin/sh\necho \"" + tool + " $*\" >> " + logPath + "\n"
			if err := os.WriteFile(filepath.Join(td, tool), []byte(stub), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		patched := strings.ReplaceAll(detachPy, "/proc/self/mountinfo", fakeMI)
		cmd := exec.Command("python3", "-c", patched, "/mnt/lima-userdata-abc")
		cmd.Env = append(os.Environ(), "PATH="+td+":"+os.Getenv("PATH"))
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("detach script failed: %v\n%s", err, out)
		}
		rawOps, err := os.ReadFile(logPath)
		if err != nil {
			t.Fatal(err)
		}
		got := strings.Split(strings.TrimSpace(string(rawOps)), "\n")
		want := []string{
			"mount --make-private /mnt/lima-userdata-abc/work/Projects/My App/.git/hooks",
			"mount --make-private /mnt/lima-userdata-abc/work/Projects/My App",
			"umount /mnt/lima-userdata-abc/work/Projects/My App/.git/hooks",
			"umount /mnt/lima-userdata-abc/work/Projects/My App",
		}
		if !slices.Equal(got, want) {
			t.Fatalf("detach ops mismatch:\ngot =%q\nwant=%q", got, want)
		}
	})

	t.Run("detach_userdata_mirrors_unmounts_stacked_layers", func(t *testing.T) {
		detachPy := extractHeredoc("PY_DETACH_UD_MIRRORS")
		td := t.TempDir()
		fakeMI := filepath.Join(td, "mountinfo")
		miContent := strings.Join([]string{
			`10 1 253:1 / /mnt/lima-userdata rw,relatime shared:1 - ext4 /dev/vdb1 rw`,
			`11 10 0:42 / /mnt/lima-userdata/work/Projects/Repo rw,relatime shared:2 - virtiofs tag0 rw`,
			`12 11 0:42 /.git/hooks /mnt/lima-userdata/work/Projects/Repo/.git/hooks rw,relatime shared:2 - virtiofs tag0 rw`,
			`13 12 0:42 /.git/hooks /mnt/lima-userdata/work/Projects/Repo/.git/hooks rw,relatime shared:2 - virtiofs tag0 rw`,
		}, "\n") + "\n"
		if err := os.WriteFile(fakeMI, []byte(miContent), 0o600); err != nil {
			t.Fatal(err)
		}
		logPath := filepath.Join(td, "ops.log")
		for _, tool := range []string{"mount", "umount"} {
			stub := "#!/bin/sh\necho \"" + tool + " $*\" >> " + logPath + "\n"
			if err := os.WriteFile(filepath.Join(td, tool), []byte(stub), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		patched := strings.ReplaceAll(detachPy, "/proc/self/mountinfo", fakeMI)
		cmd := exec.Command("python3", "-c", patched, "/mnt/lima-userdata")
		cmd.Env = append(os.Environ(), "PATH="+td+":"+os.Getenv("PATH"))
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("detach stacked script failed: %v\n%s", err, out)
		}
		rawOps, err := os.ReadFile(logPath)
		if err != nil {
			t.Fatal(err)
		}
		got := strings.Split(strings.TrimSpace(string(rawOps)), "\n")
		want := []string{
			"mount --make-private /mnt/lima-userdata/work/Projects/Repo/.git/hooks",
			"mount --make-private /mnt/lima-userdata/work/Projects/Repo",
			"umount /mnt/lima-userdata/work/Projects/Repo/.git/hooks",
			"mount --make-private /mnt/lima-userdata/work/Projects/Repo/.git/hooks",
			"umount /mnt/lima-userdata/work/Projects/Repo/.git/hooks",
			"umount /mnt/lima-userdata/work/Projects/Repo",
		}
		if !slices.Equal(got, want) {
			t.Fatalf("stacked detach ops mismatch:\ngot =%q\nwant=%q", got, want)
		}
	})

	t.Run("existing_vm_hardening_block_locks_userdata_and_tolerates_non_mountpoints", func(t *testing.T) {
		start := strings.Index(guestStart, "# Lock persistent userdata backing mountpoints")
		if start < 0 {
			t.Fatal("userdata hardening block missing")
		}
		endMarker := "\nif [ \"$PWD\" != \"$HOME/Workspace\" ]"
		end := strings.Index(guestStart[start:], endMarker)
		if end < 0 {
			t.Fatal("userdata hardening block end missing")
		}
		block := guestStart[start : start+end]

		runBlock := func(t *testing.T, withUserdata bool) []string {
			t.Helper()
			td := t.TempDir()
			homeRoot := filepath.Join(td, "home")
			workHome := filepath.Join(homeRoot, "work")
			browserHome := filepath.Join(homeRoot, "browser")
			mntRoot := filepath.Join(td, "mnt")
			for _, d := range []string{workHome, browserHome, mntRoot} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			envFile := filepath.Join(td, "userdata-homes.env")
			fakeMI := filepath.Join(td, "mountinfo")
			mounted := map[string]bool{workHome: true, browserHome: true}
			if withUserdata {
				udMounted := filepath.Join(mntRoot, "lima-userdata-abc")
				udLegacy := filepath.Join(mntRoot, "lima-userdata")
				udPlain := filepath.Join(mntRoot, "lima-userdata-stale")
				for _, d := range []string{udMounted, udLegacy, udPlain} {
					if err := os.MkdirAll(d, 0o755); err != nil {
						t.Fatal(err)
					}
				}
				mounted[udMounted] = true
				mounted[udLegacy] = true
				envContent := "USERDATA_MOUNT=\"" + udMounted + "\"\nWORK_HOME=\"" + workHome + "\"\nBROWSER_HOME=\"" + browserHome + "\"\n"
				if err := os.WriteFile(envFile, []byte(envContent), 0o600); err != nil {
					t.Fatal(err)
				}
				miContent := "11 10 0:42 / " + udMounted + "/work/Projects/App rw,relatime shared:2 - virtiofs tag0 rw\n"
				if err := os.WriteFile(fakeMI, []byte(miContent), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			mountedList := filepath.Join(td, "mounted.txt")
			var lines []string
			for k := range mounted {
				lines = append(lines, k)
			}
			if err := os.WriteFile(mountedList, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			logPath := filepath.Join(td, "ops.log")
			stubs := map[string]string{
				"sudo":       "#!/bin/sh\nexec \"$@\"\n",
				"mountpoint": "#!/bin/sh\ngrep -Fxq \"$2\" " + mountedList + "\n",
				"chown":      "#!/bin/sh\necho \"chown $*\" >> " + logPath + "\n",
				"chmod":      "#!/bin/sh\necho \"chmod $*\" >> " + logPath + "\n",
				"mount":      "#!/bin/sh\necho \"mount $*\" >> " + logPath + "\n",
				"umount":     "#!/bin/sh\necho \"umount $*\" >> " + logPath + "\n",
			}
			for name, body := range stubs {
				if err := os.WriteFile(filepath.Join(td, name), []byte(body), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			patched := strings.ReplaceAll(block, "/etc/workbench/userdata-homes.env", envFile)
			patched = strings.ReplaceAll(patched, "/mnt/lima-userdata", filepath.Join(mntRoot, "lima-userdata"))
			patched = strings.ReplaceAll(patched, "/home/*", filepath.Join(homeRoot, "*"))
			patched = strings.ReplaceAll(patched, "/proc/self/mountinfo", fakeMI)
			patched = strings.ReplaceAll(patched, "/usr/bin/python3", "python3")
			cmd := exec.Command("bash", "-c", "set -euo pipefail\n"+patched+"\n")
			cmd.Env = append(os.Environ(), "PATH="+td+":"+os.Getenv("PATH"), "HOME="+workHome)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("hardening block failed (withUserdata=%v): %v\n%s", withUserdata, err, out)
			}
			raw, _ := os.ReadFile(logPath)
			if strings.TrimSpace(string(raw)) == "" {
				return nil
			}
			return strings.Split(strings.TrimSpace(string(raw)), "\n")
		}

		opsWith := runBlock(t, true)
		opsJoined := strings.Join(opsWith, "\n")
		for _, wantSub := range []string{
			"mount --make-rprivate ",
			"chmod 0700 ",
			"lima-userdata-abc",
			"lima-userdata-stale",
			"umount ",
		} {
			if !strings.Contains(opsJoined, wantSub) {
				t.Fatalf("expected %q in hardening ops:\n%s", wantSub, opsJoined)
			}
		}
		// Deduplication: lima-userdata-abc (in env AND glob) must only be chmod'd once.
		chmodAbc := 0
		for _, line := range opsWith {
			if strings.HasPrefix(line, "chmod 0700 ") && strings.HasSuffix(line, "/lima-userdata-abc") {
				chmodAbc++
			}
		}
		if chmodAbc != 1 {
			t.Fatalf("expected lima-userdata-abc chmod once, got %d:\n%s", chmodAbc, opsJoined)
		}
		// Non-mountpoint stale dir gets chmod 0700 without triggering mount --make-rprivate.
		for _, line := range opsWith {
			if strings.HasPrefix(line, "mount --make-rprivate ") && strings.HasSuffix(line, "/lima-userdata-stale") {
				t.Fatalf("non-mountpoint stale dir should not call mount --make-rprivate:\n%s", opsJoined)
			}
		}

		// Ephemeral VM without userdata-homes.env or /mnt/lima-userdata* must succeed cleanly.
		opsWithout := runBlock(t, false)
		for _, line := range opsWithout {
			if strings.Contains(line, "lima-userdata") {
				t.Fatalf("ephemeral VM should not touch lima-userdata paths: %q", opsWithout)
			}
		}
	})

	t.Run("enum_vfs_filters_userdata_mirrors_and_decodes_octal", func(t *testing.T) {
		enumPy := extractHeredoc("PY_ENUM_VFS")
		td := t.TempDir()
		home := filepath.Join(td, "home")
		projHome := filepath.Join(home, "Projects", "App")
		projExt := filepath.Join(td, "Volumes", "My Drive", "Repo")
		udRoot := filepath.Join(td, "mnt", "lima-userdata-abc")
		udMirror := filepath.Join(udRoot, "work", "Projects", "App")
		for _, dir := range []string{projHome, projExt, udMirror} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		envFile := filepath.Join(td, "userdata-homes.env")
		if err := os.WriteFile(envFile, []byte("USERDATA_MOUNT="+udRoot+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		fakeMI := filepath.Join(td, "mountinfo")
		miContent := strings.Join([]string{
			"20 1 0:42 / " + projHome + " rw - virtiofs tag0 rw",
			"21 1 0:43 / " + strings.ReplaceAll(projExt, " ", `\040`) + " rw - virtiofs tag1 rw",
			"22 1 0:42 / " + udMirror + " rw - virtiofs tag0 rw",
			"23 1 0:42 / /mnt/lima-userdata-xyz/work/Projects/Other rw - virtiofs tag0 rw",
			"24 1 0:42 / /mnt/lima-userdata/work/Projects/Legacy rw - virtiofs tag0 rw",
			"25 1 0:42 /.git/hooks " + projHome + "/.git/hooks ro - virtiofs tag0 rw",
		}, "\n") + "\n"
		if err := os.WriteFile(fakeMI, []byte(miContent), 0o600); err != nil {
			t.Fatal(err)
		}
		patched := strings.ReplaceAll(enumPy, "/proc/self/mountinfo", fakeMI)
		patched = strings.ReplaceAll(patched, "/etc/workbench/userdata-homes.env", envFile)
		cmd := exec.Command("python3", "-c", patched, home)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("enum script failed: %v\n%s", err, out)
		}
		var got []string
		for _, entry := range strings.Split(string(out), "\x00") {
			if entry != "" {
				got = append(got, entry)
			}
		}
		if !slices.Contains(got, projHome) || !slices.Contains(got, projExt) {
			t.Fatalf("missing expected project targets in %q", got)
		}
		for _, entry := range got {
			if entry == udMirror || strings.Contains(entry, "lima-userdata") || strings.HasSuffix(entry, "/.git/hooks") {
				t.Fatalf("userdata mirror or git mask leaked into VFS enum: %q", entry)
			}
		}
	})
}
