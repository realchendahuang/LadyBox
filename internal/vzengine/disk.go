package vzengine

import (
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/lima-vm/go-qcow2reader"
	"github.com/sylvinus/agent-vm/internal/cowdisk"
	"golang.org/x/sys/unix"
)

// ImageCandidate describes a SHA-512 verified Debian 13 arm64 disk image candidate.
type ImageCandidate struct {
	Location    string   `json:"location"`
	Parts       []string `json:"parts,omitempty"`
	PartDigests []string `json:"part_digests,omitempty"` // optional sha256:<hex> or sha512:<hex> per part
	PartSizes   []int64  `json:"part_sizes,omitempty"`   // optional exact byte size per part
	Digest      string   `json:"digest"`                 // sha512:<hex>
	Variant     string   `json:"variant,omitempty"`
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

const (
	defaultImageDownloadIdleTimeout = 45 * time.Second
	maxImageDownloadHeaderTimeout   = 30 * time.Second
	imageProgressEmitInterval       = 250 * time.Millisecond
	minSingleImageCacheFreeBytes    = int64(3 << 30)   // 3 GiB floor for single-file download + convert
	minMultipartImageCacheFreeBytes = int64(6 << 30)   // 6 GiB floor for multipart chunks + assemble + convert
	imageCacheHeadroomBytes         = int64(512 << 20) // 512 MiB safety headroom
)

var (
	errDownloadInactivityTimeout = errors.New("download inactivity timeout")
	errInsufficientDiskSpace     = errors.New("insufficient disk space for image cache")
	imageCacheAvailBytes         = defaultImageCacheAvailBytes
	imageDownloadBaseTransport   = func() *http.Transport {
		if base, ok := http.DefaultTransport.(*http.Transport); ok {
			return base.Clone()
		}
		return &http.Transport{Proxy: http.ProxyFromEnvironment}
	}
)

func defaultImageCacheAvailBytes(dir string) (uint64, error) {
	var st unix.Statfs_t
	if err := unix.Statfs(dir, &st); err != nil {
		return 0, err
	}
	if st.Bsize <= 0 {
		return 0, nil
	}
	return st.Bavail * uint64(st.Bsize), nil
}

func requiredImageCacheBytes(cand ImageCandidate) int64 {
	if len(cand.PartSizes) > 0 && len(cand.PartSizes) == len(cand.Parts) {
		var sum int64
		valid := true
		for _, sz := range cand.PartSizes {
			if sz <= 0 {
				valid = false
				break
			}
			sum += sz
		}
		if valid && sum > 0 {
			headroom := min(sum, imageCacheHeadroomBytes)
			return sum*2 + headroom
		}
	}
	if len(cand.Parts) > 0 {
		return minMultipartImageCacheFreeBytes
	}
	// If single-file local path exists, estimate based on actual file size.
	if strings.HasPrefix(cand.Location, "/") || strings.HasPrefix(cand.Location, "file://") {
		if p, err := localPathFromLocation(cand.Location); err == nil {
			if st, statErr := os.Stat(p); statErr == nil && st.Size() > 0 {
				headroom := min(st.Size(), imageCacheHeadroomBytes)
				return st.Size() + headroom
			}
		}
	}
	return minSingleImageCacheFreeBytes
}

func checkImageCacheDiskSpace(cacheDir string, cand ImageCandidate) error {
	avail, err := imageCacheAvailBytes(cacheDir)
	if err == nil {
		req := requiredImageCacheBytes(cand)
		if req > 0 && avail < uint64(req) {
			return fmt.Errorf("%w: 镜像缓存目录 %s 可用空间不足（当前可用 %s，下载并转换镜像至少需要 %s），请清理磁盘空间后重试",
				errInsufficientDiskSpace, cacheDir, formatByteSize(avail), formatByteSize(uint64(req)))
		}
	}
	return nil
}

func formatByteSize(b uint64) string {
	const (
		kib = 1024
		mib = 1024 * kib
		gib = 1024 * mib
	)
	switch {
	case b >= gib:
		return fmt.Sprintf("%.1f GiB", float64(b)/float64(gib))
	case b >= mib:
		return fmt.Sprintf("%.1f MiB", float64(b)/float64(mib))
	case b >= kib:
		return fmt.Sprintf("%.1f KiB", float64(b)/float64(kib))
	default:
		return fmt.Sprintf("%d B", b)
	}
}

func lockImageCacheDir(ctx context.Context, cacheDir string) (func(), error) {
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return nil, err
	}
	lockPath := filepath.Join(cacheDir, ".image-cache.lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open image cache lock: %w", err)
	}
	for {
		err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB)
		if err == nil {
			return func() {
				_ = unix.Flock(int(f.Fd()), unix.LOCK_UN)
				_ = f.Close()
			}, nil
		}
		if !errors.Is(err, unix.EWOULDBLOCK) && !errors.Is(err, unix.EAGAIN) && !errors.Is(err, unix.EINTR) {
			_ = f.Close()
			return nil, fmt.Errorf("lock image cache dir: %w", err)
		}
		select {
		case <-ctx.Done():
			_ = f.Close()
			return nil, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func cleanupCandidateTempFiles(cacheDir, wantHex string) {
	if len(wantHex) < 24 {
		return
	}
	dlPath := filepath.Join(cacheDir, wantHex[:24]+".download")
	_ = os.Remove(dlPath + ".part")
	_ = os.Remove(dlPath + ".assemble")
	matches, _ := filepath.Glob(dlPath + ".chunk.*")
	for _, m := range matches {
		_ = os.Remove(m)
	}
}

func newImageDownloadHTTPClient(idleTimeout time.Duration) *http.Client {
	tr := imageDownloadBaseTransport()
	headerTimeout := idleTimeout
	if headerTimeout <= 0 || headerTimeout > maxImageDownloadHeaderTimeout {
		headerTimeout = maxImageDownloadHeaderTimeout
	}
	tr.ResponseHeaderTimeout = headerTimeout
	return &http.Client{
		Timeout:   0,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("stopped after 10 redirects")
			}
			if !strings.EqualFold(req.URL.Scheme, "https") {
				return fmt.Errorf("refusing non-https redirect to scheme %q", req.URL.Scheme)
			}
			if req.URL.User != nil {
				return errors.New("refusing redirect with embedded credentials")
			}
			return nil
		},
	}
}

