package vzengine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestCopyWithInactivityTimeoutLargeStreamZeroGoroutineExplosion(t *testing.T) {
	// 4 MiB = 32 chunks of 128 KiB.
	const payloadSize = 4 << 20
	payload := make([]byte, payloadSize)
	for i := range payload {
		payload[i] = byte((i*31 + 7) & 0xff)
	}

	runtime.GC()
	baseGoroutines := runtime.NumGoroutine()

	var peakGoroutines atomic.Int32
	peakGoroutines.Store(int32(baseGoroutines))

	pr, pw := io.Pipe()
	go func() {
		defer pw.Close()
		const step = 64 << 10
		for off := 0; off < len(payload); off += step {
			end := min(len(payload), off+step)
			if _, err := pw.Write(payload[off:end]); err != nil {
				return
			}
			if cur := int32(runtime.NumGoroutine()); cur > peakGoroutines.Load() {
				peakGoroutines.Store(cur)
			}
		}
	}()

	var dst bytes.Buffer
	dst.Grow(payloadSize)
	n, err := copyWithInactivityTimeout(context.Background(), &dst, pr, 2*time.Second)
	if err != nil {
		t.Fatalf("copyWithInactivityTimeout failed: %v", err)
	}
	if n != payloadSize || !bytes.Equal(dst.Bytes(), payload) {
		t.Fatalf("copied %d bytes (want %d), content match=%v", n, payloadSize, bytes.Equal(dst.Bytes(), payload))
	}
	if delta := int(peakGoroutines.Load()) - baseGoroutines; delta > 6 {
		t.Fatalf("unexpected goroutine spike during multi-chunk stream: base=%d peak=%d", baseGoroutines, peakGoroutines.Load())
	}
}

func TestCopyWithInactivityTimeoutInterruptsStalledReader(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		_, _ = c2.Write([]byte("initial-chunk-bytes"))
		// Stall indefinitely until c1 read deadline/close interrupts stream.
		time.Sleep(300 * time.Millisecond)
	}()

	var dst bytes.Buffer
	start := time.Now()
	n, err := copyWithInactivityTimeout(context.Background(), &dst, c1, 60*time.Millisecond)
	elapsed := time.Since(start)

	if !errors.Is(err, errDownloadInactivityTimeout) {
		t.Fatalf("err = %v, want %v", err, errDownloadInactivityTimeout)
	}
	if n != int64(len("initial-chunk-bytes")) || dst.String() != "initial-chunk-bytes" {
		t.Fatalf("partial bytes = %d (%q), want %q", n, dst.String(), "initial-chunk-bytes")
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("stalled read took %v to abort, expected ~60ms", elapsed)
	}
	<-writerDone
}

func TestCopyWithInactivityTimeoutHonorsParentContextCancel(t *testing.T) {
	pr, pw := io.Pipe()
	defer pw.Close()

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		_, _ = pw.Write([]byte("hello"))
		time.Sleep(40 * time.Millisecond)
		cancel()
	}()

	var dst bytes.Buffer
	start := time.Now()
	_, err := copyWithInactivityTimeout(ctx, &dst, pr, 5*time.Second)
	elapsed := time.Since(start)

	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("context cancel took %v to abort blocked Read", elapsed)
	}
}

