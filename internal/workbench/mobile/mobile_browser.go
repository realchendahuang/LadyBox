package mobile

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/mobilelink"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type phoneSurface string

const (
	phoneBrowser phoneSurface = "browser"
	phoneDesktop phoneSurface = "desktop"
)

func (surface phoneSurface) label() string {
	if surface == phoneDesktop {
		return "Claude Desktop"
	}
	return "远程浏览器"
}

type phoneSurfaceState struct {
	op            sync.Mutex
	session       *phoneSurfaceSession        // guarded by op
	nativeBrowser core.NativeBrowserClient    // Native guest phone browser, guarded by op
	nativeDesktop *windowsPhoneDesktopSession // Windows shared app window, guarded by op
}

func (p *mobilePairing) surface(kind phoneSurface) *phoneSurfaceState {
	if kind == phoneDesktop {
		return &p.desktop
	}
	return &p.browser
}

func (p *mobilePairing) pairedRequestLocked(r *http.Request) bool {
	return p.roomCtx != nil && p.roomCtx.Err() == nil && p.roomProof != "" && core.EqualSecret(p.roomProof, r.Header.Get(mobilelink.PhoneRoomHeader))
}

func (s *Service) serveFavorites(c *gin.Context) {
	if s.deps.Browser == nil {
		core.AbortError(c, http.StatusServiceUnavailable, "浏览器服务不可用")
		return
	}
	var change *core.FavoriteChange
	if c.Request.Method == http.MethodPost {
		change = &core.FavoriteChange{}
		if !core.ReadJSON(c, change) {
			return
		}
	}
	s.phones.mu.Lock()
	if !s.mobileAuthorized(c.Request.Context()) || !s.phones.pairedRequestLocked(c.Request) {
		s.phones.mu.Unlock()
		core.AbortError(c, http.StatusForbidden, "请用电脑的配对码或二维码连接后打开收藏夹。")
		return
	}
	f, err := s.deps.Browser.ChangeFavorites(change)
	s.phones.mu.Unlock()
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	c.JSON(http.StatusOK, f)
}

// Keep the private guest profile stable across reconnects to the same enrollment.
func (p *mobilePairing) peerLocked() string {
	if p.record == nil {
		return ""
	}
	digest := sha256.Sum256(p.record.Seed)
	return hex.EncodeToString(digest[:])
}

type phoneSurfaceSession struct {
	releaseDisplay func()
	id, token      string
	ctx            context.Context
	cancel         context.CancelFunc
	stopEpoch      func() bool
	startJob       string
	openInput      core.PhoneSurfaceInput
	readyUntil     time.Time
}

func validPhoneSurfaceInput(in core.PhoneSurfaceInput, surface phoneSurface, op string) bool {
	if in.PixelRatio != 0 && (surface != phoneDesktop || in.PixelRatio < 1 || in.PixelRatio > 8 ||
		(op != "open" && !(op == "action" && in.Type == "resize"))) {
		return false
	}
	sizeOK := in.Width >= 240 && in.Width <= 1440 && in.Height >= 160 && in.Height <= 1600
	urlOK := func() bool {
		addr, err := url.Parse(in.URL)
		return err == nil && len(in.URL) <= 16384 && (addr.Scheme == "https" || addr.Scheme == "http") && addr.Hostname() != "" && addr.User == nil
	}
	switch op {
	case "open":
		return sizeOK && (in.URL == "" || surface == phoneBrowser && urlOK())
	case "frame", "close":
		return true
	case "action":
		if len(in.Document) > 128 || len(in.Focus) > 128 {
			return false
		}
		switch in.Type {
		case "navigate":
			return surface == phoneBrowser && urlOK()
		case "resize":
			return sizeOK
		}
		if in.Document == "" {
			return false
		}
		switch in.Type {
		case "tap", "scroll":
			return in.X != nil && in.Y != nil
		case "text":
			return in.Focus != "" && in.Text != "" && len(in.Text) <= 8192
		case "key":
			if surface == phoneDesktop && len(in.Key) == 1 && in.Key[0] >= 0x20 && in.Key[0] <= 0x7e {
				return in.Focus != ""
			}
			switch in.Key {
			case "Enter":
				return in.Focus != ""
			case "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Delete":
				return true
			}
		case "back", "forward", "reload":
			return surface == phoneBrowser
		case "desktop", "login":
			return surface == phoneDesktop
		}
	}
	return false
}

