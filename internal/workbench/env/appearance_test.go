package env

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestAppearanceSaveDoesNotChangeEnvironmentAndRejectsBadInput(t *testing.T) {
	h := newTestHarness(t)
	h.svc.preferences.Workspace = "/project"
	h.setJobForTest(Job{Running: true, Kind: "start"})
	a := DefaultAppearance()
	if a.Mode != "system" {
		t.Fatalf("expected DefaultAppearance.Mode=system, got %q", a.Mode)
	}
	a.Mode = "dark"
	a.GlassClarity = "frosted"
	a.SoundEffects = true
	a.UIFontSize = 16
	b, _ := json.Marshal(a)
	w := h.req(http.MethodPost, "/api/appearance", h.svc.origin, string(b), true, false)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	if !h.svc.jobs.snapshot().Running || h.svc.jobs.snapshot().Kind != "start" || h.svc.GetPreferences().Workspace != "/project" {
		t.Fatal("appearance changed environment state")
	}
	w = h.req(http.MethodGet, "/api/appearance", "", "", true, false)
	var saved Appearance
	if err := json.Unmarshal(w.Body.Bytes(), &saved); err != nil || !reflect.DeepEqual(saved, a) {
		t.Fatalf("appearance did not round trip: %s", w.Body.String())
	}
	a.UIFontSize = 400
	b, _ = json.Marshal(a)
	w = h.req(http.MethodPost, "/api/appearance", h.svc.origin, string(b), true, false)
	if w.Code == 200 {
		t.Fatal("invalid appearance accepted")
	}
	stored, _ := os.ReadFile(filepath.Join(h.svc.profile, "appearance.json"))
	if bytes.Contains(stored, []byte("400")) {
		t.Fatal("invalid settings replaced saved appearance")
	}
}

func TestAppearanceCustomThemesPersistAndInvalidUpdatesKeepFile(t *testing.T) {
	h := newTestHarness(t)
	a := DefaultAppearance()
	a.Light.Colors = map[string]string{"chrome": "#123456", "buttonInk": "#abcdef"}
	a.Dark.Terminal = map[string]string{"background": "#112233", "brightRed": "#aabbcc"}
	a.CustomThemes = []SavedAppearanceTheme{{ID: "my-theme", Name: "我的配色", Light: a.Light, Dark: a.Dark}}
	save := func(a Appearance) int {
		b, _ := json.Marshal(a)
		return h.req(http.MethodPost, "/api/appearance", h.svc.origin, string(b), true, false).Code
	}
	if code := save(a); code != 200 {
		t.Fatalf("save failed: %d", code)
	}
	original, err := os.ReadFile(filepath.Join(h.svc.profile, "appearance.json"))
	if err != nil {
		t.Fatal(err)
	}
	h2 := newTestHarness(t, func(d *Deps) {
		d.Profile = h.svc.profile
		d.ConfigPath = h.svc.configPath
	})
	w := h2.req(http.MethodGet, "/api/appearance", "", "", true, false)
	var loaded Appearance
	if err := json.Unmarshal(w.Body.Bytes(), &loaded); err != nil || !reflect.DeepEqual(loaded, a) {
		t.Fatalf("lost saved themes: %s", w.Body.String())
	}
	for _, mutate := range []func(*Appearance){
		func(a *Appearance) { a.Light.Colors["chrome"] = "red" },
		func(a *Appearance) { a.Dark.Terminal["unknown"] = "#ffffff" },
		func(a *Appearance) { a.CustomThemes[0].Name = "  " },
		func(a *Appearance) { a.CustomThemes = append(a.CustomThemes, a.CustomThemes[0]) },
		func(a *Appearance) { a.CustomThemes[0].Dark.Colors = map[string]string{"line": "#abc"} },
	} {
		var invalid Appearance
		if err := json.Unmarshal(original, &invalid); err != nil {
			t.Fatal(err)
		}
		mutate(&invalid)
		if code := save(invalid); code == 200 {
			t.Fatal("invalid theme accepted")
		}
		stored, _ := os.ReadFile(filepath.Join(h.svc.profile, "appearance.json"))
		if !bytes.Equal(stored, original) {
			t.Fatal("invalid input replaced valid theme file")
		}
	}
	// The library can exceed the old 64 KB appearance request limit.
	for i := 1; i < 50; i++ {
		item := SavedAppearanceTheme{ID: fmt.Sprintf("theme-%d", i), Name: "配色", Light: a.Light, Dark: a.Dark}
		item.Light.Fonts.UI = strings.Repeat("a", 200)
		item.Light.Fonts.Code = strings.Repeat("b", 200)
		item.Dark.Fonts = item.Light.Fonts
		for _, theme := range []*AppearanceTheme{&item.Light, &item.Dark} {
			theme.Colors = make(map[string]string)
			theme.Terminal = make(map[string]string)
			for _, key := range appearanceColorKeys {
				theme.Colors[key] = "#123456"
			}
			for _, key := range terminalColorKeys {
				theme.Terminal[key] = "#abcdef"
			}
		}
		a.CustomThemes = append(a.CustomThemes, item)
	}
	b, _ := json.Marshal(a)
	if len(b) <= 64<<10 {
		t.Fatal("fixture must exceed old request limit")
	}
	if code := save(a); code != 200 {
		t.Fatalf("large custom themes failed: %d", code)
	}
	a.CustomThemes = append(a.CustomThemes, SavedAppearanceTheme{ID: "overflow", Name: "超限", Light: a.Light, Dark: a.Dark})
	if code := save(a); code == 200 {
		t.Fatal("library limit not enforced")
	}
}

