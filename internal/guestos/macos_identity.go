package guestos

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"github.com/google/uuid"
	"go.yaml.in/yaml/v3"
)

const MacOSQEMU = "qemu-hvf"
const IntelMacOSIdentityFile = "cage-macos-identity.json"

// IntelMacOSIdentity is generated for one installation, independently of the
// ordinary guest user. OpenCore and QEMU receive the same fresh hardware UUID.
type IntelMacOSIdentity struct {
	Version      int       `json:"version"`
	Backend      string    `json:"backend"`
	UUID         string    `json:"uuid"`
	Installation uuid.UUID `json:"installation"`
	BootSHA256   string    `json:"boot_sha256"`
}

func (i IntelMacOSIdentity) Validate() error {
	id, err := uuid.Parse(i.UUID)
	digest, hashErr := hex.DecodeString(i.BootSHA256)
	if i.Version != 1 || i.Backend != MacOSQEMU || err != nil || id == uuid.Nil || id.String() != i.UUID ||
		i.Installation == uuid.Nil || hashErr != nil || len(digest) != 32 {
		return errors.New("Intel macOS 客机身份记录无效")
	}
	return nil
}

func ReadIntelMacOSIdentity(dir string) (*IntelMacOSIdentity, error) {
	path := filepath.Join(dir, IntelMacOSIdentityFile)
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > 4096 || info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("Intel macOS 客机身份记录权限无效")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var identity IntelMacOSIdentity
	if json.Unmarshal(data, &identity) != nil {
		return nil, errors.New("Intel macOS 客机身份记录无法解析")
	}
	if err := identity.Validate(); err != nil {
		return nil, err
	}
	return &identity, nil
}

func WriteIntelMacOSIdentity(dir string, identity IntelMacOSIdentity) error {
	if err := identity.Validate(); err != nil {
		return err
	}
	data, err := json.Marshal(identity)
	if err != nil {
		return err
	}
	return publishBinding(dir, IntelMacOSIdentityFile, append(data, '\n'))
}

func intelMacMachineID(profile string, identity IntelMacOSIdentity) (string, error) {
	dir := filepath.Join(profile, "state", "lima", "mac")
	if _, err := os.Lstat(filepath.Join(dir, "vz-identifier")); !errors.Is(err, os.ErrNotExist) {
		return "", errors.New("macOS 客机存在冲突的后端身份")
	}
	var config struct {
		OS     string `yaml:"os"`
		Arch   string `yaml:"arch"`
		VMType string `yaml:"vmType"`
		VMOpts struct {
			QEMU struct {
				MacOS struct {
					UUID string `yaml:"uuid"`
				} `yaml:"macOS"`
			} `yaml:"qemu"`
		} `yaml:"vmOpts"`
	}
	data, err := os.ReadFile(filepath.Join(dir, "lima.yaml"))
	if err != nil {
		return "", err
	}
	if yaml.Unmarshal(data, &config) != nil || config.OS != "Darwin" || config.Arch != "x86_64" || config.VMType != "qemu" || config.VMOpts.QEMU.MacOS.UUID != identity.UUID {
		return "", errors.New("Intel macOS 配置与绑定的硬件身份不一致")
	}
	data, _ = json.Marshal(identity)
	hash := sha256.Sum256(append([]byte("cage-intel-macos-1\x00"), data...))
	return hex.EncodeToString(hash[:]), nil
}

// ApplePlatformSerials derives a structurally valid 12-character Apple system
// serial number and correlated 17-character MLB (board serial) from machineUUID
// without using synthetic "CG" / "CAGE" prefixes.
func ApplePlatformSerials(machineUUID string) (serial, mlb string) {
	const base34 = "0123456789CDFGHJKLMNPQRTVWXY"
	type macModelBoard struct {
		model, board string
	}
	pairs := []macModelBoard{
		{"MD6M", "1H8G"}, {"MD6N", "1F28"}, {"MD6P", "1M4K"}, {"N7G9", "08J1"},
		{"ML7H", "09N2"}, {"Q05D", "1K9L"}, {"LVDL", "0M8P"}, {"LVDR", "0M8Q"},
		{"MD6R", "1N3V"}, {"MD6T", "1P7W"}, {"MNWD", "1R2X"}, {"MNWF", "1T5Y"},
		{"P3XY", "1V8D"}, {"P3Y0", "1W2F"}, {"Q6X3", "1X6H"}, {"Q6X4", "1Y9J"},
	}
	sum := sha256.Sum256([]byte("apple-smbios-v1\x00" + machineUUID))
	yearIdx := int(sum[0]) % 16
	weekNum := 1 + int(sum[1])%52 // ISO manufacturing week 01..52
	yearCode := base34[10+yearIdx]
	weekCode := base34[1+(weekNum-1)%27]
	unique := []byte{
		base34[int(sum[2])%len(base34)],
		base34[int(sum[3])%len(base34)],
		base34[int(sum[4])%len(base34)],
	}
	pair := pairs[int(sum[5])%len(pairs)]
	serial = "C02" + string([]byte{yearCode, weekCode}) + string(unique) + pair.model

	weekTwoDigits := []byte{byte('0' + weekNum/10), byte('0' + weekNum%10)}
	mlbUnit := make([]byte, 7)
	for i := range mlbUnit {
		//nolint:gosec // G602 false positive: sum is [32]byte and len(mlbUnit) == 7 (max index 12).
		mlbUnit[i] = base34[int(sum[6+i])%len(base34)]
	}
	mlb = "C020" + string(weekTwoDigits) + string(mlbUnit) + pair.board
	return serial, mlb
}
