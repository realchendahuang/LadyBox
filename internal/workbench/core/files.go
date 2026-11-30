package core

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/mounts"
	"github.com/sylvinus/agent-vm/internal/paths"
)

var (
	// BrowserFileIDPattern matches standard UUID identifiers used for browser/desktop transfers.
	BrowserFileIDPattern = regexp.MustCompile(`^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$`)
	// RemoteInstanceIDPattern matches persistent 64-hex remote instance identifiers.
	RemoteInstanceIDPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

// IsValidBrowserFileID reports whether id matches BrowserFileIDPattern.
func IsValidBrowserFileID(id string) bool {
	return BrowserFileIDPattern.MatchString(id)
}

// ValidBrowserFileID is an alias for IsValidBrowserFileID.
func ValidBrowserFileID(id string) bool { return IsValidBrowserFileID(id) }

// IsValidRemoteInstanceID reports whether id matches RemoteInstanceIDPattern.
func IsValidRemoteInstanceID(id string) bool {
	return RemoteInstanceIDPattern.MatchString(id)
}

// BrowserFileName validates an uploaded filename for length and path safety.
func BrowserFileName(name string) bool {
	return len(name) <= 255 && BrowserDownloadName(name)
}

// ValidBrowserFileName is an alias for BrowserFileName.
func ValidBrowserFileName(name string) bool { return BrowserFileName(name) }

var windowsReservedFileNames = map[string]struct{}{
	"con": {}, "prn": {}, "aux": {}, "nul": {},
	"com1": {}, "com2": {}, "com3": {}, "com4": {}, "com5": {}, "com6": {}, "com7": {}, "com8": {}, "com9": {},
	"lpt1": {}, "lpt2": {}, "lpt3": {}, "lpt4": {}, "lpt5": {}, "lpt6": {}, "lpt7": {}, "lpt8": {}, "lpt9": {},
}

func isUnsafeFileNameRune(r rune) bool {
	return r < 32 || r == 127 || (r >= 0x80 && r <= 0x9f) || unicode.Is(unicode.Cf, r)
}

// BrowserDownloadName validates a downloaded filename against traversal, control
// characters, Unicode Cf/BiDi spoofing characters, Windows forbidden characters,
// trailing dot/space, and reserved device names.
func BrowserDownloadName(name string) bool {
	if name == "" || len(name) > 1024 || name == "." || name == ".." || !utf8.ValidString(name) {
		return false
	}
	if strings.ContainsAny(name, `/\:*?"<>|`) || strings.ContainsFunc(name, isUnsafeFileNameRune) {
		return false
	}
	if strings.HasSuffix(name, ".") || strings.HasSuffix(name, " ") {
		return false
	}
	stem := name
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		stem = stem[:dot]
	}
	_, reserved := windowsReservedFileNames[strings.ToLower(strings.TrimRight(stem, " ."))]
	return !reserved
}

// ValidBrowserDownloadName is an alias for BrowserDownloadName.
func ValidBrowserDownloadName(name string) bool { return BrowserDownloadName(name) }

// ValidGuestDownloadPath reports whether guestPath refers to an authorized
// guest download file inside the environment's shared Downloads directory,
// accepting both the redacted /home/<workuser>/Workspace/Downloads/<name>
// layout and the legacy <GuestPath(envDir)>/Downloads/<name> layout while
// rejecting traversal segments and invalid filenames.
func ValidGuestDownloadPath(guestPath, envDir, name string) bool {
	if guestPath == "" || !BrowserDownloadName(name) || strings.ContainsAny(guestPath, "\\\x00\r\n") {
		return false
	}
	for _, seg := range strings.Split(guestPath, "/") {
		if seg == ".." {
			return false
		}
	}
	if envDir != "" {
		expectedLegacy := strings.TrimRight(GuestPath(envDir), "/") + "/Downloads/" + name
		if guestPath == expectedLegacy {
			return true
		}
	}
	const workspacePrefix = "/home/"
	workspaceSuffix := "/Workspace/Downloads/" + name
	if !strings.HasPrefix(guestPath, workspacePrefix) || !strings.HasSuffix(guestPath, workspaceSuffix) {
		return false
	}
	if len(guestPath) <= len(workspacePrefix)+len(workspaceSuffix) {
		return false
	}
	user := guestPath[len(workspacePrefix) : len(guestPath)-len(workspaceSuffix)]
	return user != "" && user != "." && user != ".." && !strings.Contains(user, "/")
}

