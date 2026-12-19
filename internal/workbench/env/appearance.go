package env

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// AppearanceFonts defines UI, monospace code, and Claude Code chat font selections for a theme.
type AppearanceFonts struct {
	UI     string `json:"ui" toml:"ui"`
	Code   string `json:"code" toml:"code"`
	Claude string `json:"claude,omitempty" toml:"claude"`
}

// AppearanceTheme configures light or dark workbench theme colors and typography.
type AppearanceTheme struct {
	Preset        string            `json:"preset"`
	Accent        string            `json:"accent" toml:"accent"`
	Surface       string            `json:"surface" toml:"surface"`
	Ink           string            `json:"ink" toml:"ink"`
	Contrast      int               `json:"contrast" toml:"contrast"`
	OpaqueWindows bool              `json:"opaqueWindows" toml:"opaqueWindows"`
	Fonts         AppearanceFonts   `json:"fonts" toml:"fonts"`
	Colors        map[string]string `json:"colors,omitempty"`
	Terminal      map[string]string `json:"terminal,omitempty"`
}

// SavedAppearanceTheme stores a named user-created custom appearance preset.
type SavedAppearanceTheme struct {
	ID    string          `json:"id"`
	Name  string          `json:"name"`
	Light AppearanceTheme `json:"lightTheme"`
	Dark  AppearanceTheme `json:"darkTheme"`
}

// Appearance holds the full workbench UI theme and accessibility configuration.
type Appearance struct {
	CustomThemes   []SavedAppearanceTheme `json:"customThemes,omitempty"`
	Mode           string                 `json:"mode"`
	Light          AppearanceTheme        `json:"lightTheme"`
	Dark           AppearanceTheme        `json:"darkTheme"`
	UIFontSize     int                    `json:"uiFontSize"`
	CodeFontSize   int                    `json:"codeFontSize"`
	ClaudeFontSize int                    `json:"claudeFontSize,omitempty"`
	PointerCursors bool                   `json:"pointerCursors"`
	FontSmoothing  bool                   `json:"fontSmoothing"`
	SoundEffects   bool                   `json:"soundEffects,omitempty"`
	ReducedMotion  string                 `json:"reducedMotion"`
	DhAccent       string                 `json:"dhAccent,omitempty"`
	DhRadius       string                 `json:"dhRadius,omitempty"`
	DhDensity      string                 `json:"dhDensity,omitempty"`
	DhSurface      string                 `json:"dhSurface,omitempty"`
	DhMotion       string                 `json:"dhMotion,omitempty"`
	GlassClarity   string                 `json:"glassClarity,omitempty"`
}

// DefaultAppearance returns the built-in default workbench appearance configuration.
func DefaultAppearance() Appearance {
	return Appearance{
		Mode:           "system",
		Light:          AppearanceTheme{Preset: "codex", Accent: "#ba5b3c", Surface: "#fdfdfc", Ink: "#171615", Contrast: 45},
		Dark:           AppearanceTheme{Preset: "codex", Accent: "#d27f65", Surface: "#101010", Ink: "#f5f4f2", Contrast: 60},
		UIFontSize:     13,
		CodeFontSize:   12,
		ClaudeFontSize: 14,
		FontSmoothing:  true,
		ReducedMotion:  "system",
		DhAccent:       "terracotta",
		DhRadius:       "balanced",
		DhDensity:      "compact",
		DhSurface:      "glass",
		DhMotion:       "crisp",
		GlassClarity:   "regular",
	}
}

func validOptionalEnum(value string, allowed ...string) bool {
	if value == "" {
		return true
	}
	for _, candidate := range allowed {
		if value == candidate {
			return true
		}
	}
	return false
}

