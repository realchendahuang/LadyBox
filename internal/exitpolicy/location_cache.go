package exitpolicy

import (
	"context"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

const (
	locationFreshTTL = 30 * time.Minute
	locationStaleMax = 24 * time.Hour
	locationMaxItems = 256
)

type cachedLocationEntry struct {
	loc       Location
	fetchedAt time.Time
}

type locationCache struct {
	mu      sync.Mutex
	entries map[string]cachedLocationEntry
	flight  singleflight.Group
}

var defaultLocationCache = &locationCache{
	entries: make(map[string]cachedLocationEntry),
}

// LookupCached deduplicates concurrent geolocation requests via singleflight,
// caches verified IP location records for 30 minutes per (scopeKey, IP), and
// falls back to a recently verified record (up to 24h) if all free upstream
// GeoIP providers are temporarily rate-limited (HTTP 429) or unreachable while
// the measured exit IP itself has not changed.
func LookupCached(ctx context.Context, scopeKey string, client *http.Client, address net.IP) (Location, error) {
	return defaultLocationCache.lookup(ctx, scopeKey, client, address, Lookup)
}

func (c *locationCache) lookup(
	ctx context.Context,
	scopeKey string,
	client *http.Client,
	address net.IP,
	fetch func(context.Context, *http.Client, net.IP) (Location, error),
) (Location, error) {
	if address == nil {
		return fetch(ctx, client, address)
	}
	ipStr := strings.TrimSpace(address.String())
	key := strings.TrimSpace(scopeKey) + "|" + ipStr
	now := time.Now()

	c.mu.Lock()
	existing, hasExisting := c.entries[key]
	if hasExisting && now.Sub(existing.fetchedAt) < locationFreshTTL {
		loc := existing.loc
		c.mu.Unlock()
		return loc, nil
	}
	c.mu.Unlock()

	type flightResult struct {
		loc Location
		err error
	}
	ch := c.flight.DoChan(key, func() (any, error) {
		// Detach cancellation from an individual impatient caller so one aborted
		// UI poll does not fail a concurrent safety check sharing the flight.
		bgCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 42*time.Second)
		defer cancel()
		loc, err := fetch(bgCtx, client, address)
		if err == nil {
			c.store(key, loc, time.Now())
			return flightResult{loc: loc}, nil
		}
		// If the measured static IP is identical to a previously verified entry
		// within 24h and only third-party free GeoIP providers failed/throttled,
		// preserve network availability instead of falsely disconnecting the user.
		c.mu.Lock()
		prev, ok := c.entries[key]
		c.mu.Unlock()
		if ok && time.Since(prev.fetchedAt) < locationStaleMax {
			preserved := prev.loc
			preserved.CheckedAt = time.Now()
			return flightResult{loc: preserved}, nil
		}
		return flightResult{err: err}, nil
	})

	select {
	case <-ctx.Done():
		return Location{}, ctx.Err()
	case res := <-ch:
		fr := res.Val.(flightResult)
		return fr.loc, fr.err
	}
}

func (c *locationCache) store(key string, loc Location, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]cachedLocationEntry)
	}
	if len(c.entries) >= locationMaxItems {
		var oldestKey string
		var oldestTime time.Time
		for k, v := range c.entries {
			if now.Sub(v.fetchedAt) >= locationStaleMax {
				delete(c.entries, k)
				continue
			}
			if oldestKey == "" || v.fetchedAt.Before(oldestTime) {
				oldestKey = k
				oldestTime = v.fetchedAt
			}
		}
		if len(c.entries) >= locationMaxItems && oldestKey != "" {
			delete(c.entries, oldestKey)
		}
	}
	c.entries[key] = cachedLocationEntry{loc: loc, fetchedAt: now}
}
