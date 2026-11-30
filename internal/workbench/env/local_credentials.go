package env

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync"

	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const maxDesktopKeyringBytes = 64 << 10

type desktopKeyringRecord struct {
	Version int    `json:"version"`
	Key     []byte `json:"key"`
}

// localCredentials owns internal random secrets that unlock guest services
// (such as the Linux keyring) without requiring a user-facing password prompt.
type localCredentials struct {
	mu sync.Mutex
}

func (c *localCredentials) desktopKey(profile string) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	path := filepath.Join(profile, "desktop-keyring.json")
	var raw []byte
	info, lstatErr := os.Lstat(path)
	if lstatErr == nil {
		if err := host.CheckPrivateFile(path); err != nil {
			return nil, errors.New("本地桌面密钥文件权限不安全，请恢复私有文件权限")
		}
		f, err := os.Open(path)
		if err != nil {
			return nil, errors.New("无法读取本地桌面密钥，请检查配置目录")
		}
		st, statErr := f.Stat()
		if statErr != nil || !st.Mode().IsRegular() || !os.SameFile(info, st) {
			_ = f.Close()
			return nil, errors.New("本地桌面密钥文件权限不安全，请恢复私有文件权限")
		}
		data, readErr := io.ReadAll(io.LimitReader(f, maxDesktopKeyringBytes+1))
		_ = f.Close()
		defer clear(data)
		if readErr != nil {
			return nil, errors.New("无法读取本地桌面密钥，请检查配置目录")
		}
		var record desktopKeyringRecord
		if len(data) > maxDesktopKeyringBytes || json.Unmarshal(data, &record) != nil || record.Version != 1 || len(record.Key) != 32 {
			return nil, errors.New("本地桌面密钥文件损坏，请从备份恢复")
		}
		raw = record.Key
	} else if os.IsNotExist(lstatErr) {
		raw = make([]byte, 32)
		if _, err := rand.Read(raw); err != nil {
			return nil, err
		}
		if err := core.WritePrivate(path, desktopKeyringRecord{Version: 1, Key: raw}); err != nil {
			clear(raw)
			return nil, errors.New("无法保存本地桌面密钥，请检查磁盘空间与目录权限")
		}
	} else {
		return nil, errors.New("无法读取本地桌面密钥，请检查配置目录")
	}
	defer clear(raw)
	encoded := make([]byte, base64.RawStdEncoding.EncodedLen(len(raw)))
	base64.RawStdEncoding.Encode(encoded, raw)
	return encoded, nil
}
