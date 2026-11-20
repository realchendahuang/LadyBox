package core

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/draw"
	_ "image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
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

// BrowserDownloadName validates a downloaded filename against traversal/control characters.
func BrowserDownloadName(name string) bool {
	return name != "" && len(name) <= 1024 && name != "." && name != ".." && !strings.ContainsAny(name, "/\\\x00\r\n")
}

// ValidBrowserDownloadName is an alias for BrowserDownloadName.
func ValidBrowserDownloadName(name string) bool { return BrowserDownloadName(name) }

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

// CancelWindowsAdmissionDeadline stops a Windows timeout timer and joins any in-flight callback.
func CancelWindowsAdmissionDeadline(timer *time.Timer, finished <-chan struct{}) bool {
	if timer.Stop() {
		return true
	}
	<-finished
	return false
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

// WindowsCLIAbsolutePath reports whether value starts with an ASCII Windows drive root (e.g. C:\ or C:/).
func WindowsCLIAbsolutePath(value string) bool {
	return len(value) > 3 && ((value[0] >= 'A' && value[0] <= 'Z') || (value[0] >= 'a' && value[0] <= 'z')) && value[1] == ':' && (value[2] == '\\' || value[2] == '/')
}

type nativeFileDownload struct {
	request   func(context.Context, string, string, any) ([]byte, error)
	ctx       context.Context
	transfer  string
	buffer    []byte
	sequence  int
	remaining int64
	eof       bool
	closed    bool
}

// OpenNativeFileDownload opens a streamed chunked file download over a native guest RPC bridge.
func OpenNativeFileDownload(ctx context.Context, id string, request func(ctx context.Context, method, path string, input any) ([]byte, error)) (io.ReadCloser, int64, string, error) {
	if !IsValidBrowserFileID(id) {
		return nil, 0, "", BrowserInputError{errors.New("下载标识无效")}
	}
	data, err := request(ctx, "POST", "/file-open", map[string]any{"direction": "download", "id": id})
	if err != nil {
		return nil, 0, "", err
	}
	var opened struct {
		Transfer string `json:"transfer"`
		Size     int64  `json:"size"`
		Name     string `json:"name"`
	}
	if json.Unmarshal(data, &opened) != nil || !ValidInputToken(opened.Transfer) || opened.Size < 0 || opened.Size > BrowserFileLimit || !BrowserDownloadName(opened.Name) {
		if ValidInputToken(opened.Transfer) {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
			defer cancel()
			_, _ = request(cleanup, "POST", "/file-close", map[string]any{"transfer": opened.Transfer})
		}
		return nil, 0, "", errors.New("客机没有返回有效的下载会话")
	}
	return &nativeFileDownload{request: request, ctx: ctx, transfer: opened.Transfer, remaining: opened.Size}, opened.Size, opened.Name, nil
}

func (d *nativeFileDownload) Read(output []byte) (int, error) {
	if len(output) == 0 {
		return 0, nil
	}
	if d.closed {
		return 0, io.ErrClosedPipe
	}
	if len(d.buffer) == 0 && !d.eof {
		data, err := d.request(d.ctx, "POST", "/file-read", map[string]any{"transfer": d.transfer, "sequence": d.sequence})
		if err != nil {
			return 0, err
		}
		var chunk struct {
			Data     string `json:"data"`
			Sequence int    `json:"sequence"`
			EOF      bool   `json:"eof"`
		}
		if json.Unmarshal(data, &chunk) != nil || chunk.Sequence != d.sequence+1 || len(chunk.Data) > 87384 {
			return 0, errors.New("客机下载数据块无效")
		}
		raw, err := base64.StdEncoding.Strict().DecodeString(chunk.Data)
		if err != nil || len(raw) > 64<<10 || int64(len(raw)) > d.remaining || len(raw) == 0 && !chunk.EOF {
			return 0, errors.New("客机下载数据块无效")
		}
		d.remaining -= int64(len(raw))
		if chunk.EOF && d.remaining != 0 || !chunk.EOF && d.remaining == 0 {
			return 0, io.ErrUnexpectedEOF
		}
		d.buffer, d.eof = raw, chunk.EOF
		d.sequence++
	}
	count := copy(output, d.buffer)
	d.buffer = d.buffer[count:]
	if count == 0 && d.eof {
		return 0, io.EOF
	}
	return count, nil
}

func (d *nativeFileDownload) Close() error {
	if d.closed {
		return nil
	}
	d.closed = true
	if d.eof {
		return nil
	}
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(d.ctx), 3*time.Second)
	defer cancel()
	_, err := d.request(cleanup, "POST", "/file-close", map[string]any{"transfer": d.transfer})
	return err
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

// NativeFrameImage decodes and composites a WindowsWindowFrame (base PNG/JPEG, split panes, overlays).
func NativeFrameImage(frame WindowsWindowFrame) (image.Image, error) {
	if frame.Width < 1 || frame.Height < 1 || frame.Width > 8192 || frame.Height > 8192 || int64(frame.Width)*int64(frame.Height) > 40_000_000 || len(frame.Target) == 0 || len(frame.Target) > 256 {
		return nil, errors.New("应用画面无效")
	}
	if len(frame.Overlays) > 0 {
		if len(frame.Overlays) > 16 {
			return nil, errors.New("应用覆盖画面无效")
		}
		overlays := frame.Overlays
		frame.Overlays = nil
		base, err := NativeFrameImage(frame)
		if err != nil {
			return nil, err
		}
		canvas := image.NewRGBA(base.Bounds())
		draw.Draw(canvas, canvas.Bounds(), base, base.Bounds().Min, draw.Src)
		for _, overlay := range overlays {
			if len(overlay.Panes) != 0 || len(overlay.Overlays) != 0 || overlay.Width > frame.Width || overlay.Height > frame.Height || overlay.X < -frame.Width || overlay.Y < -frame.Height || overlay.X > frame.Width || overlay.Y > frame.Height {
				return nil, errors.New("应用覆盖位置无效")
			}
			overlay.Target = frame.Target
			img, err := NativeFrameImage(overlay.WindowsWindowFrame)
			if err != nil {
				return nil, err
			}
			area := image.Rect(overlay.X, overlay.Y, overlay.X+overlay.Width, overlay.Y+overlay.Height)
			draw.Draw(canvas, area, img, img.Bounds().Min, draw.Over)
		}
		return canvas, nil
	}
	if len(frame.Panes) > 0 {
		if len(frame.Panes) != 2 || frame.PNG != "" || frame.JPEG != "" {
			return nil, errors.New("分屏画面无效")
		}
		img := image.NewRGBA(image.Rect(0, 0, frame.Width, frame.Height))
		draw.Draw(img, img.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
		var previous image.Rectangle
		for index, pane := range frame.Panes {
			bounds := image.Rect(pane.X, pane.Y, pane.X+pane.Width, pane.Y+pane.Height)
			if pane.X < 0 || pane.Y < 0 || len(pane.Panes) != 0 || !bounds.In(img.Bounds()) || index > 0 && !previous.Intersect(bounds).Empty() {
				return nil, errors.New("分屏画面位置无效")
			}
			pane.Target = frame.Target
			part, err := NativeFrameImage(pane.WindowsWindowFrame)
			if err != nil {
				return nil, err
			}
			draw.Draw(img, bounds, part, part.Bounds().Min, draw.Src)
			previous = bounds
		}
		return img, nil
	}
	encoded := frame.PNG
	if encoded == "" {
		encoded = frame.JPEG
	}
	if len(encoded) > (20<<20)*4/3+4 {
		return nil, errors.New("应用画面无效")
	}
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, err
	}
	config, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width != frame.Width || config.Height != frame.Height {
		return nil, errors.New("应用画面尺寸无效")
	}
	decoded, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	return decoded, nil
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
	directories = append(directories, guestos.WindowsPrivateStoragePaths()...)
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
				return errors.New("Cage 配置、环境存储及备份不能共享")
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
			return "", errors.New("不能共享正在运行的工作台程序所在目录。请将安装版 Cage 放在项目外，并重启控制服务后选择此项目。")
		}
	}
	if mounts.UnderName(filepath.ToSlash(abs), nil) {
		return "", errors.New("请选择项目根目录，不要共享 Git 等版本控制元数据目录")
	}
	if paths.Equal(abs, home) || filepath.Dir(abs) == abs {
		return "", errors.New("请选择具体项目，不要共享主目录、Cage 配置或包含配置的上级目录")
	}
	private, err := PrivateProjectDirectories(profile)
	if err != nil {
		return "", err
	}
	for _, dir := range private {
		if cage.StoragePathsOverlap(abs, dir) {
			return "", errors.New("Cage 配置、环境存储、迁移备份及其上级目录不能共享给虚拟机")
		}
	}
	if err := ValidateHostProjectData(abs, profile); err != nil {
		return "", err
	}
	return abs, nil
}

// ClientDownloadProfile returns the local or per-remote-instance download cache directory.
func ClientDownloadProfile(profile string, current ClientContext) (string, error) {
	if current.Mode != "remote" {
		return profile, nil
	}
	if !IsValidRemoteInstanceID(current.InstanceID) {
		return "", errors.New("远程实例身份无效")
	}
	return filepath.Join(profile, "remote-downloads", current.InstanceID), nil
}
