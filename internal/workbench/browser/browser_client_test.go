package browser

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestBrowserClientBoundsCompleteResponseAndRefusesRedirect(t *testing.T) {
	var redirected atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { redirected.Store(true) }))
	defer target.Close()
	guest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "127.0.0.1:18500" || r.Header.Get("Authorization") != "Bearer "+r.URL.Query().Get("token") {
			t.Error("browser destination or per-request credentials changed")
		}
		switch r.URL.Path {
		case "/exact":
			_, _ = io.WriteString(w, strings.Repeat("x", browserResponseLimit))
		case "/large":
			_, _ = io.WriteString(w, strings.Repeat("x", browserResponseLimit+1))
		case "/redirect":
			http.Redirect(w, r, target.URL, http.StatusFound)
		}
	}))
	defer guest.Close()
	client := localBrowserClient(t, context.Background(), guest)
	data, err := client.request(context.Background(), "first", http.MethodGet, "/exact?token=first", nil)
	if err != nil || len(data) != browserResponseLimit {
		t.Fatalf("exact response limit rejected: %d %v", len(data), err)
	}
	if data, err := client.request(context.Background(), "second", http.MethodGet, "/large?token=second", nil); err == nil || data != nil {
		t.Fatal("oversized response was silently truncated")
	}
	if _, err := client.request(context.Background(), "third", http.MethodGet, "/redirect?token=third", nil); err == nil || redirected.Load() {
		t.Fatal("browser redirect was followed")
	}
}

func TestBrowserClientCloseCancelsRequestsAndEvents(t *testing.T) {
	for _, stream := range []bool{false, true} {
		t.Run(fmt.Sprint("events=", stream), func(t *testing.T) {
			started, guestDone := make(chan struct{}), make(chan struct{})
			guest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.WriteString(w, ": ready\n\n")
				w.(http.Flusher).Flush()
				close(started)
				<-r.Context().Done()
				close(guestDone)
			}))
			defer guest.Close()
			client := localBrowserClient(t, context.Background(), guest)
			defer client.close()
			done := make(chan error, 1)
			go func() {
				if stream {
					body, err := client.events(context.Background(), "token")
					if err == nil {
						_, err = io.ReadAll(body)
						_ = body.Close()
					}
					done <- err
				} else {
					_, err := client.request(context.Background(), "token", http.MethodGet, "/tabs", nil)
					done <- err
				}
			}()
			select {
			case <-started:
			case <-time.After(3 * time.Second):
				t.Fatal("guest request did not start")
			}
			client.close()
			select {
			case err := <-done:
				if err == nil {
					t.Fatal("cancelled response appeared complete")
				}
			case <-time.After(3 * time.Second):
				t.Fatal("browser close did not release in-flight response")
			}
			select {
			case <-guestDone:
			case <-time.After(3 * time.Second):
				t.Fatal("guest subscription survived browser close")
			}
			if _, err := client.events(context.Background(), "later-token"); !errors.Is(err, context.Canceled) {
				t.Fatalf("closed browser accepted new subscription: %v", err)
			}
		})
	}
}

func TestBrowserSubscriptionCancellationKeepsClientUsable(t *testing.T) {
	guestDone := make(chan struct{})
	guest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/events" {
			_, _ = io.WriteString(w, `{"ok":true}`)
			return
		}
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(guestDone)
	}))
	defer guest.Close()
	lifetime, closeLifetime := context.WithCancel(context.Background())
	defer closeLifetime()
	client := localBrowserClient(t, lifetime, guest)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	body, err := client.events(ctx, "token")
	if err != nil {
		t.Fatal(err)
	}
	defer body.Close()
	cancel()
	select {
	case <-guestDone:
	case <-time.After(3 * time.Second):
		t.Fatal("cancelled subscription stayed connected")
	}
	if _, err := client.request(context.Background(), "next-token", http.MethodGet, "/health", nil); err != nil {
		t.Fatalf("closing a subscription closed the browser client: %v", err)
	}
	closeLifetime()
	if _, err := client.events(context.Background(), "token"); !errors.Is(err, context.Canceled) {
		t.Fatalf("browser accepted request after service lifetime ended: %v", err)
	}
}

type eofOnceRoundTripper struct {
	calls atomic.Int32
}

func (rt *eofOnceRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if rt.calls.Add(1) == 1 {
		return nil, io.EOF
	}
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     make(http.Header),
		Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
		Request:    req,
	}, nil
}

func TestBrowserClientRetriesVisibilityOnceOnEOF(t *testing.T) {
	rt := &eofOnceRoundTripper{}
	client := newBrowserClient(context.Background(), nil)
	defer client.close()
	client.http.Transport = rt

	data, err := client.request(context.Background(), "tok", http.MethodPost, "/visibility", []byte(`{"visible":true}`))
	if err != nil {
		t.Fatalf("expected /visibility to succeed on EOF retry, got %v", err)
	}
	if string(data) != `{"ok":true}` || rt.calls.Load() != 2 {
		t.Fatalf("unexpected retry result: data=%q calls=%d", string(data), rt.calls.Load())
	}

	// Non-idempotent POST endpoints must NOT retry on EOF.
	rt2 := &eofOnceRoundTripper{}
	client.http.Transport = rt2
	if _, err := client.request(context.Background(), "tok", http.MethodPost, "/new", []byte(`{}`)); err == nil || rt2.calls.Load() != 1 {
		t.Fatalf("expected non-/visibility POST not to retry on EOF, err=%v calls=%d", err, rt2.calls.Load())
	}
}
