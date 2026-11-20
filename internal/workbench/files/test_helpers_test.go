package files

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
	"golang.org/x/crypto/ssh"
)

func init() {
	gin.SetMode(gin.TestMode)
}

const testBrowserFileID = "34e399c1-78fe-4cf1-93b0-d7fef431b211"

type fakeRuntime struct {
	core.RuntimeContext
	mu         sync.Mutex
	profile    string
	origin     string
	ready      bool
	closing    bool
	creds      core.GuestCredentials
	macProfile *guestos.MacOSProfile
	winProfile *guestos.WindowsProfile
	ctx        context.Context
	cancel     context.CancelFunc
	activities sync.WaitGroup
	opMu       fakeTryMutex
}

type fakeTryMutex struct {
	sync.Mutex
}

func (m *fakeTryMutex) TryLock() bool { return m.Mutex.TryLock() }

func newFakeRuntime(t *testing.T) *fakeRuntime {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	return &fakeRuntime{
		profile: t.TempDir(),
		origin:  "http://127.0.0.1:17777",
		creds:   core.GuestCredentials{Token: "guest-token"},
		ctx:     ctx,
		cancel:  cancel,
	}
}

func (f *fakeRuntime) setOrigin(origin string) { f.mu.Lock(); f.origin = origin; f.mu.Unlock() }
func (f *fakeRuntime) Profile() string         { return f.profile }
func (f *fakeRuntime) ConfigPath() string      { return filepath.Join(f.profile, "config.json") }
func (f *fakeRuntime) Origin() string          { f.mu.Lock(); defer f.mu.Unlock(); return f.origin }
func (f *fakeRuntime) InstanceID() string      { return "test-instance" }
func (f *fakeRuntime) IsReady() bool           { f.mu.Lock(); defer f.mu.Unlock(); return f.ready }
func (f *fakeRuntime) SetReady(r bool)         { f.mu.Lock(); f.ready = r; f.mu.Unlock() }
func (f *fakeRuntime) IsClosing() bool         { f.mu.Lock(); defer f.mu.Unlock(); return f.closing }
func (f *fakeRuntime) SetClosing(c bool)       { f.mu.Lock(); f.closing = c; f.mu.Unlock() }
func (f *fakeRuntime) beginClose() {
	f.SetClosing(true)
	f.cancel()
	f.activities.Wait()
}
func (f *fakeRuntime) GuestCredentials() core.GuestCredentials {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.creds
}
func (f *fakeRuntime) MacOSProfile() *guestos.MacOSProfile     { return f.macProfile }
func (f *fakeRuntime) WindowsProfile() *guestos.WindowsProfile { return f.winProfile }
func (f *fakeRuntime) OpLocker() core.TryLocker                { return &f.opMu }
func (f *fakeRuntime) OpTryLock() bool                         { return f.opMu.TryLock() }
func (f *fakeRuntime) OpUnlock()                               { f.opMu.Unlock() }
func (f *fakeRuntime) LockProjectOperation(context.Context) bool {
	return f.opMu.TryLock()
}
func (f *fakeRuntime) LifetimeContext() context.Context { return f.ctx }
func (f *fakeRuntime) BeginActivity(parent context.Context) (context.Context, func(), error) {
	if f.IsClosing() {
		return nil, nil, core.ErrJobsClosed
	}
	f.activities.Add(1)
	var once sync.Once
	return parent, func() { once.Do(f.activities.Done) }, nil
}

type fakeGuestExecutor struct {
	core.GuestExecutor
	envDir    string
	sshTarget string
	sshCmdFn  func(ctx context.Context, args ...string) *exec.Cmd
}

