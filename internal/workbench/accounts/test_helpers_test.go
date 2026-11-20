package accounts

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

type testTryLock struct{ sync.Mutex }

type fakeRuntime struct {
	mu                  sync.Mutex
	profile             string
	origin              string
	ready               bool
	closing             bool
	guestUpdateRequired bool
	winProfile          *guestos.WindowsProfile
	ctx                 context.Context
	cancel              context.CancelFunc
	opLock              testTryLock
	safetyLock          sync.Mutex
}

func newFakeRuntime(t *testing.T) *fakeRuntime {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	return &fakeRuntime{
		profile: t.TempDir(),
		origin:  "http://127.0.0.1:18080",
		ctx:     ctx,
		cancel:  cancel,
	}
}

func (r *fakeRuntime) Profile() string                        { return r.profile }
func (r *fakeRuntime) ConfigPath() string                     { return "" }
func (r *fakeRuntime) Exe() string                            { return "cage" }
func (r *fakeRuntime) Origin() string                         { return r.origin }
func (r *fakeRuntime) InstanceID() string                     { return "test-instance" }
func (r *fakeRuntime) IsReady() bool                          { r.mu.Lock(); defer r.mu.Unlock(); return r.ready }
func (r *fakeRuntime) SetReady(v bool)                        { r.mu.Lock(); r.ready = v; r.mu.Unlock() }
func (r *fakeRuntime) IsClosing() bool                        { r.mu.Lock(); defer r.mu.Unlock(); return r.closing }
func (r *fakeRuntime) SetClosing(v bool)                      { r.mu.Lock(); r.closing = v; r.mu.Unlock() }
func (r *fakeRuntime) IsVMRunning() bool                      { return r.IsReady() }
func (r *fakeRuntime) IsClientOnly() bool                     { return false }
func (r *fakeRuntime) IsDesktopEntry() bool                   { return false }
func (r *fakeRuntime) LocalVMStorage() bool                   { return true }
func (r *fakeRuntime) StorageRecoveryRequired() bool          { return false }
func (r *fakeRuntime) MacSetupPending() bool                  { return false }
func (r *fakeRuntime) IsGuestUpdateRequired() bool            { r.mu.Lock(); defer r.mu.Unlock(); return r.guestUpdateRequired }
func (r *fakeRuntime) SetGuestUpdateRequired(v bool)          { r.mu.Lock(); r.guestUpdateRequired = v; r.mu.Unlock() }
func (r *fakeRuntime) GuestCredentials() core.GuestCredentials { return core.GuestCredentials{} }
func (r *fakeRuntime) ToolsNetworkAllowed() bool              { return true }
func (r *fakeRuntime) DesktopKey() ([]byte, error)            { return nil, nil }
func (r *fakeRuntime) WindowsCapabilities() (map[string]bool, string, bool) {
	return nil, "", false
}
func (r *fakeRuntime) WindowsRemoteHome() string               { return "" }
func (r *fakeRuntime) RefreshWindowsComponents()               {}
func (r *fakeRuntime) MacOSProfile() *guestos.MacOSProfile     { return nil }
func (r *fakeRuntime) WindowsProfile() *guestos.WindowsProfile { r.mu.Lock(); defer r.mu.Unlock(); return r.winProfile }
func (r *fakeRuntime) SetWindowsProfile(p *guestos.WindowsProfile) { r.mu.Lock(); r.winProfile = p; r.mu.Unlock() }
func (r *fakeRuntime) OpLocker() core.TryLocker                { return &r.opLock }
func (r *fakeRuntime) OpTryLock() bool                         { return r.opLock.TryLock() }
func (r *fakeRuntime) OpUnlock()                               { r.opLock.Unlock() }
func (r *fakeRuntime) SafetyLocker() sync.Locker               { return &r.safetyLock }
func (r *fakeRuntime) LifetimeContext() context.Context        { return r.ctx }
func (r *fakeRuntime) ControlContext() (context.Context, context.CancelFunc) {
	return context.WithCancel(r.ctx)
}
func (r *fakeRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	if parent == nil {
		parent = r.ctx
	}
	if parent.Err() != nil {
		return nil, nil, parent.Err()
	}
	return parent, func() {}, nil
}
func (r *fakeRuntime) SetMacSetupProjectsChecked(time.Time) {}
func (r *fakeRuntime) NetworkMonitorDone() <-chan struct{}  { return nil }
func (r *fakeRuntime) IncProjectOperationWaiters()          {}
func (r *fakeRuntime) DecProjectOperationWaiters()          {}
func (r *fakeRuntime) LockProjectOperation(context.Context) bool {
	return true
}
func (r *fakeRuntime) Shutdown() { r.SetClosing(true); r.cancel() }

