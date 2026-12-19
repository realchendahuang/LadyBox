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

func TestDefaultAppearanceMatchesToneUIv12RadixSand(t *testing.T) {
	a := DefaultAppearance()
	if a.Mode != "system" ||
		a.DhAccent != "terracotta" ||
		a.DhRadius != "balanced" ||
		a.DhDensity != "compact" ||
		a.DhSurface != "glass" ||
		a.DhMotion != "crisp" ||
		a.GlassClarity != "regular" {
		t.Fatalf("unexpected Tone UI v1.2.1 default knobs: %+v", a)
	}
	if a.Light.Preset != "codex" || a.Light.Accent != "#ba5b3c" || a.Light.Surface != "#fdfdfc" || a.Light.Ink != "#171615" || a.Light.Contrast != 45 {
		t.Fatalf("unexpected Tone UI v1.2.1 light defaults: %+v", a.Light)
	}
	if a.Dark.Preset != "codex" || a.Dark.Accent != "#d27f65" || a.Dark.Surface != "#101010" || a.Dark.Ink != "#f5f4f2" || a.Dark.Contrast != 60 {
		t.Fatalf("unexpected Tone UI v1.2.1 dark defaults: %+v", a.Dark)
	}
	if err := a.validate(); err != nil {
		t.Fatalf("DefaultAppearance failed validation: %v", err)
	}
	// Tone UI 12px typography floor rejects ClaudeFontSize < 12 on save.
	a.ClaudeFontSize = 11
	if err := a.validate(); err == nil {
		t.Fatal("expected ClaudeFontSize=11 to be rejected by 12px floor")
	}
}

func TestSaveAppearanceAcceptsToneUIv12AndLegacyEnums(t *testing.T) {
	h := newTestHarness(t)
	post := func(a Appearance) *httptest.ResponseRecorder {
		b, err := json.Marshal(a)
		if err != nil {
			t.Fatal(err)
		}
		return h.req(http.MethodPost, "/api/appearance", h.svc.origin, string(b), true, false)
	}

	// All Tone UI v12 accents, densities, surfaces, radii, motions, glass clarities, and common presets.
	toneAccents := []string{"terracotta", "cobalt", "forest", "indigo", "crimson", "obsidian"}
	toneDensities := []string{"compact", "default", "spacious"}
	toneSurfaces := []string{"glass", "solid"}
	radii := []string{"sharp", "balanced", "soft"}
	motions := []string{"instant", "crisp", "fluid"}
	clarities := []string{"clear", "regular", "frosted", "tinted"}
	presets := []string{"codex", "zinc-studio", "claude-warm", "vscode-modern", "high-contrast"}

	for _, accent := range toneAccents {
		for _, density := range toneDensities {
			for _, surface := range toneSurfaces {
				a := DefaultAppearance()
				a.DhAccent = accent
				a.DhDensity = density
				a.DhSurface = surface
				w := post(a)
				if w.Code != http.StatusOK {
					t.Fatalf("Tone UI v12 combo (%s, %s, %s) rejected: %d %s", accent, density, surface, w.Code, w.Body.String())
				}
			}
		}
	}
	for i, radius := range radii {
		a := DefaultAppearance()
		a.DhRadius = radius
		a.DhMotion = motions[i%len(motions)]
		a.GlassClarity = clarities[i%len(clarities)]
		a.Light.Preset = presets[i%len(presets)]
		a.Dark.Preset = presets[(i+1)%len(presets)]
		if w := post(a); w.Code != http.StatusOK {
			t.Fatalf("Tone UI v12 radius/motion/clarity combo failed: %d %s", w.Code, w.Body.String())
		}
	}
	for _, clarity := range clarities {
		a := DefaultAppearance()
		a.GlassClarity = clarity
		if w := post(a); w.Code != http.StatusOK {
			t.Fatalf("glassClarity %q rejected: %d %s", clarity, w.Code, w.Body.String())
		}
	}

	// Legacy persisted values remain accepted on both GET and POST without quarantine.
	legacyAccents := []string{"blue", "emerald", "violet", "amber", "rose", "mono"}
	legacyDensities := []string{"micro", "comfortable", "dense"}
	legacySurfaces := []string{"liquid-glass", "crisp", "soft-canvas", "hairline-shadow"}

	for i, accent := range legacyAccents {
		a := DefaultAppearance()
		a.Light = AppearanceTheme{Preset: "codex", Accent: "#0b7fff", Surface: "#ffffff", Ink: "#09090b", Contrast: 45}
		a.Dark = AppearanceTheme{Preset: "codex", Accent: "#4099ff", Surface: "#09090b", Ink: "#fafafa", Contrast: 60}
		a.DhAccent = accent
		a.DhDensity = legacyDensities[i%len(legacyDensities)]
		a.DhSurface = legacySurfaces[i%len(legacySurfaces)]
		w := post(a)
		if w.Code != http.StatusOK {
			t.Fatalf("legacy combo (%s, %s, %s) rejected: %d %s", a.DhAccent, a.DhDensity, a.DhSurface, w.Code, w.Body.String())
		}
		getW := h.req(http.MethodGet, "/api/appearance", "", "", true, false)
		if getW.Code != http.StatusOK {
			t.Fatalf("GET legacy appearance failed: %d %s", getW.Code, getW.Body.String())
		}
		var loaded Appearance
		if err := json.Unmarshal(getW.Body.Bytes(), &loaded); err != nil || loaded.DhAccent != accent || loaded.DhDensity != a.DhDensity || loaded.DhSurface != a.DhSurface {
			t.Fatalf("legacy appearance did not round-trip intact: got %s (err=%v)", getW.Body.String(), err)
		}
	}

	// Invalid enum values are still rejected with HTTP 400.
	invalidCases := []struct {
		name   string
		mutate func(*Appearance)
	}{
		{"invalid_accent", func(a *Appearance) { a.DhAccent = "neon-pink" }},
		{"invalid_radius", func(a *Appearance) { a.DhRadius = "pill" }},
		{"invalid_density", func(a *Appearance) { a.DhDensity = "ultra-dense" }},
		{"invalid_surface", func(a *Appearance) { a.DhSurface = "metallic" }},
		{"invalid_motion", func(a *Appearance) { a.DhMotion = "bouncy" }},
		{"invalid_clarity", func(a *Appearance) { a.GlassClarity = "opaque" }},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			a := DefaultAppearance()
			tc.mutate(&a)
			w := post(a)
			if w.Code != http.StatusBadRequest {
				t.Fatalf("expected 400 for %s, got %d %s", tc.name, w.Code, w.Body.String())
			}
		})
	}
}

