package appupdate

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"

	"github.com/sylvinus/agent-vm/internal/appupdate/catalog"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/version"
)

const (
	preferencesFileName = "preferences.json"
	maxPreferencesBytes = 4 << 10
)

type updatePreferences struct {
	Channel string `json:"channel"`
}

// AboutBuild describes the running executable and its persisted update channel.
type AboutBuild struct {
	version.Build
	UpdateChannel string `json:"updateChannel,omitempty"`
}

// DefaultChannel derives the default update channel from the running version.
func DefaultChannel(currentVersion string) catalog.Channel {
	return catalog.DefaultChannel(currentVersion)
}

// ParseChannel validates an explicit update channel value.
func ParseChannel(raw string) (catalog.Channel, bool) {
	return catalog.ParseChannel(raw)
}

func preferencesPath(configPath string) string {
	if configPath == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(configPath), "updates", preferencesFileName)
}

// ReadChannel loads the user's persisted update channel preference from the
// private updates directory, falling back to the version-derived default.
func ReadChannel(configPath, currentVersion string) catalog.Channel {
	fallback := DefaultChannel(currentVersion)
	path := preferencesPath(configPath)
	if path == "" {
		return fallback
	}
	dir := filepath.Dir(path)
	if dirInfo, err := os.Lstat(dir); err != nil || !dirInfo.IsDir() || dirInfo.Mode()&os.ModeSymlink != 0 {
		return fallback
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Size() <= 0 || info.Size() > maxPreferencesBytes {
		return fallback
	}
	f, err := os.Open(path)
	if err != nil {
		return fallback
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(info, opened) {
		return fallback
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxPreferencesBytes+1))
	if err != nil || len(raw) > maxPreferencesBytes {
		return fallback
	}
	var prefs updatePreferences
	if json.Unmarshal(raw, &prefs) != nil {
		return fallback
	}
	if ch, ok := ParseChannel(prefs.Channel); ok {
		return ch
	}
	return fallback
}

// WriteChannel atomically stores the user's preferred update channel inside the
// private updates directory so it works even before the main proxy config exists.
func WriteChannel(configPath string, channel catalog.Channel) error {
	normalized, ok := ParseChannel(string(channel))
	if !ok {
		return errors.New("更新通道无效，仅支持正式版（stable）或测试版（prerelease）")
	}
	path := preferencesPath(configPath)
	if path == "" {
		return errors.New("无法确定更新配置路径")
	}
	dir := filepath.Dir(path)
	if err := host.EnsurePrivateDir(dir); err != nil {
		return errors.New("无法创建私有更新目录")
	}
	if st, err := os.Lstat(dir); err != nil || !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
		return errors.New("更新目录必须是私有普通目录")
	}
	if st, err := os.Lstat(path); err == nil && st.Mode()&os.ModeSymlink != 0 {
		return errors.New("更新偏好文件不能是符号链接")
	}
	data, err := json.Marshal(updatePreferences{Channel: string(normalized)})
	if err != nil {
		return errors.New("无法序列化更新通道设置")
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(dir, ".preferences-*.tmp")
	if err != nil {
		return errors.New("无法写入更新通道设置")
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return errors.New("无法保护更新通道设置文件")
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return errors.New("无法写入更新通道设置")
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return errors.New("无法保存更新通道设置")
	}
	if err := tmp.Close(); err != nil {
		return errors.New("无法保存更新通道设置")
	}
	if err := os.Rename(tmpName, path); err != nil {
		return errors.New("无法保存更新通道设置")
	}
	cleanup = false
	return nil
}

// CurrentAboutBuild returns current executable build metadata along with the
// active update channel preference.
func CurrentAboutBuild(configPath string) AboutBuild {
	b := version.CurrentBuild()
	return AboutBuild{
		Build:         b,
		UpdateChannel: string(ReadChannel(configPath, b.Version)),
	}
}