type fakePrefs struct{ command string }

func (p *fakePrefs) GetPreferences() core.Preferences {
	return core.Preferences{ClaudeTerminalCommand: p.ClaudeTerminalCommand()}
}
func (p *fakePrefs) Workspace() string               { return "" }
func (p *fakePrefs) SetClientWorkspace(string)       {}
func (p *fakePrefs) SaveWorkspace(string) error      { return nil }
func (p *fakePrefs) BrowserHomeURL() string          { return "" }
func (p *fakePrefs) SaveBrowserHomeURL(string) error { return nil }
func (p *fakePrefs) ClaudeTerminalCommand() string {
	if p.command == "" {
		return "claude"
	}
	return p.command
}

type fakeSafety struct {
	mu     sync.Mutex
	exitIP string
	paused bool
}

func (s *fakeSafety) RunSafetyCheck() error                                       { return nil }
func (s *fakeSafety) CheckMacOSNetwork() error                                    { return nil }
func (s *fakeSafety) MacOSGuestObservation(context.Context, map[string]any) (core.MacOSGuestObservation, error) {
	return core.MacOSGuestObservation{}, nil
}
func (s *fakeSafety) GuestSettingsOK(core.MacOSGuestObservation, cage.Config) bool { return true }
func (s *fakeSafety) MonitorSafety()                                               {}
func (s *fakeSafety) CancelMonitor()                                               {}
func (s *fakeSafety) MonitorNetwork(context.Context)                               {}
func (s *fakeSafety) MonitorNetworkTick()                                          {}
func (s *fakeSafety) CheckNetworkIfWanted() error                                  { return nil }
func (s *fakeSafety) CurrentExitIP() string                                        { s.mu.Lock(); defer s.mu.Unlock(); return s.exitIP }
func (s *fakeSafety) SetExitIP(ip string)                                          { s.mu.Lock(); s.exitIP = ip; s.mu.Unlock() }
func (s *fakeSafety) LocationSnapshot() *core.Location                             { return nil }
func (s *fakeSafety) NetworkPaused() bool                                          { s.mu.Lock(); defer s.mu.Unlock(); return s.paused }
func (s *fakeSafety) ProxyNetworkLost() bool                                       { return false }
func (s *fakeSafety) PauseVersion() uint64                                         { return 0 }
func (s *fakeSafety) CurrentNetworkError() string                                  { return "" }
func (s *fakeSafety) ClearExitObservations()                                       {}
func (s *fakeSafety) SetMonitorError(string)                                       {}
func (s *fakeSafety) PauseNetworkNow(string) error                                 { return nil }
func (s *fakeSafety) RevokeNetworkNow(string, bool) error                          { return nil }
func (s *fakeSafety) FinishLocationProbe(cage.Config, core.Location, error) error  { return nil }
func (s *fakeSafety) GateClient() (*cage.GateClient, error)                        { return nil, nil }
func (s *fakeSafety) PublishGate(cage.GateStatus)                                  {}
func (s *fakeSafety) RecoverNetwork()                                              {}
func (s *fakeSafety) SaveNetworkIntent(bool) error                                 { return nil }
func (s *fakeSafety) ResumeNetworkIntentAt(uint64) error                           { return nil }
func (s *fakeSafety) RestoreNetworkIntent() error                                  { return nil }
func (s *fakeSafety) StartWindowsNetwork() error                                   { return nil }
func (s *fakeSafety) CloseWindowsNetwork()                                         {}
func (s *fakeSafety) SafetySnapshot() core.SafetySnapshot                          { return core.SafetySnapshot{} }
func (s *fakeSafety) ApplyWindowsGuestSettings(context.Context, cage.Config) error { return nil }