func TestDownloadVerifiedImageHTTPStallAndRangeResume(t *testing.T) {
	payload := bytes.Repeat([]byte("Debian13Arm64ChunkData-0123456789abcdef\n"), 16384) // ~640 KiB
	sum := sha512.Sum512(payload)
	wantHex := hex.EncodeToString(sum[:])

	var attempt atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		call := attempt.Add(1)
		if call == 1 {
			// Send first half then stall until client aborts request context.
			half := len(payload) / 2
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(payload[:half])
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
			return
		}
		// Second attempt must carry Range header and resume cleanly.
		rng := r.Header.Get("Range")
		if !strings.HasPrefix(rng, "bytes=") {
			http.Error(w, "expected Range header on resume", http.StatusBadRequest)
			return
		}
		half := len(payload) / 2
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", half, len(payload)-1, len(payload)))
		w.Header().Set("Content-Length", strconv.Itoa(len(payload)-half))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(payload[half:])
	}))
	defer srv.Close()

	cacheDir := t.TempDir()

	// 1st attempt stalls and aborts via child CancelCause context with zero data race.
	_, _, err := downloadVerifiedImageWithIdle(context.Background(), cacheDir, srv.URL+"/debian.qcow2", wantHex, 75*time.Millisecond, io.Discard)
	if err == nil || !errors.Is(err, errDownloadInactivityTimeout) {
		t.Fatalf("1st attempt err = %v, want errDownloadInactivityTimeout", err)
	}

	// 2nd attempt resumes from .part and verifies SHA-512.
	dlPath, cleanup, err := downloadVerifiedImageWithIdle(context.Background(), cacheDir, srv.URL+"/debian.qcow2", wantHex, 2*time.Second, io.Discard)
	if err != nil {
		t.Fatalf("2nd attempt resume failed: %v", err)
	}
	defer func() {
		if cleanup != nil {
			cleanup()
		}
	}()
	gotBytes, err := os.ReadFile(dlPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotBytes, payload) {
		t.Fatalf("resumed download content mismatch (got %d bytes, want %d)", len(gotBytes), len(payload))
	}
}

func TestDownloadVerifiedMultipartStallResumeAndIntegrity(t *testing.T) {
	part0 := bytes.Repeat([]byte("PART0-ABCD-0123456789\n"), 8192)
	part1 := bytes.Repeat([]byte("PART1-EFGH-9876543210\n"), 8192)
	full := append(append([]byte(nil), part0...), part1...)
	sum := sha512.Sum512(full)
	wantDigest := "sha512:" + hex.EncodeToString(sum[:])

	var part1Calls atomic.Int32
	var failCorrupt atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/disk.qcow2.part00":
			w.Header().Set("Content-Length", strconv.Itoa(len(part0)))
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = w.Write(part0)
			}
		case "/disk.qcow2.part01":
			if r.Method == http.MethodHead {
				w.Header().Set("Content-Length", strconv.Itoa(len(part1)))
				w.WriteHeader(http.StatusOK)
				return
			}
			if failCorrupt.Load() {
				w.WriteHeader(http.StatusOK)
				corrupted := append([]byte(nil), part1...)
				corrupted[0] ^= 0xff
				_, _ = w.Write(corrupted)
				return
			}
			call := part1Calls.Add(1)
			if call == 1 {
				half := len(part1) / 2
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(part1[:half])
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				<-r.Context().Done()
				return
			}
			rng := r.Header.Get("Range")
			if !strings.HasPrefix(rng, "bytes=") {
				http.Error(w, "expected Range header on part01 resume", http.StatusBadRequest)
				return
			}
			half := len(part1) / 2
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", half, len(part1)-1, len(part1)))
			w.Header().Set("Content-Length", strconv.Itoa(len(part1)-half))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(part1[half:])
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cand := ImageCandidate{
		Location: srv.URL + "/disk.qcow2.part00",
		Parts: []string{
			srv.URL + "/disk.qcow2.part00",
			srv.URL + "/disk.qcow2.part01",
		},
		Digest: wantDigest,
	}

	cacheDir := t.TempDir()
	_, _, err := downloadVerifiedCandidateWithIdle(context.Background(), cacheDir, cand, 75*time.Millisecond, io.Discard)
	if err == nil || !errors.Is(err, errDownloadInactivityTimeout) {
		t.Fatalf("1st attempt err = %v, want errDownloadInactivityTimeout", err)
	}

	dlPath, cleanup, err := downloadVerifiedCandidateWithIdle(context.Background(), cacheDir, cand, 2*time.Second, io.Discard)
	if err != nil {
		t.Fatalf("2nd attempt multipart resume failed: %v", err)
	}
	gotBytes, err := os.ReadFile(dlPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotBytes, full) {
		t.Fatalf("reassembled multipart mismatch: got %d bytes, want %d", len(gotBytes), len(full))
	}
	if cleanup != nil {
		cleanup()
	}

	// Corrupted chunk must fail SHA-512 verification and clean up chunk files.
	failCorrupt.Store(true)
	_, _, err = downloadVerifiedCandidateWithIdle(context.Background(), t.TempDir(), cand, 2*time.Second, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "sha512 mismatch") {
		t.Fatalf("expected sha512 mismatch on corrupted multipart download, got: %v", err)
	}
}

