package vzengine

import (
	"context"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/lima-vm/go-qcow2reader"
	"github.com/sylvinus/agent-vm/internal/cowdisk"
)

// ImageCandidate describes a SHA-512 verified Debian 13 arm64 disk image candidate.
type ImageCandidate struct {
	Location string   `json:"location"`
	Parts    []string `json:"parts,omitempty"`
	Digest   string   `json:"digest"` // sha512:<hex>
	Variant  string   `json:"variant,omitempty"`
}

// DefaultArm64DebianImages returns the pinned official Debian 13 arm64 genericcloud
// fallback image plus mainland mirrors when no prebaked golden image is configured.
func DefaultArm64DebianImages() []ImageCandidate {
	const (
		suffix = "trixie/20260712-2537/debian-13-genericcloud-arm64-20260712-2537.qcow2"
		digest = "sha512:8543d795f2fde630eb66c492f245a8c1da19dedc636e0a8e7b3d0f95920e1a05aa911ef2d82d177d41cc53ced5fccbd2a3945d07fa5e15018914c4d864bb07ed"
	)
	return []ImageCandidate{
		{Location: "https://cloud.debian.org/images/cloud/" + suffix, Digest: digest, Variant: "genericcloud"},
		{Location: "https://mirrors.nju.edu.cn/debian-cdimage/cloud/" + suffix, Digest: digest, Variant: "genericcloud"},
		{Location: "https://mirrors.ustc.edu.cn/debian-cdimage/cloud/" + suffix, Digest: digest, Variant: "genericcloud"},
	}
}

// EnsureInstanceDisk ensures the instance root raw disk exists and is resized to
// at least diskBytes. If a cached image already exists (including legacy Lima
// cache), it converts qcow2 -> raw sparse once into cache and APFS-clones it in
// milliseconds via cowdisk.CloneFile.
func EnsureInstanceDisk(ctx context.Context, home, instDir string, diskBytes int64, candidates []ImageCandidate, log io.Writer) error {
	diskPath := filepath.Join(instDir, DiskFile)
	if info, err := os.Stat(diskPath); err == nil && info.Size() > 0 {
		if diskBytes > info.Size() {
			return os.Truncate(diskPath, diskBytes)
		}
		return nil
	}
	// Adopt legacy diffdisk name if present.
	legacy := filepath.Join(instDir, LegacyDiffDisk)
	if info, err := os.Stat(legacy); err == nil && info.Size() > 0 {
		if err := os.Rename(legacy, diskPath); err != nil {
			return err
		}
		if diskBytes > info.Size() {
			return os.Truncate(diskPath, diskBytes)
		}
		return nil
	}

	if len(candidates) == 0 {
		candidates = DefaultArm64DebianImages()
	}

	cacheDir := resolveImageCacheDir(home)
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return err
	}

	rawBase, err := fetchAndConvertImage(ctx, cacheDir, candidates, log)
	if err != nil {
		return err
	}
	tmpDisk := diskPath + ".tmp"
	_ = os.Remove(tmpDisk)
	if _, err := cowdisk.CloneDiskCoWContext(ctx, rawBase, tmpDisk); err != nil {
		_ = os.Remove(tmpDisk)
		return fmt.Errorf("instantiate root disk: %w", err)
	}
	if info, err := os.Stat(tmpDisk); err == nil && diskBytes > info.Size() {
		if err := os.Truncate(tmpDisk, diskBytes); err != nil {
			_ = os.Remove(tmpDisk)
			return err
		}
	}
	return os.Rename(tmpDisk, diskPath)
}

func resolveImageCacheDir(home string) string {
	if custom := strings.TrimSpace(os.Getenv("LADYBOX_IMAGE_CACHE_DIR")); custom != "" {
		return custom
	}
	if legacy := strings.TrimSpace(os.Getenv("CAGE_LIMA_CACHE_DIR")); legacy != "" {
		return legacy
	}
	return filepath.Join(home, "_cache")
}

// EnsureUserDataDisk ensures home/_disks/<diskName>/datadisk exists as a sparse
// raw image of sizeGiB GiB (preserving existing Lima _disks layout).
func EnsureUserDataDisk(home, diskName string, sizeGiB int) (string, error) {
	if sizeGiB <= 0 {
		sizeGiB = 32
	}
	dir := UserDataDiskDir(home, diskName)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	dataPath := filepath.Join(dir, DataDiskFile)
	targetSize := int64(sizeGiB) << 30
	if info, err := os.Stat(dataPath); err == nil {
		if info.Size() < targetSize {
			if err := os.Truncate(dataPath, targetSize); err != nil {
				return "", err
			}
		}
		return dataPath, nil
	}
	f, err := os.OpenFile(dataPath, os.O_CREATE|os.O_RDWR|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return dataPath, nil
		}
		return "", err
	}
	if err := f.Truncate(targetSize); err != nil {
		_ = f.Close()
		_ = os.Remove(dataPath)
		return "", err
	}
	return dataPath, f.Close()
}