func (a Appearance) validate() error {
	if a.Mode != "system" && a.Mode != "light" && a.Mode != "dark" {
		return errors.New("请选择跟随系统、浅色或深色外观")
	}
	if a.UIFontSize < 12 || a.UIFontSize > 24 || a.CodeFontSize < 10 || a.CodeFontSize > 24 {
		return errors.New("界面字号范围为 12–24，代码字号范围为 10–24")
	}
	if a.ClaudeFontSize != 0 && (a.ClaudeFontSize < 12 || a.ClaudeFontSize > 22) {
		return errors.New("Claude 对话字号范围为 12–22")
	}
	if a.ReducedMotion != "system" && a.ReducedMotion != "on" && a.ReducedMotion != "off" {
		return errors.New("减少动态效果选项无效")
	}
	if !validOptionalEnum(
		a.DhAccent,
		"terracotta", "cobalt", "forest", "indigo", "crimson", "obsidian",
		"blue", "emerald", "violet", "amber", "rose", "mono",
	) {
		return errors.New("强调色预设无效")
	}
	if !validOptionalEnum(a.DhRadius, "sharp", "balanced", "soft") {
		return errors.New("圆角风格预设无效")
	}
	if !validOptionalEnum(a.DhDensity, "compact", "default", "spacious", "micro", "comfortable", "dense") {
		return errors.New("界面密度预设无效")
	}
	if !validOptionalEnum(a.DhSurface, "glass", "solid", "liquid-glass", "crisp", "soft-canvas", "hairline-shadow") {
		return errors.New("材质风格预设无效")
	}
	if !validOptionalEnum(a.DhMotion, "instant", "crisp", "fluid") {
		return errors.New("动效节奏预设无效")
	}
	if !validOptionalEnum(a.GlassClarity, "clear", "regular", "frosted", "tinted") {
		return errors.New("玻璃通透度预设无效")
	}
	if err := validateAppearanceTheme(a.Light); err != nil {
		return err
	}
	if err := validateAppearanceTheme(a.Dark); err != nil {
		return err
	}
	if len(a.CustomThemes) > 50 {
		return errors.New("最多保存 50 个自定义主题，请先删除不需要的主题")
	}
	ids := make(map[string]bool)
	idPattern := regexp.MustCompile(`^[a-zA-Z0-9_-]{1,80}$`)
	for _, saved := range a.CustomThemes {
		if !idPattern.MatchString(saved.ID) || ids[saved.ID] {
			return errors.New("自定义主题标识无效或重复")
		}
		ids[saved.ID] = true
		if strings.TrimSpace(saved.Name) == "" || utf8.RuneCountInString(saved.Name) > 80 {
			return errors.New("请输入 1–80 个字符的主题名称")
		}
		if err := validateAppearanceTheme(saved.Light); err != nil {
			return err
		}
		if err := validateAppearanceTheme(saved.Dark); err != nil {
			return err
		}
	}
	return nil
}

var (
	appearanceColorKeys = strings.Fields("sidebar sidebarInk toolbar toolbarInk chrome chromeDark strong muted line input button buttonInk accentInk link focus hover selected selection success warning danger inactive")
	terminalColorKeys   = strings.Fields("background foreground cursor cursorAccent selectionBackground black red green yellow blue magenta cyan white brightBlack brightRed brightGreen brightYellow brightBlue brightMagenta brightCyan brightWhite")
	appearanceColor     = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
)

func validAppearanceFont(font string) bool {
	if utf8.RuneCountInString(font) > 200 {
		return false
	}
	if strings.ContainsAny(font, ";{}<>\\()\r\n") {
		return false
	}
	doubleQuotes, singleQuotes := 0, 0
	for _, r := range font {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
			return false
		}
		if r == '"' {
			doubleQuotes++
		} else if r == '\'' {
			singleQuotes++
		}
	}
	return doubleQuotes%2 == 0 && singleQuotes%2 == 0
}

func validateAppearanceTheme(theme AppearanceTheme) error {
	if !appearanceColor.MatchString(theme.Accent) || !appearanceColor.MatchString(theme.Surface) || !appearanceColor.MatchString(theme.Ink) {
		return errors.New("颜色须为六位十六进制值，例如 #fdf6e3")
	}
	if theme.Contrast < 0 || theme.Contrast > 100 {
		return errors.New("对比度范围为 0–100")
	}
	if utf8.RuneCountInString(theme.Preset) > 80 {
		return errors.New("主题名称过长")
	}
	for _, font := range []string{theme.Fonts.UI, theme.Fonts.Code, theme.Fonts.Claude} {
		if !validAppearanceFont(font) {
			return errors.New("字体名称无效")
		}
	}
	for field, colors := range map[string]map[string]string{"colors": theme.Colors, "terminal": theme.Terminal} {
		allowed := appearanceColorKeys
		if field == "terminal" {
			allowed = terminalColorKeys
		}
		for key, value := range colors {
			found := false
			for _, candidate := range allowed {
				if key == candidate {
					found = true
					break
				}
			}
			if !found || !appearanceColor.MatchString(value) {
				return errors.New("元素颜色无效或包含不支持的颜色项目")
			}
		}
	}
	return nil
}

