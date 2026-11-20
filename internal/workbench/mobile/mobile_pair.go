package mobile

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	qrcode "github.com/skip2/go-qrcode"
	"github.com/sylvinus/agent-vm/internal/keepawake"
	"github.com/sylvinus/agent-vm/internal/mobilelink"
	"github.com/sylvinus/agent-vm/internal/remotelink"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// PhoneRecord persists one UI-managed phone per host. CLI-managed devices keep separate identities.
type PhoneRecord = phoneRecord

// phoneRecord persists one UI-managed phone per host. CLI-managed devices keep separate identities.
type phoneRecord struct {
	Seed                      []byte
	Pin, Relay, Lookup, Admin string
	Device                    *mobilelink.DeviceInfo `json:"device,omitempty"`
}

type mobilePairing struct {
	mu               sync.Mutex
	browser, desktop phoneSurfaceState
	roomProof        string
	roomCtx          context.Context
	pending          context.CancelFunc
	serving          context.CancelFunc
	record           *phoneRecord
	status           string
	closed           bool
	powerCtx         context.Context
	powerDone        <-chan struct{}
	power            keepawake.State
}

func (s *Service) phoneFile() string { return filepath.Join(s.profile(), "mobile-paired-device.json") }

// pairedPhoneRoom grants only phone operations and is revoked with the active room.
// It never grants native desktop administration to a session cookie.
func (s *Service) pairedPhoneRoom(r *http.Request) context.Context {
	if r == nil || (r.URL.Path != "/api/mobile/device" &&
		!strings.HasPrefix(r.URL.Path, "/api/mobile/cli/") &&
		!strings.HasPrefix(r.URL.Path, "/api/mobile/browser/") &&
		!strings.HasPrefix(r.URL.Path, "/api/mobile/desktop/")) {
		return nil
	}
	s.phones.mu.Lock()
	defer s.phones.mu.Unlock()
	if s.phones.closed || s.phones.record == nil || !s.phones.pairedRequestLocked(r) {
		return nil
	}
	return s.phones.roomCtx
}

func (s *Service) phoneStatusMessage() string {
	s.phones.mu.Lock()
	defer s.phones.mu.Unlock()
	return s.phones.status
}

func (s *Service) restorePhone() error {
	b, err := os.ReadFile(s.phoneFile())
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var r phoneRecord
	if json.Unmarshal(b, &r) != nil || len(r.Seed) != ed25519.SeedSize || !mobilelink.ValidRelayOrigin(r.Relay) {
		return errors.New("无法读取手机配对记录")
	}
	s.phones.mu.Lock()
	defer s.phones.mu.Unlock()
	if s.phones.closed {
		return nil
	}
	s.attachPhone(r)
	return nil
}

func (s *Service) attachPhone(r phoneRecord) {
	ctx, cancel := context.WithCancel(context.Background())
	s.phones.serving = cancel
	s.phones.record = &r
	s.phones.powerCtx = ctx
	done := make(chan struct{})
	s.phones.powerDone = done
	s.bg.Go(func() error {
		defer close(done)
		keepawake.Run(ctx, func(state keepawake.State) {
			s.phones.mu.Lock()
			if s.phones.powerCtx == ctx {
				s.phones.power = state
			}
			s.phones.mu.Unlock()
			if state.Error != "" {
				s.logger.Warn("keep-awake request failed", "source", "mobile-remote", "error", state.Error)
			}
		})
		return nil
	})
	s.bg.Go(func() error {
		delay := time.Second
		for ctx.Err() == nil {
			start := time.Now()
			err := s.phoneRoom(ctx, r)
			if ctx.Err() != nil {
				return nil //nolint:nilerr // pairing shutdown cancels ctx to stop room worker cleanly
			}
			if err == nil || time.Since(start) > time.Minute {
				delay = time.Second
			} else {
				delay = min(30*time.Second, 2*delay)
			}
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(delay):
			}
		}
		return nil
	})
}