func TestDownloadURLHTTP416DeletesPartAndRetriesFromZero(t *testing.T) {
	payload := []byte("fresh-image-payload-after-416-recovery-0123456789")
	sum := sha512.Sum512(payload)
	wantHex := hex.EncodeToString(sum[:])

	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		if n == 1 {
			if r.Header.Get("Range") == "" {
				t.Errorf("first request expected stale Range header")
			}
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		if r.Header.Get("Range") != "" {
			t.Errorf("retry after 416 must not send Range header, got %q", r.Header.Get("Range"))
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer srv.Close()

	cacheDir := t.TempDir()
	dlPath := filepath.Join(cacheDir, wantHex[:24]+".download")
	// Pre-create oversized stale .part file to trigger HTTP 416.
	if err := os.WriteFile(dlPath+".part", bytes.Repeat([]byte("X"), len(payload)+64), 0o600); err != nil {
		t.Fatal(err)
	}

	gotPath, cleanup, err := downloadVerifiedImageWithIdle(context.Background(), cacheDir, srv.URL+"/img.qcow2", wantHex, 2*time.Second, io.Discard)
	if err != nil {
		t.Fatalf("expected 416 retry to succeed, got: %v", err)
	}
	defer cleanup()
	if calls.Load() != 2 {
		t.Fatalf("expected exactly 2 requests (416 + fresh 200), got %d", calls.Load())
	}
	got, err := os.ReadFile(gotPath)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("recovered payload mismatch: err=%v len=%d", err, len(got))
	}
}

func TestDownloadURLHTTP206RejectsInvalidContentRangeAndDeletesPart(t *testing.T) {
	payload := []byte("0123456789abcdef0123456789abcdef")
	sum := sha512.Sum512(payload)
	wantHex := hex.EncodeToString(sum[:])

	cases := []struct {
		name         string
		contentRange string
	}{
		{name: "missing header", contentRange: ""},
		{name: "wrong start offset", contentRange: "bytes 0-31/32"},
		{name: "malformed header", contentRange: "bytes 8"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tc.contentRange != "" {
					w.Header().Set("Content-Range", tc.contentRange)
				}
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(payload[8:])
			}))
			defer srv.Close()

			cacheDir := t.TempDir()
			dlPath := filepath.Join(cacheDir, wantHex[:24]+".download")
			partPath := dlPath + ".part"
			if err := os.WriteFile(partPath, payload[:8], 0o600); err != nil {
				t.Fatal(err)
			}

			_, _, err := downloadVerifiedImageWithIdle(context.Background(), cacheDir, srv.URL+"/img.qcow2", wantHex, 2*time.Second, io.Discard)
			if err == nil || !strings.Contains(err.Error(), "Content-Range") {
				t.Fatalf("expected Content-Range error, got: %v", err)
			}
			if _, statErr := os.Stat(partPath); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("corrupted .part must be removed on invalid 206 Content-Range, statErr=%v", statErr)
			}
		})
	}
}