// ValidInputToken checks that value is a 32-char lowercase hex token used for paste/transfer bindings.
func ValidInputToken(value string) bool {
	if len(value) != 32 {
		return false
	}
	for _, char := range value {
		if !(char >= '0' && char <= '9' || char >= 'a' && char <= 'f') {
			return false
		}
	}
	return true
}

// ValidDisplayDensity reports whether scale is 0 (leave unchanged) or within [0.75, 4].
func ValidDisplayDensity(scale float64) bool {
	return scale == 0 || scale >= 0.75 && scale <= 4
}

// ValidClaudeID checks that id is a 24-character lowercase hex identifier.
func ValidClaudeID(id string) bool {
	_, err := hex.DecodeString(id)
	return len(id) == 24 && err == nil && strings.ToLower(id) == id
}

// ValidClaudeGuestID checks whether id is "default" or a valid managed Claude account ID.
func ValidClaudeGuestID(id string) bool {
	return id == "default" || ValidClaudeID(id)
}

// ClaudeIdentityHash returns the canonical SHA-256 hex digest for (email, organization).
func ClaudeIdentityHash(email, organization string) string {
	digest := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(email)) + "\n" + strings.TrimSpace(organization)))
	return hex.EncodeToString(digest[:])
}

var pngMagic = [8]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}

// DecodeInputImage strictly decodes base64-encoded PNG data up to MaxImageBytes and sanitizes it.
func DecodeInputImage(encoded string) ([]byte, error) {
	if len(encoded) > base64.StdEncoding.EncodedLen(MaxImageBytes) {
		return nil, errors.New("图片不能超过 20 MB")
	}
	data, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(data) == 0 || len(data) > MaxImageBytes {
		return nil, errors.New("图片数据无效")
	}
	return ValidateInputImage(data)
}

// ValidateInputImage verifies PNG dimensions/integrity and strips non-essential metadata chunks.
func ValidateInputImage(data []byte) ([]byte, error) {
	if len(data) == 0 || len(data) > MaxImageBytes {
		return nil, errors.New("图片数据无效")
	}
	config, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width <= 0 || config.Height <= 0 || int64(config.Width)*int64(config.Height) > 40_000_000 {
		return nil, errors.New("需要有效的 PNG 图片，且不能超过 4000 万像素")
	}
	if _, err := png.Decode(bytes.NewReader(data)); err != nil {
		return nil, errors.New("图片已损坏，请重新复制或选择图片")
	}
	cleaned, err := StripPNGMetadata(data)
	if err != nil {
		return nil, errors.New("图片已损坏，请重新复制或选择图片")
	}
	return cleaned, nil
}

// StripPNGMetadata removes EXIF, tEXt/zTXt/iTXt, tIME, and ICC profile chunks
// while preserving verified pixel and basic color/transparency chunks verbatim.
func StripPNGMetadata(data []byte) ([]byte, error) {
	if len(data) < 8 || !bytes.Equal(data[:8], pngMagic[:]) {
		return nil, errors.New("invalid PNG header")
	}
	var out bytes.Buffer
	out.Grow(len(data))
	out.Write(pngMagic[:])
	offset := 8
	sawIEND := false
	for offset+12 <= len(data) {
		chunkLen := int(binary.BigEndian.Uint32(data[offset : offset+4]))
		if chunkLen < 0 || offset+12+chunkLen > len(data) {
			return nil, errors.New("truncated PNG chunk")
		}
		chunkType := string(data[offset+4 : offset+8])
		total := 12 + chunkLen
		switch chunkType {
		case "IHDR", "PLTE", "tRNS", "gAMA", "cHRM", "sRGB", "pHYs", "IDAT", "IEND":
			out.Write(data[offset : offset+total])
		}
		offset += total
		if chunkType == "IEND" {
			sawIEND = true
			break
		}
	}
	if !sawIEND {
		return nil, errors.New("missing PNG IEND")
	}
	return out.Bytes(), nil
}

// CLIWorkspaceWithin reports whether path is equal to or nested inside root.
func CLIWorkspaceWithin(path, root string, foldCase bool) bool {
	if foldCase {
		path, root = strings.ToLower(strings.ReplaceAll(path, "\\", "/")), strings.ToLower(strings.ReplaceAll(root, "\\", "/"))
	}
	return root != "" && (path == root || strings.HasPrefix(path, strings.TrimRight(root, "/")+"/"))
}

// SavedDownloadPath returns the profile JSON path storing host save metadata for download id.
func SavedDownloadPath(profile, id string) string {
	return filepath.Join(profile, "browser-downloads", id+".json")
}

