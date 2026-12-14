package exitpolicy

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

type locationTransport func(*http.Request) (*http.Response, error)

func (f locationTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

const validLocationJSON = `{"ip":"8.8.8.8","country":"US","country_name":"United States","country_code":"US","timezone":"America/Los_Angeles"}`

func TestLocationTimeouts(t *testing.T) {
	for _, tc := range []struct {
		name        string
		deadline    time.Duration
		before      time.Duration
		lastWorks   bool
		wantElapsed time.Duration
		wantCalls   int
		wantError   error
	}{
		// Staggered concurrent racing launches providers at 0s, 1s, 2s, 3s, 4s
		// with an 8s per-provider timeout and 12s overall budget.
		{name: "last provider succeeds after four stalled providers", lastWorks: true, wantElapsed: 11 * time.Second, wantCalls: 5},
		{name: "all providers time out within overall budget", wantElapsed: 12 * time.Second, wantCalls: 5},
		{name: "caller deadline stops further providers", deadline: 2500 * time.Millisecond, wantElapsed: 2500 * time.Millisecond, wantCalls: 3, wantError: context.DeadlineExceeded},
		// A monitoring round also spends part of its budget on exit sampling;
		// the last provider cannot extend the caller deadline.
		{name: "spent monitoring budget interrupts available last provider", deadline: 15 * time.Second, before: 9 * time.Second, lastWorks: true, wantElapsed: 15 * time.Second, wantCalls: 5, wantError: context.DeadlineExceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				started := time.Now()
				ctx := context.Background()
				if tc.deadline != 0 {
					var cancel context.CancelFunc
					ctx, cancel = context.WithTimeout(ctx, tc.deadline)
					defer cancel()
				}
				time.Sleep(tc.before)
				var mu sync.Mutex
				var hosts []string
				client := &http.Client{Timeout: 8 * time.Second, Transport: locationTransport(func(r *http.Request) (*http.Response, error) {
					mu.Lock()
					hosts = append(hosts, r.URL.Host)
					mu.Unlock()
					if tc.lastWorks && r.URL.Host == "ipapi.co" {
						select {
						case <-time.After(7 * time.Second):
							return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(validLocationJSON))}, nil
						case <-r.Context().Done():
							return nil, r.Context().Err()
						}
					}
					<-r.Context().Done()
					return nil, r.Context().Err()
				})}
				loc, err := Lookup(ctx, client, net.ParseIP("8.8.8.8"))
				wantHosts := []string{"ipwho.is", "api.ip.sb", "ipwhois.app", "get.geojs.io", "ipapi.co"}
				mu.Lock()
				gotHosts := append([]string(nil), hosts...)
				mu.Unlock()
				if !slices.Equal(gotHosts, wantHosts[:tc.wantCalls]) {
					t.Fatalf("unexpected fallback requests: %v, want %v", gotHosts, wantHosts[:tc.wantCalls])
				}
				if elapsed := time.Since(started); elapsed != tc.wantElapsed {
					t.Fatalf("lookup used %v, want %v", elapsed, tc.wantElapsed)
				}
				switch {
				case tc.wantError != nil:
					if !errors.Is(err, tc.wantError) || loc != (Location{}) {
						t.Fatalf("caller deadline returned location=%+v, error=%v", loc, err)
					}
				case tc.lastWorks:
					if err != nil || loc.IP != "8.8.8.8" || loc.CountryCode != "US" || loc.Timezone != "America/Los_Angeles" {
						t.Fatalf("last provider did not recover the lookup: %+v, %v", loc, err)
					}
				default:
					if err == nil || loc != (Location{}) {
						t.Fatalf("timed-out providers returned location=%+v, error=%v", loc, err)
					}
					for _, host := range []string{"ipwho.is", "IP.SB", "ipwhois.app", "GeoJS", "ipapi.co"} {
						if !strings.Contains(err.Error(), host+"：连接失败或超时") {
							t.Fatalf("missing sanitized timeout for %s: %v", host, err)
						}
					}
				}
			})
		})
	}
}