func TestDownloadVerifiedReuseReturnsCleanupCallback(t *testing.T) {
	payload := []byte("verified-cached-download-payload")
	sum := sha512.Sum512(payload)
	wantHex := hex.EncodeToString(sum[:])

	// Single-file reuse path.
	cacheDir1 := t.TempDir()
	dlPath1 := filepath.Join(cacheDir1, wantHex[:24]+".download")
	if err := os.WriteFile(dlPath1, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	got1, cleanup1, err := downloadVerifiedImageWithIdle(context.Background(), cacheDir1, "https://unreachable.invalid/img", wantHex, time.Second, io.Discard)
	if err != nil || got1 != dlPath1 || cleanup1 == nil {
		t.Fatalf("single-file reuse: path=%q cleanup=%v err=%v", got1, cleanup1 != nil, err)
	}
	cleanup1()
	if _, err := os.Stat(dlPath1); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("single-file reuse cleanup did not remove %s", dlPath1)
	}

	// Multipart reuse path.
	cacheDir2 := t.TempDir()
	dlPath2 := filepath.Join(cacheDir2, wantHex[:24]+".download")
	if err := os.WriteFile(dlPath2, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	cand := ImageCandidate{
		Location: "https://unreachable.invalid/part00",
		Parts:    []string{"https://unreachable.invalid/part00", "https://unreachable.invalid/part01"},
		Digest:   "sha512:" + wantHex,
	}
	got2, cleanup2, err := downloadVerifiedCandidateWithIdle(context.Background(), cacheDir2, cand, time.Second, io.Discard)
	if err != nil || got2 != dlPath2 || cleanup2 == nil {
		t.Fatalf("multipart reuse: path=%q cleanup=%v err=%v", got2, cleanup2 != nil, err)
	}
	cleanup2()
	if _, err := os.Stat(dlPath2); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("multipart reuse cleanup did not remove %s", dlPath2)
	}
}

func TestFetchAndConvertFallbackCleansMultipartOrphansAndHonorsContext(t *testing.T) {
	part0 := []byte("part0-good-bytes-0123456789")
	part1 := []byte("part1-missing")
	fullBad := append(append([]byte(nil), part0...), part1...)
	badSum := sha512.Sum512(fullBad)
	badHex := hex.EncodeToString(badSum[:])

	fallbackRaw := make([]byte, 64<<10)
	copy(fallbackRaw, []byte("plain-raw-disk-image-fallback"))
	fbSum := sha512.Sum512(fallbackRaw)
	fbHex := hex.EncodeToString(fbSum[:])

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/bad.part00":
			w.Header().Set("Content-Length", strconv.Itoa(len(part0)))
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = w.Write(part0)
			}
		case "/bad.part01":
			http.Error(w, "upstream missing", http.StatusNotFound)
		case "/fallback.raw":
			w.Header().Set("Content-Length", strconv.Itoa(len(fallbackRaw)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(fallbackRaw)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	origAvail := imageCacheAvailBytes
	imageCacheAvailBytes = func(string) (uint64, error) { return 64 << 30, nil }
	defer func() { imageCacheAvailBytes = origAvail }()

	cacheDir := t.TempDir()
	var logBuf bytes.Buffer
	rawPath, err := fetchAndConvertImage(context.Background(), cacheDir, []ImageCandidate{
		{
			Location: srv.URL + "/bad.part00",
			Parts:    []string{srv.URL + "/bad.part00", srv.URL + "/bad.part01"},
			Digest:   "sha512:" + badHex,
		},
		{
			Location: srv.URL + "/fallback.raw",
			Digest:   "sha512:" + fbHex,
		},
	}, &logBuf)
	if err != nil {
		t.Fatalf("fetchAndConvertImage fallback failed: %v", err)
	}
	if _, err := os.Stat(rawPath); err != nil {
		t.Fatalf("expected converted raw image at %s: %v", rawPath, err)
	}
	// Orphaned chunk from failed multipart candidate must be cleaned up.
	leftovers, _ := filepath.Glob(filepath.Join(cacheDir, badHex[:24]+".download*"))
	if len(leftovers) != 0 {
		t.Fatalf("expected failed multipart candidate artifacts to be removed, found: %v", leftovers)
	}
	if !strings.Contains(logBuf.String(), "CAGE_IMAGE_READY\n") {
		t.Fatalf("expected CAGE_IMAGE_READY in log, got:\n%s", logBuf.String())
	}

	// Canceled context must stop candidate loop immediately without hitting server.
	var canceledHits atomic.Int32
	srvCancel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		canceledHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srvCancel.Close()

	cctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = fetchAndConvertImage(cctx, t.TempDir(), []ImageCandidate{
		{Location: srvCancel.URL + "/a", Digest: "sha512:" + fbHex},
		{Location: srvCancel.URL + "/b", Digest: "sha512:" + fbHex},
	}, io.Discard)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got: %v", err)
	}
	if canceledHits.Load() != 0 {
		t.Fatalf("expected 0 HTTP requests after context cancellation, got %d", canceledHits.Load())
	}
}