type imageProgressReporter struct {
	log        io.Writer
	total      int64
	lastEmit   time.Time
	lastSent   int64
	lastTotal  int64
	emittedAny bool
	interval   time.Duration
}

func newImageProgressReporter(log io.Writer, total int64) *imageProgressReporter {
	if total <= 0 {
		total = -1
	}
	return &imageProgressReporter{
		log:      log,
		total:    total,
		interval: imageProgressEmitInterval,
	}
}

func (r *imageProgressReporter) SetTotal(total int64) {
	if total <= 0 {
		r.total = -1
		return
	}
	r.total = total
}

func (r *imageProgressReporter) Report(cumReceived int64, force bool) {
	if r == nil || r.log == nil {
		return
	}
	if cumReceived < 0 {
		cumReceived = 0
	}
	total := r.total
	if total <= 0 || cumReceived > total {
		total = -1
	}
	now := time.Now()
	if r.emittedAny {
		if cumReceived == r.lastSent && total == r.lastTotal {
			return
		}
		if !force && now.Sub(r.lastEmit) < r.interval {
			return
		}
	}
	_, _ = fmt.Fprintf(r.log, "CAGE_IMAGE_BYTES %d %d\n", cumReceived, total)
	r.lastEmit = now
	r.lastSent = cumReceived
	r.lastTotal = total
	r.emittedAny = true
}

func emitImageVerify(log io.Writer) {
	if log != nil {
		_, _ = io.WriteString(log, "CAGE_IMAGE_VERIFY\n")
	}
}