func (s *Service) phoneSurfaceNetwork(ctx context.Context) bool {
	if !s.isReadyAndOpen() || s.deps.Safety == nil || s.deps.Safety.NetworkPaused() || s.deps.Safety.ProxyNetworkLost() {
		return false
	}
	cfgPath := ""
	if s.deps.Runtime != nil {
		cfgPath = s.deps.Runtime.ConfigPath()
	}
	cfg, err := core.LoadConfig(cfgPath)
	if err != nil {
		return false
	}
	client, err := s.deps.Safety.GateClient()
	if err != nil {
		return false
	}
	gate, err := client.Status(ctx)
	now := time.Now()
	return err == nil && gate.Configuration == cfg.Fingerprint() && gate.Mode == cage.GateOpen && gate.PolicyVerified &&
		!gate.Fault && gate.Until.After(now) && gate.Report != nil && gate.Report.Authorizes(gate.RunID, gate.Configuration, now) == nil
}

// retirePhoneSurface closes only this session ID (caller holds surface.op lock).
func (s *Service) retirePhoneSurface(surface phoneSurface, b *phoneSurfaceSession) {
	state := s.phones.surface(surface)
	if b == nil || state.session != b {
		return
	}
	state.session = nil
	b.stopEpoch()
	b.cancel()
	input := core.PhoneSurfaceInput{ID: b.id}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, _, _ = s.phoneSurfaceGuest(ctx, surface, b.token, "close", input)
	if b.releaseDisplay != nil {
		b.releaseDisplay()
		b.releaseDisplay = nil
	}
	if surface == phoneBrowser && state.nativeBrowser != nil {
		state.nativeBrowser.Close()
		state.nativeBrowser = nil
	}
}

func (s *Service) phoneSurfaceGuest(ctx context.Context, surface phoneSurface, token, op string, input core.PhoneSurfaceInput) ([]byte, int, error) {
	if surface == phoneDesktop && s.isWindowsGuest() {
		return s.windowsPhoneDesktop(ctx, token, op, input)
	}
	if surface == phoneDesktop && s.isMacOSGuest() {
		return s.macOSPhoneDesktop(ctx, token, op, input)
	}
	if surface == phoneBrowser && (s.isWindowsGuest() || s.isMacOSGuest()) {
		client := s.phones.browser.nativeBrowser
		if client == nil {
			return nil, http.StatusGone, nil
		}
		out, err := client.Request(ctx, http.MethodPost, "/phone-browser/"+op, input)
		if err != nil {
			var rejected core.HTTPStatusError
			if errors.As(err, &rejected) {
				return nil, rejected.HTTPStatus(), nil
			}
			return nil, http.StatusBadGateway, err
		}
		limit := 4096
		if op == "frame" || input.ReturnFrame {
			limit = 3 << 20
		}
		if len(out) > limit || !json.Valid(out) {
			return nil, http.StatusBadGateway, nil
		}
		return out, http.StatusOK, nil
	}
	if s.deps.Browser == nil {
		return nil, http.StatusBadGateway, errors.New("browser service unavailable")
	}
	data, err := json.Marshal(input)
	if err != nil {
		return nil, http.StatusBadRequest, err
	}
	limit := int64(4096)
	if op == "frame" || input.ReturnFrame {
		limit = 3 << 20
	}
	out, status, err := s.deps.Browser.PhoneGuestRequest(ctx, token, "/phone-"+string(surface)+"/"+op, data, limit+1)
	if err != nil {
		return nil, http.StatusBadGateway, err
	}
	if status != http.StatusOK {
		return nil, status, nil
	}
	if int64(len(out)) > limit || !json.Valid(out) {
		return nil, http.StatusBadGateway, nil
	}
	return out, http.StatusOK, nil
}