func (g *fakeGuestExecutor) EnvironmentDir() string { return g.envDir }
func (g *fakeGuestExecutor) SSHTarget() string {
	if g.sshTarget != "" {
		return g.sshTarget
	}
	return "cage-guest"
}
func (g *fakeGuestExecutor) LinuxTemplate(s string) (string, error) { return s, nil }
func (g *fakeGuestExecutor) GuestShared(context.Context, string) (core.GuestSessionReply, bool, error) {
	return core.GuestSessionReply{}, false, nil
}
func (g *fakeGuestExecutor) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	if g.sshCmdFn != nil {
		return g.sshCmdFn(ctx, args...)
	}
	return exec.CommandContext(ctx, "ssh", args...)
}
func (g *fakeGuestExecutor) LinuxPathHasPrefix(p, prefix string) bool {
	return len(p) >= len(prefix) && p[:len(prefix)] == prefix
}

type fakeGuestAPI struct {
	core.GuestAPIExecutor
	fn func(ctx context.Context, token, method, path string, body []byte) ([]byte, error)
}

func (a *fakeGuestAPI) GuestAPI(ctx context.Context, method, path string, body []byte) ([]byte, error) {
	return a.GuestAPIWithToken(ctx, "", method, path, body)
}
func (a *fakeGuestAPI) GuestAPIWithToken(ctx context.Context, token, method, path string, body []byte) ([]byte, error) {
	if a.fn != nil {
		return a.fn(ctx, token, method, path, body)
	}
	return []byte(`{}`), nil
}

type fakeProjectResolver struct {
	core.ProjectResolver
	paths         []string
	connectErr    error
	winProjects   map[string]struct{ ID, Path, Grant string }
	clientMountFn func(string) bool
}

func (p *fakeProjectResolver) ProjectPaths() ([]string, error) { return p.paths, nil }
func (p *fakeProjectResolver) ConnectProject(ws string, _ bool) (string, error) {
	if p.connectErr != nil {
		return "", p.connectErr
	}
	return "", fmt.Errorf("请先通过打开项目允许访问 %s", ws)
}
func (p *fakeProjectResolver) CLIWorkspace(ws string) string { return core.GuestPath(ws) }
func (p *fakeProjectResolver) IsClientMountPath(path string) bool {
	if p.clientMountFn != nil {
		return p.clientMountFn(path)
	}
	return false
}
func (p *fakeProjectResolver) MacOSProjectPath(user, hostPath string) string {
	return "/Users/" + user + "/Projects/" + filepath.Base(hostPath)
}
func (p *fakeProjectResolver) MacOSLegacyProjectPath(user, hostPath string) string {
	return "/Volumes/Cage/" + user + "/" + filepath.Base(hostPath)
}
func (p *fakeProjectResolver) WindowsProjectForHost(ws string) (string, string, string, error) {
	if info, ok := p.winProjects[ws]; ok {
		return info.ID, info.Path, info.Grant, nil
	}
	return "", "", "", fmt.Errorf("未连接项目 %s", ws)
}

type fakeTerminalInspector struct {
	core.TerminalInspector
	ready map[string]bool
}

func (f *fakeTerminalInspector) IsTerminalReady(id string) bool { return f.ready[id] }

type fakeEventRecorder struct {
	mu     sync.Mutex
	events []publishedEvent
}

type publishedEvent struct {
	Type    string
	Payload controlws.DownloadsPayload
}

func (r *fakeEventRecorder) Publish(eventType string, payload any) uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if dl, ok := payload.(controlws.DownloadsPayload); ok {
		r.events = append(r.events, publishedEvent{Type: eventType, Payload: dl})
	}
	return uint64(len(r.events))
}

func (r *fakeEventRecorder) snapshot() []publishedEvent {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]publishedEvent(nil), r.events...)
}

type fakeDesktopController struct {
	core.DesktopController
	rt    *fakeRuntime
	guest *fakeGuestExecutor
	winFn func(ctx context.Context, action string, input any, output any) error
	macFn func(ctx context.Context, input core.MacOSWindowRequest) ([]byte, error)
}