func TestLocationConcurrentRaceCancelsRemainingProviders(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		started := time.Now()
		var firstCanceled atomic.Bool
		var callCount atomic.Int32
		client := &http.Client{Transport: locationTransport(func(r *http.Request) (*http.Response, error) {
			callCount.Add(1)
			if r.URL.Host == "api.ip.sb" {
				// Second provider answers shortly after stagger launch.
				select {
				case <-time.After(150 * time.Millisecond):
					return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(validLocationJSON))}, nil
				case <-r.Context().Done():
					return nil, r.Context().Err()
				}
			}
			// First provider stalls indefinitely until canceled.
			<-r.Context().Done()
			if r.URL.Host == "ipwho.is" {
				firstCanceled.Store(true)
			}
			return nil, r.Context().Err()
		})}
		loc, err := Lookup(context.Background(), client, net.ParseIP("8.8.8.8"))
		if err != nil || loc.CountryCode != "US" {
			t.Fatalf("concurrent race failed: loc=%+v err=%v", loc, err)
		}
		if elapsed := time.Since(started); elapsed != 1150*time.Millisecond {
			t.Fatalf("expected race to complete at 1150ms, took %v", elapsed)
		}
		if !firstCanceled.Load() {
			t.Fatal("stalled first provider was not canceled after second provider succeeded")
		}
		if got := callCount.Load(); got != 2 {
			t.Fatalf("expected only 2 providers launched before success, got %d", got)
		}
	})
}

func TestLocationFastFailureAdvancesImmediatelyWithoutStaggerWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		started := time.Now()
		client := &http.Client{Transport: locationTransport(func(r *http.Request) (*http.Response, error) {
			if r.URL.Host == "ipapi.co" {
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(validLocationJSON))}, nil
			}
			return &http.Response{StatusCode: http.StatusTooManyRequests, Body: io.NopCloser(strings.NewReader("rate-limited-raw-secret"))}, nil
		})}
		loc, err := Lookup(context.Background(), client, net.ParseIP("8.8.8.8"))
		if err != nil || loc.CountryCode != "US" {
			t.Fatalf("expected fast failover to ipapi.co, got loc=%+v err=%v", loc, err)
		}
		if elapsed := time.Since(started); elapsed >= lookupStaggerDelay {
			t.Fatalf("fast failures waited for stagger delay: %v", elapsed)
		}
	})
}

func TestLocationAllFailedSanitizesBodiesAndRefusesDirectFallback(t *testing.T) {
	client := &http.Client{Transport: locationTransport(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Host {
		case "ipwho.is":
			return &http.Response{StatusCode: http.StatusTooManyRequests, Body: io.NopCloser(strings.NewReader("secret-body-429"))}, nil
		case "api.ip.sb":
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"ip":"1.1.1.1","raw":"secret-body-mismatch"}`))}, nil
		default:
			return nil, errors.New("secret-transport-detail-192.168.1.5")
		}
	})}
	_, err := Lookup(context.Background(), client, net.ParseIP("8.8.8.8"))
	if err == nil {
		t.Fatal("expected failure when all providers fail")
	}
	msg := err.Error()
	for _, want := range []string{"ipwho.is：HTTP 429", "IP.SB：响应无效或 IP 不匹配", "ipwhois.app：连接失败或超时", "GeoJS：连接失败或超时", "ipapi.co：连接失败或超时", "未使用直连回退"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("error missing %q: %s", want, msg)
		}
	}
	for _, secret := range []string{"secret-body", "secret-transport", "192.168.1.5"} {
		if strings.Contains(msg, secret) {
			t.Fatalf("error leaked untrusted detail %q: %s", secret, msg)
		}
	}
}

func TestLocationRequestsDoNotSendProjectIdentity(t *testing.T) {
	requests := make(chan *http.Request, 5)
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.Clone(context.Background())
		if r.Host != "ipapi.co" {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = io.WriteString(w, validLocationJSON)
	}))
	defer upstream.Close()
	endpoint, err := url.Parse(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	transport := upstream.Client().Transport
	client := &http.Client{Transport: locationTransport(func(r *http.Request) (*http.Response, error) {
		forward := r.Clone(r.Context())
		forward.Host = r.URL.Host
		forward.URL.Scheme, forward.URL.Host = endpoint.Scheme, endpoint.Host
		return transport.RoundTrip(forward)
	})}
	if _, err := Lookup(context.Background(), client, net.ParseIP("8.8.8.8")); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"ipwho.is/8.8.8.8?fields=success,ip,country,country_code,region,region_code,city,timezone.id,connection.asn,connection.isp,connection.org",
		"api.ip.sb/geoip/8.8.8.8",
		"ipwhois.app/json/8.8.8.8",
		"get.geojs.io/v1/ip/geo/8.8.8.8.json",
		"ipapi.co/8.8.8.8/json/",
	} {
		select {
		case r := <-requests:
			if got := r.Host + r.URL.RequestURI(); got != want || r.Method != http.MethodGet {
				t.Fatalf("unexpected provider request: %s %s", r.Method, got)
			}
			if r.UserAgent() != "Go-http-client/1.1" || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" || r.Header.Get("Proxy-Authorization") != "" {
				t.Fatalf("provider received project identity or credentials: %v", r.Header)
			}
		default:
			t.Fatal("provider did not receive request", want)
		}
	}
}
