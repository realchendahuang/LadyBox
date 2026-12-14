//go:build darwin && cgo

package hostproxy

/*
#cgo LDFLAGS: -framework CoreFoundation -framework CFNetwork
#include <CFNetwork/CFNetwork.h>
#include <stdlib.h>
#include <string.h>

typedef struct { char *url; int failed; } CageProxy;
static char *cageString(CFStringRef value) {
    if (!value) return NULL;
    CFIndex size = CFStringGetMaximumSizeForEncoding(CFStringGetLength(value), kCFStringEncodingUTF8) + 1;
    char *text = calloc(size, 1);
    if (!CFStringGetCString(value, text, size, kCFStringEncodingUTF8)) { free(text); return NULL; }
    return text;
}
static void cagePACCallback(void *client, CFArrayRef proxies, CFErrorRef error) {
    CFTypeRef *result = client;
    *result = CFRetain(error ? (CFTypeRef)error : (CFTypeRef)proxies);
    CFRunLoopStop(CFRunLoopGetCurrent());
}
static CageProxy cageResolveArray(CFArrayRef proxies, CFURLRef target, int allowPAC) {
    CageProxy result = {NULL, 1};
    if (!proxies || !CFArrayGetCount(proxies)) return result;
    CFDictionaryRef proxy = CFArrayGetValueAtIndex(proxies, 0);
    CFStringRef type = CFDictionaryGetValue(proxy, kCFProxyTypeKey);
    if (!type) return result;
    if (CFEqual(type, kCFProxyTypeNone)) { result.failed = 0; return result; }
    if (allowPAC && CFEqual(type, kCFProxyTypeAutoConfigurationURL)) {
        CFURLRef pac = CFDictionaryGetValue(proxy, kCFProxyAutoConfigurationURLKey);
        if (!pac) return result;
        CFTypeRef answer = NULL;
        CFStreamClientContext context = {0, &answer, NULL, NULL, NULL};
        CFRunLoopSourceRef source = CFNetworkExecuteProxyAutoConfigurationURL(pac, target, cagePACCallback, &context);
        if (source) {
            CFStringRef mode = CFSTR("CageImageProxy");
            CFRunLoopAddSource(CFRunLoopGetCurrent(), source, mode);
            CFRunLoopRunInMode(mode, 15, false);
            CFRunLoopRemoveSource(CFRunLoopGetCurrent(), source, mode);
            CFRunLoopSourceInvalidate(source);
            CFRelease(source);
        }
        if (answer) {
            if (CFGetTypeID(answer) == CFArrayGetTypeID()) result = cageResolveArray((CFArrayRef)answer, target, 0);
            CFRelease(answer);
        }
        return result;
    }
    const char *scheme = NULL;
    if (CFEqual(type, kCFProxyTypeHTTP)) scheme = "http";
    // CFNetwork's HTTPS type means HTTP CONNECT, not TLS to the proxy.
    if (CFEqual(type, kCFProxyTypeHTTPS)) scheme = "http";
    if (CFEqual(type, kCFProxyTypeSOCKS)) scheme = "socks5";
    if (!scheme) return result;
    char *host = cageString(CFDictionaryGetValue(proxy, kCFProxyHostNameKey));
    int port = 0;
    CFNumberRef number = CFDictionaryGetValue(proxy, kCFProxyPortNumberKey);
    if (number) CFNumberGetValue(number, kCFNumberIntType, &port);
    if (host && port > 0 && port <= 65535) {
        CFStringRef url = CFStringCreateWithFormat(NULL, NULL, CFSTR("%s://%s%s%s:%d"), scheme,
            strchr(host, ':') ? "[" : "", host, strchr(host, ':') ? "]" : "", port);
        result.url = cageString(url);
        result.failed = result.url == NULL;
        CFRelease(url);
    }
    free(host);
    return result;
}
static CageProxy cageSystemProxy(char *raw) {
    CageProxy result = {NULL, 1};
    CFStringRef text = CFStringCreateWithCString(NULL, raw, kCFStringEncodingUTF8);
    CFURLRef url = text ? CFURLCreateWithString(NULL, text, NULL) : NULL;
    CFDictionaryRef settings = CFNetworkCopySystemProxySettings();
    if (url && settings) {
        CFArrayRef proxies = CFNetworkCopyProxiesForURL(url, settings);
        result = cageResolveArray(proxies, url, 1);
        if (proxies) CFRelease(proxies);
    }
    if (settings) CFRelease(settings);
    if (url) CFRelease(url);
    if (text) CFRelease(text);
    return result;
}
*/
import "C"

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sync/singleflight"
)

const maxSystemProxyCacheEntries = 256