func (d *fakeDesktopController) WindowsDesktopRequest(ctx context.Context, action string, input any, output any) error {
	if d.winFn != nil {
		return d.winFn(ctx, action, input, output)
	}
	cmd, err := guestos.WindowsRelayCommand(ctx, d.rt.Profile(), "desktop")
	if err != nil {
		return err
	}
	reqMap := map[string]any{"action": action}
	if input != nil {
		raw, _ := json.Marshal(input)
		_ = json.Unmarshal(raw, &reqMap)
		reqMap["action"] = action
	}
	data, _ := json.Marshal(reqMap)
	cmd.Stdin = bytes.NewReader(append(data, '\n'))
	out, err := cmd.Output()
	if err != nil {
		return err
	}
	var errCheck struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(out, &errCheck) == nil && errCheck.Error != "" {
		return core.WindowsWindowFailure{Code: errCheck.Error}
	}
	if output != nil {
		return json.Unmarshal(out, output)
	}
	return nil
}

func (d *fakeDesktopController) WindowsDesktopQuick(ctx context.Context, action string, input any, output any) error {
	return d.WindowsDesktopRequest(ctx, action, input, output)
}

func (d *fakeDesktopController) MacOSWindowCall(ctx context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	if d.macFn != nil {
		return d.macFn(ctx, input)
	}
	cmd := d.guest.SSHCommand(ctx, "-T", d.guest.SSHTarget(), "--", core.MacOSWindowSocketCommand)
	data, _ := json.Marshal(input)
	cmd.Stdin = bytes.NewReader(append(data, '\n'))
	return cmd.Output()
}

func (d *fakeDesktopController) MacOSWindowQuick(ctx context.Context, input core.MacOSWindowRequest) ([]byte, error) {
	return d.MacOSWindowCall(ctx, input)
}

func (d *fakeDesktopController) WindowsWindowConnection(ctx context.Context) (core.NativeWindowConnection, error) {
	txCtx, cancel := context.WithCancel(ctx)
	cmd, err := guestos.WindowsRelayCommand(txCtx, d.rt.Profile(), "desktop")
	if err != nil {
		cancel()
		return nil, err
	}
	return d.StartWindowConnection(cmd, cancel)
}

type fakePipeWindowConn struct {
	mu     sync.Mutex
	cmd    *exec.Cmd
	cancel context.CancelFunc
	stdin  io.WriteCloser
	stdout *json.Decoder
}

func (c *fakePipeWindowConn) Close() {
	c.cancel()
	if c.stdin != nil {
		_ = c.stdin.Close()
	}
	_ = c.cmd.Wait()
}

func (c *fakePipeWindowConn) Request(input, output any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	line, err := json.Marshal(input)
	if err != nil {
		return err
	}
	if _, err := c.stdin.Write(append(line, '\n')); err != nil {
		return err
	}
	var raw json.RawMessage
	if err := c.stdout.Decode(&raw); err != nil {
		return err
	}
	var errCheck struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(raw, &errCheck) == nil && errCheck.Error != "" {
		return core.WindowsWindowFailure{Code: errCheck.Error}
	}
	if output != nil {
		return json.Unmarshal(raw, output)
	}
	return nil
}

func (d *fakeDesktopController) StartWindowConnection(cmd *exec.Cmd, cancel context.CancelFunc) (core.NativeWindowConnection, error) {
	in, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		_ = in.Close()
		cancel()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		_ = in.Close()
		_ = out.Close()
		cancel()
		return nil, err
	}
	return &fakePipeWindowConn{
		cmd:    cmd,
		cancel: cancel,
		stdin:  in,
		stdout: json.NewDecoder(out),
	}, nil
}

type fakeClipboardBridge struct {
	core.ClipboardBridge
	guest *fakeGuestExecutor
}

func (b *fakeClipboardBridge) ClipboardUploadCommand(ctx context.Context) (*exec.Cmd, error) {
	return b.guest.SSHCommand(ctx, "-T", b.guest.SSHTarget(), "--", "exec '/Applications/Workspace Clipboard.app/Contents/MacOS/WsGuestClipboard' --client upload"), nil
}

func newTestRouter(rt *fakeRuntime, svc *Service, sessionSecret string) http.Handler {
	engine := gin.New()
	engine.Use(func(c *gin.Context) { core.SecurityHeaders(rt.Origin())(c) })
	engine.Use(func(c *gin.Context) { core.OriginCheck(rt.Origin())(c) })
	engine.Use(func(c *gin.Context) { core.SessionAuth(core.SessionCookieName(rt.Origin()), sessionSecret)(c) })
	reg := openapi.NewRegistry("Cage Test", "test")
	svc.RegisterRoutes(reg)
	reg.Mount(engine)
	return engine
}

