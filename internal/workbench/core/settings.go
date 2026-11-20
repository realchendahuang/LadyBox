package core

import (
	"errors"
	"net/url"
	"strings"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/mobilelink"
)

// SettingsView combines Config and Preferences into the redacted UI/API Settings DTO.
func SettingsView(c cage.Config, p Preferences) Settings {
	if p.MobileRelay == mobilelink.OfficialRelay {
		p.MobileRelay = ""
	}
	p.BrowserHomeURL = p.EffectiveBrowserHomeURL()
	p.ClaudeTerminalCommand = p.EffectiveClaudeTerminalCommand()
	return Settings{
		Preferences:     p,
		DNSURL:          c.DNSURL,
		Timezone:        c.Timezone,
		Locale:          c.Locale,
		BrowserLanguage: c.BrowserLanguage,
		ExitPolicy:      c.ExitPolicy.Normalized(),
	}
}

// ValidateBrowserHome validates and trims the configured default browser URL.
func ValidateBrowserHome(value string) (string, error) {
	home := strings.TrimSpace(value)
	parsed, err := url.Parse(home)
	if err != nil || len(home) > 8192 || parsed == nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Hostname() == "" || parsed.User != nil {
		return "", errors.New("新标签页地址必须是完整的 HTTP 或 HTTPS 网址，且不能包含用户名或密码")
	}
	return home, nil
}

// ProposedSettings validates and normalizes a complete Settings draft against old Config and profile.
func ProposedSettings(input Settings, old cage.Config, profile string) (cage.Config, Preferences, error) {
	if input.ExitPolicy == (cage.ExitPolicy{}) {
		input.ExitPolicy = old.ExitPolicy
	}
	c := cage.Config{
		ProxyURL:        old.ProxyURL,
		ProxyRevision:   old.ProxyRevision,
		DNSURL:          input.DNSURL,
		Timezone:        input.Timezone,
		Locale:          input.Locale,
		BrowserLanguage: input.BrowserLanguage,
		ExitPolicy:      input.ExitPolicy.Normalized(),
	}
	if err := c.Validate(); err != nil {
		return c, input.Preferences, err
	}
	if input.Keyboard != "mac" && input.Keyboard != "native" {
		return c, input.Preferences, errors.New("请选择 Mac 或原生 Linux 按键习惯")
	}
	p := input.Preferences
	p.MobileRelay = strings.TrimSuffix(strings.TrimSpace(p.MobileRelay), "/")
	if p.MobileRelay != "" && (!strings.HasPrefix(p.MobileRelay, "https://") || !mobilelink.ValidRelayOrigin(p.MobileRelay)) {
		return c, p, errors.New("中继地址须为 HTTPS 地址，只包含主机和可选端口")
	}
	if len(p.ClaudeTerminalCommand) > 4096 || strings.ContainsAny(p.ClaudeTerminalCommand, "\x00\r\n") {
		return c, p, errors.New("Claude 终端命令必须为一行，且不超过 4096 字节")
	}
	p.ClaudeTerminalCommand = p.EffectiveClaudeTerminalCommand()
	p.BrowserHomeURL = strings.TrimSpace(p.EffectiveBrowserHomeURL())
	home, e := url.Parse(p.BrowserHomeURL)
	if e != nil || home == nil || (home.Scheme != "https" && home.Scheme != "http") || home.Hostname() == "" || home.User != nil {
		return c, p, errors.New("浏览器默认网站必须是完整的 HTTP 或 HTTPS 网址，且不能包含用户名或密码")
	}
	if p.Workspace != "" {
		workspace, err := ValidateWorkspace(p.Workspace, profile)
		if err != nil {
			return c, p, err
		}
		p.Workspace = workspace
	}
	return c, p, nil
}
