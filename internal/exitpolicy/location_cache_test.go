package exitpolicy

import (
	"context"
	"errors"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestLocationCacheSingleflightAndStaleOnRateLimit(t *testing.T) {
	cache := &locationCache{entries: make(map[string]cachedLocationEntry)}
	ip := net.ParseIP("203.0.113.42")
	var calls atomic.Int32
	var shouldFail atomic.Bool

	fakeFetch := func(_ context.Context, _ *http.Client, addr net.IP) (Location, error) {
		calls.Add(1)
		time.Sleep(25 * time.Millisecond)
		if shouldFail.Load() {
			return Location{}, errors.New("HTTP 429")
		}
		return Location{
			IP:          addr.String(),
			Country:     "United States",
			CountryCode: "US",
			City:        "Seattle",
			Timezone:    "America/Los_Angeles",
			ASN:         "AS7922",
			CheckedAt:   time.Now(),
		}, nil
	}

	// 8 concurrent callers for the same scope+IP must coalesce into 1 upstream lookup.
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			loc, err := cache.lookup(context.Background(), "socks5://127.0.0.1:17896|rev1", http.DefaultClient, ip, fakeFetch)
			if err != nil || loc.CountryCode != "US" {
				t.Errorf("concurrent lookup failed: %+v, %v", loc, err)
			}
		}()
	}
	wg.Wait()
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected singleflight to coalesce 8 callers into 1 call, got %d", got)
	}

	// Immediate follow-up hits fresh TTL cache without invoking fetch.
	loc, err := cache.lookup(context.Background(), "socks5://127.0.0.1:17896|rev1", http.DefaultClient, ip, fakeFetch)
	if err != nil || loc.City != "Seattle" || calls.Load() != 1 {
		t.Fatalf("expected fresh cache hit without extra fetch, calls=%d err=%v", calls.Load(), err)
	}

	// Simulate TTL expiry (>30m, <24h) combined with upstream 429 rate-limiting:
	// must gracefully serve stale verified location for the unchanged IP instead of disconnecting.
	key := "socks5://127.0.0.1:17896|rev1|" + ip.String()
	cache.mu.Lock()
	entry := cache.entries[key]
	entry.fetchedAt = time.Now().Add(-45 * time.Minute)
	cache.entries[key] = entry
	cache.mu.Unlock()

	shouldFail.Store(true)
	preserved, err := cache.lookup(context.Background(), "socks5://127.0.0.1:17896|rev1", http.DefaultClient, ip, fakeFetch)
	if err != nil || preserved.CountryCode != "US" || calls.Load() != 2 {
		t.Fatalf("expected stale-while-error fallback on HTTP 429, got loc=%+v err=%v calls=%d", preserved, err, calls.Load())
	}
}
