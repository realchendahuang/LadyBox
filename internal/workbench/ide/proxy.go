package ide

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	pureCSSPath                 = "/__ladybox/pure.css"
	chromeJSPath                = "/__ladybox/chrome.js"
	modeAPIPath                 = "/__ladybox/mode"
	pureCSSLinkTag              = `<link rel="stylesheet" href="/__ladybox/pure.css">`
	chromeScriptTag             = `<script src="/__ladybox/chrome.js"></script>`
	codeServerSessionCookieName = "code-server-session"
	maxHTMLInject               = 4 << 20
	maxChromeJSRewrite          = 1 << 20
)

var chromeJSParentOriginPattern = regexp.MustCompile(`(?m)^([ \t]*var[ \t]+parentOrigin[ \t]*=[ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')([ \t]*;)`)

const pureChromeCSS = `/* LadyBox Chrome-less Pure Claude Mode */
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.activitybar,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.sidebar,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.auxiliarybar,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.statusbar,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.titlebar,
html:not([data-ladybox-mode="ide"]) .monaco-workbench.nopanel .part.panel,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .menubar,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .breadcrumbs-control {
  display: none !important;
  height: 0 !important;
  width: 0 !important;
  min-height: 0 !important;
  min-width: 0 !important;
  overflow: hidden !important;
  pointer-events: none !important;
}
/* Collapse VS Code's top-level vertical split-view slots reserved for .part.titlebar,
   .part.statusbar, and (when closed) .part.panel, and pull .part.editor up to
   top: 0 / height: 100% when the built-in terminal panel is closed (.nopanel).
   When the user opens VS Code's built-in terminal in pure mode, .nopanel is removed
   and VS Code's native vertical split-view lays out editor + terminal cleanly. */
html:not([data-ladybox-mode="ide"]) .monaco-workbench .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(> .part.titlebar),
html:not([data-ladybox-mode="ide"]) .monaco-workbench .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(> .part.statusbar),
html:not([data-ladybox-mode="ide"]) .monaco-workbench.nopanel .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(> .part.panel) {
  display: none !important;
  height: 0 !important;
  min-height: 0 !important;
  overflow: hidden !important;
  pointer-events: none !important;
}
html:not([data-ladybox-mode="ide"]) .monaco-workbench.nopanel .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(.part.editor),
html:not([data-ladybox-mode="ide"]) .monaco-workbench.nopanel .part.editor .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:only-child {
  top: 0 !important;
  height: 100% !important;
}
html:not([data-ladybox-mode="ide"]) .monaco-workbench .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(.part.editor)::before {
  display: none !important;
}
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor > .content {
  height: 100% !important;
}
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor .editor-group-container:not(.empty) {
  display: flex !important;
  flex-direction: column !important;
  height: 100% !important;
}
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor .editor-group-container:not(.empty) > .title {
  flex: 0 0 auto !important;
}
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor .editor-group-container:not(.empty) > .editor-container {
  flex: 1 1 0% !important;
  height: auto !important;
  min-height: 0 !important;
}
/* Hide the editor group title bar whenever only a single editor group exists in pure mode,
   and always hide the primary (first/left) Claude group title bar during horizontal splits
   so single-group chat and split left-hand Claude never show duplicate title/close bars while
   right-hand file/Diff panes display full multi-tab strips and close buttons. */
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor:not(:has(.split-view-view:not(:only-child))) .split-view-view:only-child .editor-group-container > .title,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor .monaco-split-view2.horizontal > .monaco-scrollable-element > .split-view-container > .split-view-view:first-child:not(:has(.monaco-split-view2)) .editor-group-container > .title {
  display: none !important;
  height: 0 !important;
  min-height: 0 !important;
  overflow: hidden !important;
  pointer-events: none !important;
}
`

const ideChromeCSS = "/* LadyBox IDE Mode: full VS Code chrome enabled */\n"

