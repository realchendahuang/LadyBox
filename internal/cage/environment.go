package cage

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/vmname"
)

type EnvironmentRecord struct {
	Directory         string `json:"directory"`
	IdentityDirectory string `json:"identity_directory,omitempty"`
}

func hasExistingLimaState(profile string) bool {
	home := filepath.Join(profile, "state", "lima")
	if _, err := os.Stat(filepath.Join(profile, locationFile)); err == nil {
		if real, e := filepath.EvalSymlinks(profile); e == nil {
			home = filepath.Join(real, "state", "lima")
		}
	}
	entries, err := os.ReadDir(home)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		name := entry.Name()
		if name == "" || name == "." || name == ".." || strings.HasPrefix(name, ".") {
			continue
		}
		return true
	}
	return false
}

func LoadEnvironmentRecord(profile string) (EnvironmentRecord, error) {
	path := filepath.Join(profile, "environment.json")
	for attempt := 0; attempt < 2; attempt++ {
		var saved EnvironmentRecord
		lstatInfo, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return saved, nil
		}
		if err != nil {
			return saved, err
		}
		if !lstatInfo.Mode().IsRegular() {
			return saved, errors.New("环境工作目录记录无效，请保留原配置并导出诊断记录")
		}
		f, err := os.Open(path)
		if errors.Is(err, os.ErrNotExist) {
			return saved, nil
		}
		if err != nil {
			return saved, err
		}
		openInfo, statErr := f.Stat()
		if statErr != nil || !openInfo.Mode().IsRegular() || !os.SameFile(lstatInfo, openInfo) {
			_ = f.Close()
			if attempt == 0 {
				continue
			}
			return saved, errors.New("环境工作目录记录无效，请保留原配置并导出诊断记录")
		}
		data, readErr := io.ReadAll(io.LimitReader(f, (64<<10)+1))
		_ = f.Close()
		if readErr != nil {
			return saved, readErr
		}
		if len(data) > 64<<10 {
			return saved, errors.New("环境工作目录记录无效，请保留原配置并导出诊断记录")
		}
		empty := IsEmptyJSON(data)
		var unmarshalErr error
		if !empty {
			unmarshalErr = json.Unmarshal(data, &saved)
		}
		if empty || (unmarshalErr != nil && IsCorruptJSON(unmarshalErr)) {
			if hasExistingLimaState(profile) {
				cause := unmarshalErr
				if cause == nil {
					cause = ErrCorruptJSON
				}
				return EnvironmentRecord{}, &corruptJSONError{
					msg:   "环境工作目录记录 environment.json 已损坏，但检测到既有虚拟机数据（state/lima）；为避免脱离原有数据盘已阻止自动重置，请保留原文件并恢复备份或导出诊断记录",
					cause: cause,
				}
			}
			backup, qErr := QuarantineCorruptJSONFile(path, openInfo)
			if qErr != nil {
				return saved, qErr
			}
			if backup == "" && attempt == 0 {
				if _, checkErr := os.Lstat(path); checkErr == nil {
					continue
				}
			}
			return EnvironmentRecord{}, nil
		}
		if unmarshalErr != nil {
			return saved, errors.New("环境工作目录记录无效，请保留原配置并导出诊断记录")
		}
		if !filepath.IsAbs(saved.Directory) ||
			saved.IdentityDirectory != "" && !filepath.IsAbs(saved.IdentityDirectory) {
			return saved, errors.New("环境工作目录记录无效，请保留原配置并导出诊断记录")
		}
		return saved, nil
	}
	return EnvironmentRecord{}, errors.New("环境工作目录记录无效，请保留原配置并导出诊断记录")
}

// DefaultEnvironmentDir keeps download transfers outside the default profile,
// including independent profiles stored below that profile's directory.
func DefaultEnvironmentDir(profile string) string {
	path := filepath.Clean(profile) + "-downloads"
	if home, err := os.UserHomeDir(); err == nil {
		defaultProfile := filepath.Join(home, ".ladybox")
		if !paths.Equal(profile, defaultProfile) && StorageContains(defaultProfile, profile) {
			if relative, err := filepath.Rel(defaultProfile, profile); err == nil {
				path = filepath.Join(defaultProfile+"-downloads", relative)
			}
		}
	}
	if real, err := filepath.EvalSymlinks(path); err == nil {
		return real
	}
	return path
}

func hasInstanceConfig(dir string) bool {
	if _, err := os.Stat(filepath.Join(dir, "vz.json")); err == nil {
		return true
	}
	_, err := os.Stat(filepath.Join(dir, "lima.yaml"))
	return err == nil
}

// EnvironmentDir is the internal transfer directory, independent of the selected
// project. Existing records and VM names retain their legacy paths.
func EnvironmentDir(profile string) string {
	if saved, err := LoadEnvironmentRecord(profile); err == nil && saved.Directory != "" {
		return saved.Directory
	}
	// CLI and desktop upgrades must retain the same existing virtual disk.
	var legacy struct {
		Workspace string `json:"workspace"`
	}
	if b, err := os.ReadFile(filepath.Join(profile, "workbench.json")); err == nil && json.Unmarshal(b, &legacy) == nil && filepath.IsAbs(legacy.Workspace) {
		if hasInstanceConfig(filepath.Join(profile, "state", "lima", InstanceName(profile, legacy.Workspace))) {
			return legacy.Workspace
		}
	}
	previous := filepath.Clean(profile) + "-workspace"
	if hasInstanceConfig(filepath.Join(profile, "state", "lima", InstanceName(profile, previous))) {
		return previous
	}
	return DefaultEnvironmentDir(profile)
}

func EnvironmentIdentityDir(profile string) string {
	if saved, err := LoadEnvironmentRecord(profile); err == nil && saved.IdentityDirectory != "" {
		return saved.IdentityDirectory
	}
	return EnvironmentDir(profile)
}

// InstanceName is shared by the controller and each Cage CLI subprocess.
// It uses the same spelling as the CLI's AbsDir, including Windows drives.
func InstanceName(profile, workspace string) string {
	if saved, err := LoadEnvironmentRecord(profile); err == nil && saved.IdentityDirectory != "" &&
		paths.Equal(paths.Host(filepath.Clean(workspace)), paths.Host(filepath.Clean(saved.Directory))) {
		workspace = saved.IdentityDirectory
	}
	home := filepath.Join(profile, "state", "lima")
	_, err := os.Stat(filepath.Join(profile, locationFile))
	logical := err == nil
	if logical {
		if real, e := filepath.EvalSymlinks(profile); e == nil {
			home = filepath.Join(real, "state", "lima")
		}
	}
	dir := paths.Host(filepath.Clean(workspace))
	expected := vmname.HomeLimit(home, logical).Name(dir)
	if _, err := os.Stat(filepath.Join(home, expected)); err == nil {
		return expected
	}
	// A profile restored from a different path can contain an instance made
	// under a previous socket limit. Only accept a unique, valid truncation
	// of this exact workspace's name, confirmed by a persistent VM config.
	entries, _ := os.ReadDir(home)
	var old string
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || !strings.HasSuffix(name, expected[len(expected)-9:]) || vmname.Limit(len(name)).Name(dir) != name {
			continue
		}
		if !hasInstanceConfig(filepath.Join(home, name)) {
			continue
		}
		if old != "" {
			return expected
		}
		old = name
	}
	if old != "" {
		return old
	}
	return expected
}