// ReadSavedDownload loads and validates the saved host download record for id.
func ReadSavedDownload(profile, id string) (SavedDownload, error) {
	var saved SavedDownload
	if !IsValidBrowserFileID(id) {
		return saved, errors.New("下载标识无效")
	}
	path := SavedDownloadPath(profile, id)
	if err := host.CheckPrivateFile(path); err != nil {
		return saved, err
	}
	f, err := os.Open(path)
	if err != nil {
		return saved, err
	}
	defer f.Close()
	if err = json.NewDecoder(io.LimitReader(f, 16384)).Decode(&saved); err != nil {
		return saved, err
	}
	if saved.ID != id || !filepath.IsAbs(saved.Path) || !BrowserDownloadName(saved.Name) {
		return saved, errors.New("下载位置记录无效")
	}
	return saved, nil
}

// RememberDownload persists a host-side saved browser download record with file locking.
func RememberDownload(profile string, saved SavedDownload, firstOnly bool) error {
	if !IsValidBrowserFileID(saved.ID) {
		return errors.New("下载标识无效")
	}
	directory := filepath.Join(profile, "browser-downloads")
	if err := host.EnsurePrivateDir(directory); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(directory, ".lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	for attempts := 0; ; attempts++ {
		if err = LockController(lock); err == nil {
			break
		}
		if attempts >= 40 {
			return errors.New("下载位置正在更新，请重试")
		}
		time.Sleep(25 * time.Millisecond)
	}
	defer func() { _ = UnlockController(lock) }()
	if firstOnly {
		if _, err = ReadSavedDownload(profile, saved.ID); err == nil {
			return nil
		}
	}
	saved.SavedAt = time.Now().UTC()
	return WritePrivate(SavedDownloadPath(profile, saved.ID), saved)
}

var mobileCCSProfilePattern = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")

// MobileLaunchArgs builds the guest supervisor launch command prefix for launcher and account.
func MobileLaunchArgs(launcher string, account ClaudeSelection) ([]string, error) {
	parts := strings.Fields(launcher)
	if len(parts) == 2 && parts[0] == "ccs" && mobileCCSProfilePattern.MatchString(parts[1]) {
		if account.ID != "" {
			return nil, errors.New("当前账号池需要直接使用 claude 启动命令")
		}
		return parts, nil
	}
	if len(parts) != 1 || parts[0] != "claude" {
		return nil, errors.New("移动会话支持 claude 或 ccs 配置名，请在主机检查 Claude 启动命令")
	}
	if account.ID == "" && account.GuestID == "" {
		return parts, nil
	}
	boundDefault := account.ID == "" && account.GuestID == "default"
	if (!boundDefault && !ValidClaudeID(account.ID)) || !ValidClaudeGuestID(account.GuestID) || len(account.Subject) != 64 {
		return nil, errors.New("Claude 账号身份无效")
	}
	return []string{"env", "WS_CLI_SUBJECT=" + account.Subject, "/usr/local/bin/ws-cli-account", "run", account.GuestID}, nil
}

// SharedCLILauncher reports whether launcher can run under the shared mobile CLI supervisor.
func SharedCLILauncher(launcher string) bool {
	_, err := MobileLaunchArgs(launcher, ClaudeSelection{})
	return err == nil
}

// ValidMobileID checks whether id is a canonical RFC4122 UUIDv4 mobile session ID.
func ValidMobileID(id string) bool {
	v, err := uuid.Parse(id)
	return err == nil && v.Version() == 4 && v.Variant() == uuid.RFC4122 && v.String() == id
}

// ValidCLIUUID checks whether id is a canonical lowercase hyphenated UUID string.
func ValidCLIUUID(id string) bool {
	v, err := uuid.Parse(id)
	return err == nil && v.String() == id
}

// MaybeSanitizeUpload strips PNG metadata chunks from small PNG uploads while
// passing non-PNG or larger streams through unmodified.
func MaybeSanitizeUpload(name string, body io.Reader, contentLength int64) (io.Reader, int64, error) {
	if body == nil || !strings.EqualFold(filepath.Ext(name), ".png") || contentLength > MaxImageBytes {
		return body, contentLength, nil
	}
	raw, err := io.ReadAll(io.LimitReader(body, MaxImageBytes+1))
	if err != nil {
		return nil, 0, err
	}
	if int64(len(raw)) > MaxImageBytes || len(raw) < len(pngMagic) || !bytes.Equal(raw[:len(pngMagic)], pngMagic[:]) {
		return io.MultiReader(bytes.NewReader(raw), body), contentLength, nil
	}
	cleaned, err := StripPNGMetadata(raw)
	if err != nil {
		return bytes.NewReader(raw), int64(len(raw)), nil //nolint:nilerr // fall back to raw PNG bytes if metadata stripping fails
	}
	return bytes.NewReader(cleaned), int64(len(cleaned)), nil
}