func (s *Service) registerAppearanceRoutes(api *openapi.Group) {
	api.GET("/appearance", openapi.Operation{
		OperationID: "getAppearance",
		Summary:     "Get workbench UI theme and font appearance",
		Tags:        []string{"appearance"},
		Response:    Appearance{},
	}, s.handleGetAppearance)
	api.POST("/appearance", openapi.Operation{
		OperationID: "saveAppearance",
		Summary:     "Validate and save workbench UI appearance",
		Tags:        []string{"appearance"},
		Request:     Appearance{},
		Response:    Appearance{},
	}, s.handleSaveAppearance)
}

var detectSystemThemeVariant = defaultDetectSystemThemeVariant

func defaultDetectSystemThemeVariant() string {
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/bin/defaults", "read", "-g", "AppleInterfaceStyle").Output()
	if err == nil && strings.EqualFold(strings.TrimSpace(string(out)), "dark") {
		return "dark"
	}
	return "light"
}

func normalizeThemeVariant(raw string) string {
	switch strings.ToLower(strings.Trim(strings.TrimSpace(raw), "\"'")) {
	case "light":
		return "light"
	case "dark":
		return "dark"
	default:
		return ""
	}
}

func effectiveAppearanceVariantHint(c *gin.Context) string {
	if c == nil {
		return ""
	}
	for _, candidate := range []string{
		c.Query("variant"),
		c.GetHeader("X-LadyBox-Theme-Variant"),
		c.GetHeader("Sec-CH-Prefers-Color-Scheme"),
	} {
		if v := normalizeThemeVariant(candidate); v != "" {
			return v
		}
	}
	return ""
}

func (a Appearance) ideThemeForMode(resolvedSystemVariant ...string) (variant, colorTheme string, colors map[string]string, ok bool) {
	switch a.Mode {
	case "light", "dark":
		variant = a.Mode
	case "system":
		for _, candidate := range resolvedSystemVariant {
			if v := normalizeThemeVariant(candidate); v != "" {
				variant = v
				break
			}
		}
		if variant == "" {
			variant = normalizeThemeVariant(detectSystemThemeVariant())
		}
		if variant == "" {
			variant = "light"
		}
	default:
		return "", "", nil, false
	}
	selected := a.Dark
	colorTheme = "Default Dark Modern"
	if variant == "light" {
		selected = a.Light
		colorTheme = "Default Light Modern"
	}
	colors = map[string]string{}
	if selected.Surface != "" {
		colors["surface"] = selected.Surface
	}
	if c := selected.Colors["chrome"]; c != "" {
		colors["chrome"] = c
	} else if c := selected.Colors["sidebar"]; c != "" {
		colors["chrome"] = c
	}
	if b := selected.Colors["line"]; b != "" {
		colors["border"] = b
	}
	if accent := resolveIDEAccent(selected.Preset, a.DhAccent, variant, selected.Accent); accent != "" {
		colors["accent"] = accent
	}
	return variant, colorTheme, colors, true
}

type ideAccentPair struct {
	light string
	dark  string
}

var ideAccentPalettes = map[string]ideAccentPair{
	// Tone UI v1.2.1 accents (Claude Orange default; keep in sync with ui/src/appearance-state.ts TONE_ACCENT_PALETTES).
	"terracotta": {light: "#ba5b3c", dark: "#d27f65"},
	"cobalt":     {light: "#006fca", dark: "#0068c0"},
	"forest":     {light: "#1a7e64", dark: "#17785e"},
	"indigo":     {light: "#5b5bd6", dark: "#5858d2"},
	"crimson":    {light: "#ce2d32", dark: "#c6292e"},
	"obsidian":   {light: "#171615", dark: "#f5f4f2"},
	// Legacy persisted dhAccent compatibility.
	"blue":    {light: "#0b7fff", dark: "#4099ff"},
	"emerald": {light: "#10b981", dark: "#34d399"},
	"violet":  {light: "#7c3aed", dark: "#a78bfa"},
	"amber":   {light: "#d97706", dark: "#fbbf24"},
	"rose":    {light: "#e11d48", dark: "#fb7185"},
	"mono":    {light: "#09090b", dark: "#fafafa"},
}

