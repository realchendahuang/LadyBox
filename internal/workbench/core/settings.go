package core

import (
	"errors"
	"net/url"
	"strings"

	"github.com/sylvinus/agent-vm/internal/cage"
)

// SettingsView combines Config and Preferences into the redacted UI/API Settings DTO.
func SettingsView(c cage.Config, p Preferences) Settings {
	p.BrowserHomeURL = p.EffectiveBrowserHomeURL()
	p.ClaudeTerminalCommand = p.EffectiveClaudeTerminalCommand()
	p.QuitBehavior = p.EffectiveQuitBehavior()
	p.DefaultIdeMode = p.EffectiveDefaultIdeMode()
	notifyWaiting := p.EffectiveNotifyWaitingPermission()
	notifyCompleted := p.EffectiveNotifyCompleted()
	p.NotifyWaitingPermission = &notifyWaiting
	p.NotifyCompleted = &notifyCompleted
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

// ValidateQuitBehavior validates the optional desktop app quit behavior preference.
func ValidateQuitBehavior(value string) (string, error) {
	v := strings.TrimSpace(value)
	switch v {
	case "", "ask":
		return "ask", nil
	case "stop", "keep":
		return v, nil
	default:
		return "", errors.New("退出应用行为选项无效")
	}
}

// ValidateDefaultIdeMode validates the optional default workspace view mode preference.
func ValidateDefaultIdeMode(value string) (string, error) {
	v := strings.TrimSpace(value)
	switch v {
	case "", "pure":
		return "pure", nil
	case "ide":
		return "ide", nil
	default:
		return "", errors.New("默认工作区视图选项无效")
	}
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
	quitBehavior, err := ValidateQuitBehavior(p.QuitBehavior)
	if err != nil {
		return c, p, err
	}
	p.QuitBehavior = quitBehavior
	defaultIdeMode, err := ValidateDefaultIdeMode(p.DefaultIdeMode)
	if err != nil {
		return c, p, err
	}
	p.DefaultIdeMode = defaultIdeMode
	notifyWaiting := p.EffectiveNotifyWaitingPermission()
	notifyCompleted := p.EffectiveNotifyCompleted()
	p.NotifyWaitingPermission = &notifyWaiting
	p.NotifyCompleted = &notifyCompleted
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
