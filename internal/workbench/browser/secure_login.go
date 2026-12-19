package browser

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	SecureLoginEventType = "secure_login_state"

	SecureLoginPhaseIdle       = "idle"
	SecureLoginPhaseInstalling = "installing"
	SecureLoginPhaseStarting   = "starting"
	SecureLoginPhaseReady      = "ready"
	SecureLoginPhaseError      = "error"

	SecureLoginSourceManual         = "manual"
	SecureLoginSourceOAuth          = "oauth"
	SecureLoginSourceGoogleFallback = "google_fallback"

	defaultSecureLoginIdleTimeout    = 15 * time.Minute
	defaultSecureLoginInstallTimeout = 5 * time.Minute
	defaultSecureLoginCmdTimeout     = 25 * time.Second
	secureLoginGuestBinary           = "/usr/local/libexec/ws-secure-browser"
)

// SecureLoginStatusResponse is the frozen cross-stack contract returned by
// /api/browser/secure-login* and emitted on Control WS as "secure_login_state".
type SecureLoginStatusResponse struct {
	Active         bool   `json:"active"`
	Phase          string `json:"phase"`
	Engine         string `json:"engine"`
	AccountID      string `json:"account_id"`
	URL            string `json:"url,omitempty"`
	Source         string `json:"source,omitempty"`
	OAuthCompleted bool   `json:"oauth_completed,omitempty"`
	Message        string `json:"message,omitempty"`
}

// SecureLoginOpenRequest is accepted by POST /api/browser/secure-login/open.
type SecureLoginOpenRequest struct {
	URL       string `json:"url,omitempty"`
	AccountID string `json:"account_id,omitempty"`
	Source    string `json:"source,omitempty"`
	Width     int    `json:"width,omitempty"`
	Height    int    `json:"height,omitempty"`
}

// SecureLoginCloseRequest is accepted by POST /api/browser/secure-login/close.
type SecureLoginCloseRequest struct {
	StopDisplay *bool `json:"stop_display,omitempty"`
}

// SecureLoginResizeRequest is accepted by POST /api/browser/secure-login/resize.
type SecureLoginResizeRequest struct {
	Width  int     `json:"width"`
	Height int     `json:"height"`
	Scale  float64 `json:"scale,omitempty"`
}

// SecureLoginResizeResponse is returned by POST /api/browser/secure-login/resize.
type SecureLoginResizeResponse struct {
	OK     bool `json:"ok"`
	Width  int  `json:"width"`
	Height int  `json:"height"`
}

type guestSecureBrowserStatus struct {
	OK               bool   `json:"ok,omitempty"`
	Installed        bool   `json:"installed"`
	DisplayInstalled bool   `json:"display_installed"`
	Engine           string `json:"engine"`
	Binary           string `json:"binary"`
	Running          bool   `json:"running"`
	PID              int    `json:"pid"`
	AccountID        string `json:"account_id"`
	DisplayActive    bool   `json:"display_active"`
	Error            string `json:"error,omitempty"`
}