func (s *Service) phoneRoom(ctx context.Context, r phoneRecord) error {
	id, err := remotelink.IdentityFromKey(ed25519.NewKeyFromSeed(r.Seed))
	if err != nil {
		return err
	}
	origin := ""
	if s.deps.Runtime != nil {
		origin = s.deps.Runtime.Origin()
	}
	ticket := ""
	if s.deps.Auth != nil {
		ticket = s.deps.Auth.IssueTicket()
	}
	b, err := mobilelink.OpenWorkbench(ctx, origin, ticket)
	if err != nil {
		return err
	}
	defer b.Close()
	room, err := mobilelink.CreateDiscoverableRoom(ctx, r.Relay, r.Admin, r.Lookup)
	if err != nil {
		return err
	}
	proof := core.RandomToken()
	p := &s.phones
	p.mu.Lock()
	if ctx.Err() != nil || p.closed || p.record == nil || p.record.Lookup != r.Lookup {
		p.mu.Unlock()
		return context.Canceled
	}
	roomCtx, cancelRoom := context.WithCancel(ctx)
	p.roomProof = proof
	p.roomCtx = roomCtx
	p.mu.Unlock()
	defer func() {
		cancelRoom()
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.roomProof == proof {
			p.roomProof = ""
			p.roomCtx = nil
		}
	}()
	b.SetPhoneRoom(proof)
	return mobilelink.ServeHost(ctx, r.Relay, room.ID, room.HostToken, id, r.Pin, b)
}

func (s *Service) stopPhone() {
	p := &s.phones
	p.mu.Lock()
	p.closed = true
	p.roomCtx = nil
	p.roomProof = ""
	if p.pending != nil {
		p.pending()
	}
	if p.serving != nil {
		p.serving()
	}
	done := p.powerDone
	p.powerCtx = nil
	p.power = keepawake.State{}
	p.mu.Unlock()
	if done != nil {
		<-done
	}
}

func (s *Service) phoneStatus(c *gin.Context) {
	p := &s.phones
	p.mu.Lock()
	defer p.mu.Unlock()
	var device *mobilelink.DeviceInfo
	if p.record != nil {
		device = p.record.Device
	}
	c.JSON(http.StatusOK, PhoneStatusResponse{
		Paired:    p.record != nil,
		Status:    p.status,
		Device:    device,
		KeepAwake: p.power,
	})
}

// reportPhoneDevice records the active, pinned phone tunnel's device model.
func (s *Service) reportPhoneDevice(c *gin.Context) {
	var input mobilelink.DeviceInfo
	if !core.ReadJSON(c, &input, 1024) {
		return
	}
	input.Model = strings.TrimSpace(input.Model)
	if (input.Platform != "android" && input.Platform != "ios") || input.Model == "" || len(input.Model) > 160 || !utf8.ValidString(input.Model) || strings.ContainsFunc(input.Model, unicode.IsControl) {
		core.AbortError(c, http.StatusBadRequest, "手机型号无效")
		return
	}
	if !s.mobileAuthorized(c.Request.Context()) {
		core.AbortError(c, http.StatusForbidden, core.ErrMobileLocked.Error())
		return
	}
	p := &s.phones
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.record == nil || !p.pairedRequestLocked(c.Request) {
		core.AbortError(c, http.StatusForbidden, "请通过已配对的手机连接")
		return
	}
	if p.record.Device == nil || *p.record.Device != input {
		record := *p.record
		record.Device = &input
		if err := core.WritePrivate(s.phoneFile(), record); err != nil {
			core.RequestError(c, s.logger, err)
			return
		}
		p.record = &record
	}
	c.JSON(http.StatusOK, OKResponse{OK: true})
}