func fetchAndConvertImage(ctx context.Context, cacheDir string, candidates []ImageCandidate, log io.Writer) (string, error) {
	var lastErr error
	for _, cand := range candidates {
		wantHex, err := parseSHA512Digest(cand.Digest)
		if err != nil {
			lastErr = err
			continue
		}
		rawCached := filepath.Join(cacheDir, wantHex[:24]+".raw")
		if info, err := os.Stat(rawCached); err == nil && info.Size() > 0 {
			return rawCached, nil
		}

		srcFile, cleanupSrc, err := downloadVerifiedCandidateWithIdle(ctx, cacheDir, cand, defaultImageDownloadIdleTimeout, log)
		if err != nil {
			lastErr = err
			continue
		}

		tmpRaw := rawCached + ".tmp"
		_ = os.Remove(tmpRaw)
		convErr := convertToSparseRaw(srcFile, tmpRaw)
		if cleanupSrc != nil {
			cleanupSrc()
		}
		if convErr != nil {
			_ = os.Remove(tmpRaw)
			lastErr = convErr
			continue
		}
		if err := os.Rename(tmpRaw, rawCached); err != nil {
			_ = os.Remove(tmpRaw)
			return "", err
		}
		return rawCached, nil
	}
	if lastErr == nil {
		lastErr = errors.New("no valid Debian 13 arm64 image candidate available")
	}
	return "", lastErr
}

func parseSHA512Digest(digest string) (string, error) {
	d := strings.TrimSpace(digest)
	hexPart, ok := strings.CutPrefix(d, "sha512:")
	if !ok || len(hexPart) != 128 {
		return "", fmt.Errorf("invalid sha512 digest %q", digest)
	}
	if _, err := hex.DecodeString(hexPart); err != nil {
		return "", fmt.Errorf("invalid sha512 hex %q: %w", digest, err)
	}
	return strings.ToLower(hexPart), nil
}

const defaultImageDownloadIdleTimeout = 45 * time.Second

var errDownloadInactivityTimeout = errors.New("download inactivity timeout")

func downloadVerifiedCandidateWithIdle(ctx context.Context, cacheDir string, cand ImageCandidate, idleTimeout time.Duration, log io.Writer) (string, func(), error) {
	wantHex, err := parseSHA512Digest(cand.Digest)
	if err != nil {
		return "", nil, err
	}
	if len(cand.Parts) == 0 {
		return downloadVerifiedImageWithIdle(ctx, cacheDir, cand.Location, wantHex, idleTimeout, log)
	}
	return downloadVerifiedMultipartWithIdle(ctx, cacheDir, cand.Parts, wantHex, idleTimeout, log)
}

func downloadVerifiedImage(ctx context.Context, cacheDir, loc, wantSHA512 string, log io.Writer) (string, func(), error) {
	return downloadVerifiedImageWithIdle(ctx, cacheDir, loc, wantSHA512, defaultImageDownloadIdleTimeout, log)
}

func downloadVerifiedImageWithIdle(ctx context.Context, cacheDir, loc, wantSHA512 string, idleTimeout time.Duration, log io.Writer) (string, func(), error) {
	if p, ok, err := resolveLocalVerifiedFile(loc, wantSHA512); ok || err != nil {
		return p, nil, err
	}

	dlPath := filepath.Join(cacheDir, wantSHA512[:24]+".download")
	if err := verifyFileSHA512(dlPath, wantSHA512); err == nil {
		return dlPath, nil, nil
	}

	if err := downloadURLToFileWithIdle(ctx, loc, dlPath, wantSHA512, idleTimeout, log); err != nil {
		return "", nil, err
	}
	return dlPath, func() { _ = os.Remove(dlPath) }, nil
}

