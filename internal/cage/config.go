// Package cage supplies the configuration and network boundary of Claude Cage.
package cage

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/host"
)

const ConfigEnv = "LADYBOX_CONFIG"

type Config struct {
	GuestProfile    *guestprofile.Profile `json:"-"`
	ProxyURL        string                `json:"proxy_url"`
	ProxyRevision   string                `json:"proxy_revision,omitempty"`
	DNSURL          string                `json:"dns_url"`
	Timezone        string                `json:"timezone"`
	Locale          string                `json:"locale"`
	BrowserLanguage string                `json:"browser_language"`
	// Deprecated: retained so DisallowUnknownFields accepts legacy config.json files.
	// Guest DNS now returns real public A records and disambiguates Anycast via SNI/Host peeking.
	FakeIP     bool       `json:"fake_ip,omitempty"`
	ExitPolicy ExitPolicy `json:"exit_policy"`
}

func DefaultConfig() Config {
	return Config{ProxyURL: "socks5://127.0.0.1:17896", DNSURL: "https://1.1.1.1/dns-query", Timezone: "Etc/UTC", Locale: "en_US.UTF-8", BrowserLanguage: "en-US"}
}

var (
	ianaSegmentRe     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_+-]*$`)
	localeRe          = regexp.MustCompile(`^[a-z]{2,3}_[A-Z]{2}\.UTF-8$`)
	browserLanguageRe = regexp.MustCompile(`^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$`)
)

var hostZoneSources = []string{
	"/usr/share/zoneinfo",
	"/usr/share/lib/zoneinfo",
	"/usr/lib/locale/TZ",
	"/etc/zoneinfo",
}

func matchExactDirEntry(root string, parts []string) bool {
	cur := root
	for i, part := range parts {
		entries, err := os.ReadDir(cur)
		if err != nil {
			return false
		}
		found := false
		for _, entry := range entries {
			if entry.Name() == part {
				found = true
				break
			}
		}
		if !found {
			return false
		}
		cur = filepath.Join(cur, part)
		info, err := os.Stat(cur)
		if err != nil {
			return false
		}
		if i < len(parts)-1 {
			if !info.IsDir() {
				return false
			}
		} else if info.IsDir() {
			return false
		}
	}
	return true
}

func verifyZoneinfoExactCase(parts []string) bool {
	rel := filepath.Join(parts...)
	if custom := os.Getenv("ZONEINFO"); custom != "" {
		if info, err := os.Stat(custom); err == nil && info.IsDir() {
			if _, statErr := os.Stat(filepath.Join(custom, rel)); statErr == nil {
				return matchExactDirEntry(custom, parts)
			}
		}
		return true
	}
	for _, root := range hostZoneSources {
		if info, err := os.Stat(root); err != nil || !info.IsDir() {
			continue
		}
		if _, statErr := os.Stat(filepath.Join(root, rel)); statErr == nil {
			return matchExactDirEntry(root, parts)
		}
	}
	return true
}

func validIANATimezone(tz string) bool {
	if tz == "" || tz == "Local" {
		return false
	}
	parts := strings.Split(tz, "/")
	if parts[0] == "posix" || parts[0] == "right" {
		return false
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || !ianaSegmentRe.MatchString(part) {
			return false
		}
	}
	if _, err := time.LoadLocation(tz); err != nil {
		return false
	}
	if tz == "UTC" {
		return true
	}
	return verifyZoneinfoExactCase(parts)
}

func Load(path string) (Config, error) {
	var c Config
	lstatInfo, err := os.Lstat(path)
	if err != nil {
		return c, fmt.Errorf("无法读取 LadyBox 配置文件：%w", err)
	}
	if err := host.CheckPrivateFile(path); err != nil {
		return c, fmt.Errorf("无法读取 LadyBox 配置文件：%w", err)
	}
	f, err := os.Open(path)
	if err != nil {
		return c, fmt.Errorf("无法读取 LadyBox 配置文件：%w", err)
	}
	defer f.Close()
	openInfo, err := f.Stat()
	if err != nil || !openInfo.Mode().IsRegular() || !os.SameFile(lstatInfo, openInfo) {
		return c, errors.New("无法读取 LadyBox 配置文件：文件状态异常或非普通文件")
	}
	raw, err := io.ReadAll(io.LimitReader(f, (64<<10)+1))
	if err != nil {
		return c, fmt.Errorf("无法读取 LadyBox 配置文件：%w", err)
	}
	if len(raw) > 64<<10 {
		return c, errors.New("LadyBox 配置文件格式无效，请检查 JSON 内容")
	}
	if IsEmptyJSON(raw) {
		return c, &corruptJSONError{msg: "LadyBox 配置文件格式无效，请检查 JSON 内容", cause: ErrCorruptJSON}
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if err = d.Decode(&c); err != nil {
		if IsCorruptJSON(err) {
			return c, &corruptJSONError{msg: "LadyBox 配置文件格式无效，请检查 JSON 内容", cause: err}
		}
		return c, errors.New("LadyBox 配置文件格式无效，请检查 JSON 内容")
	}
	var extra any
	if extraErr := d.Decode(&extra); extraErr != io.EOF {
		if extraErr == nil || IsCorruptJSON(extraErr) {
			return c, &corruptJSONError{msg: "LadyBox 配置文件只能包含一个 JSON 对象", cause: ErrCorruptJSON}
		}
		return c, errors.New("LadyBox 配置文件只能包含一个 JSON 对象")
	}
	c.ExitPolicy = c.ExitPolicy.Normalized()
	if err = c.Validate(); err != nil {
		return c, err
	}
	c.GuestProfile, err = guestprofile.Load(filepath.Dir(path))
	return c, err
}

func (c Config) Validate() error {
	u, err := url.Parse(c.ProxyURL)
	if err != nil || u == nil {
		return errors.New("代理地址格式无效")
	}
	if u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "socks5" && u.Scheme != "socks5h" {
		return errors.New("代理地址必须使用 http、https 或 socks5 协议")
	}
	// The proxy endpoint itself must not require the host DNS resolver.
	if net.ParseIP(u.Hostname()) == nil {
		return errors.New("代理地址必须使用 IP 地址，不能依赖宿主机 DNS 解析")
	}
	p, err := strconv.Atoi(u.Port())
	if err != nil || p < 1 || p > 65535 {
		return errors.New("代理地址需要明确且有效的端口（1–65535）")
	}
	if u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("代理地址不能包含路径、查询参数或锚点")
	}
	d, err := url.Parse(c.DNSURL)
	if err != nil || d.Scheme != "https" || d.Hostname() == "" || d.User != nil || d.Fragment != "" {
		return errors.New("DNS 地址必须是有效的 HTTPS 加密 DNS（DoH）地址")
	}
	if c.Timezone == "" || c.Timezone == "Local" {
		return errors.New("时区必须是明确的 IANA 名称（如 Etc/UTC）")
	}
	if !validIANATimezone(c.Timezone) {
		return errors.New("无法识别的 LadyBox 时区设置")
	}
	if !localeRe.MatchString(c.Locale) {
		return errors.New("区域设置格式必须为 en_US.UTF-8")
	}
	if !browserLanguageRe.MatchString(c.BrowserLanguage) {
		return errors.New("浏览器语言标签格式无效")
	}
	return c.ExitPolicy.Validate()
}

// Equal compares two Config values by semantic equality rather than heap pointer identity.
// ExitPolicy is normalized on both sides. GuestProfile is compared by value when both sides
// carry a loaded profile, while nil-vs-loaded differences from JSON-only settings drafts
// (GuestProfile is json:"-") are ignored so preference-only edits do not force a VM restart.
func (c Config) Equal(other Config) bool {
	if c.GuestProfile != nil && other.GuestProfile != nil && *c.GuestProfile != *other.GuestProfile {
		return false
	}
	c.GuestProfile, other.GuestProfile = nil, nil
	c.ExitPolicy = c.ExitPolicy.Normalized()
	other.ExitPolicy = other.ExitPolicy.Normalized()
	return c == other
}

// EqualExceptExitPolicy compares two Config values ignoring ExitPolicy differences,
// since ExitPolicy only governs host-side safety checks and egress-gate enforcement
// and can be hot-applied without restarting the guest VM.
func (c Config) EqualExceptExitPolicy(other Config) bool {
	if c.GuestProfile != nil && other.GuestProfile != nil && *c.GuestProfile != *other.GuestProfile {
		return false
	}
	c.GuestProfile, other.GuestProfile = nil, nil
	c.ExitPolicy, other.ExitPolicy = ExitPolicy{}, ExitPolicy{}
	return c == other
}
