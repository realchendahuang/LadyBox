package env

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type macGuestCredential struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type desktopKeyringRecord struct {
	Version int    `json:"version"`
	Key     []byte `json:"key"`
}

type macGuestCredentialsRecord struct {
	Version int                           `json:"version"`
	Guests  map[string]macGuestCredential `json:"guests"`
}

// localCredentials owns internal random secrets that unlock guest services
// (such as the Linux Claude Desktop keyring and macOS guest login) without
// requiring a user-facing Lady Box account or password prompt.
type localCredentials struct {
	mu sync.Mutex
}

func (c *localCredentials) desktopKey(profile string) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	path := filepath.Join(profile, "desktop-keyring.json")
	var raw []byte
	data, err := os.ReadFile(path)
	if err == nil {
		if err = host.CheckPrivateFile(path); err != nil {
			return nil, errors.New("本地桌面密钥文件权限不安全，请恢复私有文件权限")
		}
		var record desktopKeyringRecord
		if len(data) > 64<<10 || json.Unmarshal(data, &record) != nil || record.Version != 1 || len(record.Key) != 32 {
			return nil, errors.New("本地桌面密钥文件损坏，请从备份恢复")
		}
		raw = record.Key
	} else if os.IsNotExist(err) {
		raw = make([]byte, 32)
		if _, err = rand.Read(raw); err != nil {
			return nil, err
		}
		if err = core.WritePrivate(path, desktopKeyringRecord{Version: 1, Key: raw}); err != nil {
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

func loadMacGuestCredentialsLocked(profile string) (macGuestCredentialsRecord, bool, error) {
	path := filepath.Join(profile, "mac-guest-credentials.json")
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return macGuestCredentialsRecord{Version: 1, Guests: map[string]macGuestCredential{}}, false, nil
	}
	if err != nil {
		return macGuestCredentialsRecord{}, false, errors.New("无法读取客机凭据，请检查配置目录")
	}
	if err = host.CheckPrivateFile(path); err != nil {
		return macGuestCredentialsRecord{}, false, errors.New("客机凭据文件权限不安全，请恢复私有文件权限")
	}
	var record macGuestCredentialsRecord
	if len(data) > 256<<10 || json.Unmarshal(data, &record) != nil || record.Version != 1 {
		return macGuestCredentialsRecord{}, false, errors.New("客机凭据损坏，请从备份恢复；现有数据未修改")
	}
	if record.Guests == nil {
		record.Guests = map[string]macGuestCredential{}
	}
	return record, true, nil
}

func (c *localCredentials) savedMacGuestCredential(profile string, id uuid.UUID) (macGuestCredential, error) {
	if id == uuid.Nil {
		return macGuestCredential{}, errors.New("缺少客机安装身份")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	record, exists, err := loadMacGuestCredentialsLocked(profile)
	if err != nil || !exists {
		return macGuestCredential{}, err
	}
	guest, ok := record.Guests[id.String()]
	if !ok {
		return macGuestCredential{}, nil
	}
	if !guestos.ValidMacOSAccountName(guest.Username) || !guestos.ValidMacOSInstallPassword(guest.Password) {
		return macGuestCredential{}, errors.New("客机凭据无效，请从备份恢复")
	}
	return guest, nil
}

func (c *localCredentials) savedMacGuestPassword(profile string, id uuid.UUID) (string, error) {
	guest, err := c.savedMacGuestCredential(profile, id)
	if err != nil {
		return "", err
	}
	return guest.Password, nil
}

func (c *localCredentials) ensureMacGuestCredentials(profile string, id uuid.UUID) (macGuestCredential, error) {
	if id == uuid.Nil {
		return macGuestCredential{}, errors.New("缺少客机安装身份")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	record, _, err := loadMacGuestCredentialsLocked(profile)
	if err != nil {
		return macGuestCredential{}, err
	}
	if guest, ok := record.Guests[id.String()]; ok {
		if !guestos.ValidMacOSAccountName(guest.Username) || !guestos.ValidMacOSInstallPassword(guest.Password) {
			return macGuestCredential{}, errors.New("客机凭据无效，请从备份恢复")
		}
		return guest, nil
	}
	username, err := generateDecoupledMacGuestUsername()
	if err != nil {
		return macGuestCredential{}, err
	}
	password, err := generateMacGuestPassword()
	if err != nil {
		return macGuestCredential{}, err
	}
	guest := macGuestCredential{Username: username, Password: password}
	record.Guests[id.String()] = guest
	if err = core.WritePrivate(filepath.Join(profile, "mac-guest-credentials.json"), record); err != nil {
		return macGuestCredential{}, errors.New("客机凭据未能保存，请检查磁盘空间与目录权限")
	}
	return guest, nil
}

func generateDecoupledMacGuestUsername() (string, error) {
	hostUser := strings.ToLower(strings.TrimSpace(os.Getenv("USER")))
	for range 32 {
		p, err := guestprofile.New(guestprofile.Options{})
		if err != nil {
			return "", err
		}
		candidate := p.Username
		if guestos.ValidMacOSAccountName(candidate) && !strings.EqualFold(candidate, hostUser) {
			return candidate, nil
		}
	}
	return "dev_user", nil
}

func generateMacGuestPassword() (string, error) {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
	const length = 24
	buf := make([]byte, length)
	limit := big.NewInt(int64(len(alphabet)))
	for i := range buf {
		n, err := rand.Int(rand.Reader, limit)
		if err != nil {
			return "", err
		}
		buf[i] = alphabet[n.Int64()]
	}
	return string(buf), nil
}