type guestSecureBrowserResize struct {
	OK     bool   `json:"ok"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
	Error  string `json:"error,omitempty"`
}

type secureLoginController struct {
	opMu sync.Mutex

	mu          sync.Mutex
	state       SecureLoginStatusResponse
	loginID     string
	idleTimeout time.Duration
	idleTimer   *time.Timer
	generation  uint64
	closed      bool
}

func newSecureLoginController() *secureLoginController {
	return &secureLoginController{
		state: SecureLoginStatusResponse{
			Active:    false,
			Phase:     SecureLoginPhaseIdle,
			Engine:    "",
			AccountID: "default",
		},
		idleTimeout: defaultSecureLoginIdleTimeout,
	}
}

func (s *Service) secureLoginCtrl() *secureLoginController {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.secureLogin == nil {
		s.secureLogin = newSecureLoginController()
	}
	return s.secureLogin
}

// sanitizeSecureLoginOrigin strips all path/query/fragment/userinfo from rawURL
// and returns only scheme://host (or "about:blank"), ensuring OAuth code/state
// tokens are never exposed in HTTP responses or Control WS broadcasts.
func sanitizeSecureLoginOrigin(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return ""
	}
	if trimmed == "about:blank" {
		return "about:blank"
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return ""
	}
	return scheme + "://" + u.Host
}

func normalizeSecureLoginSource(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", SecureLoginSourceManual:
		return SecureLoginSourceManual, nil
	case SecureLoginSourceOAuth:
		return SecureLoginSourceOAuth, nil
	case SecureLoginSourceGoogleFallback:
		return SecureLoginSourceGoogleFallback, nil
	default:
		return "", fmt.Errorf("不支持的安全登录舱来源 %q", raw)
	}
}

func (s *Service) resolveSecureLoginAccount(raw string) (string, error) {
	id := strings.TrimSpace(raw)
	if id == "" {
		s.mu.Lock()
		proxy := s.hostProxy
		s.mu.Unlock()
		if proxy != nil {
			id = proxy.ActiveAccount()
		}
		if id == "" {
			id = "default"
		}
		return id, nil
	}
	if id != "default" && !core.ValidClaudeID(id) {
		return "", errors.New("无效的账号标识")
	}
	return id, nil
}

func parseLastJSONLine(raw []byte, dst any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return errors.New("empty guest response")
	}
	if json.Unmarshal(trimmed, dst) == nil {
		return nil
	}
	lines := bytes.Split(trimmed, []byte("\n"))
	for i := len(lines) - 1; i >= 0; i-- {
		line := bytes.TrimSpace(lines[i])
		if len(line) == 0 || line[0] != '{' {
			continue
		}
		if err := json.Unmarshal(line, dst); err == nil {
			return nil
		}
	}
	return fmt.Errorf("invalid guest JSON output: %s", string(trimmed))
}

func (s *Service) runSecureBrowserQuick(ctx context.Context, cmd string) ([]byte, error) {
	if s.deps.Guest == nil {
		return nil, errBrowserNotReady
	}
	return s.deps.Guest.GuestQuick(ctx, cmd)
}

func (s *Service) runSecureBrowserLong(ctx context.Context, cmd string) ([]byte, error) {
	if s.deps.Guest == nil {
		return nil, errBrowserNotReady
	}
	return s.deps.Guest.Guest(ctx, cmd)
}

func (s *Service) probeGuestSecureBrowser(ctx context.Context) (guestSecureBrowserStatus, error) {
	out, err := s.runSecureBrowserQuick(ctx, "sudo "+secureLoginGuestBinary+" status")
	var st guestSecureBrowserStatus
	if parseErr := parseLastJSONLine(out, &st); parseErr == nil {
		if err != nil && st.Error != "" {
			return st, errors.New(st.Error)
		}
		if err == nil {
			return st, nil
		}
	}
	if err != nil {
		return st, err
	}
	return st, errors.New("无法解析安全登录舱状态")
}

func (s *Service) publishSecureLoginState(state SecureLoginStatusResponse) {
	if s.deps.Events != nil {
		s.deps.Events.Publish(SecureLoginEventType, state)
	}
}

func (c *secureLoginController) isCancelled(expectedGen uint64) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return true
	}
	return expectedGen > 0 && c.generation != expectedGen
}

func (s *Service) setSecureLoginState(next SecureLoginStatusResponse, loginID *string, resetIdle bool) (SecureLoginStatusResponse, uint64) {
	ctrl := s.secureLoginCtrl()
	ctrl.mu.Lock()
	if ctrl.closed {
		cur := ctrl.state
		gen := ctrl.generation
		ctrl.mu.Unlock()
		return cur, gen
	}
	ctrl.state = next
	if loginID != nil {
		ctrl.loginID = *loginID
	}
	if !next.Active {
		ctrl.generation++
		if ctrl.idleTimer != nil {
			ctrl.idleTimer.Stop()
			ctrl.idleTimer = nil
		}
	} else if next.Phase == SecureLoginPhaseInstalling {
		ctrl.generation++
	} else if resetIdle && next.Phase == SecureLoginPhaseReady {
		ctrl.generation++
		gen := ctrl.generation
		timeout := ctrl.idleTimeout
		if timeout <= 0 {
			timeout = defaultSecureLoginIdleTimeout
		}
		if ctrl.idleTimer != nil {
			ctrl.idleTimer.Stop()
		}
		ctrl.idleTimer = time.AfterFunc(timeout, func() {
			s.reclaimIdleSecureLogin(gen)
		})
	}
	snap := ctrl.state
	gen := ctrl.generation
	ctrl.mu.Unlock()
	s.publishSecureLoginState(snap)
	return snap, gen
}

func (s *Service) touchSecureLoginIdle() {
	ctrl := s.secureLoginCtrl()
	ctrl.mu.Lock()
	defer ctrl.mu.Unlock()
	if ctrl.closed || !ctrl.state.Active || ctrl.state.Phase != SecureLoginPhaseReady {
		return
	}
	ctrl.generation++
	gen := ctrl.generation
	timeout := ctrl.idleTimeout
	if timeout <= 0 {
		timeout = defaultSecureLoginIdleTimeout
	}
	if ctrl.idleTimer != nil {
		ctrl.idleTimer.Stop()
	}
	ctrl.idleTimer = time.AfterFunc(timeout, func() {
		s.reclaimIdleSecureLogin(gen)
	})
}

func (s *Service) reclaimIdleSecureLogin(gen uint64) {
	ctrl := s.secureLoginCtrl()
	ctrl.mu.Lock()
	if ctrl.closed || !ctrl.state.Active || ctrl.generation != gen {
		ctrl.mu.Unlock()
		return
	}
	ctrl.mu.Unlock()

	ctx, cancel := context.WithTimeout(s.lifetimeContext(), defaultSecureLoginCmdTimeout)
	defer cancel()
	_, _ = s.CloseSecureLogin(ctx, true)
}

// CanUseSecureLogin reports whether the VM guest executor is ready for in-VM
// Secure Login Pod orchestration.
func (s *Service) CanUseSecureLogin() bool {
	return s != nil && s.deps.Runtime != nil && s.deps.Runtime.IsReady() && !s.deps.Runtime.IsClosing() && s.deps.Guest != nil
}

// SecureLoginStatus returns the current Secure Login Pod state, optionally
// refreshing installed engine metadata from the guest when idle.
func (s *Service) SecureLoginStatus(ctx context.Context) SecureLoginStatusResponse {
	ctrl := s.secureLoginCtrl()
	ctrl.mu.Lock()
	snap := ctrl.state
	ctrl.mu.Unlock()

	if !s.CanUseSecureLogin() {
		return snap
	}
	if snap.Phase == SecureLoginPhaseInstalling || snap.Phase == SecureLoginPhaseStarting {
		return snap
	}

	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	guestSt, err := s.probeGuestSecureBrowser(probeCtx)
	if err != nil {
		return snap
	}

	ctrl.mu.Lock()
	cur := ctrl.state
	changed := false
	if guestSt.Engine != "" && cur.Engine != guestSt.Engine {
		cur.Engine = guestSt.Engine
		changed = true
	}
	if cur.Active && cur.Phase == SecureLoginPhaseReady && !guestSt.Running {
		cur.Active = false
		cur.Phase = SecureLoginPhaseIdle
		cur.URL = ""
		cur.Message = ""
		cur.OAuthCompleted = false
		ctrl.generation++
		if ctrl.idleTimer != nil {
			ctrl.idleTimer.Stop()
			ctrl.idleTimer = nil
		}
		changed = true
	}
	if changed {
		ctrl.state = cur
	}
	ctrl.mu.Unlock()
	if changed {
		s.publishSecureLoginState(cur)
	}
	return cur
}

func (s *Service) buildOpenGuestCommand(accountID, rawURL, tz, lang string, width, height int) string {
	args := []string{
		"sudo", secureLoginGuestBinary, "open",
		"--account", shellescape.Quote(accountID),
	}
	if tz != "" {
		args = append(args, "--timezone", shellescape.Quote(tz))
	}
	if lang != "" {
		args = append(args, "--language", shellescape.Quote(lang))
	}
	if width > 0 && height > 0 {
		args = append(args, "--width", fmt.Sprintf("%d", width), "--height", fmt.Sprintf("%d", height))
	}
	if rawURL != "" {
		// Pass URL via stdin so OAuth query/code/state never lands in sudo argv logs.
		args = append(args, "--url-stdin")
		return fmt.Sprintf("printf '%%s' %s | %s", shellescape.Quote(rawURL), strings.Join(args, " "))
	}
	return strings.Join(args, " ")
}

func (s *Service) accountLocaleHints(accountID string) (tz, lang string) {
	policy := s.BuildRuntimePolicy()
	if acctPol, ok := policy.AccountPolicies[accountID]; ok {
		return acctPol.Timezone, acctPol.Language
	}
	return policy.Timezone, policy.Language
}

func (s *Service) ensureAndStartSecureLoginLocked(
	ctx context.Context,
	accountID, rawURL, source, loginID string,
	width, height int,
	initialProbe *guestSecureBrowserStatus,
	expectedGen uint64,
) (SecureLoginStatusResponse, error) {
	ctrl := s.secureLoginCtrl()
	if ctrl.isCancelled(expectedGen) {
		ctrl.mu.Lock()
		cur := ctrl.state
		ctrl.mu.Unlock()
		return cur, context.Canceled
	}
	origin := sanitizeSecureLoginOrigin(rawURL)
	var guestSt guestSecureBrowserStatus
	if initialProbe != nil {
		guestSt = *initialProbe
	} else {
		probeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		var err error
		guestSt, err = s.probeGuestSecureBrowser(probeCtx)
		cancel()
		if err != nil {
			errState, _ := s.setSecureLoginState(SecureLoginStatusResponse{
				Active:    false,
				Phase:     SecureLoginPhaseError,
				AccountID: accountID,
				URL:       origin,
				Source:    source,
				Message:   "客机安全登录舱组件不可用：" + err.Error(),
			}, &loginID, false)
			return errState, err
		}
	}

	if !guestSt.Installed || !guestSt.DisplayInstalled {
		if expectedGen == 0 {
			_, expectedGen = s.setSecureLoginState(SecureLoginStatusResponse{
				Active:    true,
				Phase:     SecureLoginPhaseInstalling,
				Engine:    guestSt.Engine,
				AccountID: accountID,
				URL:       origin,
				Source:    source,
				Message:   "正在按需安装纯净 Firefox 安全登录舱与显示组件…",
			}, &loginID, false)
		}

		installCtx, cancel := context.WithTimeout(ctx, defaultSecureLoginInstallTimeout)
		out, err := s.runSecureBrowserLong(installCtx, "sudo "+secureLoginGuestBinary+" ensure-installed")
		cancel()
		if ctrl.isCancelled(expectedGen) {
			ctrl.mu.Lock()
			cur := ctrl.state
			ctrl.mu.Unlock()
			return cur, context.Canceled
		}
		var instRes guestSecureBrowserStatus
		_ = parseLastJSONLine(out, &instRes)
		if err != nil {
			errMsg := err.Error()
			if instRes.Error != "" {
				errMsg = instRes.Error
			}
			errState, _ := s.setSecureLoginState(SecureLoginStatusResponse{
				Active:    false,
				Phase:     SecureLoginPhaseError,
				Engine:    instRes.Engine,
				AccountID: accountID,
				URL:       origin,
				Source:    source,
				Message:   "安全登录舱安装失败：" + errMsg,
			}, &loginID, false)
			return errState, errors.New(errMsg)
		}
		if instRes.Engine != "" {
			guestSt.Engine = instRes.Engine
		}
	}

	if ctrl.isCancelled(expectedGen) {
		ctrl.mu.Lock()
		cur := ctrl.state
		ctrl.mu.Unlock()
		return cur, context.Canceled
	}

	s.setSecureLoginState(SecureLoginStatusResponse{
		Active:    true,
		Phase:     SecureLoginPhaseStarting,
		Engine:    guestSt.Engine,
		AccountID: accountID,
		URL:       origin,
		Source:    source,
		Message:   "正在隔离命名空间中启动安全登录舱…",
	}, &loginID, false)

	tz, lang := s.accountLocaleHints(accountID)
	openCmd := s.buildOpenGuestCommand(accountID, rawURL, tz, lang, width, height)
	openCtx, cancel := context.WithTimeout(ctx, defaultSecureLoginCmdTimeout)
	out, err := s.runSecureBrowserQuick(openCtx, openCmd)
	cancel()
	if ctrl.isCancelled(expectedGen) {
		// User closed or service shut down while open was in flight; ensure the
		// newly launched Firefox/display is torn down and idle state is preserved.
		if err == nil && s.deps.Guest != nil {
			cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 5*time.Second)
			_, _ = s.runSecureBrowserQuick(cleanCtx, "sudo "+secureLoginGuestBinary+" close --stop-display")
			cleanCancel()
		}
		ctrl.mu.Lock()
		cur := ctrl.state
		ctrl.mu.Unlock()
		return cur, context.Canceled
	}
	var openRes guestSecureBrowserStatus
	_ = parseLastJSONLine(out, &openRes)
	if err != nil {
		errMsg := err.Error()
		if openRes.Error != "" {
			errMsg = openRes.Error
		}
		errState, _ := s.setSecureLoginState(SecureLoginStatusResponse{
			Active:    false,
			Phase:     SecureLoginPhaseError,
			Engine:    guestSt.Engine,
			AccountID: accountID,
			URL:       origin,
			Source:    source,
			Message:   "启动安全登录舱失败：" + errMsg,
		}, &loginID, false)
		return errState, errors.New(errMsg)
	}

	engine := openRes.Engine
	if engine == "" {
		engine = guestSt.Engine
	}
	readyState, _ := s.setSecureLoginState(SecureLoginStatusResponse{
		Active:         true,
		Phase:          SecureLoginPhaseReady,
		Engine:         engine,
		AccountID:      accountID,
		URL:            origin,
		Source:         source,
		OAuthCompleted: false,
		Message:        "",
	}, &loginID, true)
	return readyState, nil
}

// OpenSecureLogin validates req, installs Firefox/display prerequisites on demand,
// starts clean zero-CDP Firefox inside the target account's netns/mount-ns, and
// broadcasts secure_login_state updates over Control WS.
func (s *Service) OpenSecureLogin(ctx context.Context, req SecureLoginOpenRequest) (SecureLoginStatusResponse, error) {
	if !s.CanUseSecureLogin() {
		return SecureLoginStatusResponse{}, errBrowserNotReady
	}
	accountID, err := s.resolveSecureLoginAccount(req.AccountID)
	if err != nil {
		return SecureLoginStatusResponse{}, core.BrowserInputError{Err: err}
	}
	rawURL := strings.TrimSpace(req.URL)
	if rawURL != "" && !isAllowedGuestOpenURL(rawURL) {
		return SecureLoginStatusResponse{}, core.BrowserInputError{Err: errors.New("仅允许打开 HTTP(S) 或 about:blank 链接")}
	}
	source, err := normalizeSecureLoginSource(req.Source)
	if err != nil {
		return SecureLoginStatusResponse{}, core.BrowserInputError{Err: err}
	}

	ctrl := s.secureLoginCtrl()
	ctrl.opMu.Lock()
	defer ctrl.opMu.Unlock()
	return s.ensureAndStartSecureLoginLocked(ctx, accountID, rawURL, source, "", req.Width, req.Height, nil, 0)
}

// OpenSecureLoginForOAuth handles VM-originated Claude CLI OAuth requests
// (/login-open) inside the same Linux account netns so http://localhost:<port>/callback
// closes natively in-VM without host proxy loopback forwarding.
//
// Returns handled=false when the guest secure browser controller is unavailable
// so the caller can safely fall back to the host embedded Electron login view.
func (s *Service) OpenSecureLoginForOAuth(ctx context.Context, accountID, rawURL, loginID string) (SecureLoginStatusResponse, bool, error) {
	if !s.CanUseSecureLogin() {
		return SecureLoginStatusResponse{}, false, errBrowserNotReady
	}
	resolvedAcct, err := s.resolveSecureLoginAccount(accountID)
	if err != nil {
		return SecureLoginStatusResponse{}, false, err
	}

	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	guestSt, probeErr := s.probeGuestSecureBrowser(probeCtx)
	cancel()
	if probeErr != nil {
		s.logger.Warn("guest secure browser unavailable for OAuth; allowing fallback",
			slog.String("source", "browser"),
			slog.Any("error", probeErr),
		)
		return SecureLoginStatusResponse{}, false, probeErr
	}

	// Fast path: already installed -> launch synchronously (1-3s) so UI & CLI stay tightly synced.
	if guestSt.Installed && guestSt.DisplayInstalled {
		ctrl := s.secureLoginCtrl()
		ctrl.opMu.Lock()
		defer ctrl.opMu.Unlock()
		st, openErr := s.ensureAndStartSecureLoginLocked(ctx, resolvedAcct, rawURL, SecureLoginSourceOAuth, loginID, 0, 0, &guestSt, 0)
		if openErr != nil {
			return st, false, openErr
		}
		return st, true, nil
	}

	// First-run on-demand install path: return immediately so ws-open does not time out,
	// while streaming installing -> starting -> ready state over Control WS.
	origin := sanitizeSecureLoginOrigin(rawURL)
	installingState, expectedGen := s.setSecureLoginState(SecureLoginStatusResponse{
		Active:    true,
		Phase:     SecureLoginPhaseInstalling,
		Engine:    guestSt.Engine,
		AccountID: resolvedAcct,
		URL:       origin,
		Source:    SecureLoginSourceOAuth,
		Message:   "正在按需安装纯净 Firefox 安全登录舱与显示组件…",
	}, &loginID, false)

	go func() {
		ctrl := s.secureLoginCtrl()
		ctrl.opMu.Lock()
		defer ctrl.opMu.Unlock()
		if ctrl.isCancelled(expectedGen) {
			return
		}
		bgCtx := s.lifetimeContext()
		if _, bgErr := s.ensureAndStartSecureLoginLocked(bgCtx, resolvedAcct, rawURL, SecureLoginSourceOAuth, loginID, 0, 0, &guestSt, expectedGen); bgErr != nil && !errors.Is(bgErr, context.Canceled) {
			s.logger.Warn("background secure login pod install/open failed",
				slog.String("source", "browser"),
				slog.Any("error", bgErr),
			)
		}
	}()

	return installingState, true, nil
}

// MarkSecureLoginOAuthCompleted marks an active OAuth secure login session as
// completed and broadcasts secure_login_state so the UI can show completion
// guidance and offer one-click return to the regular browser.
func (s *Service) MarkSecureLoginOAuthCompleted(accountID, loginID string) bool {
	ctrl := s.secureLoginCtrl()
	ctrl.mu.Lock()
	if ctrl.closed || !ctrl.state.Active {
		ctrl.mu.Unlock()
		return false
	}
	trimmedLogin := strings.TrimSpace(loginID)
	trimmedAcct := strings.TrimSpace(accountID)
	matches := ctrl.state.Source == SecureLoginSourceOAuth ||
		(trimmedLogin != "" && ctrl.loginID != "" && ctrl.loginID == trimmedLogin) ||
		(trimmedAcct != "" && ctrl.state.AccountID == trimmedAcct)
	if !matches {
		ctrl.mu.Unlock()
		return false
	}
	ctrl.state.OAuthCompleted = true
	ctrl.state.Message = "Claude 账号授权已完成，可返回日常浏览器"
	snap := ctrl.state
	ctrl.mu.Unlock()
	s.publishSecureLoginState(snap)
	return true
}

// CloseSecureLogin stops the in-VM Firefox process and optionally stops
// ws-display + ws-window-manager to reclaim guest memory to zero.
func (s *Service) CloseSecureLogin(ctx context.Context, stopDisplay bool) (SecureLoginStatusResponse, error) {
	ctrl := s.secureLoginCtrl()
	// Bump generation immediately (before waiting on opMu) so any in-flight
	// async install/open sees cancellation right away and does not resurrect Firefox.
	ctrl.mu.Lock()
	prev := ctrl.state
	ctrl.generation++
	if ctrl.idleTimer != nil {
		ctrl.idleTimer.Stop()
		ctrl.idleTimer = nil
	}
	ctrl.mu.Unlock()

	ctrl.opMu.Lock()
	defer ctrl.opMu.Unlock()

	if s.CanUseSecureLogin() {
		flag := "--stop-display"
		if !stopDisplay {
			flag = "--keep-display"
		}
		cmdCtx, cancel := context.WithTimeout(ctx, defaultSecureLoginCmdTimeout)
		_, err := s.runSecureBrowserQuick(cmdCtx, "sudo "+secureLoginGuestBinary+" close "+flag)
		cancel()
		if err != nil {
			s.logger.Warn("guest secure browser close returned error",
				slog.String("source", "browser"),
				slog.Any("error", err),
			)
		}
	}

	emptyLogin := ""
	idleState, _ := s.setSecureLoginState(SecureLoginStatusResponse{
		Active:         false,
		Phase:          SecureLoginPhaseIdle,
		Engine:         prev.Engine,
		AccountID:      prev.AccountID,
		OAuthCompleted: false,
		Message:        "",
	}, &emptyLogin, false)
	return idleState, nil
}

// ResizeSecureLogin updates the KasmVNC :77 display geometry via xrandr.
func (s *Service) ResizeSecureLogin(ctx context.Context, width, height int) (SecureLoginResizeResponse, error) {
	if !s.CanUseSecureLogin() {
		return SecureLoginResizeResponse{}, errBrowserNotReady
	}
	if width < 320 || width > 7680 || height < 240 || height > 4320 {
		return SecureLoginResizeResponse{}, core.BrowserInputError{Err: errors.New("画面分辨率超出允许范围")}
	}

	cmdCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, err := s.runSecureBrowserQuick(cmdCtx, fmt.Sprintf("sudo %s resize %d %d", secureLoginGuestBinary, width, height))
	var res guestSecureBrowserResize
	_ = parseLastJSONLine(out, &res)
	if err != nil {
		if res.Error != "" {
			return SecureLoginResizeResponse{}, errors.New(res.Error)
		}
		return SecureLoginResizeResponse{}, err
	}
	s.touchSecureLoginIdle()
	outW, outH := res.Width, res.Height
	if outW <= 0 {
		outW = width
	}
	if outH <= 0 {
		outH = height
	}
	return SecureLoginResizeResponse{OK: true, Width: outW, Height: outH}, nil
}

// CleanupSecureLoginAccount removes /home/webuser/secure-profiles/<accountID> inside the VM.
func (s *Service) CleanupSecureLoginAccount(ctx context.Context, accountID string) error {
	id := strings.TrimSpace(accountID)
	if id == "" || id == "default" || !core.ValidClaudeID(id) {
		return nil
	}
	if !s.CanUseSecureLogin() {
		return nil
	}
	cmdCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := s.runSecureBrowserQuick(cmdCtx, "sudo "+secureLoginGuestBinary+" cleanup-account "+shellescape.Quote(id))
	return err
}

func (s *Service) closeSecureLoginOnShutdown() {
	s.mu.Lock()
	ctrl := s.secureLogin
	s.mu.Unlock()
	if ctrl == nil {
		return
	}
	ctrl.mu.Lock()
	ctrl.closed = true
	wasActive := ctrl.state.Active
	if ctrl.idleTimer != nil {
		ctrl.idleTimer.Stop()
		ctrl.idleTimer = nil
	}
	ctrl.mu.Unlock()

	if wasActive && s.deps.Guest != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, _ = s.runSecureBrowserQuick(ctx, "sudo "+secureLoginGuestBinary+" close --stop-display")
	}
}

func (s *Service) handleGetSecureLogin(c *gin.Context) {
	status := s.SecureLoginStatus(c.Request.Context())
	c.JSON(http.StatusOK, status)
}

func (s *Service) handleOpenSecureLogin(c *gin.Context) {
	var req SecureLoginOpenRequest
	if c.Request.ContentLength != 0 {
		if !core.ReadJSON(c, &req) {
			return
		}
	}
	status, err := s.OpenSecureLogin(c.Request.Context(), req)
	if err != nil {
		var inputErr core.BrowserInputError
		switch {
		case errors.Is(err, errBrowserNotReady):
			core.AbortError(c, http.StatusConflict, err.Error())
		case errors.As(err, &inputErr):
			core.AbortError(c, http.StatusBadRequest, err.Error())
		default:
			core.AbortError(c, http.StatusBadGateway, err.Error())
		}
		return
	}
	c.JSON(http.StatusOK, status)
}

func (s *Service) handleCloseSecureLogin(c *gin.Context) {
	var req SecureLoginCloseRequest
	if c.Request.ContentLength != 0 {
		if !core.ReadJSON(c, &req) {
			return
		}
	}
	stopDisplay := true
	if req.StopDisplay != nil {
		stopDisplay = *req.StopDisplay
	}
	status, err := s.CloseSecureLogin(c.Request.Context(), stopDisplay)
	if err != nil {
		core.AbortError(c, http.StatusBadGateway, err.Error())
		return
	}
	c.JSON(http.StatusOK, status)
}

func (s *Service) handleResizeSecureLogin(c *gin.Context) {
	var req SecureLoginResizeRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	resp, err := s.ResizeSecureLogin(c.Request.Context(), req.Width, req.Height)
	if err != nil {
		var inputErr core.BrowserInputError
		switch {
		case errors.Is(err, errBrowserNotReady):
			core.AbortError(c, http.StatusConflict, err.Error())
		case errors.As(err, &inputErr):
			core.AbortError(c, http.StatusBadRequest, err.Error())
		default:
			core.AbortError(c, http.StatusBadGateway, err.Error())
		}
		return
	}
	c.JSON(http.StatusOK, resp)
}