func TestImageDownloadClientBlocksNonHTTPSRedirectAndStalledHeaders(t *testing.T) {
	httpTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("downgraded"))
	}))
	defer httpTarget.Close()

	tlsRedirector := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/downgrade":
			http.Redirect(w, r, httpTarget.URL+"/secret", http.StatusFound)
		case "/loop":
			http.Redirect(w, r, "/loop", http.StatusFound)
		case "/hang-headers":
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	}))
	defer tlsRedirector.Close()

	origTransport := imageDownloadBaseTransport
	imageDownloadBaseTransport = func() *http.Transport {
		return tlsRedirector.Client().Transport.(*http.Transport).Clone()
	}
	defer func() { imageDownloadBaseTransport = origTransport }()

	dummyHex := strings.Repeat("a", 128)
	if _, _, err := downloadVerifiedImageWithIdle(context.Background(), t.TempDir(), tlsRedirector.URL+"/downgrade", dummyHex, time.Second, io.Discard); err == nil || !strings.Contains(err.Error(), "non-https redirect") {
		t.Fatalf("expected non-https redirect rejection, got: %v", err)
	}
	if _, _, err := downloadVerifiedImageWithIdle(context.Background(), t.TempDir(), tlsRedirector.URL+"/loop", dummyHex, time.Second, io.Discard); err == nil || !strings.Contains(err.Error(), "10 redirects") {
		t.Fatalf("expected redirect limit rejection, got: %v", err)
	}
	start := time.Now()
	_, _, err := downloadVerifiedImageWithIdle(context.Background(), t.TempDir(), tlsRedirector.URL+"/hang-headers", dummyHex, 80*time.Millisecond, io.Discard)
	if err == nil {
		t.Fatal("expected ResponseHeaderTimeout error on hung response headers")
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("hung response headers took too long to time out: %v", elapsed)
	}
}