var (
	systemProxyCacheTTL = 10 * time.Second
	systemProxyNow      = time.Now
	resolveSystemProxy  = resolveSystemProxyDarwin
)

type systemProxyCacheEntry struct {
	proxy     *url.URL
	expiresAt time.Time
}

type systemProxyCache struct {
	mu      sync.Mutex
	entries map[string]systemProxyCacheEntry
	flight  singleflight.Group
}

var defaultSystemProxyCache = &systemProxyCache{
	entries: make(map[string]systemProxyCacheEntry),
}

func cloneURL(u *url.URL) *url.URL {
	if u == nil {
		return nil
	}
	cp := *u
	if u.User != nil {
		user := *u.User
		cp.User = &user
	}
	return &cp
}

func systemProxyCacheKey(u *url.URL) (string, bool) {
	if u == nil || u.Scheme == "" || u.Host == "" {
		return "", false
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host), true
}

func (c *systemProxyCache) get(key string, now time.Time) (*url.URL, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[key]
	if !ok {
		return nil, false
	}
	if !now.Before(entry.expiresAt) {
		delete(c.entries, key)
		return nil, false
	}
	return cloneURL(entry.proxy), true
}

func (c *systemProxyCache) put(key string, u *url.URL, now time.Time, ttl time.Duration) {
	if ttl <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]systemProxyCacheEntry)
	}
	if _, exists := c.entries[key]; !exists && len(c.entries) >= maxSystemProxyCacheEntries {
		for k, v := range c.entries {
			if !now.Before(v.expiresAt) {
				delete(c.entries, k)
			}
		}
		if len(c.entries) >= maxSystemProxyCacheEntries {
			var oldestKey string
			var oldestExp time.Time
			hasOldest := false
			for k, v := range c.entries {
				if !hasOldest || v.expiresAt.Before(oldestExp) {
					oldestKey = k
					oldestExp = v.expiresAt
					hasOldest = true
				}
			}
			if hasOldest {
				delete(c.entries, oldestKey)
			}
		}
	}
	c.entries[key] = systemProxyCacheEntry{
		proxy:     cloneURL(u),
		expiresAt: now.Add(ttl),
	}
}

func (c *systemProxyCache) reset() {
	c.mu.Lock()
	clear(c.entries)
	c.mu.Unlock()
}

func systemProxy(req *http.Request) (*url.URL, error) {
	if req == nil || req.URL == nil {
		return nil, errors.New("主机代理请求无效")
	}
	if err := req.Context().Err(); err != nil {
		return nil, err
	}
	key, cacheable := systemProxyCacheKey(req.URL)
	if !cacheable || systemProxyCacheTTL <= 0 {
		return resolveSystemProxy(req)
	}
	now := systemProxyNow()
	if cached, ok := defaultSystemProxyCache.get(key, now); ok {
		return cached, nil
	}

	// Coalesce concurrent requests (e.g. parallel range downloads or redirects)
	// for the same scheme+host so CFRunLoopRunInMode + LockOSThread only runs once.
	// Detach single-caller cancellation inside the shared flight so an aborted
	// caller does not fail peers awaiting the same resolution.
	flightReq := req.Clone(context.WithoutCancel(req.Context()))
	ch := defaultSystemProxyCache.flight.DoChan(key, func() (any, error) {
		checkNow := systemProxyNow()
		if cached, ok := defaultSystemProxyCache.get(key, checkNow); ok {
			return cached, nil
		}
		u, err := resolveSystemProxy(flightReq)
		if err != nil {
			return nil, err
		}
		defaultSystemProxyCache.put(key, u, systemProxyNow(), systemProxyCacheTTL)
		return u, nil
	})
	select {
	case <-req.Context().Done():
		return nil, req.Context().Err()
	case res := <-ch:
		if res.Err != nil {
			return nil, res.Err
		}
		u, _ := res.Val.(*url.URL)
		return cloneURL(u), nil
	}
}

func resolveSystemProxyDarwin(req *http.Request) (*url.URL, error) {
	if err := req.Context().Err(); err != nil {
		return nil, err
	}
	// CFNetwork's PAC callback and run loop belong to the same OS thread.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	raw := C.CString(req.URL.String())
	defer C.free(unsafe.Pointer(raw))
	result := C.cageSystemProxy(raw)
	defer C.free(unsafe.Pointer(result.url))
	if err := req.Context().Err(); err != nil {
		return nil, err
	}
	if result.failed != 0 {
		return nil, errors.New("无法解析主机系统代理或 PAC，请检查 Clash 等代理软件后重试；未切换直连")
	}
	if result.url == nil {
		return nil, nil
	}
	return proxyURL(C.GoString(result.url))
}
