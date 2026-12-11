package env

import (
	"bytes"
	"context"
	"crypto/sha512"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/sylvinus/agent-vm/internal/vzengine"
)

func TestSetupProgressParsesComponentNamesBeforeLogRedaction(t *testing.T) {
	var m jobManager
	var op sync.Mutex
	_, err := m.submit(&op, "setup", 0, nil, nil, func() error {
		e := m.execution()
		e.setSetupProgress(&SetupProgress{Phase: "image", System: "debian-13"})
		_, _ = e.Write([]byte("CAGE_TOOL_BYTES chromium-common.deb 5 10\n"))
		p := m.snapshot().SetupProgress
		if p.Phase != "packages" || p.Received == nil || *p.Received != 5 || p.Total != 10 {
			t.Errorf("tool component progress lost: %+v", p)
		}
		_, _ = e.Write([]byte("connect error: static.example-provider.io:1337\n"))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	awaitJobIdle(t, &m)
	log := m.snapshot().Log
	if strings.Contains(log, "static.example-provider.io") || strings.Contains(log, "1337") || strings.Contains(log, "CAGE_") || !strings.Contains(log, "connect error:") {
		t.Fatalf("job log leaked raw output or lost error evidence: %q", log)
	}
}

func TestSetupProgressFromChildOutput(t *testing.T) {
	var m jobManager
	var op sync.Mutex
	var points []*SetupProgress
	_, err := m.submit(&op, "start", 0, nil, nil, func() error {
		e := m.execution()
		e.setSetupProgress(&SetupProgress{Phase: "image"})
		for _, part := range []string{"CAGE_IMAGE_BYTES 25", " 100\n", "CAGE_IMAGE_BYTES 0 -1\n", "CAGE_IMAGE_BYTES 123 5\n", "CAGE_IMAGE_READY\n", "Installing Claude Code...\n"} {
			_, _ = e.Write([]byte(part))
			points = append(points, m.snapshot().SetupProgress)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	awaitJobIdle(t, &m)
	if len(points) != 6 || points[0].Received != nil || points[1].Received == nil || *points[1].Received != 25 || points[1].Total != 100 || points[2].Received == nil || *points[2].Received != 0 || points[2].Total != 0 || points[3] != points[2] || points[4].Received != nil || points[5].Phase != "tools" {
		t.Fatalf("bad setup progress sequence: %+v", points)
	}
}

func TestToolProgressUsesOnlyKnownPackageNames(t *testing.T) {
	p := parseSetupProgress("CAGE_TOOL_BYTES claude-code-linux-arm64.tgz 4980736")
	if p == nil || p.Phase != "tools" || p.Received == nil || *p.Received != 4980736 || p.Total != 0 {
		t.Fatalf("expected current bytes without a guessed total, got %+v", p)
	}
	if p := parseSetupProgress("CAGE_TOOL_BYTES untrusted 12"); p != nil {
		t.Fatalf("unexpected package name entered UI: %+v", p)
	}
	if p := parseSetupProgress("CAGE_TOOL_BYTES chromium-common.deb 5 10"); p == nil || p.Total != 10 || *p.Received != 5 {
		t.Fatalf("missing Chromium progress from signed index: %+v", p)
	}
	if p := parseSetupProgress("CAGE_TOOL_BYTES chromium.deb 12 10"); p != nil {
		t.Fatalf("excess bytes entered UI: %+v", p)
	}
}

func TestVZEngineImageDownloadProgressIntegratesWithSetupProgress(t *testing.T) {
	part0 := bytes.Repeat([]byte("RAW-DISK-BLOCK-0-"), 2048)
	part1 := bytes.Repeat([]byte("RAW-DISK-BLOCK-1-"), 2048)
	full := append(append([]byte(nil), part0...), part1...)
	sum := sha512.Sum512(full)
	wantDigest := "sha512:" + hex.EncodeToString(sum[:])

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/part00":
			w.Header().Set("Content-Length", strconv.Itoa(len(part0)))
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = w.Write(part0)
			}
		case "/part01":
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

	home := t.TempDir()
	instDir := t.TempDir()
	t.Setenv("LADYBOX_IMAGE_CACHE_DIR", t.TempDir())

	var rawOut bytes.Buffer
	cand := vzengine.ImageCandidate{
		Location:  srv.URL + "/part00",
		Parts:     []string{srv.URL + "/part00", srv.URL + "/part01"},
		PartSizes: []int64{int64(len(part0)), int64(len(part1))},
		Digest:    wantDigest,
	}
	if err := vzengine.EnsureInstanceDisk(context.Background(), home, instDir, int64(len(full)), []vzengine.ImageCandidate{cand}, &rawOut); err != nil {
		t.Fatalf("EnsureInstanceDisk failed: %v", err)
	}

	var sawBytes, sawVerify, sawReady bool
	var maxReceived, seenTotal int64
	for _, line := range strings.Split(rawOut.String(), "\n") {
		p := parseSetupProgress(line)
		if p == nil {
			continue
		}
		if p.Phase == "image" && p.Received != nil {
			sawBytes = true
			if *p.Received > maxReceived {
				maxReceived = *p.Received
			}
			if p.Total > seenTotal {
				seenTotal = p.Total
			}
		}
		if p.Phase == "image" && p.Label == "正在校验 Debian 镜像" {
			sawVerify = true
		}
		if p.Phase == "image" && p.Label == "正在启动 Linux 基础环境" {
			sawReady = true
		}
	}
	if !sawBytes || maxReceived != int64(len(full)) || seenTotal != int64(len(full)) {
		t.Fatalf("expected parsed CAGE_IMAGE_BYTES up to %d/%d, got saw=%v received=%d total=%d\nraw:\n%s",
			len(full), len(full), sawBytes, maxReceived, seenTotal, rawOut.String())
	}
	if !sawVerify || !sawReady {
		t.Fatalf("expected parsed CAGE_IMAGE_VERIFY (%v) and CAGE_IMAGE_READY (%v)\nraw:\n%s", sawVerify, sawReady, rawOut.String())
	}
}
