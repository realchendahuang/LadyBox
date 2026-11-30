// Package clipboardfiles streams selected ordinary files between guest systems.
// It has no host/guest process or authentication policy; callers own the selection.
package clipboardfiles

import (
	"archive/tar"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/sylvinus/agent-vm/internal/host"
)

const (
	FileLimit       int64 = 2 << 30
	TotalByteLimit  int64 = 4 << 30
	SelectionLimit        = 100
	TotalEntryLimit       = 10_000
)

// Overridable in tests to deterministically exercise low-space preflight.
var archiveFreeGiB = host.FreeGiB

var windowsReservedNames = map[string]struct{}{
	"con": {}, "prn": {}, "aux": {}, "nul": {},
	"com1": {}, "com2": {}, "com3": {}, "com4": {}, "com5": {}, "com6": {}, "com7": {}, "com8": {}, "com9": {},
	"lpt1": {}, "lpt2": {}, "lpt3": {}, "lpt4": {}, "lpt5": {}, "lpt6": {}, "lpt7": {}, "lpt8": {}, "lpt9": {},
}

// LinkCachedFiles groups already frozen guest-cache files for one native file
// chooser without copying every attachment again. GUI callers validate ownership.
func LinkCachedFiles(paths []string) (result []string, err error) {
	return linkCachedFiles(paths, temporaryDirectory)
}

func temporaryDirectory() (string, error) { return os.MkdirTemp("", "ws-clipboard-") }

func linkCachedFiles(paths []string, directory func() (string, error)) (result []string, err error) {
	if len(paths) == 0 || len(paths) > SelectionLimit {
		return nil, errors.New("请选择 1 至 100 个文件")
	}
	root, err := directory()
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			_ = os.RemoveAll(root)
		}
	}()
	for _, source := range paths {
		name := filepath.Base(source)
		info, err := os.Lstat(source)
		if err != nil || !filepath.IsAbs(source) || !strings.HasPrefix(filepath.Base(filepath.Dir(source)), "ws-clipboard-") || !validName(name) || !info.Mode().IsRegular() || info.Size() > FileLimit {
			return nil, errors.New("附件缓存文件无效")
		}
		target := filepath.Join(root, name)
		if err := os.Link(source, target); err != nil {
			return nil, errors.New("无法准备附件选择，请核对文件名是否重复")
		}
		linked, err := os.Lstat(target)
		if err != nil || !linked.Mode().IsRegular() || !os.SameFile(info, linked) {
			return nil, errors.New("附件缓存已变化，请重新选择文件")
		}
		result = append(result, target)
	}
	return result, nil
}

// Save receives one file into a newly owned cache directory. The caller can
// publish the returned path only after the complete bounded write succeeds.
func Save(input io.Reader, name string) (path string, err error) {
	return save(input, name, temporaryDirectory)
}

func save(input io.Reader, name string, directory func() (string, error)) (path string, err error) {
	if !validTransferName(name) {
		return "", errors.New("剪贴板文件名称无效")
	}
	root, err := directory()
	if err != nil {
		return "", err
	}
	defer func() {
		if err != nil {
			_ = os.RemoveAll(root)
		}
	}()
	if err := checkArchiveFreeSpace(root, 0); err != nil {
		return "", err
	}
	path = filepath.Join(root, name)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return "", err
	}
	count, writeErr := io.Copy(file, io.LimitReader(input, FileLimit+1))
	if count > FileLimit {
		writeErr = errors.New("每个文件不能超过 2 GB")
	}
	if writeErr == nil {
		writeErr = file.Sync()
	}
	if err = errors.Join(writeErr, file.Close()); err != nil {
		return "", err
	}
	_ = ApplyQuarantine(path)
	return path, nil
}

func validName(name string) bool {
	return name != "" && len(name) <= 255 && name != "." && name != ".." && utf8.ValidString(name) && !strings.ContainsAny(name, "/\\\x00") &&
		!strings.ContainsFunc(name, func(r rune) bool {
			return r < 32 || r == 127 || (r >= 0x80 && r <= 0x9f) || unicode.Is(unicode.Cf, r)
		})
}

func isWindowsReservedName(name string) bool {
	stem := name
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		stem = stem[:dot]
	}
	_, reserved := windowsReservedNames[strings.ToLower(strings.TrimRight(stem, " ."))]
	return reserved
}

// validTransferName enforces cross-platform filename safety, including Windows
// forbidden characters, trailing dot/space, and DOS reserved device names.
func validTransferName(name string) bool {
	if !validName(name) {
		return false
	}
	if strings.ContainsAny(name, `*?"<>|:`) {
		return false
	}
	if strings.HasSuffix(name, ".") || strings.HasSuffix(name, " ") {
		return false
	}
	return !isWindowsReservedName(name)
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	end := 0
	for i := range s {
		if i > maxBytes {
			break
		}
		end = i
	}
	if end < len(s) {
		_, size := utf8.DecodeRuneInString(s[end:])
		if end+size <= maxBytes {
			end += size
		}
	}
	return s[:end]
}

