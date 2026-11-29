package ide

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	pureCSSPath    = "/__ladybox/pure.css"
	pureCSSLinkTag = `<link rel="stylesheet" href="/__ladybox/pure.css">`
	maxHTMLInject  = 4 << 20
)

const pureChromeCSS = `/* LadyBox Chrome-less Pure Claude Mode */
.monaco-workbench .part.activitybar,
.monaco-workbench .part.sidebar,
.monaco-workbench .part.auxiliarybar,
.monaco-workbench .part.statusbar,
.monaco-workbench .part.titlebar,
.monaco-workbench .part.panel,
.monaco-workbench .menubar,
.monaco-workbench .tabs-and-actions-container,
.monaco-workbench .breadcrumbs-control,
.monaco-workbench .part.editor > .content .editor-group-container > .title {
  display: none !important;
  height: 0 !important;
  width: 0 !important;
  min-height: 0 !important;
  min-width: 0 !important;
  overflow: hidden !important;
  pointer-events: none !important;
}
.monaco-workbench .part.editor > .content,
.monaco-workbench .part.editor > .content .editor-group-container,
.monaco-workbench .part.editor > .content .editor-container {
  top: 0 !important;
  left: 0 !important;
  right: 0 !important;
  bottom: 0 !important;
  width: 100% !important;
  height: 100% !important;
}
`

const ideChromeCSS = "/* LadyBox IDE Mode: full VS Code chrome enabled */\n"

// ProxyHandler returns the standalone HTTP/WebSocket handler bound strictly to localhost:<ide_port>.
func (s *Service) ProxyHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ideOrigin, _, wbOrigin := s.originAndPort()
		expectedHost := s.expectedIDEHost()
		if expectedHost == "" || r.Host != expectedHost {
			writeIDEError(w, http.StatusForbidden, "host_refused", "Host refused")
			return
		}

		// 1. Single-use ticket bootstrap (?ticket=...).
		if r.Method == http.MethodGet {
			if rawTicket := r.URL.Query().Get("ticket"); rawTicket != "" {
				s.handleTicketRedemption(w, r, rawTicket, ideOrigin, wbOrigin)
				return
			}
		}

		// 2. Authenticate all subsequent requests via HttpOnly localhost:<ide_port> cookie.
		cookieName := s.cookieName()
		ck, err := r.Cookie(cookieName)
		if err != nil {
			writeIDEError(w, http.StatusUnauthorized, "ide_session_required", "IDE 会话无效或已过期")
			return
		}
		sess, ok := s.lookupSession(ck.Value)
		if !ok {
			writeIDEError(w, http.StatusUnauthorized, "ide_session_required", "IDE 会话无效或已过期")
			return
		}

		// 3. Reject cross-origin WebSocket upgrades and non-GET/HEAD requests.
		isWS := strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
		if isWS || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
			if r.Header.Get("Origin") != ideOrigin {
				writeIDEError(w, http.StatusForbidden, "origin_refused", "Origin refused")
				return
			}
		}

		relayMode := sess.UpstreamOrigin != "" && sess.UpstreamCookie != nil

		// 4. Serve dynamic pure/IDE toggle CSS directly on non-relay listeners (or relay to workload).
		if !relayMode && r.Method == http.MethodGet && r.URL.Path == pureCSSPath {
			w.Header().Set("Content-Type", "text/css; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Referrer-Policy", "no-referrer")
			w.Header().Set("Content-Security-Policy", rewriteFrameAncestorsCSP("", wbOrigin, ideOrigin))
			if s.mode() == ModeIDE {
				_, _ = io.WriteString(w, ideChromeCSS)
			} else {
				_, _ = io.WriteString(w, pureChromeCSS)
			}
			return
		}

		var (
			target    *url.URL
			transport http.RoundTripper
		)
		if relayMode {
			u, parseErr := url.Parse(sess.UpstreamOrigin)
			if parseErr != nil || u.Scheme != "http" || u.Hostname() != "localhost" || u.Port() == "" {
				writeIDEError(w, http.StatusBadGateway, "ide_upstream_invalid", "IDE 转发地址无效")
				return
			}
			target = u
			transport = s.relayTransport
		} else {
			u, parseErr := url.Parse(s.guestBaseURL())
			if parseErr != nil {
				writeIDEError(w, http.StatusBadGateway, "ide_upstream_invalid", "客机 IDE 地址无效")
				return
			}
			target = u
			transport = s.guestTransport
		}

		proxy := &httputil.ReverseProxy{
			Transport:     transport,
			FlushInterval: -1,
			Rewrite: func(p *httputil.ProxyRequest) {
				p.SetURL(target)
				// RFC 6265 shares cookies across ports on localhost. Never forward
				// workbench or browser-side cookies to guest code-server or upstream.
				p.Out.Header.Del("Cookie")
				if relayMode {
					p.Out.Host = target.Host
					p.Out.Header.Set("Origin", sess.UpstreamOrigin)
					p.Out.AddCookie(sess.UpstreamCookie)
				} else {
					// Preserve localhost:<ide_port> Host so code-server origin checks match.
					p.Out.Host = p.In.Host
				}
				if p.In.Method == http.MethodGet && p.In.URL.Path == "/" {
					p.Out.Header.Set("Accept-Encoding", "identity")
				}
			},
			ModifyResponse: func(resp *http.Response) error {
				resp.Header.Del("Set-Cookie")
				resp.Header.Del("X-Frame-Options")
				resp.Header.Set("X-Content-Type-Options", "nosniff")
				resp.Header.Set("Referrer-Policy", "no-referrer")
				resp.Header.Set("Content-Security-Policy", rewriteFrameAncestorsCSP(resp.Header.Get("Content-Security-Policy"), wbOrigin, ideOrigin))

				if relayMode {
					if loc := resp.Header.Get("Location"); strings.HasPrefix(loc, sess.UpstreamOrigin) {
						resp.Header.Set("Location", ideOrigin+strings.TrimPrefix(loc, sess.UpstreamOrigin))
					}
					return nil
				}

				if resp.StatusCode == http.StatusOK &&
					resp.Request != nil &&
					resp.Request.Method == http.MethodGet &&
					resp.Request.URL.Path == "/" &&
					isHTMLContentType(resp.Header.Get("Content-Type")) {
					if err := injectPureCSSIntoResponse(resp); err != nil {
						return err
					}
				}
				return nil
			},
			ErrorHandler: func(rw http.ResponseWriter, _ *http.Request, err error) {
				s.logger.Warn("ide reverse proxy error", slog.Any("err", err))
				writeIDEError(rw, http.StatusBadGateway, "ide_unreachable", "客机 IDE 服务连接中断")
			},
		}
		proxy.ServeHTTP(w, r)
	})
}