func emitImageReady(log io.Writer) {
	if log != nil {
		_, _ = io.WriteString(log, "CAGE_IMAGE_READY\n")
	}
}

func fetchAndConvertImage(ctx context.Context, cacheDir string, candidates []ImageCandidate, log io.Writer) (string, error) {
	unlock, err := lockImageCacheDir(ctx, cacheDir)
	if err != nil {
		return "", err
	}
	defer unlock()

	var lastErr error
	for idx, cand := range candidates {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		wantHex, err := parseSHA512Digest(cand.Digest)
		if err != nil {
			lastErr = err
			continue
		}
		rawCached := filepath.Join(cacheDir, wantHex[:24]+".raw")
		if info, err := os.Stat(rawCached); err == nil && info.Size() > 0 {
			emitImageReady(log)
			return rawCached, nil
		}
		if err := checkImageCacheDiskSpace(cacheDir, cand); err != nil {
			return "", err
		}

		srcFile, cleanupSrc, err := downloadVerifiedCandidateWithIdle(ctx, cacheDir, cand, defaultImageDownloadIdleTimeout, log)
		if err != nil {
			if ctx.Err() != nil {
				return "", ctx.Err()
			}
			// Clean up orphaned chunks/parts when abandoning this candidate to try a fallback,
			// or when failing on a non-resumable error.
			if idx+1 < len(candidates) || !errors.Is(err, errDownloadInactivityTimeout) {
				cleanupCandidateTempFiles(cacheDir, wantHex)
			}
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
		emitImageReady(log)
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

func downloadVerifiedCandidateWithIdle(ctx context.Context, cacheDir string, cand ImageCandidate, idleTimeout time.Duration, log io.Writer) (string, func(), error) {
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	wantHex, err := parseSHA512Digest(cand.Digest)
	if err != nil {
		return "", nil, err
	}
	if len(cand.Parts) == 0 {
		return downloadVerifiedImageWithIdle(ctx, cacheDir, cand.Location, wantHex, idleTimeout, log)
	}
	return downloadVerifiedMultipartWithIdle(ctx, cacheDir, cand, wantHex, idleTimeout, log)
}

func downloadVerifiedImageWithIdle(ctx context.Context, cacheDir, loc, wantSHA512 string, idleTimeout time.Duration, log io.Writer) (string, func(), error) {
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	if p, ok, err := resolveLocalVerifiedFile(loc, wantSHA512); ok || err != nil {
		if err == nil {
			emitImageVerify(log)
		}
		return p, nil, err
	}

	dlPath := filepath.Join(cacheDir, wantSHA512[:24]+".download")
	if err := verifyFileSHA512(dlPath, wantSHA512); err == nil {
		emitImageVerify(log)
		return dlPath, func() { _ = os.Remove(dlPath) }, nil
	}

	reporter := newImageProgressReporter(log, -1)
	if err := downloadURLToFileWithIdle(ctx, loc, dlPath, "sha512:"+wantSHA512, 0, 0, true, reporter, idleTimeout, log); err != nil {
		return "", nil, err
	}
	return dlPath, func() { _ = os.Remove(dlPath) }, nil
}

func probeMultipartTotalBytes(ctx context.Context, cand ImageCandidate, idleTimeout time.Duration) int64 {
	if len(cand.PartSizes) == len(cand.Parts) && len(cand.PartSizes) > 0 {
		var sum int64
		for _, sz := range cand.PartSizes {
			if sz <= 0 {
				return -1
			}
			sum += sz
		}
		return sum
	}
	probeTimeout := min(idleTimeout, 5*time.Second)
	if probeTimeout <= 0 {
		probeTimeout = 5 * time.Second
	}
	client := newImageDownloadHTTPClient(probeTimeout)
	defer client.CloseIdleConnections()
	var total int64
	for _, partURL := range cand.Parts {
		if strings.HasPrefix(partURL, "/") || strings.HasPrefix(partURL, "file://") {
			p, err := localPathFromLocation(partURL)
			if err != nil {
				return -1
			}
			st, err := os.Stat(p)
			if err != nil || st.Size() <= 0 {
				return -1
			}
			total += st.Size()
			continue
		}
		probeCtx, cancel := context.WithTimeout(ctx, probeTimeout)
		req, err := http.NewRequestWithContext(probeCtx, http.MethodHead, partURL, nil)
		if err != nil {
			cancel()
			return -1
		}
		resp, err := client.Do(req)
		cancel()
		if err != nil {
			return -1
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || resp.ContentLength <= 0 {
			return -1
		}
		total += resp.ContentLength
	}
	return total
}

func downloadVerifiedMultipartWithIdle(ctx context.Context, cacheDir string, cand ImageCandidate, wantSHA512 string, idleTimeout time.Duration, log io.Writer) (string, func(), error) {
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	parts := cand.Parts
	if len(cand.PartDigests) > 0 && len(cand.PartDigests) != len(parts) {
		return "", nil, fmt.Errorf("part_digests count %d does not match parts count %d", len(cand.PartDigests), len(parts))
	}
	if len(cand.PartSizes) > 0 && len(cand.PartSizes) != len(parts) {
		return "", nil, fmt.Errorf("part_sizes count %d does not match parts count %d", len(cand.PartSizes), len(parts))
	}

	dlPath := filepath.Join(cacheDir, wantSHA512[:24]+".download")
	if err := verifyFileSHA512(dlPath, wantSHA512); err == nil {
		emitImageVerify(log)
		return dlPath, func() { _ = os.Remove(dlPath) }, nil
	}

	totalBytes := probeMultipartTotalBytes(ctx, cand, idleTimeout)
	reporter := newImageProgressReporter(log, totalBytes)

	chunkPaths := make([]string, len(parts))
	var completedBytes int64
	for i, partURL := range parts {
		if err := ctx.Err(); err != nil {
			return "", nil, err
		}
		var wantPartDigest string
		if len(cand.PartDigests) > 0 {
			wantPartDigest = strings.TrimSpace(cand.PartDigests[i])
		}
		var wantPartSize int64
		if len(cand.PartSizes) > 0 {
			wantPartSize = cand.PartSizes[i]
		}

		chunkPath := fmt.Sprintf("%s.chunk.%03d", dlPath, i)
		chunkPaths[i] = chunkPath
		if strings.HasPrefix(partURL, "/") || strings.HasPrefix(partURL, "file://") {
			p, err := localPathFromLocation(partURL)
			if err != nil {
				return "", nil, err
			}
			st, err := os.Stat(p)
			if err != nil {
				return "", nil, err
			}
			if wantPartSize > 0 && st.Size() != wantPartSize {
				return "", nil, fmt.Errorf("part %d size mismatch: got %d want %d", i, st.Size(), wantPartSize)
			}
			if wantPartDigest != "" {
				if err := verifyFileDigest(p, wantPartDigest); err != nil {
					return "", nil, err
				}
			}
			chunkPaths[i] = p
			completedBytes += st.Size()
			reporter.Report(completedBytes, true)
			continue
		}
		if info, err := os.Stat(chunkPath); err == nil && info.Size() > 0 {
			valid := true
			if wantPartSize > 0 && info.Size() != wantPartSize {
				valid = false
			}
			if valid && wantPartDigest != "" {
				if err := verifyFileDigest(chunkPath, wantPartDigest); err != nil {
					valid = false
				}
			}
			if valid {
				completedBytes += info.Size()
				reporter.Report(completedBytes, true)
				continue
			}
			_ = os.Remove(chunkPath)
			_ = os.Remove(chunkPath + ".part")
		}
		if err := downloadURLToFileWithIdle(ctx, partURL, chunkPath, wantPartDigest, wantPartSize, completedBytes, false, reporter, idleTimeout, log); err != nil {
			return "", nil, err
		}
		if info, err := os.Stat(chunkPath); err == nil {
			completedBytes += info.Size()
			reporter.Report(completedBytes, true)
		}
	}

	emitImageVerify(log)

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
			_ = os.Remove(chunkPaths[i] + ".part")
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

func parseContentRange(header string, wantOffset int64) (int64, error) {
	header = strings.TrimSpace(header)
	wantPrefix := fmt.Sprintf("bytes %d-", wantOffset)
	if !strings.HasPrefix(header, wantPrefix) {
		return -1, fmt.Errorf("invalid Content-Range %q (want prefix %q)", header, wantPrefix)
	}
	rest := strings.TrimPrefix(header, wantPrefix)
	endStr, totalStr, ok := strings.Cut(rest, "/")
	if !ok || endStr == "" || totalStr == "" {
		return -1, fmt.Errorf("malformed Content-Range %q", header)
	}
	endPos, err := strconv.ParseInt(endStr, 10, 64)
	if err != nil || endPos < wantOffset {
		return -1, fmt.Errorf("invalid Content-Range end %q", header)
	}
	if totalStr == "*" {
		return -1, nil
	}
	total, err := strconv.ParseInt(totalStr, 10, 64)
	if err != nil || total <= endPos {
		return -1, fmt.Errorf("invalid Content-Range total %q", header)
	}
	return total, nil
}

func downloadURLToFileWithIdle(
	ctx context.Context,
	loc, destPath, wantDigest string,
	wantSize, baseReceived int64,
	singleFile bool,
	reporter *imageProgressReporter,
	idleTimeout time.Duration,
	log io.Writer,
) error {
	partPath := destPath + ".part"
	client := newImageDownloadHTTPClient(idleTimeout)
	defer client.CloseIdleConnections()

	for attempt := 0; attempt < 2; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		var offset int64
		if st, err := os.Stat(partPath); err == nil && st.Size() > 0 {
			offset = st.Size()
		}

		if log != nil && attempt == 0 {
			_, _ = fmt.Fprintf(log, "正在下载 Debian 13 (arm64) 镜像: %s\n", loc)
		}

		reqCtx, cancelReq := context.WithCancelCause(ctx)
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, loc, nil)
		if err != nil {
			cancelReq(nil)
			return err
		}
		if offset > 0 {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
		}
		resp, err := client.Do(req)
		if err != nil {
			cancelReq(nil)
			return err
		}

		if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
			_ = resp.Body.Close()
			cancelReq(nil)
			_ = os.Remove(partPath)
			if offset > 0 && attempt == 0 {
				continue
			}
			return fmt.Errorf("image download HTTP 416 from %s", loc)
		}

		flags := os.O_CREATE | os.O_WRONLY
		var singleFileTotal int64 = -1
		if resp.StatusCode == http.StatusPartialContent {
			if offset <= 0 {
				_ = resp.Body.Close()
				cancelReq(nil)
				_ = os.Remove(partPath)
				return fmt.Errorf("unexpected HTTP 206 without local range offset from %s", loc)
			}
			crTotal, crErr := parseContentRange(resp.Header.Get("Content-Range"), offset)
			if crErr != nil {
				_ = resp.Body.Close()
				cancelReq(nil)
				_ = os.Remove(partPath)
				return fmt.Errorf("image download from %s: %w", loc, crErr)
			}
			if crTotal > 0 {
				singleFileTotal = crTotal
			} else if resp.ContentLength > 0 {
				singleFileTotal = offset + resp.ContentLength
			}
			flags |= os.O_APPEND
		} else if resp.StatusCode == http.StatusOK {
			flags |= os.O_TRUNC
			offset = 0
			if resp.ContentLength > 0 {
				singleFileTotal = resp.ContentLength
			}
		} else {
			_ = resp.Body.Close()
			cancelReq(nil)
			return fmt.Errorf("image download HTTP %d from %s", resp.StatusCode, loc)
		}

		if reporter != nil && singleFile && reporter.total <= 0 && singleFileTotal > 0 {
			reporter.SetTotal(singleFileTotal)
		}
		if reporter != nil {
			reporter.Report(baseReceived+offset, true)
		}

		out, err := os.OpenFile(partPath, flags, 0o600)
		if err != nil {
			_ = resp.Body.Close()
			cancelReq(nil)
			return err
		}
		var onProgress func(int64)
		if reporter != nil {
			onProgress = func(written int64) {
				reporter.Report(baseReceived+offset+written, false)
			}
		}
		written, copyErr := copyStreamWithInactivityTimeout(ctx, out, resp.Body, idleTimeout, cancelReq, onProgress)
		closeErr := out.Close()
		_ = resp.Body.Close()
		cancelReq(nil)
		if copyErr != nil {
			return fmt.Errorf("download interrupted after %d bytes: %w", offset+written, copyErr)
		}
		if closeErr != nil {
			return closeErr
		}
		if reporter != nil {
			reporter.Report(baseReceived+offset+written, true)
		}
		if wantSize > 0 {
			st, statErr := os.Stat(partPath)
			if statErr != nil || st.Size() != wantSize {
				_ = os.Remove(partPath)
				gotSize := int64(-1)
				if statErr == nil {
					gotSize = st.Size()
				}
				return fmt.Errorf("image download size mismatch for %s: got %d want %d", filepath.Base(destPath), gotSize, wantSize)
			}
		}
		if wantDigest != "" {
			if singleFile {
				emitImageVerify(log)
			}
			if err := verifyFileDigest(partPath, wantDigest); err != nil {
				_ = os.Remove(partPath)
				return err
			}
		}
		return os.Rename(partPath, destPath)
	}
	return fmt.Errorf("image download exhausted retries for %s", loc)
}

func verifyFileSHA512(path, wantHex string) error {
	return verifyFileDigest(path, "sha512:"+strings.TrimSpace(wantHex))
}

func verifyFileDigest(path, wantDigest string) error {
	d := strings.TrimSpace(wantDigest)
	if d == "" {
		return nil
	}
	var algo, wantHex string
	switch {
	case strings.HasPrefix(d, "sha512:"):
		algo = "sha512"
		wantHex = strings.ToLower(strings.TrimPrefix(d, "sha512:"))
		if len(wantHex) != 128 {
			return fmt.Errorf("invalid sha512 digest %q", wantDigest)
		}
	case strings.HasPrefix(d, "sha256:"):
		algo = "sha256"
		wantHex = strings.ToLower(strings.TrimPrefix(d, "sha256:"))
		if len(wantHex) != 64 {
			return fmt.Errorf("invalid sha256 digest %q", wantDigest)
		}
	case len(d) == 128:
		algo = "sha512"
		wantHex = strings.ToLower(d)
	default:
		return fmt.Errorf("unsupported digest %q", wantDigest)
	}
	if _, err := hex.DecodeString(wantHex); err != nil {
		return fmt.Errorf("invalid %s hex %q: %w", algo, wantDigest, err)
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	var h hash.Hash
	if algo == "sha256" {
		h = sha256.New()
	} else {
		h = sha512.New()
	}
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	got := hex.EncodeToString(h.Sum(nil))
	if got != wantHex {
		return fmt.Errorf("%s mismatch for %s: got %s want %s", algo, filepath.Base(path), got[:16], wantHex[:16])
	}
	return nil
}

// copyWithInactivityTimeout streams src into dst using a single reusable idle
// timer and child CancelCause context (zero per-chunk goroutine or channel allocations).
func copyWithInactivityTimeout(ctx context.Context, dst io.Writer, src io.Reader, idle time.Duration) (int64, error) {
	return copyStreamWithInactivityTimeout(ctx, dst, src, idle, nil, nil)
}

func copyStreamWithInactivityTimeout(
	ctx context.Context,
	dst io.Writer,
	src io.Reader,
	idle time.Duration,
	onAbort func(cause error),
	onProgress func(totalWritten int64),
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
			if onProgress != nil {
				onProgress(total)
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