// LoadConfig loads the Cage configuration from path.
func LoadConfig(path string) (cage.Config, error) {
	return cage.Load(path)
}

// DefaultConfig returns the default Cage configuration.
func DefaultConfig() cage.Config {
	return cage.DefaultConfig()
}

// EnvironmentWorkspace returns the profile's isolated environment directory.
func EnvironmentWorkspace(profile string) string {
	return cage.EnvironmentDir(profile)
}

// GuestPath translates a host path into the Linux guest path representation.
func GuestPath(path string) string {
	return paths.Guest(paths.Host(path))
}

// WritePrivate writes v as indented JSON atomically with private file permissions.
func WritePrivate(path string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	if err = host.EnsurePrivateDir(filepath.Dir(path)); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".cage-write-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = host.ProtectFile(f.Name()); err == nil {
		_, err = f.Write(append(b, '\n'))
	}
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}

// PrivateProjectDirectories resolves all protected Cage/storage paths for profile,
// including physical targets behind symlinks or Windows junctions.
func PrivateProjectDirectories(profile string) ([]string, error) {
	directories, err := cage.StoragePrivatePaths(profile)
	if err != nil {
		return nil, err
	}
	directories = append(directories, profile)
	for _, directory := range directories {
		physical, err := cage.StoragePhysicalPath(directory)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if !paths.Equal(physical, directory) {
			directories = append(directories, physical)
		}
	}
	return directories, nil
}

// ValidateHostProjectData verifies that root does not overlap protected Cage data,
// backups, credentials, or VCS metadata directories.
func ValidateHostProjectData(root, profile string) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	defaultProfile := filepath.Join(home, ".ladybox")
	if !paths.Equal(profile, defaultProfile) {
		private, err := PrivateProjectDirectories(defaultProfile)
		if err != nil {
			return err
		}
		for _, dir := range private {
			if cage.StoragePathsOverlap(root, dir) {
				return errors.New("LadyBox 配置、环境存储及备份不能共享")
			}
		}
	}
	refs := mounts.Refs(paths.Host(home), "", paths.Host(defaultProfile))
	if _, unsafe := mounts.UnsafeProject(paths.Host(root), refs); unsafe {
		return errors.New("此目录包含或属于凭据、用户资料或版本控制数据，无法共享")
	}
	return nil
}

// ValidateWorkspace resolves path and enforces all project directory sharing boundaries.
func ValidateWorkspace(path, profile string) (string, error) {
	home, _ := os.UserHomeDir()
	if strings.HasPrefix(path, "~/") {
		path = filepath.Join(home, path[2:])
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", errors.New("项目路径无效")
	}
	abs, err = paths.Resolve(abs)
	if err != nil {
		return "", errors.New("项目目录不存在或无法访问")
	}
	st, err := os.Stat(abs)
	if err != nil || !st.IsDir() {
		return "", errors.New("请选择一个项目文件夹")
	}
	if realHome, err := paths.Resolve(home); err == nil {
		home = realHome
	}
	if executable, e := os.Executable(); e == nil {
		if real, e := paths.Resolve(executable); e == nil && cage.StorageContains(abs, real) {
			return "", errors.New("不能共享正在运行的工作台程序所在目录。请将安装版 LadyBox 放在项目外，并重启控制服务后选择此项目。")
		}
	}
	if mounts.UnderName(filepath.ToSlash(abs), nil) {
		return "", errors.New("请选择项目根目录，不要共享 Git 等版本控制元数据目录")
	}
	if paths.Equal(abs, home) || filepath.Dir(abs) == abs {
		return "", errors.New("请选择具体项目，不要共享主目录、LadyBox 配置或包含配置的上级目录")
	}
	private, err := PrivateProjectDirectories(profile)
	if err != nil {
		return "", err
	}
	for _, dir := range private {
		if cage.StoragePathsOverlap(abs, dir) {
			return "", errors.New("LadyBox 配置、环境存储、迁移备份及其上级目录不能共享给隔离环境")
		}
	}
	if err := ValidateHostProjectData(abs, profile); err != nil {
		return "", err
	}
	return abs, nil
}