func doRequest(handler http.Handler, rt *fakeRuntime, method, path, origin, body string, withAuth bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, rt.Origin()+path, bytes.NewBufferString(body))
	if body != "" && (method == http.MethodPost || method == http.MethodPut || method == http.MethodPatch) {
		if len(body) > 0 && body[0] == '{' {
			req.Header.Set("Content-Type", "application/json")
		} else {
			req.Header.Set("Content-Type", "application/octet-stream")
		}
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if withAuth {
		req.AddCookie(&http.Cookie{Name: core.SessionCookieName(rt.Origin()), Value: "session-secret"})
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	return w
}

func newFakeMacSSH(t *testing.T, rt *fakeRuntime, handleCmd func(ssh.Channel, string) (uint32, bool)) *fakeGuestExecutor {
	t.Helper()
	sshBin, err := exec.LookPath("ssh")
	if err != nil {
		t.Skip("OpenSSH is unavailable")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })

	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	identity, err := ssh.MarshalPrivateKey(key, "test-key")
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(t.TempDir(), "id_ed25519")
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(identity), 0600); err != nil {
		t.Fatal(err)
	}
	knownHostsPath := filepath.Join(t.TempDir(), "known_hosts")
	if err := os.WriteFile(knownHostsPath, []byte("cage-guest "+string(ssh.MarshalAuthorizedKey(signer.PublicKey()))), 0600); err != nil {
		t.Fatal(err)
	}

	cfg := &ssh.ServerConfig{NoClientAuth: true}
	cfg.AddHostKey(signer)

	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_, chans, reqs, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				go ssh.DiscardRequests(reqs)
				for newChan := range chans {
					if newChan.ChannelType() != "session" {
						_ = newChan.Reject(ssh.UnknownChannelType, "unsupported")
						continue
					}
					ch, chReqs, err := newChan.Accept()
					if err != nil {
						continue
					}
					go func(channel ssh.Channel, requests <-chan *ssh.Request) {
						defer channel.Close()
						for req := range requests {
							if req.Type != "exec" || len(req.Payload) < 4 {
								_ = req.Reply(false, nil)
								continue
							}
							n := int(req.Payload[0])<<24 | int(req.Payload[1])<<16 | int(req.Payload[2])<<8 | int(req.Payload[3])
							if 4+n > len(req.Payload) {
								_ = req.Reply(false, nil)
								continue
							}
							command := string(req.Payload[4 : 4+n])
							_ = req.Reply(true, nil)
							code, handled := handleCmd(channel, command)
							if !handled {
								code = 1
							}
							_, _ = channel.SendRequest("exit-status", false, []byte{byte(code >> 24), byte(code >> 16), byte(code >> 8), byte(code)})
							return
						}
					}(ch, chReqs)
				}
			}(conn)
		}
	}()

	port := listener.Addr().(*net.TCPAddr).Port
	return &fakeGuestExecutor{
		envDir: filepath.Join(rt.Profile(), "env"),
		sshCmdFn: func(ctx context.Context, args ...string) *exec.Cmd {
			baseArgs := []string{
				"-F", "/dev/null",
				"-o", "BatchMode=yes",
				"-o", "StrictHostKeyChecking=yes",
				"-o", "UserKnownHostsFile=" + knownHostsPath,
				"-o", fmt.Sprintf("Port=%d", port),
				"-o", "HostKeyAlias=cage-guest",
				"-i", keyPath,
				"-l", "devuser",
				"-p", fmt.Sprintf("%d", port),
				"127.0.0.1",
			}
			cmdArgs := args
			for i, a := range args {
				if a == "--" && i+1 < len(args) {
					cmdArgs = args[i+1:]
					break
				}
			}
			return exec.CommandContext(ctx, sshBin, append(baseArgs, cmdArgs...)...)
		},
	}
}