func TestResolveIDEAccentToneUIv12AndLegacy(t *testing.T) {
	cases := []struct {
		accent    string
		wantLight string
		wantDark  string
	}{
		// Tone UI v1.2.1 accents (Claude Orange default)
		{"terracotta", "#ba5b3c", "#d27f65"},
		{"cobalt", "#006fca", "#0068c0"},
		{"forest", "#1a7e64", "#17785e"},
		{"indigo", "#5b5bd6", "#5858d2"},
		{"crimson", "#ce2d32", "#c6292e"},
		{"obsidian", "#171615", "#f5f4f2"},
		// Legacy persisted accents
		{"blue", "#0b7fff", "#4099ff"},
		{"emerald", "#10b981", "#34d399"},
		{"violet", "#7c3aed", "#a78bfa"},
		{"amber", "#d97706", "#fbbf24"},
		{"rose", "#e11d48", "#fb7185"},
		{"mono", "#09090b", "#fafafa"},
	}

	for _, tc := range cases {
		// Resolves against Tone UI v1.2.1 Claude Orange default fallback, legacy default fallbacks, and empty fallback.
		for _, lightFallback := range []string{"#ba5b3c", "#1a1a17", "#cc3a1d", "#0b7fff", ""} {
			if got := resolveIDEAccent("codex", tc.accent, "light", lightFallback); got != tc.wantLight {
				t.Fatalf("resolveIDEAccent(codex, %q, light, %q) = %q, want %q", tc.accent, lightFallback, got, tc.wantLight)
			}
		}
		for _, darkFallback := range []string{"#d27f65", "#eeeeec", "#c43519", "#4099ff", ""} {
			if got := resolveIDEAccent("codex", tc.accent, "dark", darkFallback); got != tc.wantDark {
				t.Fatalf("resolveIDEAccent(codex, %q, dark, %q) = %q, want %q", tc.accent, darkFallback, got, tc.wantDark)
			}
		}
	}

	// Custom accent override on codex preset is preserved.
	if got := resolveIDEAccent("codex", "cobalt", "light", "#112233"); got != "#112233" {
		t.Fatalf("expected custom accent to be preserved, got %q", got)
	}
	if got := resolveIDEAccent("codex", "forest", "dark", "#aa5522"); got != "#aa5522" {
		t.Fatalf("expected custom dark accent to be preserved, got %q", got)
	}
	// Non-codex preset keeps its own accent.
	if got := resolveIDEAccent("vscode-modern", "cobalt", "dark", "#0078d4"); got != "#0078d4" {
		t.Fatalf("expected non-codex preset accent to be preserved, got %q", got)
	}
	// ideThemeForMode propagates Tone UI v1.2.1 dhAccent on default codex appearance.
	a := DefaultAppearance()
	a.Mode = "dark"
	a.DhAccent = "forest"
	variant, colorTheme, colors, ok := a.ideThemeForMode()
	if !ok || variant != "dark" || colorTheme != "Default Dark Modern" || colors["surface"] != "#101010" || colors["accent"] != "#17785e" {
		t.Fatalf("unexpected ideThemeForMode for Tone UI v1.2.1 forest dark: ok=%v variant=%q theme=%q colors=%+v", ok, variant, colorTheme, colors)
	}
}