func interruptSurfaceOnCancel(c *gin.Context, ctx context.Context) func() {
	done := make(chan struct{})
	body := c.Request.Body
	stop := context.AfterFunc(ctx, func() {
		defer close(done)
		controller := http.NewResponseController(c.Writer)
		_ = controller.SetReadDeadline(time.Now())
		_ = controller.SetWriteDeadline(time.Now())
		if body != nil {
			_ = body.Close()
		}
	})
	return func() {
		if !stop() {
			<-done
		}
	}
}

func (s *Service) phoneSurfaceRequest(surface phoneSurface, c *gin.Context) {
	p := &s.phones
	p.mu.Lock()
	state := p.surface(surface)
	room, profile := p.roomCtx, p.peerLocked()
	allowed := p.pairedRequestLocked(c.Request)
	p.mu.Unlock()
	if !allowed {
		core.AbortError(c, http.StatusForbidden, "请通过电脑 Cage 的二维码或配对码连接这台主机，再打开"+surface.label()+"。")
		return
	}
	op := c.Request.URL.Path[strings.LastIndexByte(c.Request.URL.Path, '/')+1:]
	var input core.PhoneSurfaceInput
	if c.Request.Method == http.MethodPost && !core.ReadJSON(c, &input, 48<<10) {
		return
	}
	if input.After != "" || input.Profile != "" || (op != "open" && input.ID != "") ||
		(input.ReturnFrame && (surface != phoneBrowser || op != "action")) {
		core.AbortError(c, http.StatusBadRequest, "图形会话请求无效")
		return
	}
	if c.Request.URL.RawQuery != "" {
		after, ok := mobilelink.FrameAfter(c.Request.URL.RawQuery)
		if !ok || surface != phoneBrowser || op != "frame" {
			core.AbortError(c, http.StatusBadRequest, "画面请求无效")
			return
		}
		input.After = after
	}
	if op != "open" {
		input.ID = c.Param("id")
	}
	if !core.ValidMobileID(input.ID) {
		core.AbortError(c, http.StatusBadRequest, "手机会话编号无效")
		return
	}
	if !validPhoneSurfaceInput(input, surface, op) {
		core.AbortError(c, http.StatusBadRequest, "操作参数或画面尺寸无效")
		return
	}
	defaultHome := op == "open" && surface == phoneBrowser && input.URL == ""
	if op == "open" && surface == phoneBrowser {
		input.Profile = profile
		if defaultHome && s.deps.Prefs != nil {
			input.URL = s.deps.Prefs.BrowserHomeURL()
		}
	}
	// Serialize frames, geometry and user actions on one phone, without
	// blocking link revocation or desktop window operations.
	state.op.Lock()
	defer state.op.Unlock()
	lifetime := s.lifetimeContext()
	if c.Request.Context().Err() != nil || room.Err() != nil || lifetime.Err() != nil {
		core.AbortError(c, http.StatusForbidden, surface.label()+"授权已结束")
		return
	}
	b := state.session
	if b != nil && (b.ctx.Err() != nil || op == "open" && b.id != input.ID) {
		s.retirePhoneSurface(surface, b)
		b = nil
	}
	if op != "open" && (b == nil || b.id != input.ID) {
		core.AbortError(c, http.StatusGone, surface.label()+"会话已结束，请重新打开")
		return
	}
	if op == "close" {
		s.retirePhoneSurface(surface, b)
		c.JSON(http.StatusOK, PhoneSurfaceIDResponse{ID: input.ID})
		return
	}
	if !s.phoneSurfaceNetwork(c.Request.Context()) {
		s.retirePhoneSurface(surface, b)
		core.AbortError(c, http.StatusConflict, "请在电脑启动 Cage，并确保网络检查已放行。")
		return
	}
	if op == "open" && b != nil {
		c.JSON(http.StatusOK, map[string]any{"id": input.ID, "action_frame": surface == phoneBrowser})
		return
	}
	if b == nil {
		b = s.newPhoneSurfaceSession(surface, state, input.ID, room, lifetime)
		if surface == phoneDesktop {
			if s.deps.DisplayViews == nil {
				s.retirePhoneSurface(surface, b)
				core.AbortError(c, http.StatusBadGateway, "无法恢复 Claude Desktop 画面，请重新打开")
				return
			}
			release, err := s.deps.DisplayViews.AcquireDesktopView()
			if err != nil {
				s.retirePhoneSurface(surface, b)
				core.AbortError(c, http.StatusBadGateway, "无法恢复 Claude Desktop 画面，请重新打开")
				return
			}
			b.releaseDisplay = release
		}
		sessionRef := b
		context.AfterFunc(sessionRef.ctx, func() {
			state.op.Lock()
			defer state.op.Unlock()
			s.retirePhoneSurface(surface, sessionRef)
		})
	}
	ctx, cancel := context.WithCancel(c.Request.Context())
	stop := context.AfterFunc(b.ctx, cancel)
	defer func() { stop(); cancel() }()

	if !s.finishPendingDesktopOpen(c, ctx, surface, b) {
		return
	}
	out, status, err := s.phoneSurfaceGuest(ctx, surface, b.token, op, input)
	homeUnavailable := defaultHome && err == nil && (status == http.StatusBadRequest || status == http.StatusForbidden)
	if homeUnavailable && ctx.Err() == nil {
		// A desktop homepage may be private. A blank session keeps the
		// address bar and favorites usable under the phone's public-web policy.
		input.URL = ""
		out, status, err = s.phoneSurfaceGuest(ctx, surface, b.token, op, input)
	}
	if b.ctx.Err() != nil || lifetime.Err() != nil || room.Err() != nil {
		s.retirePhoneSurface(surface, b)
		core.AbortError(c, http.StatusGone, surface.label()+"授权已结束")
		return
	}
	if c.Request.Context().Err() != nil {
		if op == "open" {
			s.retirePhoneSurface(surface, b)
		}
		return
	}
	if surface == phoneDesktop && op == "open" && err == nil && status == http.StatusPreconditionFailed {
		if s.deps.Jobs == nil || s.deps.Desktop == nil {
			s.retirePhoneSurface(surface, b)
			core.AbortError(c, http.StatusConflict, "Claude Desktop 启动服务不可用")
			return
		}
		job := s.deps.Jobs.Snapshot()
		var submitErr error
		if !job.Running || job.Kind != "claude-desktop-start" {
			job, submitErr = s.deps.Jobs.SubmitJob("claude-desktop-start", s.deps.Desktop.StartClaudeDesktop)
		}
		if submitErr != nil {
			s.retirePhoneSurface(surface, b)
			core.AbortError(c, http.StatusConflict, submitErr.Error())
			return
		}
		b.startJob, b.openInput = job.ID, input
		c.JSON(http.StatusOK, PhoneSurfaceIDResponse{ID: input.ID})
		return
	}
	if surface == phoneDesktop && err == nil && time.Now().Before(b.readyUntil) && desktopPreparing(status) {
		if op == "open" {
			b.openInput = input
			c.JSON(http.StatusOK, PhoneSurfaceIDResponse{ID: input.ID})
			return
		}
		if op == "frame" {
			core.AbortError(c, http.StatusTooEarly, "正在等待 Claude Desktop 窗口")
			return
		}
	}
	if (op == "frame" || input.ReturnFrame) && status == http.StatusOK && !s.phoneSurfaceNetwork(ctx) {
		s.retirePhoneSurface(surface, b)
		core.AbortError(c, http.StatusConflict, "电脑上的 Cage 网络检查已暂停")
		return
	}
	if err != nil || status != http.StatusOK {
		s.handlePhoneSurfaceGuestError(c, surface, op, status, err, b)
		return
	}
	if ctx.Err() != nil || lifetime.Err() != nil || room.Err() != nil {
		core.AbortError(c, http.StatusGone, surface.label()+"授权已结束")
		return
	}
	if surface == phoneDesktop && op == "frame" {
		b.readyUntil = time.Time{}
	}
	if homeUnavailable {
		c.JSON(http.StatusOK, map[string]any{
			"id":           input.ID,
			"action_frame": true,
			"home_notice":  "电脑的新标签页暂时无法在手机上打开。可以输入公网网址或打开收藏夹。",
		})
		return
	}
	// Negotiate the fast path without decoding/re-encoding a potentially multi-MB JPEG.
	if surface == phoneBrowser && (op == "open" || op == "frame") {
		out = bytes.TrimSpace(out)
		if len(out) < 2 || out[0] != '{' {
			core.AbortError(c, http.StatusBadGateway, "客机返回的浏览器状态无效")
			return
		}
		out = out[:len(out)-1]
		if len(bytes.TrimSpace(out[1:])) != 0 {
			out = append(out, ',')
		}
		out = append(out, `"action_frame":true}`...)
	}
	defer interruptSurfaceOnCancel(c, ctx)()
	if surface == phoneDesktop && op == "frame" {
		var frame map[string]json.RawMessage
		if json.Unmarshal(out, &frame) == nil && string(frame["pixel_ratio_control"]) == "true" {
			frame["pixel_ratio_supported"] = json.RawMessage("true")
			out, _ = json.Marshal(frame)
		}
	}
	if (op == "frame" || input.ReturnFrame) && len(out) > 3<<20 {
		core.AbortError(c, http.StatusBadGateway, "客机画面超过传输大小限制，请重新读取")
		return
	}
	c.Data(http.StatusOK, "application/json", out)
}