func caseCollisionCandidate(base string, index int) string {
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	suffix := fmt.Sprintf(" (%d)", index)
	if len(ext)+len(suffix) >= 255 {
		ext = ""
		stem = base
	}
	budget := 255 - len(ext) - len(suffix)
	stem = strings.TrimRight(truncateUTF8Bytes(stem, budget), " .")
	if stem == "" {
		stem = "file"
	}
	candidate := stem + suffix + ext
	if len(candidate) > 255 {
		candidate = truncateUTF8Bytes(stem, 255-len(suffix)) + suffix
	}
	return candidate
}

func checkArchiveFreeSpace(dir string, upcomingBytes int64) error {
	freeGiB, ok := archiveFreeGiB(dir)
	if !ok {
		return nil
	}
	required := 1
	if upcomingBytes > 0 {
		needed := int((upcomingBytes + (1 << 30) - 1) >> 30)
		if needed+1 > required {
			required = needed + 1
		}
	}
	if freeGiB < required {
		return fmt.Errorf("临时磁盘可用空间不足（当前可用约 %d GiB，至少需要 %d GiB），剪贴板文件接收已取消", freeGiB, required)
	}
	return nil
}

func skippedArchiveFile(name string) bool {
	lower := strings.ToLower(name)
	if lower == ".ds_store" || lower == "thumbs.db" || lower == "desktop.ini" ||
		lower == ".env" || strings.HasPrefix(lower, ".env.") ||
		lower == "id_rsa" || lower == "id_ed25519" {
		return true
	}
	return strings.HasSuffix(lower, ".pem") || strings.HasSuffix(lower, ".key")
}

func Write(output io.Writer, paths []string) error {
	if len(paths) == 0 || len(paths) > SelectionLimit {
		return errors.New("请选择 1 至 100 个文件或文件夹")
	}
	writer := tar.NewWriter(output)
	names := map[string]bool{}
	var totalEntries int
	var totalBytes int64
	for _, selected := range paths {
		name := filepath.Base(selected)
		if !filepath.IsAbs(selected) || !validName(name) || names[name] {
			return errors.New("剪贴板文件名称无效或重复")
		}
		names[name] = true
		err := filepath.Walk(selected, func(path string, info os.FileInfo, err error) error {
			if err != nil {
				return errors.New("无法读取所选剪贴板文件")
			}
			if !(info.Mode().IsRegular() || info.IsDir()) || info.Size() > FileLimit {
				return errors.New("剪贴板支持普通文件和文件夹，每个文件最多 2 GB")
			}
			if path != selected {
				base := filepath.Base(path)
				if info.IsDir() {
					if strings.EqualFold(base, ".git") {
						return filepath.SkipDir
					}
				} else if info.Mode().IsRegular() && skippedArchiveFile(base) {
					return nil
				}
			}
			totalEntries++
			if totalEntries > TotalEntryLimit {
				return errors.New("剪贴板文件条目总数不能超过 10000 个")
			}
			if info.Mode().IsRegular() {
				totalBytes += info.Size()
				if totalBytes > TotalByteLimit {
					return errors.New("剪贴板文件总大小不能超过 4 GB")
				}
			}
			relative, err := filepath.Rel(filepath.Dir(selected), path)
			if err != nil {
				return err
			}
			header, err := tar.FileInfoHeader(info, "")
			if err != nil {
				return err
			}
			header.Name = filepath.ToSlash(relative)
			header.Uid = 0
			header.Gid = 0
			header.Uname = ""
			header.Gname = ""
			if err := writer.WriteHeader(header); err != nil {
				return err
			}
			if !info.Mode().IsRegular() {
				return nil
			}
			file, err := os.Open(path)
			if err != nil {
				return errors.New("无法读取所选剪贴板文件")
			}
			defer file.Close()
			after, err := file.Stat()
			if err != nil || !os.SameFile(info, after) || after.Size() != info.Size() {
				return errors.New("文件已变化，请重新复制")
			}
			_, err = io.CopyN(writer, file, info.Size())
			return err
		})
		if err != nil {
			return err
		}
	}
	return writer.Close()
}

func Read(input io.Reader) (paths []string, err error) {
	return read(input, temporaryDirectory)
}