func downloadVerifiedMultipartWithIdle(ctx context.Context, cacheDir string, parts []string, wantSHA512 string, idleTimeout time.Duration, log io.Writer) (string, func(), error) {
	dlPath := filepath.Join(cacheDir, wantSHA512[:24]+".download")
	if err := verifyFileSHA512(dlPath, wantSHA512); err == nil {
		return dlPath, nil, nil
	}

	chunkPaths := make([]string, len(parts))
	for i, partURL := range parts {
		chunkPath := fmt.Sprintf("%s.chunk.%03d", dlPath, i)
		chunkPaths[i] = chunkPath
		if strings.HasPrefix(partURL, "/") || strings.HasPrefix(partURL, "file://") {
			p, err := localPathFromLocation(partURL)
			if err != nil {
				return "", nil, err
			}
			chunkPaths[i] = p
			continue
		}
		if info, err := os.Stat(chunkPath); err == nil && info.Size() > 0 {
			continue
		}
		if err := downloadURLToFileWithIdle(ctx, partURL, chunkPath, "", idleTimeout, log); err != nil {
			return "", nil, err
		}
	}

	assemblePath := dlPath + ".assemble"
	_ = os.Remove(assemblePath)
	out, err := os.OpenFile(assemblePath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return "", nil, err
	}
	h := sha512.New()
	mw := io.MultiWriter(out, h)
	var copyErr error
	for _, chunkPath := range chunkPaths {
		f, openErr := os.Open(chunkPath)
		if openErr != nil {
			copyErr = openErr
			break
		}
		_, err = io.Copy(mw, f)
		closeChunkErr := f.Close()
		if err != nil {
			copyErr = err
			break
		}
		if closeChunkErr != nil {
			copyErr = closeChunkErr
			break
		}
	}
	closeErr := out.Close()

	// Remove downloaded chunks once assembled (or on failure so corrupted chunks don't poison retries).
	for i, partURL := range parts {
		if !strings.HasPrefix(partURL, "/") && !strings.HasPrefix(partURL, "file://") {
			_ = os.Remove(chunkPaths[i])
		}
	}

	if copyErr != nil {
		_ = os.Remove(assemblePath)
		return "", nil, copyErr
	}
	if closeErr != nil {
		_ = os.Remove(assemblePath)
		return "", nil, closeErr
	}
	got := hex.EncodeToString(h.Sum(nil))
	if got != wantSHA512 {
		_ = os.Remove(assemblePath)
		return "", nil, fmt.Errorf("sha512 mismatch for %s: got %s want %s", filepath.Base(dlPath), got[:16], wantSHA512[:16])
	}
	if err := os.Rename(assemblePath, dlPath); err != nil {
		_ = os.Remove(assemblePath)
		return "", nil, err
	}
	return dlPath, func() { _ = os.Remove(dlPath) }, nil
}

func localPathFromLocation(loc string) (string, error) {
	if strings.HasPrefix(loc, "file://") {
		u, err := url.Parse(loc)
		if err != nil {
			return "", err
		}
		return u.Path, nil
	}
	return loc, nil
}

func resolveLocalVerifiedFile(loc, wantSHA512 string) (string, bool, error) {
	if !strings.HasPrefix(loc, "/") && !strings.HasPrefix(loc, "file://") {
		return "", false, nil
	}
	p, err := localPathFromLocation(loc)
	if err != nil {
		return "", true, err
	}
	if err := verifyFileSHA512(p, wantSHA512); err != nil {
		return "", true, err
	}
	return p, true, nil
}

func downloadURLToFileWithIdle(ctx context.Context, loc, destPath, wantSHA512 string, idleTimeout time.Duration, log io.Writer) error {
	partPath := destPath + ".part"
	var offset int64
	if st, err := os.Stat(partPath); err == nil && st.Size() > 0 {
		offset = st.Size()
	}

	if log != nil {
		_, _ = fmt.Fprintf(log, "正在下载 Debian 13 (arm64) 镜像: %s\n", loc)
	}

	reqCtx, cancelReq := context.WithCancelCause(ctx)
	defer cancelReq(nil)

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, loc, nil)
	if err != nil {
		return err
	}
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}
	client := &http.Client{Timeout: 0}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	flags := os.O_CREATE | os.O_WRONLY
	if resp.StatusCode == http.StatusPartialContent && offset > 0 {
		flags |= os.O_APPEND
	} else if resp.StatusCode == http.StatusOK {
		flags |= os.O_TRUNC
		offset = 0
	} else {
		return fmt.Errorf("image download HTTP %d from %s", resp.StatusCode, loc)
	}

	out, err := os.OpenFile(partPath, flags, 0o600)
	if err != nil {
		return err
	}
	written, copyErr := copyStreamWithInactivityTimeout(ctx, out, resp.Body, idleTimeout, cancelReq)
	closeErr := out.Close()
	if copyErr != nil {
		return fmt.Errorf("download interrupted after %d bytes: %w", offset+written, copyErr)
	}
	if closeErr != nil {
		return closeErr
	}
	if wantSHA512 != "" {
		if err := verifyFileSHA512(partPath, wantSHA512); err != nil {
			_ = os.Remove(partPath)
			return err
		}
	}
	return os.Rename(partPath, destPath)
}

