package guestd

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

func handleFileReadRaw(req FileReadRawRequest) (FileReadRawResult, error) {
	return handleFileReadRawWithRoot("/", req)
}

func isAllowedBootEntry(cleanPath, prefix string) bool {
	if filepath.Dir(cleanPath) != "/boot" {
		return false
	}
	base := filepath.Base(cleanPath)
	return strings.HasPrefix(base, prefix) && len(base) > len(prefix)
}

func isAllowedRawReadRequest(cleanPath string) bool {
	switch cleanPath {
	case "/etc/os-release", "/proc/cmdline":
		return true
	}
	return isAllowedBootEntry(cleanPath, "vmlinuz-") || isAllowedBootEntry(cleanPath, "initrd.img-")
}

func isAllowedRawReadTarget(cleanReq, resolvedVirt string) bool {
	switch {
	case cleanReq == "/etc/os-release":
		// On Debian 13, /etc/os-release is a symlink to ../usr/lib/os-release.
		return resolvedVirt == "/etc/os-release" || resolvedVirt == "/usr/lib/os-release"
	case cleanReq == "/proc/cmdline":
		return resolvedVirt == "/proc/cmdline"
	case isAllowedBootEntry(cleanReq, "vmlinuz-"):
		return isAllowedBootEntry(resolvedVirt, "vmlinuz-")
	case isAllowedBootEntry(cleanReq, "initrd.img-"):
		return isAllowedBootEntry(resolvedVirt, "initrd.img-")
	default:
		return false
	}
}

func handleFileReadRawWithRoot(rootDir string, req FileReadRawRequest) (FileReadRawResult, error) {
	rawPath := req.Path
	if rawPath == "" || strings.ContainsRune(rawPath, 0) || !strings.HasPrefix(rawPath, "/") || strings.HasSuffix(rawPath, "/") {
		return FileReadRawResult{}, errors.New("path not allowed")
	}
	for _, seg := range strings.Split(rawPath, "/") {
		if seg == ".." {
			return FileReadRawResult{}, errors.New("path traversal forbidden")
		}
	}
	cleanReq := filepath.Clean(rawPath)
	if !isAllowedRawReadRequest(cleanReq) {
		return FileReadRawResult{}, errors.New("path not allowed")
	}
	if req.Offset < 0 {
		return FileReadRawResult{}, errors.New("invalid offset")
	}
	if req.Limit < 0 {
		return FileReadRawResult{}, errors.New("invalid limit")
	}
	limit := req.Limit
	if limit == 0 || limit > FileReadRawMaxLimit {
		limit = FileReadRawMaxLimit
	}

	canonRoot, err := filepath.EvalSymlinks(rootDir)
	if err != nil {
		return FileReadRawResult{}, fmt.Errorf("resolve root: %w", err)
	}
	canonRoot = filepath.Clean(canonRoot)

	fullPath := filepath.Join(canonRoot, strings.TrimPrefix(cleanReq, "/"))
	resolvedFull, err := filepath.EvalSymlinks(fullPath)
	if err != nil {
		return FileReadRawResult{}, err
	}
	resolvedFull = filepath.Clean(resolvedFull)

	rel, err := filepath.Rel(canonRoot, resolvedFull)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return FileReadRawResult{}, errors.New("symlink target escapes root")
	}
	resolvedVirt := "/" + filepath.ToSlash(rel)
	if rel == "." {
		resolvedVirt = "/"
	}
	if !isAllowedRawReadTarget(cleanReq, resolvedVirt) {
		return FileReadRawResult{}, errors.New("symlink target not allowed")
	}

	f, err := os.OpenFile(resolvedFull, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return FileReadRawResult{}, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return FileReadRawResult{}, err
	}
	if !info.Mode().IsRegular() {
		return FileReadRawResult{}, errors.New("target is not a regular file")
	}

	var chunk []byte
	var totalSize int64
	var eof bool

	if info.Size() == 0 {
		// Virtual procfs files (e.g. /proc/cmdline) report st_size == 0 while still readable.
		all, err := io.ReadAll(io.LimitReader(f, FileReadRawMaxLimit+1))
		if err != nil {
			return FileReadRawResult{}, err
		}
		if int64(len(all)) > FileReadRawMaxLimit {
			return FileReadRawResult{}, errors.New("virtual file exceeds maximum raw read size")
		}
		totalSize = int64(len(all))
		if req.Offset >= totalSize {
			chunk = nil
			eof = true
		} else {
			end := req.Offset + limit
			if end >= totalSize {
				end = totalSize
				eof = true
			}
			chunk = all[req.Offset:end]
		}
	} else {
		totalSize = info.Size()
		if req.Offset >= totalSize {
			chunk = nil
			eof = true
		} else {
			if req.Offset > 0 {
				if _, err := f.Seek(req.Offset, io.SeekStart); err != nil {
					return FileReadRawResult{}, err
				}
			}
			buf, err := io.ReadAll(io.LimitReader(f, limit+1))
			if err != nil {
				return FileReadRawResult{}, err
			}
			if int64(len(buf)) > limit {
				chunk = buf[:limit]
				eof = false
			} else {
				chunk = buf
				eof = true
			}
		}
	}

	sum := sha256.Sum256(chunk)
	return FileReadRawResult{
		DataBase64: base64.StdEncoding.EncodeToString(chunk),
		SHA256:     hex.EncodeToString(sum[:]),
		Size:       totalSize,
		EOF:        eof,
	}, nil
}
