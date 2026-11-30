package appupdate

import (
	"context"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/hostproxy"
)

// Application maintenance follows host proxy settings first. The managed route
// is opened only after a host connection failure; HTTP errors retain their
// original meaning, including release absence and update-source rate limits.
func updateClient(configPath string) *http.Client {
	return updateHTTPClient(&updateTransport{
		host: hostproxy.NewTransport(), hostTimeout: 12 * time.Second,
		openManaged: func(ctx context.Context) (*http.Client, error) { return managedClient(ctx, configPath) },
	})
}

func updateHTTPClient(transport http.RoundTripper) *http.Client {
	// No overall deadline: metadata requests carry a context deadline and the
	// archive transfer is bounded by its stall watchdog instead.
	return &http.Client{Transport: transport, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if len(via) >= 5 || !allowedURL(r.URL, true) {
			return errors.New("更新下载重定向被拒绝")
		}
		return nil
	}}
}

type updateTransport struct {
	host        http.RoundTripper
	hostTimeout time.Duration
	openManaged func(context.Context) (*http.Client, error)

	mu      sync.Mutex
	openMu  sync.Mutex
	managed *http.Client
}

func (t *updateTransport) cachedManaged() *http.Client {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.managed
}

func (t *updateTransport) invalidateManaged(failed *http.Client) {
	t.mu.Lock()
	if t.managed == failed {
		t.managed = nil
	}
	t.mu.Unlock()
}

func (t *updateTransport) getManaged(ctx context.Context) (*http.Client, error) {
	if m := t.cachedManaged(); m != nil {
		return m, nil
	}
	t.openMu.Lock()
	defer t.openMu.Unlock()
	if m := t.cachedManaged(); m != nil {
		return m, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m, err := t.openManaged(ctx)
	if err != nil {
		return nil, err
	}
	if m == nil {
		return nil, errors.New("更新代理客户端不可用")
	}
	t.mu.Lock()
	t.managed = m
	t.mu.Unlock()
	return m, nil
}

func (t *updateTransport) roundTripManaged(m *http.Client, req *http.Request) (*http.Response, error) {
	transport := m.Transport
	if transport == nil {
		transport = http.DefaultTransport
	}
	resp, err := transport.RoundTrip(req)
	if err != nil && req.Context().Err() == nil {
		t.invalidateManaged(m)
	}
	return resp, err
}

func (t *updateTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if err := req.Context().Err(); err != nil {
		return nil, err
	}
	// Once this transport has switched to the managed proxy, reuse it directly
	// on subsequent redirects and retries instead of waiting another hostTimeout.
	if managed := t.cachedManaged(); managed != nil {
		return t.roundTripManaged(managed, req)
	}
	// Bound connection and response-header time without limiting a healthy
	// archive transfer. Cancelling the caller must never start a second route.
	ctx, cancel := context.WithCancel(req.Context())
	timer := time.AfterFunc(t.hostTimeout, cancel)
	resp, err := t.host.RoundTrip(req.Clone(ctx))
	stopped := timer.Stop()
	if err == nil && stopped && ctx.Err() == nil {
		resp.Body = &routeBody{ReadCloser: resp.Body, cancel: cancel}
		return resp, nil
	}
	cancel()
	if resp != nil && resp.Body != nil {
		resp.Body.Close()
	}
	if err := req.Context().Err(); err != nil {
		return nil, err
	}
	managed, managedErr := t.getManaged(req.Context())
	if managedErr != nil {
		if req.Context().Err() != nil {
			return nil, req.Context().Err()
		}
		return nil, &networkUnavailableError{managedErr}
	}
	return t.roundTripManaged(managed, req)
}

func (t *updateTransport) CloseIdleConnections() {
	if closer, ok := t.host.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
	if managed := t.cachedManaged(); managed != nil {
		managed.CloseIdleConnections()
	}
}

type routeBody struct {
	io.ReadCloser
	cancel context.CancelFunc
}

type networkUnavailableError struct{ cause error }

func (e *networkUnavailableError) Error() string {
	return "主机网络无法连接更新源，LadyBox 代理也不可用：" + e.cause.Error()
}
func (e *networkUnavailableError) Unwrap() error { return e.cause }

func (b *routeBody) Close() error {
	defer b.cancel()
	return b.ReadCloser.Close()
}
