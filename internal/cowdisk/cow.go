package cowdisk

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
)

// ErrCoWUnsupported reports that the filesystem/OS cannot perform an instant
// copy-on-write clone between source and destination.
var ErrCoWUnsupported = errors.New("filesystem copy-on-write unsupported")

var qcow2Magic = []byte{'Q', 'F', 'I', 0xfb}

// CloneResult reports how a disk image was cloned onto the target path.
type CloneResult struct {
	Method string
	Bytes  int64
}

func validateClonePaths(src, dst string) (os.FileInfo, error) {
	if src == "" || dst == "" {
		return nil, errors.New("source and destination disk paths are required")
	}
	info, err := os.Lstat(src)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("source disk %q is not a regular file", src)
	}
	if _, err := os.Lstat(dst); err == nil {
		return nil, fmt.Errorf("destination disk %q already exists", dst)
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return nil, err
	}
	return info, nil
}

// IsQCOW2 reports whether path begins with the QEMU QCOW2 magic header ("QFI\xfb").
func IsQCOW2(path string) (bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	var hdr [4]byte
	n, err := io.ReadFull(f, hdr[:])
	if err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return false, nil
		}
		return false, err
	}
	return n == 4 && bytes.Equal(hdr[:], qcow2Magic), nil
}

func cloneDiskCoWOnlyNoSync(src, dst string) (CloneResult, error) {
	info, err := validateClonePaths(src, dst)
	if err != nil {
		return CloneResult{}, err
	}
	method, ok, err := cloneDiskPlatform(src, dst)
	if !ok {
		return CloneResult{}, ErrCoWUnsupported
	}
	if err != nil {
		return CloneResult{}, err
	}
	_ = os.Chmod(dst, 0o600)
	return CloneResult{Method: method, Bytes: info.Size()}, nil
}

// CloneDiskCoWOnly clones a regular disk image using only an instant filesystem
// copy-on-write primitive (APFS clonefile on macOS, FICLONE reflink on Linux).
// When the underlying filesystem or OS does not support instant CoW between src
// and dst, ErrCoWUnsupported is returned without performing a full file copy.
func CloneDiskCoWOnly(src, dst string) (CloneResult, error) {
	res, err := cloneDiskCoWOnlyNoSync(src, dst)
	if err != nil {
		return CloneResult{}, err
	}
	if err := SyncDir(filepath.Dir(dst)); err != nil {
		_ = os.Remove(dst)
		return CloneResult{}, err
	}
	return res, nil
}

func cloneDiskSparseNoDirSync(ctx context.Context, src, dst string) (CloneResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return CloneResult{}, err
	}
	info, err := validateClonePaths(src, dst)
	if err != nil {
		return CloneResult{}, err
	}

	in, err := os.Open(src)
	if err != nil {
		return CloneResult{}, err
	}
	defer in.Close()

	tmp, err := os.CreateTemp(filepath.Dir(dst), ".cow-disk-*")
	if err != nil {
		return CloneResult{}, err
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
		return CloneResult{}, err
	}
	if info.Size() >= 1<<20 {
		_ = setSparseFile(tmp)
	}

	const (
		readSize  = 1 << 20  // 1 MiB read buffer
		blockSize = 64 << 10 // 64 KiB sparse hole granularity
	)
	buf := make([]byte, readSize)
	zero := make([]byte, blockSize)
	var written int64
	for {
		if err := ctx.Err(); err != nil {
			_ = tmp.Close()
			return CloneResult{}, err
		}
		n, readErr := in.Read(buf)
		if n > 0 {
			for off := 0; off < n; off += blockSize {
				end := off + blockSize
				if end > n {
					end = n
				}
				sub := buf[off:end]
				if bytes.Equal(sub, zero[:len(sub)]) {
					if _, err := tmp.Seek(int64(len(sub)), io.SeekCurrent); err != nil {
						_ = tmp.Close()
						return CloneResult{}, err
					}
				} else {
					if _, err := tmp.Write(sub); err != nil {
						_ = tmp.Close()
						return CloneResult{}, err
					}
				}
			}
			written += int64(n)
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			_ = tmp.Close()
			return CloneResult{}, readErr
		}
	}
	// Ensure trailing sparse holes are reflected in logical file size.
	if err := tmp.Truncate(written); err != nil {
		_ = tmp.Close()
		return CloneResult{}, err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return CloneResult{}, err
	}
	if err := tmp.Close(); err != nil {
		return CloneResult{}, err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		return CloneResult{}, err
	}
	cleanup = false
	return CloneResult{Method: "sparse-copy", Bytes: written}, nil
}

// CloneDiskSparseContext performs an atomic, sparse-aware, cancellable copy of
// a regular disk image from src to dst without expanding zero-filled regions.
func CloneDiskSparseContext(ctx context.Context, src, dst string) (CloneResult, error) {
	res, err := cloneDiskSparseNoDirSync(ctx, src, dst)
	if err != nil {
		return CloneResult{}, err
	}
	if err := SyncDir(filepath.Dir(dst)); err != nil {
		return CloneResult{}, err
	}
	return res, nil
}

// CloneDiskCoWContext clones a regular disk image from src to dst using the host
// filesystem's copy-on-write primitive when available (APFS clonefile on macOS,
// FICLONE reflink on Linux Btrfs/XFS), falling back atomically to a sparse-aware
// cancellable copy across filesystems or unsupported OSes.
func CloneDiskCoWContext(ctx context.Context, src, dst string) (CloneResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return CloneResult{}, err
	}
	res, err := CloneDiskCoWOnly(src, dst)
	if err == nil || !errors.Is(err, ErrCoWUnsupported) {
		return res, err
	}
	return CloneDiskSparseContext(ctx, src, dst)
}

// CloneDiskCoW clones a regular disk image from src to dst using the host
// filesystem's copy-on-write primitive when available, falling back atomically
// to a sparse-aware file copy across filesystems or unsupported OSes.
func CloneDiskCoW(src, dst string) (CloneResult, error) {
	return CloneDiskCoWContext(context.Background(), src, dst)
}

// CloneFilesBatchContext clones multiple (src, dst) regular files using CoW
// with sparse-copy fallback and flushes each unique destination parent
// directory once at the end (eliminating redundant serial F_FULLFSYNC barriers
// during multi-file VM cloning).
func CloneFilesBatchContext(ctx context.Context, pairs [][2]string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if len(pairs) == 0 {
		return nil
	}
	dirSet := make(map[string]struct{}, 2)
	for _, p := range pairs {
		if err := ctx.Err(); err != nil {
			return err
		}
		src, dst := p[0], p[1]
		if _, err := cloneDiskCoWOnlyNoSync(src, dst); err != nil {
			if !errors.Is(err, ErrCoWUnsupported) {
				return err
			}
			if _, sparseErr := cloneDiskSparseNoDirSync(ctx, src, dst); sparseErr != nil {
				return sparseErr
			}
		}
		dirSet[filepath.Clean(filepath.Dir(dst))] = struct{}{}
	}
	dirs := make([]string, 0, len(dirSet))
	for d := range dirSet {
		dirs = append(dirs, d)
	}
	sort.Strings(dirs)
	for _, d := range dirs {
		if err := SyncDir(d); err != nil {
			return err
		}
	}
	return nil
}