func buildChromeJS(initialMode, wbOrigin string) string {
	mode := ModePure
	if initialMode == ModeIDE {
		mode = ModeIDE
	}
	return `(function(){
var mode=` + strconv.Quote(mode) + `;
var parentOrigin=` + strconv.Quote(wbOrigin) + `;
var pureLoaded=mode==="pure";
var readySent=false;
document.documentElement.dataset.ladyboxMode=mode;
function postToParent(msg){
  if(!parentOrigin||!window.parent||window.parent===window)return;
  try{window.parent.postMessage(msg,parentOrigin);}catch(_){}
}
function fireResize(){
  try{window.dispatchEvent(new Event("resize"));}catch(_){}
}
function notifyReady(){
  if(readySent)return;
  readySent=true;
  postToParent({type:"ladybox:ready",mode:mode,frameName:window.name||""});
}
function ensurePureCSS(){
  if(pureLoaded)return;
  var links=document.querySelectorAll('link[rel="stylesheet"]');
  for(var i=0;i<links.length;i++){
    var href=links[i].getAttribute("href")||"";
    if(href.indexOf("/__ladybox/pure.css")===0){
      links[i].setAttribute("href","/__ladybox/pure.css?mode=pure");
      pureLoaded=true;
      return;
    }
  }
  var el=document.createElement("link");
  el.rel="stylesheet";
  el.href="/__ladybox/pure.css?mode=pure";
  (document.head||document.documentElement).appendChild(el);
  pureLoaded=true;
}
function applyMode(next){
  if(next!=="pure"&&next!=="ide")return;
  if(next==="pure")ensurePureCSS();
  var changed=document.documentElement.dataset.ladyboxMode!==next;
  mode=next;
  document.documentElement.dataset.ladyboxMode=next;
  if(changed){
    fireResize();
    setTimeout(fireResize,150);
    setTimeout(fireResize,500);
  }
}
window.addEventListener("message",function(ev){
  if(parentOrigin&&ev.origin!==parentOrigin)return;
  var d=ev.data;
  if(d&&d.type==="ladybox:layoutMode"&&(d.mode==="pure"||d.mode==="ide")){
    applyMode(d.mode);
  }
});
var isMac=/Mac/i.test((navigator&&navigator.platform)||"");
window.addEventListener("keydown",function(ev){
  if(!ev||ev.isComposing)return;
  var primary=isMac?(ev.metaKey&&!ev.ctrlKey&&!ev.altKey):(ev.ctrlKey&&!ev.metaKey&&!ev.altKey);
  if(!primary)return;
  var k=(ev.key||"").toLowerCase();
  var action="";
  if(k==="n"&&!ev.shiftKey){
    action="newConversation";
  }else if(k==="b"&&!ev.shiftKey){
    action="toggleSidebar";
  }else if(k==="j"&&!ev.shiftKey){
    action="toggleTerminal";
  }else if(k==="e"&&ev.shiftKey){
    action="toggleIdeMode";
  }else if(k===","&&!ev.shiftKey){
    action="settings";
  }else if(k==="o"&&!ev.shiftKey){
    action="openProject";
  }else if(k==="enter"&&ev.shiftKey){
    action="newTerminal";
  }else if(mode==="pure"&&!ev.shiftKey&&!ev.altKey&&(k==="w"||k==="t")){
    action=k==="w"?"closeTab":"newTab";
  }
  if(!action)return;
  ev.preventDefault();
  if(typeof ev.stopImmediatePropagation==="function")ev.stopImmediatePropagation();
  ev.stopPropagation();
  if(!ev.repeat){
    postToParent({type:"ladybox:shortcut",action:action});
  }
},true);
var fetching=false;
function syncFromServer(){
  if(fetching)return;
  fetching=true;
  fetch("/__ladybox/mode",{credentials:"same-origin",cache:"no-store"})
    .then(function(r){return r.ok?r.json():null;})
    .then(function(d){if(d&&(d.mode==="pure"||d.mode==="ide"))applyMode(d.mode);})
    .catch(function(){})
    .finally(function(){fetching=false;});
}
function attachObserver(){
  var wb=document.querySelector(".monaco-workbench");
  if(!wb){setTimeout(attachObserver,120);return;}
  if(mode==="pure"){
    fireResize();
    setTimeout(function(){
      if(mode==="pure")fireResize();
      notifyReady();
    },150);
    setTimeout(function(){
      if(mode==="pure")fireResize();
    },500);
    setTimeout(function(){
      if(mode==="pure")fireResize();
    },1200);
  }else{
    setTimeout(notifyReady,120);
  }
  var lastNoStatus=wb.classList.contains("nostatusbar");
  new MutationObserver(function(){
    var cur=wb.classList.contains("nostatusbar");
    if(cur!==lastNoStatus){
      lastNoStatus=cur;
      syncFromServer();
    }
  }).observe(wb,{attributes:true,attributeFilter:["class"]});
}
if(document.readyState==="loading"){
  document.addEventListener("DOMContentLoaded",attachObserver,{once:true});
}else{
  attachObserver();
}
})();
`
}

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

		// 4. Serve dynamic pure/IDE toggle assets directly on non-relay listeners (or relay to workload).
		if !relayMode && r.Method == http.MethodGet && (r.URL.Path == pureCSSPath || r.URL.Path == chromeJSPath || r.URL.Path == modeAPIPath) {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Referrer-Policy", "no-referrer")
			w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
			w.Header().Set("Content-Security-Policy", rewriteFrameAncestorsCSP("", wbOrigin, ideOrigin))
			switch r.URL.Path {
			case pureCSSPath:
				w.Header().Set("Content-Type", "text/css; charset=utf-8")
				reqMode := r.URL.Query().Get("mode")
				if reqMode == ModePure || (reqMode != ModeIDE && s.mode() != ModeIDE) {
					_, _ = io.WriteString(w, pureChromeCSS)
				} else {
					_, _ = io.WriteString(w, ideChromeCSS)
				}
			case chromeJSPath:
				w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
				_, _ = io.WriteString(w, buildChromeJS(s.mode(), wbOrigin))
			case modeAPIPath:
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				_, _ = io.WriteString(w, `{"mode":`+strconv.Quote(s.mode())+`}`)
			}
			return
		}

		var (
			target          *url.URL
			transport       http.RoundTripper
			guestAuthCookie string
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
				writeIDEError(w, http.StatusBadGateway, "ide_upstream_invalid", "隔离环境 IDE 地址无效")
				return
			}
			target = u
			guestAuthCookie = s.ensureGuestAuthCookie(r.Context())
			transport = &codeServerAuthRoundTripper{svc: s, base: s.guestTransport}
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
					if guestAuthCookie != "" {
						p.Out.AddCookie(&http.Cookie{
							Name:  codeServerSessionCookieName,
							Value: guestAuthCookie,
						})
					}
				}
				if p.In.Method == http.MethodGet && (p.In.URL.Path == "/" || (relayMode && p.In.URL.Path == chromeJSPath)) {
					p.Out.Header.Set("Accept-Encoding", "identity")
				}
			},
			ModifyResponse: func(resp *http.Response) error {
				resp.Header.Del("Set-Cookie")
				resp.Header.Del("X-Frame-Options")
				resp.Header.Set("X-Content-Type-Options", "nosniff")
				resp.Header.Set("Referrer-Policy", "no-referrer")
				resp.Header.Set("Cross-Origin-Resource-Policy", "same-origin")
				resp.Header.Set("Content-Security-Policy", rewriteFrameAncestorsCSP(resp.Header.Get("Content-Security-Policy"), wbOrigin, ideOrigin))

				if relayMode {
					if loc := resp.Header.Get("Location"); loc != "" {
						if rewritten, ok := rewriteRedirectLocation(loc, sess.UpstreamOrigin, ideOrigin); ok {
							resp.Header.Set("Location", rewritten)
						}
					}
					if resp.StatusCode == http.StatusOK &&
						resp.Request != nil &&
						resp.Request.Method == http.MethodGet &&
						resp.Request.URL.Path == chromeJSPath {
						if err := rewriteChromeJSParentOriginResponse(resp, wbOrigin); err != nil {
							return err
						}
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
				writeIDEError(rw, http.StatusBadGateway, "ide_unreachable", "隔离环境 IDE 服务连接中断")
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
			writeIDEError(w, http.StatusBadGateway, "ide_gateway_exchange_failed", "无法建立隔离环境 IDE 会话")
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
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	w.Header().Set("Content-Security-Policy", rewriteFrameAncestorsCSP("", wbOrigin, ideOrigin))
	http.Redirect(w, r, targetURL, http.StatusFound)
}

func rewriteRedirectLocation(loc, upstreamOrigin, ideOrigin string) (string, bool) {
	if loc == "" || upstreamOrigin == "" || ideOrigin == "" {
		return "", false
	}
	locURL, err := url.Parse(loc)
	if err != nil || !locURL.IsAbs() || locURL.User != nil {
		return "", false
	}
	upURL, err := url.Parse(upstreamOrigin)
	if err != nil || !upURL.IsAbs() || upURL.User != nil {
		return "", false
	}
	ideURL, err := url.Parse(ideOrigin)
	if err != nil || !ideURL.IsAbs() || ideURL.User != nil {
		return "", false
	}
	if !strings.EqualFold(locURL.Scheme, upURL.Scheme) || !strings.EqualFold(locURL.Host, upURL.Host) {
		return "", false
	}
	rewritten := *locURL
	rewritten.Scheme = ideURL.Scheme
	rewritten.Host = ideURL.Host
	return rewritten.String(), true
}

type codeServerAuthRoundTripper struct {
	svc  *Service
	base http.RoundTripper
}

func (rt *codeServerAuthRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	resp, err := rt.base.RoundTrip(req)
	if err != nil || !isCodeServerAuthReject(resp) {
		return resp, err
	}
	stale := requestCookieValue(req, codeServerSessionCookieName)
	fresh := rt.svc.refreshGuestAuthCookie(req.Context(), stale)
	if fresh == "" || fresh == stale {
		return resp, nil
	}
	if req.Body != nil && req.Body != http.NoBody && req.GetBody == nil {
		return resp, nil
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()

	retryReq := req.Clone(req.Context())
	if req.GetBody != nil {
		body, bodyErr := req.GetBody()
		if bodyErr != nil {
			return nil, bodyErr
		}
		retryReq.Body = body
	}
	retryReq.Header.Del("Cookie")
	retryReq.AddCookie(&http.Cookie{
		Name:  codeServerSessionCookieName,
		Value: fresh,
	})
	return rt.base.RoundTrip(retryReq)
}

func isCodeServerAuthReject(resp *http.Response) bool {
	if resp == nil {
		return false
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return true
	}
	if resp.StatusCode == http.StatusFound {
		return isCodeServerLoginLocation(resp.Header.Get("Location"))
	}
	return false
}

func isCodeServerLoginLocation(loc string) bool {
	trimmed := strings.TrimSpace(loc)
	if trimmed == "" {
		return false
	}
	if idx := strings.IndexByte(trimmed, '?'); idx >= 0 {
		trimmed = trimmed[:idx]
	}
	return trimmed == "/login" || trimmed == "./login" || strings.HasSuffix(trimmed, "/login")
}

func requestCookieValue(req *http.Request, name string) string {
	if req == nil {
		return ""
	}
	ck, err := req.Cookie(name)
	if err != nil {
		return ""
	}
	return ck.Value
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
	injected := pureCSSLinkTag + chromeScriptTag
	lower := bytes.ToLower(html)
	idx := bytes.Index(lower, []byte("</head>"))
	if idx >= 0 {
		out := make([]byte, 0, len(html)+len(injected)+1)
		out = append(out, html[:idx]...)
		out = append(out, injected...)
		out = append(out, html[idx:]...)
		return out, true
	}
	idx = bytes.Index(lower, []byte("</body>"))
	if idx >= 0 {
		out := make([]byte, 0, len(html)+len(injected)+1)
		out = append(out, html[:idx]...)
		out = append(out, injected...)
		out = append(out, html[idx:]...)
		return out, true
	}
	return html, false
}

func rewriteChromeJSParentOriginResponse(resp *http.Response, wbOrigin string) error {
	origBody := resp.Body
	if origBody == nil {
		return nil
	}
	encoding := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Encoding")))
	var (
		reader     io.Reader = origBody
		decompClos io.Closer
	)
	switch encoding {
	case "", "identity":
	case "gzip":
		gr, err := gzip.NewReader(origBody)
		if err != nil {
			_ = origBody.Close()
			return err
		}
		reader = gr
		decompClos = gr
	case "deflate":
		zr, err := zlib.NewReader(origBody)
		if err != nil {
			_ = origBody.Close()
			return err
		}
		reader = zr
		decompClos = zr
	default:
		return nil
	}

	buf, err := io.ReadAll(io.LimitReader(reader, maxChromeJSRewrite+1))
	if err != nil {
		if decompClos != nil {
			_ = decompClos.Close()
		}
		_ = origBody.Close()
		return err
	}
	if len(buf) > maxChromeJSRewrite {
		if decompClos != nil {
			_ = decompClos.Close()
			_ = origBody.Close()
			return errors.New("upstream chrome.js exceeds rewrite size limit")
		}
		resp.Body = struct {
			io.Reader
			io.Closer
		}{
			Reader: io.MultiReader(bytes.NewReader(buf), origBody),
			Closer: origBody,
		}
		return nil
	}
	if decompClos != nil {
		if closeErr := decompClos.Close(); closeErr != nil {
			_ = origBody.Close()
			return closeErr
		}
	}
	_ = origBody.Close()

	updated, _ := replaceChromeJSParentOrigin(buf, wbOrigin)
	resp.Body = io.NopCloser(bytes.NewReader(updated))
	resp.ContentLength = int64(len(updated))
	resp.Header.Set("Content-Length", strconv.Itoa(len(updated)))
	resp.Header.Del("Content-Encoding")
	resp.Header.Del("Transfer-Encoding")
	return nil
}

func replaceChromeJSParentOrigin(js []byte, wbOrigin string) ([]byte, bool) {
	loc := chromeJSParentOriginPattern.FindSubmatchIndex(js)
	if loc == nil {
		return js, false
	}
	quoted := strconv.Quote(wbOrigin)
	out := make([]byte, 0, len(js)+len(quoted))
	out = append(out, js[:loc[3]]...)
	out = append(out, quoted...)
	out = append(out, js[loc[4]:]...)
	return out, true
}

func writeIDEError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, `{"code":`+strconv.Quote(code)+`,"error":`+strconv.Quote(message)+`}`)
}
