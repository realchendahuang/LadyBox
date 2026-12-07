package remote

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"sync"
	"syscall"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// Session represents an authenticated loopback connection to the local controller.
type Session struct {
	Manifest  core.PublicManifest
	Client    *http.Client
	Transport http.RoundTripper
	Context   context.Context
	Origin    string
	close     func() error
}

// Close closes idle transport connections and cancels the session context.
func (s *Session) Close() error {
	if s == nil || s.close == nil {
		return nil
	}
	return s.close()
}

// LocalSession attaches the gateway to a local controller after its launch ticket
// has been exchanged. Closing it only closes this view.
func LocalSession(ctx context.Context, origin string, manifest core.PublicManifest, jar http.CookieJar) (*Session, error) {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "http" || u.Hostname() != "localhost" || u.Port() == "" || u.User != nil || origin != "http://"+u.Host || jar == nil || len(jar.Cookies(u)) == 0 {
		return nil, errors.New("本机控制服务会话无效")
	}
	endpoint := net.JoinHostPort("127.0.0.1", u.Port())
	dial := &net.Dialer{Timeout: 5 * time.Second}
	life, cancel := context.WithCancel(ctx)
	base := &http.Transport{
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       time.Minute,
		ResponseHeaderTimeout: 30 * time.Second,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			if network != "tcp" || address != u.Host {
				return nil, errors.New("本机服务地址已改变")
			}
			conn, err := dial.DialContext(ctx, "tcp4", endpoint)
			if errors.Is(err, syscall.ECONNREFUSED) {
				cancel()
			}
			return conn, err
		},
	}
	bound := &sessionTransport{base: base, jar: jar, origin: origin, ctx: life}
	transport := localViewTransport{bound}
	s := &Session{Manifest: manifest, Origin: origin, Context: life, Transport: transport}
	var once sync.Once
	s.close = func() error {
		once.Do(func() { cancel(); base.CloseIdleConnections() })
		return nil
	}
	bound.invalidate = s.Close
	s.Client = &http.Client{
		Transport:     transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("本机服务重定向已拒绝") },
	}
	context.AfterFunc(life, func() { _ = s.Close() })
	return s, nil
}

type localViewTransport struct{ base *sessionTransport }

func (t localViewTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	req := r.Clone(r.Context())
	req.Header.Set(core.ConnectionHeader, "local")
	return t.base.RoundTrip(req)
}

type sessionTransport struct {
	base       *http.Transport
	jar        http.CookieJar
	origin     string
	ctx        context.Context
	invalidate func() error
}

func (t *sessionTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if request.URL.Scheme+"://"+request.URL.Host != t.origin || request.URL.User != nil {
		return nil, errors.New("拒绝访问本机声明之外的服务")
	}
	if err := t.ctx.Err(); err != nil {
		return nil, errors.New("本机工作台连接已断开")
	}
	ctx, cancel := context.WithCancel(request.Context())
	stop := context.AfterFunc(t.ctx, cancel)
	finish := func() { stop(); cancel() }
	req := request.Clone(ctx)
	req.Header = request.Header.Clone()
	req.Host = req.URL.Host
	req.Header.Del("Cookie")
	req.Header.Del("Authorization")
	req.Header.Del("Proxy-Authorization")
	req.Header.Del("Idempotency-Key")
	req.Header.Del("X-Idempotency-Key")
	req.GetBody = nil
	req.Header.Set("Origin", t.origin)
	for _, cookie := range t.jar.Cookies(req.URL) {
		req.AddCookie(cookie)
	}
	response, err := t.base.RoundTrip(req)
	if err != nil {
		finish()
		return nil, errors.New("本机请求中断，请检查服务状态；已提交的操作不会自动重发")
	}
	if response.StatusCode == http.StatusUnauthorized {
		response.Body.Close()
		finish()
		if t.invalidate != nil {
			_ = t.invalidate()
		}
		return nil, errors.New("本机会话已失效，请重新连接并核对任务")
	}
	t.jar.SetCookies(req.URL, response.Cookies())
	response.Header.Del("Set-Cookie")
	if response.StatusCode >= 300 && response.StatusCode < 400 && response.Header.Get("Location") != "" {
		response.Body.Close()
		finish()
		return nil, errors.New("本机服务重定向已拒绝")
	}
	if rw, ok := response.Body.(io.ReadWriteCloser); ok {
		wrapped := &cancelReadWriteCloser{ReadWriteCloser: rw}
		stopClose := context.AfterFunc(ctx, func() { _ = wrapped.closeUnderlying() })
		wrapped.finish = func() {
			stopClose()
			finish()
		}
		response.Body = wrapped
	} else {
		response.Body = &cancelReadCloser{ReadCloser: response.Body, finish: finish}
	}
	return response, nil
}

type cancelReadCloser struct {
	io.ReadCloser
	finish func()
	once   sync.Once
}

func (b *cancelReadCloser) Read(p []byte) (int, error) {
	n, e := b.ReadCloser.Read(p)
	if e != nil {
		b.once.Do(b.finish)
	}
	return n, e
}

func (b *cancelReadCloser) Close() error {
	err := b.ReadCloser.Close()
	b.once.Do(b.finish)
	return err
}

type cancelReadWriteCloser struct {
	io.ReadWriteCloser
	finish    func()
	closeOnce sync.Once
	closeErr  error
	finOnce   sync.Once
}

func (b *cancelReadWriteCloser) closeUnderlying() error {
	b.closeOnce.Do(func() {
		b.closeErr = b.ReadWriteCloser.Close()
	})
	return b.closeErr
}

func (b *cancelReadWriteCloser) Read(p []byte) (int, error) {
	n, e := b.ReadWriteCloser.Read(p)
	if e != nil {
		b.finOnce.Do(b.finish)
	}
	return n, e
}

func (b *cancelReadWriteCloser) Close() error {
	err := b.closeUnderlying()
	b.finOnce.Do(b.finish)
	return err
}
