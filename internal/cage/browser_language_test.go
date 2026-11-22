package cage

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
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
	start := strings.Index(guestStart, "import json, os\nfrom pathlib import Path\np = Path.home()")
	if start < 0 {
		t.Fatal("browser preference writer not found")
	}
	end := strings.Index(guestStart[start:], "\nPYCODE")
	script := strings.Replace(guestStart[start:start+end], "Path.home()", `Path(os.environ["FIXTURE"])`, 1)
	dir := t.TempDir()
	profile := filepath.Join(dir, "profile", "Default")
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
	rejectData, err := os.ReadFile(rejectConf)
	if err != nil || !strings.Contains(string(rejectData), "<rejectfont>") {
		t.Fatalf("expected CJK font rejection in en-US: %v %s", err, rejectData)
	}
	run("ja-JP", "ja_JP.UTF-8")
	if _, err := os.Stat(conf); !os.IsNotExist(err) {
		t.Fatal("ja-JP locale retained Chinese fallback fontconfig")
	}
	if _, err := os.Stat(rejectConf); !os.IsNotExist(err) {
		t.Fatal("ja-JP locale retained CJK rejection fontconfig")
	}
}
