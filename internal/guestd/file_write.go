package guestd

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func handleFileWriteAtomic(req FileWriteAtomicRequest) (FileWriteAtomicResult, error) {
	return handleFileWriteAtomicWithRoot("/", req)
}

func isAllowedAtomicWritePath(cleanPath string) bool {
	if cleanPath == "/usr/local/libexec/ws-sessiond" {
		return true
	}
	dir := filepath.Dir(cleanPath)
	base := filepath.Base(cleanPath)
	if base == "" || base == "." || base == ".." || strings.HasPrefix(base, ".") {
		return false
	}
	for i := 0; i < len(base); i++ {
		c := base[i]
		if c < 0x20 || c == 0x7f || c == '\\' {
			return false
		}
	}
	switch dir {
	case "/etc/workbench":
		return true
	case "/etc/systemd/system":
		return strings.HasPrefix(base, "ws-") &&
			strings.HasSuffix(base, ".service") &&
			len(base) > len("ws-.service")
	default:
		return false
	}
}

func handleFileWriteAtomicWithRoot(rootDir string, req FileWriteAtomicRequest) (FileWriteAtomicResult, error) {
	rawPath := req.Path
	if rawPath == "" || strings.ContainsRune(rawPath, 0) || strings.ContainsRune(rawPath, '\\') || !strings.HasPrefix(rawPath, "/") || strings.HasSuffix(rawPath, "/") {
		return FileWriteAtomicResult{}, errors.New("path not allowed")
	}
	for _, seg := range strings.Split(rawPath, "/") {
		if seg == ".." || seg == "." {
			return FileWriteAtomicResult{}, errors.New("path traversal forbidden")
		}
	}
	cleanReq := filepath.Clean(rawPath)
	if cleanReq != rawPath {
		return FileWriteAtomicResult{}, errors.New("path not allowed")
	}
	if !isAllowedAtomicWritePath(cleanReq) {
		return FileWriteAtomicResult{}, errors.New("path not allowed")
	}
	if len(req.Data) > FileWriteAtomicMaxBytes {
		return FileWriteAtomicResult{}, errors.New("payload exceeds maximum atomic write size")
	}
	if req.Mode&^0o777 != 0 || req.Mode&0o022 != 0 {
		return FileWriteAtomicResult{}, errors.New("invalid file mode")
	}
	if cleanReq != "/usr/local/libexec/ws-sessiond" && req.Mode&0o111 != 0 {
		return FileWriteAtomicResult{}, errors.New("invalid file mode")
	}
	perm := os.FileMode(req.Mode) & 0o777
	if req.Mode == 0 {
		perm = 0o644
	}

	canonRoot, err := filepath.EvalSymlinks(rootDir)
	if err != nil {
		return FileWriteAtomicResult{}, fmt.Errorf("resolve root: %w", err)
	}
	canonRoot = filepath.Clean(canonRoot)

	segs := strings.Split(strings.TrimPrefix(cleanReq, "/"), "/")
	if len(segs) < 2 {
		return FileWriteAtomicResult{}, errors.New("path not allowed")
	}

	cur := canonRoot
	for _, dirSeg := range segs[:len(segs)-1] {
		if dirSeg == "" {
			return FileWriteAtomicResult{}, errors.New("path not allowed")
		}
		next := filepath.Join(cur, dirSeg)
		st, statErr := os.Lstat(next)
		if errors.Is(statErr, os.ErrNotExist) {
			if mkErr := os.Mkdir(next, 0o755); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				return FileWriteAtomicResult{}, mkErr
			}
			st, statErr = os.Lstat(next)
		}
		if statErr != nil {
			return FileWriteAtomicResult{}, statErr
		}
		if st.Mode()&os.ModeSymlink != 0 {
			return FileWriteAtomicResult{}, errors.New("symlink traversal forbidden")
		}
		if !st.IsDir() {
			return FileWriteAtomicResult{}, errors.New("parent path is not a directory")
		}
		cur = next
	}

	resolvedParent, err := filepath.EvalSymlinks(cur)
	if err != nil {
		return FileWriteAtomicResult{}, err
	}
	if filepath.Clean(resolvedParent) != filepath.Clean(cur) {
		return FileWriteAtomicResult{}, errors.New("symlink traversal forbidden")
	}

	baseName := segs[len(segs)-1]
	targetFull := filepath.Join(cur, baseName)
	if st, err := os.Lstat(targetFull); err == nil {
		if st.Mode()&os.ModeSymlink != 0 {
			return FileWriteAtomicResult{}, errors.New("symlink target forbidden")
		}
		if !st.Mode().IsRegular() {
			return FileWriteAtomicResult{}, errors.New("target is not a regular file")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return FileWriteAtomicResult{}, err
	}

	tmp, err := os.CreateTemp(cur, "."+baseName+".tmp-*")
	if err != nil {
		return FileWriteAtomicResult{}, err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if len(req.Data) > 0 {
		if err := writeFull(tmp, req.Data); err != nil {
			_ = tmp.Close()
			return FileWriteAtomicResult{}, err
		}
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return FileWriteAtomicResult{}, err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return FileWriteAtomicResult{}, err
	}
	if err := tmp.Close(); err != nil {
		return FileWriteAtomicResult{}, err
	}

	// Re-check target immediately prior to atomic rename to guard against symlink/dir races.
	if st, err := os.Lstat(targetFull); err == nil {
		if st.Mode()&os.ModeSymlink != 0 || !st.Mode().IsRegular() {
			return FileWriteAtomicResult{}, errors.New("symlink or non-regular target forbidden")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return FileWriteAtomicResult{}, err
	}

	if err := os.Rename(tmpPath, targetFull); err != nil {
		return FileWriteAtomicResult{}, err
	}
	cleanup = false

	sum := sha256.Sum256(req.Data)
	return FileWriteAtomicResult{
		Bytes:  len(req.Data),
		SHA256: hex.EncodeToString(sum[:]),
	}, nil
}