type fakeTerminals struct {
	mu          sync.Mutex
	snapshots   []map[string]any
	created     []core.TerminalRequest
	removed     []string
	createErr   error
	byID        map[string]core.TerminalHandle
}

func (f *fakeTerminals) HasLiveTerminals() bool { return false }
func (f *fakeTerminals) TerminalSnapshots() []map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]map[string]any(nil), f.snapshots...)
}
func (f *fakeTerminals) CanStart() error             { return nil }
func (f *fakeTerminals) IsTerminalReady(string) bool { return true }
func (f *fakeTerminals) GetTerminal(id string) core.TerminalHandle {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.byID[id]
}
func (f *fakeTerminals) TerminalForConversation(string) core.TerminalHandle { return nil }
func (f *fakeTerminals) ExistingClaudeLogin(accountID string, login bool) (core.TerminalHandle, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range f.snapshots {
		if s["closed"] == false && s["claude_account_id"] == accountID {
			if s["kind"] == "claude-login" {
				return fakeTerminalHandle{id: "login"}, nil
			}
			if login {
				return nil, fmt.Errorf("请先关闭仍在使用该账号的终端")
			}
		}
	}
	return nil, nil
}
func (f *fakeTerminals) CreateTerminal(req core.TerminalRequest) (core.TerminalHandle, error) {
	return f.CreateTerminalLocked(req)
}
func (f *fakeTerminals) CreateTerminalLocked(req core.TerminalRequest) (core.TerminalHandle, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.created = append(f.created, req)
	if f.createErr != nil {
		return nil, f.createErr
	}
	return fakeTerminalHandle{id: "term-" + req.SharedID}, nil
}
func (f *fakeTerminals) StartSessionWithPTY(*exec.Cmd, string, string, core.ClaudeSelection, func(), func() (core.TerminalPTY, error)) (core.TerminalHandle, error) {
	return nil, nil
}
func (f *fakeTerminals) StartWindowsGuestTerminalRequest(*exec.Cmd, any) (core.TerminalPTY, error) {
	return nil, nil
}
func (f *fakeTerminals) ReadClaudeGuestSnapshot(context.Context, string) (core.ClaudeGuestSnapshot, error) {
	return core.ClaudeGuestSnapshot{}, nil
}
func (f *fakeTerminals) ReadClaudeGuestUsage(context.Context, string, string) (core.ClaudeGuestSnapshot, error) {
	return core.ClaudeGuestSnapshot{}, nil
}
func (f *fakeTerminals) Remove(id string) {
	f.mu.Lock()
	f.removed = append(f.removed, id)
	f.mu.Unlock()
}
func (f *fakeTerminals) CloseAll()    {}
func (f *fakeTerminals) Close() error { return nil }

type fakeTerminalHandle struct{ id string }

func (h fakeTerminalHandle) ID() string                          { return h.id }
func (h fakeTerminalHandle) Summary() map[string]any             { return nil }
func (h fakeTerminalHandle) OwnsConversation() bool              { return true }
func (h fakeTerminalHandle) Done() <-chan struct{}               { return make(chan struct{}) }
func (h fakeTerminalHandle) History() []byte                     { return nil }
func (h fakeTerminalHandle) EnqueueInput(context.Context, string) error {
	return nil
}
func (h fakeTerminalHandle) StartCLIStartup()              {}
func (h fakeTerminalHandle) FinishCLIStartup()             {}
func (h fakeTerminalHandle) SetConversation(string, string) {}
func (h fakeTerminalHandle) SetConversationEnded()         {}