func (s *Service) newPhoneSurfaceSession(surface phoneSurface, state *phoneSurfaceState, id string, room, lifetime context.Context) *phoneSurfaceSession {
	sessionCtx, cancel := context.WithCancel(room)
	token := ""
	if s.deps.Runtime != nil {
		token = s.deps.Runtime.GuestCredentials().Token
	}
	if surface == phoneDesktop && (s.isMacOSGuest() || s.isWindowsGuest()) {
		token = core.RandomToken()
	}
	b := &phoneSurfaceSession{
		id:        id,
		token:     token,
		ctx:       sessionCtx,
		cancel:    cancel,
		stopEpoch: context.AfterFunc(lifetime, cancel),
	}
	if surface == phoneBrowser && s.deps.Browser != nil {
		if s.isWindowsGuest() {
			if client, err := s.deps.Browser.NewWindowsPhoneBrowser(lifetime); err == nil {
				state.nativeBrowser = client
			}
		} else if s.isMacOSGuest() {
			state.nativeBrowser = s.macOSPhoneBrowserClient(lifetime)
		}
	}
	if surface == phoneDesktop {
		b.readyUntil = time.Now().Add(90 * time.Second)
	}
	state.session = b
	return b
}

func (s *Service) finishPendingDesktopOpen(c *gin.Context, ctx context.Context, surface phoneSurface, b *phoneSurfaceSession) bool {
	if b.startJob == "" && b.openInput.ID == "" {
		return true
	}
	if b.startJob != "" && s.deps.Jobs != nil {
		job := s.deps.Jobs.Snapshot()
		if job.ID == b.startJob && !job.Running && job.Error != "" {
			s.retirePhoneSurface(surface, b)
			core.AbortError(c, http.StatusBadGateway, "电脑上的 Claude Desktop 未能启动，请在电脑上查看操作详情")
			return false
		}
		if job.ID == b.startJob && job.Running && time.Now().Before(b.readyUntil) {
			core.AbortError(c, http.StatusTooEarly, "正在打开电脑上的 Claude Desktop")
			return false
		}
	}
	_, status, err := s.phoneSurfaceGuest(ctx, surface, b.token, "open", b.openInput)
	if err != nil || status != http.StatusOK {
		if err == nil && desktopPreparing(status) && time.Now().Before(b.readyUntil) {
			core.AbortError(c, http.StatusTooEarly, "正在打开 Claude Desktop")
			return false
		}
		s.retirePhoneSurface(surface, b)
		core.AbortError(c, http.StatusBadGateway, "无法连接电脑上的 Claude Desktop，请重新打开")
		return false
	}
	b.startJob, b.openInput = "", core.PhoneSurfaceInput{}
	return true
}