func isDefaultCodexAccent(variant, accent string) bool {
	if accent == "" {
		return true
	}
	if variant == "light" {
		return strings.EqualFold(accent, "#ba5b3c") || strings.EqualFold(accent, "#1a1a17") || strings.EqualFold(accent, "#cc3a1d") || strings.EqualFold(accent, "#0b7fff")
	}
	return strings.EqualFold(accent, "#d27f65") || strings.EqualFold(accent, "#eeeeec") || strings.EqualFold(accent, "#f0f0ec") || strings.EqualFold(accent, "#c43519") || strings.EqualFold(accent, "#4099ff")
}

func resolveIDEAccent(preset, dhAccent, variant, fallback string) string {
	if preset == "codex" && dhAccent != "" && isDefaultCodexAccent(variant, fallback) {
		if pair, ok := ideAccentPalettes[dhAccent]; ok {
			if variant == "light" {
				return pair.light
			}
			return pair.dark
		}
	}
	return fallback
}

func (s *Service) handleGetAppearance(c *gin.Context) {
	a := DefaultAppearance()
	path := filepath.Join(s.profile, "appearance.json")
	loadedFromDisk := false
	b, err := os.ReadFile(path)
	if err == nil {
		if cage.IsEmptyJSON(b) {
			if _, qErr := cage.QuarantineCorruptJSON(path); qErr != nil {
				err = qErr
			}
		} else if unmarshalErr := json.Unmarshal(b, &a); unmarshalErr != nil {
			var typeErr *json.UnmarshalTypeError
			if cage.IsCorruptJSON(unmarshalErr) || errors.As(unmarshalErr, &typeErr) {
				if _, qErr := cage.QuarantineCorruptJSON(path); qErr != nil {
					err = qErr
				} else {
					a = DefaultAppearance()
				}
			} else {
				err = unmarshalErr
			}
		} else {
			loadedFromDisk = true
			if a.ClaudeFontSize == 11 {
				a.ClaudeFontSize = 12
			}
		}
	}
	if err != nil && !os.IsNotExist(err) {
		if s.log != nil {
			s.log.Error("read saved appearance failed", slog.Any("err", err))
		}
		core.AbortError(c, http.StatusInternalServerError, "无法读取已保存的外观设置")
		return
	}
	if err = a.validate(); err != nil {
		if loadedFromDisk {
			if _, qErr := cage.QuarantineCorruptJSON(path); qErr != nil {
				if s.log != nil {
					s.log.Error("quarantine semantically invalid appearance failed", slog.Any("err", qErr))
				}
				core.AbortError(c, http.StatusInternalServerError, "无法读取已保存的外观设置")
				return
			}
			if s.log != nil {
				s.log.Warn("quarantined semantically invalid appearance.json and fell back to defaults", slog.Any("err", err))
			}
			a = DefaultAppearance()
		} else {
			core.RequestError(c, s.log, err)
			return
		}
	}
	c.JSON(http.StatusOK, a)
}

func (s *Service) handleSaveAppearance(c *gin.Context) {
	var a Appearance
	if !core.ReadJSON(c, &a, 512<<10) {
		return
	}
	if err := a.validate(); err != nil {
		core.RequestError(c, s.log, err)
		return
	}
	// Appearance has no VM or network side effects and uses its own atomic file.
	if err := core.WritePrivate(filepath.Join(s.profile, "appearance.json"), a); err != nil {
		if s.log != nil {
			s.log.Error("save appearance failed", slog.Any("err", err))
		}
		core.AbortError(c, http.StatusInternalServerError, "外观设置未能保存，请重试")
		return
	}
	if s.deps.OnAppearanceSaved != nil {
		if variant, colorTheme, colors, ok := a.ideThemeForMode(effectiveAppearanceVariantHint(c)); ok {
			s.deps.OnAppearanceSaved(c.Request.Context(), variant, colorTheme, colors)
		}
	}
	c.JSON(http.StatusOK, a)
}
