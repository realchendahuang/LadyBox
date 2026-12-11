package vzengine

import (
	"bytes"
	"context"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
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
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(part0)
		case "/disk.qcow2.part01":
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