type fakeMobile struct {
	mu           sync.Mutex
	convLock     sync.Mutex
	authorized   bool
	activeCounts map[string]int
	records      map[string]*core.MobileRecord
	terminalView map[string]core.MobileSession
	channelFn    func(ctx context.Context, mode string, input, output any) error
	profileDir   string
}

func newFakeMobile(profile string) *fakeMobile {
	return &fakeMobile{
		authorized:   true,
		activeCounts: map[string]int{},
		records:      map[string]*core.MobileRecord{},
		terminalView: map[string]core.MobileSession{},
		profileDir:   profile,
	}
}

func (m *fakeMobile) HasActiveTurns() bool                  { return len(m.AccountActiveCounts()) > 0 }
func (m *fakeMobile) HasActiveAccountTurn(id string) bool   { return m.AccountActiveCounts()[id] > 0 }
func (m *fakeMobile) AccountActiveCounts() map[string]int {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]int, len(m.activeCounts))
	for k, v := range m.activeCounts {
		out[k] = v
	}
	return out
}
func (m *fakeMobile) StopAllTurns()                                {}
func (m *fakeMobile) PairedPhoneRoom(*gin.Context) context.Context { return context.Background() }
func (m *fakeMobile) RestorePhone() error                          { return nil }
func (m *fakeMobile) StopPhone()                                   {}
func (m *fakeMobile) PhoneStatusMessage() string                   { return "" }
func (m *fakeMobile) MobileAuthorized(context.Context) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.authorized
}
func (m *fakeMobile) AuthorizedMobileSession(c *gin.Context) (core.MobileSession, bool) {
	v, _, ok := m.AuthorizedMobileSessionRecord(c)
	return v, ok
}
func (m *fakeMobile) AuthorizedMobileSessionRecord(c *gin.Context) (core.MobileSession, bool, bool) {
	id := c.Param("id")
	rec, err := m.MobileRecord(id)
	if err != nil {
		core.AbortError(c, http.StatusNotFound, "not found")
		return core.MobileSession{}, false, false
	}
	return rec.MobileSession, rec.Terminal, true
}
func (m *fakeMobile) ConversationLocker() sync.Locker { return &m.convLock }
func (m *fakeMobile) MobileRecord(id string) (*core.MobileRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.records[id]
	if !ok {
		return nil, os.ErrNotExist
	}
	b, _ := json.Marshal(rec)
	var cp core.MobileRecord
	_ = json.Unmarshal(b, &cp)
	return &cp, nil
}
func (m *fakeMobile) putRecord(rec *core.MobileRecord) {
	m.mu.Lock()
	defer m.mu.Unlock()
	b, _ := json.Marshal(rec)
	var cp core.MobileRecord
	_ = json.Unmarshal(b, &cp)
	m.records[rec.ID] = &cp
}
func (m *fakeMobile) SaveMobileRecordTerminalID(id, termID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if rec, ok := m.records[id]; ok {
		rec.TerminalID = termID
	}
	return nil
}
func (m *fakeMobile) SaveMobileRecordSwitch(record *core.MobileRecord) error {
	m.putRecord(record)
	return nil
}
func (m *fakeMobile) SetMobileSwitchPolicy(id, policy string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.records[id]
	if !ok {
		return os.ErrNotExist
	}
	if rec.Switch != nil && rec.Switch.Phase != "completed" {
		return fmt.Errorf("账号交接中，请等待完成后修改授权")
	}
	rec.SwitchPolicy = policy
	return nil
}
func (m *fakeMobile) RunCLIChannel(ctx context.Context, mode string, input, output any) error {
	if m.channelFn != nil {
		return m.channelFn(ctx, mode, input, output)
	}
	return nil
}
func (m *fakeMobile) WindowsConversationInput(*core.MobileRecord, map[string]any) error { return nil }
func (m *fakeMobile) WindowsCLIRequest(context.Context, map[string]any, any) error    { return nil }
func (m *fakeMobile) MacOSLegacyWorkspace(*core.MobileRecord) string                  { return "" }
func (m *fakeMobile) CreateWindowsCLITerminal(core.TerminalRequest) (core.TerminalHandle, error) {
	return nil, nil
}
func (m *fakeMobile) CheckFoldersIdle(context.Context, []string, []string, bool) error { return nil }
func (m *fakeMobile) PrepareCLIConnection(core.TerminalHandle, string)                 {}
func (m *fakeMobile) TerminalConversationView(_ context.Context, id string) (core.MobileSession, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if v, ok := m.terminalView[id]; ok {
		return v, nil
	}
	if rec, ok := m.records[id]; ok {
		return rec.MobileSession, nil
	}
	return core.MobileSession{}, os.ErrNotExist
}
func (m *fakeMobile) TerminalConversationAction(context.Context, string, map[string]any) (core.MobileSession, error) {
	return core.MobileSession{}, nil
}
func (m *fakeMobile) PrepareTerminalConversation(string, core.ClaudeSelection, string) (string, *core.MobileRecord, error) {
	return "", nil, nil
}
func (m *fakeMobile) StopTerminalConversation(context.Context, core.MobileSession, string) (core.MobileSession, error) {
	return core.MobileSession{}, nil
}
func (m *fakeMobile) SetSessionArchived(string, bool, context.Context) error { return nil }
func (m *fakeMobile) TerminalSummaries() []map[string]any                   { return nil }

