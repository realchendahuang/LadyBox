//go:build darwin && cgo

package hostproxy

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestMacPACResolutionUsesNativeCodeWithoutChangingSystemSettings(t *testing.T) {
	// Compile the production CFNetwork bridge in an isolated harness. This lets
	// real PAC evaluation run without replacing the developer's system proxy.
	source, err := os.ReadFile("proxy_darwin.go")
	if err != nil {
		t.Fatal(err)
	}
	_, sourceC, ok := strings.Cut(string(source), "/*")
	if !ok {
		t.Fatal("missing C bridge")
	}
	sourceC, _, ok = strings.Cut(sourceC, "*/")
	if !ok {
		t.Fatal("missing C bridge end")
	}
	var lines []string
	for _, line := range strings.Split(sourceC, "\n") {
		if !strings.HasPrefix(line, "#cgo ") {
			lines = append(lines, line)
		}
	}
	sourceC = strings.Join(lines, "\n")
	sourceC += `
#include <stdio.h>
int main(int argc, char **argv) {
    CFStringRef pacText = CFStringCreateWithCString(NULL, argv[1], kCFStringEncodingUTF8);
    CFURLRef pacURL = CFURLCreateWithString(NULL, pacText, NULL);
    const void *keys[] = { kCFProxyTypeKey, kCFProxyAutoConfigurationURLKey };
    const void *values[] = { kCFProxyTypeAutoConfigurationURL, pacURL };
    CFDictionaryRef proxy = CFDictionaryCreate(NULL, keys, values, 2, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    const void *items[] = {proxy};
    CFArrayRef proxies = CFArrayCreate(NULL, items, 1, &kCFTypeArrayCallBacks);
    CFURLRef target = CFURLCreateWithString(NULL, CFSTR("https://cloud.debian.org/image"), NULL);
    CageProxy result = cageResolveArray(proxies, target, 1);
    if (result.failed) return 2;
    puts(result.url ? result.url : "DIRECT");
    free(result.url);
    CFRelease(target); CFRelease(proxies); CFRelease(proxy); CFRelease(pacURL); CFRelease(pacText);
    return 0;
}`
	program := filepath.Join(t.TempDir(), "pac-check")
	compile := exec.Command("clang", "-x", "c", "-", "-framework", "CoreFoundation", "-framework", "CFNetwork", "-o", program)
	compile.Stdin = strings.NewReader(sourceC)
	if output, err := compile.CombinedOutput(); err != nil {
		t.Fatalf("compile native PAC harness: %v\n%s", err, output)
	}
	for _, test := range []struct {
		name, script, want string
		failure            bool
	}{
		{"http", `function FindProxyForURL(url,host){return "PROXY 127.0.0.1:7896";}`, "http://127.0.0.1:7896", false},
		{"direct", `function FindProxyForURL(url,host){return "DIRECT";}`, "DIRECT", false},
		{"socks", `function FindProxyForURL(url,host){return "SOCKS 127.0.0.1:7896";}`, "socks5://127.0.0.1:7896", false},
		{"broken-script", `this is not a PAC script`, "", true},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/x-ns-proxy-autoconfig")
				w.Write([]byte(test.script))
			}))
			defer server.Close()
			output, err := exec.CommandContext(t.Context(), program, server.URL+"/proxy.pac").CombinedOutput()
			if test.failure {
				if err == nil {
					t.Fatalf("broken PAC became direct: %s", output)
				}
				return
			}
			if err != nil || !bytes.Equal(bytes.TrimSpace(output), []byte(test.want)) {
				t.Fatalf("result=%q err=%v want=%q", output, err, test.want)
			}
		})
	}
}