func (s *Service) handlePhoneSurfaceGuestError(c *gin.Context, surface phoneSurface, op string, status int, err error, b *phoneSurfaceSession) {
	if op == "open" || status == http.StatusGone || status == http.StatusNotFound {
		s.retirePhoneSurface(surface, b)
	}
	if surface == phoneBrowser && status == http.StatusTooEarly {
		core.AbortError(c, status, "正在启动客机浏览器")
		return
	}
	if surface == phoneBrowser && (op == "open" || op == "frame") && status == http.StatusServiceUnavailable {
		s.retirePhoneSurface(surface, b)
		core.AbortError(c, status, "客机浏览器暂时无法启动，请稍后重新打开；若仍失败，请在电脑 Cage 中检查并更新客机组件。")
		return
	}
	switch status {
	case http.StatusBadRequest:
		needsUpdate := s.deps.Runtime != nil && s.deps.Runtime.IsGuestUpdateRequired()
		if op == "open" && needsUpdate {
			core.AbortError(c, http.StatusConflict, "请在电脑上更新 Cage 环境后再打开"+surface.label())
		} else {
			core.AbortError(c, http.StatusBadRequest, surface.label()+"操作无效，请检查输入后再试")
		}
	case http.StatusConflict:
		if surface == phoneDesktop && op == "frame" {
			core.AbortError(c, http.StatusTooEarly, "正在等待 Claude Desktop 窗口")
			return
		}
		core.AbortError(c, http.StatusConflict, "画面或焦点已变化，请查看最新画面后再操作")
	case http.StatusGone:
		var native core.WindowsWindowFailure
		if surface == phoneDesktop && errors.As(err, &native) && native.Code == "requires_gui_login" {
			core.AbortError(c, http.StatusGone, "请在电脑的 Cage 中解锁已绑定的 Windows 客机账户，再从手机重新打开 Claude Desktop。")
		} else {
			core.AbortError(c, http.StatusGone, surface.label()+"会话已结束，请重新打开")
		}
	case http.StatusNotFound:
		core.AbortError(c, http.StatusConflict, "当前客机未提供"+surface.label()+"，请在电脑上更新环境")
	case http.StatusForbidden:
		if surface == phoneDesktop && s.isMacOSGuest() {
			core.AbortError(c, http.StatusForbidden, "请在电脑的 Cage 中完成虚拟 Mac 的屏幕录制和辅助功能授权，再重新打开。")
		} else {
			core.AbortError(c, http.StatusForbidden, "客机拒绝此次访问")
		}
	case http.StatusUpgradeRequired:
		core.AbortError(c, http.StatusUpgradeRequired, "请在电脑的 Cage 中更新 Windows 客机组件，再从手机打开 Claude Desktop。")
	case http.StatusNotImplemented:
		if surface == phoneDesktop {
			core.AbortError(c, http.StatusNotImplemented, "请先在电脑的 Cage 中安装 Claude Desktop，再从手机打开")
		} else {
			core.AbortError(c, http.StatusNotImplemented, "请在电脑上更新 Cage 环境")
		}
	default:
		core.AbortError(c, http.StatusBadGateway, surface.label()+"暂时不可用，请检查电脑上的环境")
	}
}

func desktopPreparing(status int) bool {
	return status == http.StatusConflict || status == http.StatusPreconditionFailed || status == http.StatusServiceUnavailable
}