type fakeEvents struct {
	mu     sync.Mutex
	events []struct {
		typ     string
		payload any
	}
}

func (e *fakeEvents) Publish(typ string, payload any) uint64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.events = append(e.events, struct {
		typ     string
		payload any
	}{typ, payload})
	return uint64(len(e.events))
}

type testHarness struct {
	svc       *Service
	runtime   *fakeRuntime
	safety    *fakeSafety
	terminals *fakeTerminals
	mobile    *fakeMobile
	events    *fakeEvents
	engine    *gin.Engine
	session   string
	cookie    string
}

func newTestHarness(t *testing.T) *testHarness {
	t.Helper()
	rt := newFakeRuntime(t)
	sf := &fakeSafety{}
	tm := &fakeTerminals{}
	mb := newFakeMobile(rt.Profile())
	ev := &fakeEvents{}
	var raw [16]byte
	_, _ = rand.Read(raw[:])
	sess := hex.EncodeToString(raw[:])
	cookie := "cage_session"
	svc := New(Deps{
		Runtime:   rt,
		Prefs:     &fakePrefs{},
		Safety:    sf,
		Terminals: tm,
		Mobile:    mb,
		Events:    ev,
	})
	t.Cleanup(func() { _ = svc.Close() })
	engine := gin.New()
	engine.Use(
		core.HostCheck(rt.Origin()),
		core.SecurityHeaders(rt.Origin()),
		core.OriginCheck(rt.Origin()),
		core.SessionAuth(cookie, sess),
	)
	reg := openapi.NewRegistry("test", "1.0.0")
	svc.RegisterRoutes(reg)
	reg.Mount(engine)
	return &testHarness{
		svc: svc, runtime: rt, safety: sf, terminals: tm, mobile: mb, events: ev, engine: engine, session: sess, cookie: cookie,
	}
}

func (h *testHarness) request(method, path, origin, body string, withSession bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, h.runtime.Origin()+path, strings.NewReader(body))
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if withSession {
		req.AddCookie(&http.Cookie{Name: h.cookie, Value: h.session})
	}
	w := httptest.NewRecorder()
	h.engine.ServeHTTP(w, req)
	return w
}