func (s *Service) removePhone(c *gin.Context) {
	p := &s.phones
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.pending != nil {
		p.pending()
		p.pending = nil
	}
	if err := os.Remove(s.phoneFile()); err != nil && !os.IsNotExist(err) {
		core.RequestError(c, s.logger, err)
		return
	}
	if p.serving != nil {
		p.serving()
		p.serving = nil
	}
	p.record = nil
	p.powerCtx = nil
	p.power = keepawake.State{}
	p.roomProof = ""
	p.roomCtx = nil
	p.status = ""
	c.JSON(http.StatusOK, RemovePhoneResponse{Paired: false})
}

func (s *Service) pairPhone(c *gin.Context) {
	var input PairPhoneRequest
	if !core.ReadJSON(c, &input, 8192) {
		return
	}
	lifetime := s.lifetimeContext()
	if lifetime.Err() != nil {
		core.AbortError(c, http.StatusServiceUnavailable, "服务正在退出")
		return
	}
	origin := ""
	if s.deps.Prefs != nil {
		origin = s.deps.Prefs.GetPreferences().MobileRelay
	}
	if origin == "" {
		origin = mobilelink.OfficialRelay
	}
	if input.Admin != "" && (origin == mobilelink.OfficialRelay || origin != input.Relay) {
		core.RequestError(c, s.logger, errors.New("请先保存自建中继地址"))
		return
	}
	p := &s.phones
	p.mu.Lock()
	if p.closed || p.record != nil {
		p.mu.Unlock()
		core.AbortError(c, http.StatusConflict, "请先移除已配对的手机")
		return
	}
	if p.pending != nil {
		p.pending()
	}
	ctx, cancel := context.WithTimeout(lifetime, 2*time.Minute)
	p.pending = cancel
	p.status = "等待扫码"
	p.mu.Unlock()
	complete := false
	defer func() {
		if !complete {
			cancel()
		}
	}()
	room, err := mobilelink.CreateRoom(ctx, origin, input.Admin)
	if err != nil {
		core.RequestError(c, s.logger, errors.New("中继未能创建连接。请检查网络、自建地址和管理令牌。"))
		return
	}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	host, err := remotelink.IdentityFromKey(key)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	code, raw, err := mobilelink.NewPairCode(origin, room, host.Pin)
	if err != nil {
		core.RequestError(c, s.logger, err)
		return
	}
	png, err := qrcode.Encode(raw, qrcode.Medium, 384)
	if err != nil {
		core.RequestError(c, s.logger, errors.New("无法生成二维码"))
		return
	}
	complete = true
	s.bg.Go(func() error {
		defer cancel()
		err := mobilelink.AcceptPair(ctx, code, room.HostToken, host, func(pin string) (mobilelink.PairedHost, error) {
			p.mu.Lock()
			defer p.mu.Unlock()
			var result mobilelink.PairedHost
			if ctx.Err() != nil || p.record != nil || p.closed {
				return result, errors.New("配对已结束")
			}
			var token [32]byte
			if _, err := rand.Read(token[:]); err != nil {
				return result, err
			}
			record := phoneRecord{Seed: key.Seed(), Relay: origin, Pin: pin, Admin: input.Admin, Lookup: base64.RawURLEncoding.EncodeToString(token[:])}
			if err := core.WritePrivate(s.phoneFile(), record); err != nil {
				return result, err
			}
			s.attachPhone(record)
			p.status = "手机已配对"
			return mobilelink.PairedHost{Version: 1, Relay: origin, HostPin: host.Pin, Lookup: record.Lookup}, nil
		})
		p.mu.Lock()
		defer p.mu.Unlock()
		if err != nil && ctx.Err() == nil && p.record == nil {
			p.status = "配对未完成，请重新生成二维码"
		}
		return nil
	})
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, PairPhoneResponse{
		Image:   "data:image/png;base64," + base64.StdEncoding.EncodeToString(png),
		Expires: room.ExpiresAt,
		Manual:  "CAGE-" + base64.RawURLEncoding.EncodeToString([]byte(raw)),
	})
}