func TestAppearanceLegacyFileKeepsDerivedDefaults(t *testing.T) {
	h := newTestHarness(t)
	old := DefaultAppearance()
	b, _ := json.Marshal(old)
	if err := os.WriteFile(filepath.Join(h.svc.profile, "appearance.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}
	w := h.req(http.MethodGet, "/api/appearance", "", "", true, false)
	if w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var loaded Appearance
	if err := json.Unmarshal(w.Body.Bytes(), &loaded); err != nil || !reflect.DeepEqual(loaded, old) {
		t.Fatalf("legacy appearance lost: %s", w.Body.String())
	}
}

func TestGetAppearanceQuarantinesSemanticallyInvalidDiskFileAndRecovers(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{"out_of_range_font_size", `{"mode":"system","uiFontSize":999,"codeFontSize":12,"reducedMotion":"system","lightTheme":{"accent":"#c6613f","surface":"#faf9f5","ink":"#141413","contrast":45},"darkTheme":{"accent":"#d97757","surface":"#262624","ink":"#faf9f5","contrast":60}}`},
		{"invalid_hex_color", `{"mode":"light","uiFontSize":13,"codeFontSize":12,"reducedMotion":"system","lightTheme":{"accent":"not-a-color","surface":"#faf9f5","ink":"#141413","contrast":45},"darkTheme":{"accent":"#d97757","surface":"#262624","ink":"#faf9f5","contrast":60}}`},
		{"invalid_mode", `{"mode":"neon","uiFontSize":13,"codeFontSize":12,"reducedMotion":"system","lightTheme":{"accent":"#c6613f","surface":"#faf9f5","ink":"#141413","contrast":45},"darkTheme":{"accent":"#d97757","surface":"#262624","ink":"#faf9f5","contrast":60}}`},
		{"invalid_glass_clarity", `{"mode":"system","glassClarity":"mirror","uiFontSize":13,"codeFontSize":12,"reducedMotion":"system","lightTheme":{"accent":"#c6613f","surface":"#faf9f5","ink":"#141413","contrast":45},"darkTheme":{"accent":"#d97757","surface":"#262624","ink":"#faf9f5","contrast":60}}`},
		{"wrong_field_type", `{"mode":"system","uiFontSize":"huge"}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newTestHarness(t)
			appPath := filepath.Join(h.svc.profile, "appearance.json")
			if err := os.WriteFile(appPath, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			w := h.req(http.MethodGet, "/api/appearance", "", "", true, false)
			if w.Code != http.StatusOK {
				t.Fatalf("GET /api/appearance on %s = %d (want 200): %s", tc.name, w.Code, w.Body.String())
			}
			var got Appearance
			if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || !reflect.DeepEqual(got, DefaultAppearance()) {
				t.Fatalf("expected DefaultAppearance recovery for %s, got %s (%v)", tc.name, w.Body.String(), err)
			}
			if matches, _ := filepath.Glob(appPath + ".corrupt.*"); len(matches) != 1 {
				t.Fatalf("expected quarantined backup for %s, got %v", tc.name, matches)
			}
			if _, err := os.Stat(appPath); !os.IsNotExist(err) {
				t.Fatalf("expected invalid appearance.json removed after quarantine, stat err=%v", err)
			}
			// Subsequent GET continues succeeding cleanly.
			w2 := h.req(http.MethodGet, "/api/appearance", "", "", true, false)
			if w2.Code != http.StatusOK {
				t.Fatalf("second GET /api/appearance = %d: %s", w2.Code, w2.Body.String())
			}
		})
	}
}

func TestSaveAppearanceSystemModeSyncsIDEThemeForEffectiveVariant(t *testing.T) {
	origDetect := detectSystemThemeVariant
	t.Cleanup(func() { detectSystemThemeVariant = origDetect })

	for _, sysVariant := range []string{"dark", "light"} {
		t.Run("system_"+sysVariant, func(t *testing.T) {
			detectSystemThemeVariant = func() string { return sysVariant }

			var gotVariant, gotTheme string
			var gotColors map[string]string
			called := 0
			h := newTestHarness(t, func(d *Deps) {
				d.OnAppearanceSaved = func(_ context.Context, variant, colorTheme string, colors map[string]string) {
					called++
					gotVariant = variant
					gotTheme = colorTheme
					gotColors = colors
				}
			})

			a := DefaultAppearance()
			a.Mode = "system"
			a.Light.Surface = "#f1f2f3"
			a.Light.Accent = "#112233"
			a.Light.Colors = map[string]string{"chrome": "#e1e2e3", "line": "#d1d2d3"}
			a.Dark.Surface = "#101112"
			a.Dark.Accent = "#aa5522"
			a.Dark.Colors = map[string]string{"sidebar": "#1a1b1c", "line": "#2a2b2c"}

			b, _ := json.Marshal(a)
			w := h.req(http.MethodPost, "/api/appearance", h.svc.origin, string(b), true, false)
			if w.Code != http.StatusOK {
				t.Fatalf("POST /api/appearance failed: %d %s", w.Code, w.Body.String())
			}
			if called != 1 || gotVariant != sysVariant {
				t.Fatalf("expected OnAppearanceSaved called once with variant=%q, got called=%d variant=%q", sysVariant, called, gotVariant)
			}
			if sysVariant == "dark" {
				if gotTheme != "Default Dark Modern" || gotColors["surface"] != "#101112" || gotColors["chrome"] != "#1a1b1c" || gotColors["border"] != "#2a2b2c" || gotColors["accent"] != "#aa5522" {
					t.Fatalf("unexpected dark IDE sync payload: theme=%q colors=%+v", gotTheme, gotColors)
				}
			} else {
				if gotTheme != "Default Light Modern" || gotColors["surface"] != "#f1f2f3" || gotColors["chrome"] != "#e1e2e3" || gotColors["border"] != "#d1d2d3" || gotColors["accent"] != "#112233" {
					t.Fatalf("unexpected light IDE sync payload: theme=%q colors=%+v", gotTheme, gotColors)
				}
			}
		})
	}

	// Client hint header takes precedence over OS probe when mode is "system".
	detectSystemThemeVariant = func() string { return "light" }
	var hintedVariant string
	h := newTestHarness(t, func(d *Deps) {
		d.OnAppearanceSaved = func(_ context.Context, variant, _ string, _ map[string]string) {
			hintedVariant = variant
		}
	})
	a := DefaultAppearance()
	a.Mode = "system"
	body, _ := json.Marshal(a)
	r := httptest.NewRequest(http.MethodPost, h.svc.origin+"/api/appearance", bytes.NewReader(body))
	r.Header.Set("Origin", h.svc.origin)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Sec-CH-Prefers-Color-Scheme", `"dark"`)
	r.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.session})
	w := httptest.NewRecorder()
	h.router.ServeHTTP(w, r)
	if w.Code != http.StatusOK || hintedVariant != "dark" {
		t.Fatalf("client hint dark failed: code=%d variant=%q body=%s", w.Code, hintedVariant, w.Body.String())
	}

	// Unsafe custom font strings are rejected while valid font stacks pass.
	for _, badFont := range []string{`"Inter`, `Inter\`, `url(https://evil)`, `var(--x)`, "Inter\x00"} {
		bad := DefaultAppearance()
		bad.Light.Fonts.UI = badFont
		if err := bad.validate(); err == nil {
			t.Fatalf("expected dangerous font %q to be rejected", badFont)
		}
	}
	good := DefaultAppearance()
	good.Light.Fonts.UI = `"PingFang SC", Inter, sans-serif`
	good.Dark.Fonts.Code = `'JetBrains Mono', Menlo, monospace`
	if err := good.validate(); err != nil {
		t.Fatalf("expected valid font stacks to pass, got %v", err)
	}
}