func TestSystemProxyCacheCoalescesConcurrentRequestsAndHonorsTTL(t *testing.T) {
	origResolver := resolveSystemProxy
	origNow := systemProxyNow
	origTTL := systemProxyCacheTTL
	defaultSystemProxyCache.reset()
	t.Cleanup(func() {
		resolveSystemProxy = origResolver
		systemProxyNow = origNow
		systemProxyCacheTTL = origTTL
		defaultSystemProxyCache.reset()
	})

	var clockMu sync.Mutex
	now := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	systemProxyNow = func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}
	systemProxyCacheTTL = 10 * time.Second

	var calls atomic.Int32
	var shouldFail atomic.Bool
	resolveSystemProxy = func(req *http.Request) (*url.URL, error) {
		calls.Add(1)
		time.Sleep(20 * time.Millisecond)
		if shouldFail.Load() {
			return nil, errors.New("pac temporary failure")
		}
		if req.URL.Host == "direct.example" {
			return nil, nil
		}
		return url.Parse("http://127.0.0.1:7896")
	}

	// 1. Concurrent range requests to same scheme+host (different paths) coalesce into 1 lookup.
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			req, _ := http.NewRequest(http.MethodGet, "https://cloud.debian.org/images/part-"+string(rune('0'+idx)), nil)
			u, err := systemProxy(req)
			if err != nil || u == nil || u.String() != "http://127.0.0.1:7896" {
				t.Errorf("concurrent systemProxy failed: u=%v err=%v", u, err)
			}
		}(i)
	}
	wg.Wait()
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 coalesced lookup for 8 concurrent requests, got %d", got)
	}

	// 2. Subsequent hit within TTL returns defensive copy without calling resolver.
	reqSameHost, _ := http.NewRequest(http.MethodGet, "HTTPS://CLOUD.DEBIAN.ORG/redirected", nil)
	gotURL, err := systemProxy(reqSameHost)
	if err != nil || gotURL == nil || gotURL.String() != "http://127.0.0.1:7896" {
		t.Fatalf("cache hit failed: u=%v err=%v", gotURL, err)
	}
	if calls.Load() != 1 {
		t.Fatalf("case-folded scheme+host missed cache, calls=%d", calls.Load())
	}
	// Mutating returned *url.URL must not corrupt cached value.
	gotURL.Host = "evil.invalid:1"
	gotAgain, err := systemProxy(reqSameHost)
	if err != nil || gotAgain == nil || gotAgain.String() != "http://127.0.0.1:7896" {
		t.Fatalf("caller mutation polluted cache: u=%v err=%v", gotAgain, err)
	}

	// 3. Different scheme or host caches independently (including DIRECT nil).
	reqDirect, _ := http.NewRequest(http.MethodGet, "https://direct.example/file", nil)
	if u, err := systemProxy(reqDirect); err != nil || u != nil {
		t.Fatalf("expected DIRECT nil proxy, got u=%v err=%v", u, err)
	}
	if u, err := systemProxy(reqDirect); err != nil || u != nil || calls.Load() != 2 {
		t.Fatalf("expected DIRECT nil result to be cached, u=%v err=%v calls=%d", u, err, calls.Load())
	}

	// 4. After TTL expires, resolver is invoked again.
	advance(11 * time.Second)
	if u, err := systemProxy(reqSameHost); err != nil || u == nil || calls.Load() != 3 {
		t.Fatalf("expected cache expiry after TTL, u=%v err=%v calls=%d", u, err, calls.Load())
	}

	// 5. Errors are never cached; immediate retry succeeds once resolver recovers.
	advance(11 * time.Second)
	shouldFail.Store(true)
	if _, err := systemProxy(reqSameHost); err == nil {
		t.Fatal("expected error when resolver fails")
	}
	shouldFail.Store(false)
	if u, err := systemProxy(reqSameHost); err != nil || u == nil || u.String() != "http://127.0.0.1:7896" {
		t.Fatalf("expected immediate recovery because failures are not cached: u=%v err=%v", u, err)
	}
	if calls.Load() != 5 {
		t.Fatalf("expected 5 total resolver calls, got %d", calls.Load())
	}
}