func TestMultipartPartDigestsSizesAndProgressEmission(t *testing.T) {
	part0 := bytes.Repeat([]byte("CHUNK0-DATA-"), 2048)
	part1 := bytes.Repeat([]byte("CHUNK1-DATA-"), 2048)
	full := append(append([]byte(nil), part0...), part1...)

	p0Hash := sha256.Sum256(part0)
	p1Hash := sha256.Sum256(part1)
	fullHash := sha512.Sum512(full)

	var corruptPart0 atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/p0":
			data := append([]byte(nil), part0...)
			if corruptPart0.Load() {
				data[0] ^= 0xff
			}
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = w.Write(data)
			}
		case "/p1":
			w.Header().Set("Content-Length", strconv.Itoa(len(part1)))
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = w.Write(part1)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cand := ImageCandidate{
		Location: srv.URL + "/p0",
		Parts:    []string{srv.URL + "/p0", srv.URL + "/p1"},
		PartDigests: []string{
			"sha256:" + hex.EncodeToString(p0Hash[:]),
			"sha256:" + hex.EncodeToString(p1Hash[:]),
		},
		PartSizes: []int64{int64(len(part0)), int64(len(part1))},
		Digest:    "sha512:" + hex.EncodeToString(fullHash[:]),
	}

	// Corrupt part0 must fail immediately on part0 sha256 verification before downloading part1.
	corruptPart0.Store(true)
	_, _, err := downloadVerifiedCandidateWithIdle(context.Background(), t.TempDir(), cand, 2*time.Second, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("expected immediate part0 sha256 mismatch, got: %v", err)
	}

	// Tampered cached chunk.000 must be detected via PartDigests and re-downloaded cleanly,
	// while emitting monotonic CAGE_IMAGE_BYTES and CAGE_IMAGE_VERIFY lines.
	corruptPart0.Store(false)
	cacheDir := t.TempDir()
	dlBase := filepath.Join(cacheDir, hex.EncodeToString(fullHash[:])[:24]+".download")
	tampered := append([]byte(nil), part0...)
	tampered[1] ^= 0xaa
	if err := os.WriteFile(dlBase+".chunk.000", tampered, 0o600); err != nil {
		t.Fatal(err)
	}

	var logBuf bytes.Buffer
	dlPath, cleanup, err := downloadVerifiedCandidateWithIdle(context.Background(), cacheDir, cand, 2*time.Second, &logBuf)
	if err != nil {
		t.Fatalf("expected recovery from tampered cached chunk, got: %v", err)
	}
	defer cleanup()

	got, err := os.ReadFile(dlPath)
	if err != nil || !bytes.Equal(got, full) {
		t.Fatalf("reassembled bytes mismatch: err=%v len=%d", err, len(got))
	}

	lines := strings.Split(strings.TrimSpace(logBuf.String()), "\n")
	var byteEvents []string
	sawVerify := false
	for _, line := range lines {
		if strings.HasPrefix(line, "CAGE_IMAGE_BYTES ") {
			byteEvents = append(byteEvents, line)
		}
		if line == "CAGE_IMAGE_VERIFY" {
			sawVerify = true
		}
	}
	wantFinal := fmt.Sprintf("CAGE_IMAGE_BYTES %d %d", len(full), len(full))
	if len(byteEvents) == 0 || byteEvents[len(byteEvents)-1] != wantFinal {
		t.Fatalf("expected final %q in progress lines, got: %v", wantFinal, byteEvents)
	}
	if !sawVerify {
		t.Fatalf("expected CAGE_IMAGE_VERIFY line in log, got:\n%s", logBuf.String())
	}
}

func TestImageCacheFlockAndDiskSpacePreflight(t *testing.T) {
	cacheDir := t.TempDir()

	// Test flock serialization + context cancellation while lock is held.
	unlock1, err := lockImageCacheDir(context.Background(), cacheDir)
	if err != nil {
		t.Fatalf("first flock failed: %v", err)
	}
	cctx, cancel := context.WithTimeout(context.Background(), 180*time.Millisecond)
	defer cancel()
	if _, err := lockImageCacheDir(cctx, cacheDir); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded while cache lock held, got: %v", err)
	}
	unlock1()

	unlock2, err := lockImageCacheDir(context.Background(), cacheDir)
	if err != nil {
		t.Fatalf("second flock after unlock failed: %v", err)
	}
	unlock2()

	// Test disk space preflight rejects insufficient space with clear Chinese error.
	origAvail := imageCacheAvailBytes
	imageCacheAvailBytes = func(string) (uint64, error) { return 512 << 20, nil } // 512 MiB
	defer func() { imageCacheAvailBytes = origAvail }()

	_, err = fetchAndConvertImage(context.Background(), cacheDir, []ImageCandidate{{
		Location: "https://example.com/debian.qcow2",
		Digest:   "sha512:" + strings.Repeat("b", 128),
	}}, io.Discard)
	if !errors.Is(err, errInsufficientDiskSpace) || !strings.Contains(err.Error(), "可用空间不足") {
		t.Fatalf("expected Chinese errInsufficientDiskSpace, got: %v", err)
	}
}