func (s *Service) handleTicketRedemption(w http.ResponseWriter, r *http.Request, rawTicket, ideOrigin, wbOrigin string) {
	ticket, ok := s.consumeTicket(rawTicket)
	if !ok {
		writeIDEError(w, http.StatusUnauthorized, "ide_ticket_invalid", "IDE 访问凭证无效或已过期")
		return
	}

	var upstreamCookie *http.Cookie
	if ticket.UpstreamTicketURL != "" {
		ck, err := s.exchangeGatewayUpstreamTicket(r.Context(), ticket.UpstreamOrigin, ticket.UpstreamTicketURL)
		if err != nil {
			s.logger.Warn("gateway upstream ide ticket exchange failed", slog.Any("err", err))
			writeIDEError(w, http.StatusBadGateway, "ide_gateway_exchange_failed", "无法建立客机 IDE 会话")
			return
		}
		upstreamCookie = ck
	}

	if ticket.Mode == ModePure || ticket.Mode == ModeIDE {
		_ = s.setMode(ticket.Mode, ticket.Project)
	} else if ticket.Project != "" {
		s.setActiveProject(ticket.Project)
	}

	sessionToken := s.createSession(ticket.UpstreamOrigin, upstreamCookie)
	http.SetCookie(w, &http.Cookie{
		Name:     s.cookieName(),
		Value:    sessionToken,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	})

	q := r.URL.Query()
	q.Del("ticket")
	if ticket.GuestFolder != "" {
		q.Set("folder", ticket.GuestFolder)
	}
	cleanPath := r.URL.Path
	if cleanPath == "" || !strings.HasPrefix(cleanPath, "/") || strings.HasPrefix(cleanPath, "//") || strings.Contains(cleanPath, "\\") {
		cleanPath = "/"
	}
	targetURL := cleanPath
	if encoded := q.Encode(); encoded != "" {
		targetURL += "?" + encoded
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", rewriteFrameAncestorsCSP("", wbOrigin, ideOrigin))
	http.Redirect(w, r, targetURL, http.StatusFound)
}

func (s *Service) exchangeGatewayUpstreamTicket(ctx context.Context, upstreamOrigin, upstreamTicketURL string) (*http.Cookie, error) {
	parsedOrigin, err := url.Parse(upstreamOrigin)
	if err != nil || parsedOrigin.Scheme != "http" || parsedOrigin.Hostname() != "localhost" || parsedOrigin.Port() == "" {
		return nil, errors.New("invalid upstream IDE origin")
	}
	parsedTicket, err := url.Parse(upstreamTicketURL)
	if err != nil || parsedTicket.Scheme+"://"+parsedTicket.Host != parsedOrigin.Scheme+"://"+parsedOrigin.Host || parsedTicket.User != nil {
		return nil, errors.New("upstream IDE ticket origin mismatch")
	}
	reqCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, upstreamTicketURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Origin", upstreamOrigin)

	client := &http.Client{
		Timeout:   5 * time.Second,
		Transport: s.relayTransport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusFound && resp.StatusCode != http.StatusOK {
		return nil, errors.New("upstream IDE ticket rejected")
	}
	for _, ck := range resp.Cookies() {
		if strings.HasPrefix(ck.Name, "cage_ide_session") && ck.Value != "" {
			return &http.Cookie{Name: ck.Name, Value: ck.Value}, nil
		}
	}
	return nil, errors.New("upstream IDE did not issue a session cookie")
}

func rewriteFrameAncestorsCSP(existing, wbOrigin, ideOrigin string) string {
	var allowed []string
	if wbOrigin != "" {
		allowed = append(allowed, wbOrigin)
	}
	if ideOrigin != "" && ideOrigin != wbOrigin {
		allowed = append(allowed, ideOrigin)
	}
	if len(allowed) == 0 {
		allowed = []string{"'self'"}
	}
	directive := "frame-ancestors " + strings.Join(allowed, " ")
	if strings.TrimSpace(existing) == "" {
		return directive
	}
	parts := strings.Split(existing, ";")
	kept := make([]string, 0, len(parts)+1)
	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed == "" {
			continue
		}
		lower := strings.ToLower(trimmed)
		if lower == "frame-ancestors" || strings.HasPrefix(lower, "frame-ancestors ") {
			continue
		}
		kept = append(kept, trimmed)
	}
	kept = append(kept, directive)
	return strings.Join(kept, "; ")
}

func isHTMLContentType(ct string) bool {
	ct = strings.ToLower(strings.TrimSpace(ct))
	if idx := strings.IndexByte(ct, ';'); idx >= 0 {
		ct = strings.TrimSpace(ct[:idx])
	}
	return ct == "text/html"
}

func injectPureCSSIntoResponse(resp *http.Response) error {
	origBody := resp.Body
	if origBody == nil {
		return nil
	}
	buf, err := io.ReadAll(io.LimitReader(origBody, maxHTMLInject+1))
	if err != nil {
		_ = origBody.Close()
		return err
	}
	if len(buf) > maxHTMLInject {
		// Pass through unmodified without buffering more into memory.
		resp.Body = struct {
			io.Reader
			io.Closer
		}{
			Reader: io.MultiReader(bytes.NewReader(buf), origBody),
			Closer: origBody,
		}
		return nil
	}
	_ = origBody.Close()

	updated, changed := injectPureCSSLink(buf)
	if !changed {
		updated = buf
	}
	resp.Body = io.NopCloser(bytes.NewReader(updated))
	resp.ContentLength = int64(len(updated))
	resp.Header.Set("Content-Length", strconv.Itoa(len(updated)))
	resp.Header.Del("Content-Encoding")
	resp.Header.Del("Transfer-Encoding")
	return nil
}

func injectPureCSSLink(html []byte) ([]byte, bool) {
	if bytes.Contains(html, []byte(pureCSSPath)) {
		return html, false
	}
	lower := bytes.ToLower(html)
	idx := bytes.Index(lower, []byte("</head>"))
	if idx >= 0 {
		out := make([]byte, 0, len(html)+len(pureCSSLinkTag)+1)
		out = append(out, html[:idx]...)
		out = append(out, pureCSSLinkTag...)
		out = append(out, html[idx:]...)
		return out, true
	}
	idx = bytes.Index(lower, []byte("</body>"))
	if idx >= 0 {
		out := make([]byte, 0, len(html)+len(pureCSSLinkTag)+1)
		out = append(out, html[:idx]...)
		out = append(out, pureCSSLinkTag...)
		out = append(out, html[idx:]...)
		return out, true
	}
	return html, false
}

func writeIDEError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, `{"code":`+strconv.Quote(code)+`,"error":`+strconv.Quote(message)+`}`)
}