func verifyFileSHA512(path, wantHex string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha512.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	got := hex.EncodeToString(h.Sum(nil))
	if got != wantHex {
		return fmt.Errorf("sha512 mismatch for %s: got %s want %s", filepath.Base(path), got[:16], wantHex[:16])
	}
	return nil
}

// copyWithInactivityTimeout streams src into dst using a single reusable idle
// timer and child CancelCause context (zero per-chunk goroutine or channel allocations).
func copyWithInactivityTimeout(ctx context.Context, dst io.Writer, src io.Reader, idle time.Duration) (int64, error) {
	return copyStreamWithInactivityTimeout(ctx, dst, src, idle, nil)
}

func copyStreamWithInactivityTimeout(
	ctx context.Context,
	dst io.Writer,
	src io.Reader,
	idle time.Duration,
	onAbort func(cause error),
) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}

	readCtx, cancelRead := context.WithCancelCause(ctx)
	defer cancelRead(nil)

	stopAbort := context.AfterFunc(readCtx, func() {
		cause := context.Cause(readCtx)
		if onAbort != nil {
			onAbort(cause)
			return
		}
		if dl, ok := src.(interface{ SetReadDeadline(time.Time) error }); ok {
			_ = dl.SetReadDeadline(time.Now())
			return
		}
		if c, ok := src.(io.Closer); ok {
			_ = c.Close()
		}
	})
	defer stopAbort()

	var timer *time.Timer
	if idle > 0 {
		timer = time.AfterFunc(idle, func() {
			cancelRead(errDownloadInactivityTimeout)
		})
		defer timer.Stop()
	}

	buf := make([]byte, 128<<10)
	var total int64
	for {
		if err := readCtx.Err(); err != nil {
			return total, resolveDownloadAbortErr(ctx, readCtx, err)
		}
		n, rerr := src.Read(buf)
		if n > 0 {
			if timer != nil {
				timer.Reset(idle)
			}
			nw, werr := dst.Write(buf[:n])
			total += int64(nw)
			if werr != nil {
				return total, werr
			}
			if nw != n {
				return total, io.ErrShortWrite
			}
		}
		if rerr != nil {
			if readCtx.Err() != nil {
				return total, resolveDownloadAbortErr(ctx, readCtx, rerr)
			}
			if errors.Is(rerr, io.EOF) {
				return total, nil
			}
			return total, rerr
		}
	}
}

func resolveDownloadAbortErr(parentCtx, readCtx context.Context, fallback error) error {
	if err := parentCtx.Err(); err != nil {
		return err
	}
	if cause := context.Cause(readCtx); cause != nil {
		return cause
	}
	return fallback
}

// convertToSparseRaw converts a qcow2 or raw disk image into a sparse raw file
// (skipping all-zero blocks to preserve APFS sparse storage efficiency).
func convertToSparseRaw(srcPath, dstPath string) error {
	sf, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer sf.Close()

	img, err := qcow2reader.Open(sf)
	if err != nil {
		return fmt.Errorf("open image %s: %w", srcPath, err)
	}
	defer img.Close()

	totalSize := img.Size()
	if totalSize <= 0 {
		return fmt.Errorf("invalid image virtual size %d", totalSize)
	}

	df, err := os.OpenFile(dstPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer df.Close()

	if err := df.Truncate(totalSize); err != nil {
		return err
	}

	const chunkSize = 1 << 20 // 1 MiB
	buf := make([]byte, chunkSize)
	for offset := int64(0); offset < totalSize; offset += chunkSize {
		n := int64(chunkSize)
		if offset+n > totalSize {
			n = totalSize - offset
		}
		rn, rerr := img.ReadAt(buf[:n], offset)
		if rerr != nil && !errors.Is(rerr, io.EOF) {
			return fmt.Errorf("read image at %d: %w", offset, rerr)
		}
		if rn == 0 {
			continue
		}
		if isAllZero(buf[:rn]) {
			continue
		}
		if _, werr := df.WriteAt(buf[:rn], offset); werr != nil {
			return fmt.Errorf("write raw at %d: %w", offset, werr)
		}
	}
	return df.Sync()
}

func isAllZero(b []byte) bool {
	for _, v := range b {
		if v != 0 {
			return false
		}
	}
	return true
}