func read(input io.Reader, directory func() (string, error)) (paths []string, err error) {
	root, err := directory()
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			_ = os.RemoveAll(root)
		}
	}()
	if err = checkArchiveFreeSpace(root, 0); err != nil {
		return nil, err
	}
	reader := tar.NewReader(input)
	names := map[string]bool{}
	exactSeen := map[string]bool{}
	var totalEntries int
	var totalBytes int64
	for {
		header, readErr := reader.Next()
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return nil, readErr
		}
		totalEntries++
		if totalEntries > TotalEntryLimit {
			return nil, errors.New("剪贴板文件条目总数不能超过 10000 个")
		}
		name := strings.TrimSuffix(header.Name, "/")
		parts := strings.Split(name, "/")
		if !filepath.IsLocal(filepath.FromSlash(name)) || header.Size < 0 || header.Size > FileLimit {
			return nil, errors.New("剪贴板文件位置或大小无效")
		}
		for _, part := range parts {
			if !validTransferName(part) {
				return nil, errors.New("剪贴板文件名称无效")
			}
		}
		if header.Typeflag == tar.TypeReg || header.Typeflag == tar.TypeRegA {
			totalBytes += header.Size
			if totalBytes > TotalByteLimit {
				return nil, errors.New("剪贴板文件总大小不能超过 4 GB")
			}
			if header.Size >= 64<<20 {
				if err = checkArchiveFreeSpace(root, header.Size); err != nil {
					return nil, err
				}
			}
		}
		destination := filepath.Join(root, filepath.FromSlash(name))
		if err = os.MkdirAll(filepath.Dir(destination), 0700); err != nil {
			return nil, err
		}
		switch header.Typeflag {
		case tar.TypeDir:
			if !names[parts[0]] {
				names[parts[0]] = true
				paths = append(paths, filepath.Join(root, parts[0]))
				if len(paths) > SelectionLimit {
					return nil, errors.New("剪贴板文件数量超过 100 个")
				}
			}
			if err = os.MkdirAll(destination, 0700); err != nil {
				return nil, err
			}
		case tar.TypeReg, tar.TypeRegA:
			if exactSeen[name] {
				return nil, errors.New("剪贴板归档包含重复文件路径")
			}
			exactSeen[name] = true
			// Never preserve untrusted execute bits from guest tar headers.
			const mode os.FileMode = 0600
			file, finalDest, createErr := createArchiveFileAvoidingCaseCollision(destination, mode)
			if createErr != nil {
				return nil, createErr
			}
			// Track actual top-level path if top-level file was renamed on a case-insensitive volume.
			topRel, relErr := filepath.Rel(root, finalDest)
			topName := parts[0]
			if relErr == nil {
				topParts := strings.Split(filepath.ToSlash(topRel), "/")
				if len(topParts) > 0 && topParts[0] != "" {
					topName = topParts[0]
				}
			}
			if !names[topName] {
				names[topName] = true
				paths = append(paths, filepath.Join(root, topName))
				if len(paths) > SelectionLimit {
					_ = file.Close()
					return nil, errors.New("剪贴板文件数量超过 100 个")
				}
			}
			_, copyErr := io.CopyN(file, reader, header.Size)
			closeErr := file.Close()
			if copyErr != nil || closeErr != nil {
				return nil, errors.Join(copyErr, closeErr)
			}
			_ = ApplyQuarantine(finalDest)
		default:
			return nil, errors.New("剪贴板不支持链接或特殊文件")
		}
	}
	if len(paths) == 0 {
		return nil, errors.New("剪贴板文件为空")
	}
	return paths, nil
}

func createArchiveFileAvoidingCaseCollision(destination string, mode os.FileMode) (*os.File, string, error) {
	file, err := os.OpenFile(destination, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err == nil {
		return file, destination, nil
	}
	if !errors.Is(err, os.ErrExist) {
		return nil, "", err
	}
	// On case-insensitive volumes (Windows NTFS / macOS APFS), distinct Linux
	// filenames like README and readme collide with O_EXCL. Disambiguate cleanly.
	dir := filepath.Dir(destination)
	base := filepath.Base(destination)
	for i := 2; i <= 1000; i++ {
		alt := filepath.Join(dir, caseCollisionCandidate(base, i))
		f, altErr := os.OpenFile(alt, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
		if altErr == nil {
			return f, alt, nil
		}
		if !errors.Is(altErr, os.ErrExist) {
			return nil, "", altErr
		}
	}
	return nil, "", errors.New("剪贴板存在过多仅大小写不同的同名文件")
}

func Copy(paths []string) ([]string, error) {
	return copyFiles(paths, temporaryDirectory)
}

func copyFiles(paths []string, directory func() (string, error)) ([]string, error) {
	reader, writer := io.Pipe()
	defer reader.Close()
	done := make(chan error, 1)
	go func() { err := Write(writer, paths); writer.CloseWithError(err); done <- err }()
	copied, err := read(reader, directory)
	reader.Close()
	if writeErr := <-done; writeErr != nil {
		if len(copied) > 0 {
			_ = os.RemoveAll(filepath.Dir(copied[0]))
		}
		return nil, writeErr
	}
	return copied, err
}
