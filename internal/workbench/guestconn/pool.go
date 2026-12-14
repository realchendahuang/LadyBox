// Package guestconn maintains a single persistent golang.org/x/crypto/ssh
// multiplexed client per guest VM instance so browser control (18500), IDE
// proxy (18443), guestd RPC, and VNC streams share one authenticated transport
// without spawning an external `ssh -W` subprocess per connection.
package guestconn

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

const (
	defaultConnectTimeout = 3 * time.Second
	keepaliveInterval     = 15 * time.Second
	keepaliveTimeout      = 5 * time.Second
)

// Endpoint describes the parsed local VM SSH endpoint from ssh.config.
type Endpoint struct {
	Host            string
	Port            int
	User            string
	IdentityFiles   []string
	KnownHostsFiles []string
	StrictHostKey   string
}

// ParseSSHConfig extracts connection parameters for the instance's ssh.config
// produced by vzengine. Only loopback endpoints without ProxyCommand/ProxyJump are
// accepted for direct multiplexed dialing.
func ParseSSHConfig(configPath string) (Endpoint, error) {
	f, err := os.Open(configPath)
	if err != nil {
		return Endpoint{}, err
	}
	defer f.Close()

	ep := Endpoint{
		Host: "127.0.0.1",
		Port: 22,
	}
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, val := splitSSHDirective(line)
		if key == "" || val == "" {
			continue
		}
		switch strings.ToLower(key) {
		case "hostname":
			ep.Host = unquoteSSHValue(val)
		case "port":
			if p, err := strconv.Atoi(unquoteSSHValue(val)); err == nil && p > 0 && p <= 65535 {
				ep.Port = p
			}
		case "user":
			ep.User = unquoteSSHValue(val)
		case "identityfile":
			p := expandHome(unquoteSSHValue(val))
			if p != "" {
				ep.IdentityFiles = append(ep.IdentityFiles, p)
			}
		case "userknownhostsfile":
			for _, field := range strings.Fields(val) {
				p := expandHome(unquoteSSHValue(field))
				if p != "" && p != "/dev/null" && !strings.EqualFold(p, "none") {
					ep.KnownHostsFiles = append(ep.KnownHostsFiles, p)
				}
			}
		case "stricthostkeychecking":
			ep.StrictHostKey = strings.ToLower(unquoteSSHValue(val))
		case "proxycommand", "proxyjump":
			v := strings.ToLower(unquoteSSHValue(val))
			if v != "" && v != "none" {
				return Endpoint{}, errors.New("proxy directives require external ssh fallback")
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return Endpoint{}, err
	}
	if ep.User == "" || len(ep.IdentityFiles) == 0 {
		return Endpoint{}, errors.New("incomplete ssh.config for multiplexed dialer")
	}
	// Restrict native pool strictly to loopback VM forwards unless explicit.
	ip := net.ParseIP(ep.Host)
	if ep.Host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		return Endpoint{}, fmt.Errorf("non-loopback ssh host %q uses external ssh path", ep.Host)
	}
	return ep, nil
}

func splitSSHDirective(line string) (string, string) {
	idx := strings.IndexAny(line, " \t=")
	if idx <= 0 {
		return "", ""
	}
	key := strings.TrimSpace(line[:idx])
	val := strings.TrimSpace(strings.TrimLeft(line[idx:], " \t="))
	return key, val
}

func unquoteSSHValue(v string) string {
	v = strings.TrimSpace(v)
	if len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' {
		return v[1 : len(v)-1]
	}
	return v
}

func expandHome(p string) string {
	if strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

// Pool manages one lazily-opened multiplexed SSH client for a guest instance.
type Pool struct {
	configPathFn func() string

	mu       sync.Mutex
	client   *ssh.Client
	cfgKey   string
	stopKeep context.CancelFunc
	closed   bool
}

// NewPool creates a multiplexed SSH connection pool bound to configPathFn,
// which returns the current VM instance's ssh.config path.
func NewPool(configPathFn func() string) *Pool {
	return &Pool{configPathFn: configPathFn}
}

func (p *Pool) haSockPath() string {
	if p == nil || p.configPathFn == nil {
		return ""
	}
	cfg := strings.TrimSpace(p.configPathFn())
	if cfg == "" {
		return ""
	}
	sock := filepath.Join(filepath.Dir(cfg), vzengine.HostAgentSock)
	if _, err := os.Stat(sock); err != nil {
		return ""
	}
	return sock
}

// DialVsockRPC opens a native AF_VSOCK stream directly to guest ws-sessiond
// RPC (port 9001) via ha.sock, bypassing SSH completely.
func (p *Pool) DialVsockRPC(ctx context.Context) (net.Conn, error) {
	sock := p.haSockPath()
	if sock == "" {
		return nil, errors.New("vz ha.sock unavailable")
	}
	return vzengine.DialVsockViaHASock(ctx, sock, vzengine.VsockPortRPC)
}

// DialVsockPTY opens a native framed AF_VSOCK interactive PTY session on
// guest ws-sessiond (port 9003) via ha.sock, bypassing external ssh entirely.
func (p *Pool) DialVsockPTY(ctx context.Context, req guestd.PTYStartRequest) (*guestd.PTYConn, error) {
	sock := p.haSockPath()
	if sock == "" {
		return nil, errors.New("vz ha.sock unavailable")
	}
	rawConn, err := vzengine.DialVsockViaHASock(ctx, sock, vzengine.VsockPortPTY)
	if err != nil {
		return nil, err
	}
	return guestd.DialVsockPTY(ctx, rawConn, req)
}

func isGuestVsockTargetError(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "guest vsock dial ") || strings.Contains(msg, "failed: ERR ")
}

// DialTCP opens a stream to guestAddr (e.g. "127.0.0.1:18500"). On macOS with
// native vzengine + ws-sessiond, it connects directly over AF_VSOCK:9002 with
// zero SSH overhead, transparently falling back to multiplexed SSH only when
// ha.sock or AF_VSOCK:9002 itself is unavailable.
func (p *Pool) DialTCP(ctx context.Context, guestAddr string) (net.Conn, error) {
	if sock := p.haSockPath(); sock != "" {
		dialCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
		conn, err := vzengine.DialGuestTCPViaVsock(dialCtx, sock, guestAddr)
		cancel()
		if err == nil {
			return conn, nil
		}
		// When AF_VSOCK:9002 reached ws-sessiond and the guest-side target port
		// actively refused/failed (e.g. lazy service not yet listening), return
		// immediately instead of dialing an unneeded persistent SSH session.
		if isGuestVsockTargetError(err) || ctx.Err() != nil {
			return nil, err
		}
	}
	client, err := p.ensureClient(ctx)
	if err != nil {
		return nil, err
	}
	conn, err := client.DialContext(ctx, "tcp", guestAddr)
	if err == nil {
		return conn, nil
	}
	// Retry once on a fresh SSH transport if the cached connection was stale.
	if ctx.Err() != nil {
		return nil, err
	}
	p.invalidate(client)
	client, retryErr := p.ensureClient(ctx)
	if retryErr != nil {
		return nil, fmt.Errorf("%w (reconnect failed: %w)", err, retryErr)
	}
	return client.DialContext(ctx, "tcp", guestAddr)
}

// NewSession opens a new SSH execution channel on the shared multiplexed transport.
func (p *Pool) NewSession(ctx context.Context) (*ssh.Session, error) {
	client, err := p.ensureClient(ctx)
	if err != nil {
		return nil, err
	}
	sess, err := client.NewSession()
	if err == nil {
		return sess, nil
	}
	if ctx.Err() != nil {
		return nil, err
	}
	p.invalidate(client)
	client, retryErr := p.ensureClient(ctx)
	if retryErr != nil {
		return nil, fmt.Errorf("%w (reconnect failed: %w)", err, retryErr)
	}
	return client.NewSession()
}

// Reset tears down the active multiplexed client (for example after VM stop/restart)
// while keeping the pool reusable for future starts.
func (p *Pool) Reset() {
	p.mu.Lock()
	c := p.client
	stop := p.stopKeep
	p.client = nil
	p.cfgKey = ""
	p.stopKeep = nil
	p.mu.Unlock()
	if stop != nil {
		stop()
	}
	if c != nil {
		_ = c.Close()
	}
}

// Close permanently shuts down the pool and its underlying SSH connection.
func (p *Pool) Close() error {
	p.mu.Lock()
	p.closed = true
	c := p.client
	stop := p.stopKeep
	p.client = nil
	p.cfgKey = ""
	p.stopKeep = nil
	p.mu.Unlock()
	if stop != nil {
		stop()
	}
	if c != nil {
		return c.Close()
	}
	return nil
}

func (p *Pool) invalidate(stale *ssh.Client) {
	p.mu.Lock()
	if p.client != stale {
		p.mu.Unlock()
		return
	}
	stop := p.stopKeep
	p.client = nil
	p.cfgKey = ""
	p.stopKeep = nil
	p.mu.Unlock()
	if stop != nil {
		stop()
	}
	if stale != nil {
		_ = stale.Close()
	}
}

func (p *Pool) ensureClient(ctx context.Context) (*ssh.Client, error) {
	if p == nil || p.configPathFn == nil {
		return nil, errors.New("guest ssh pool unconfigured")
	}
	cfgPath := p.configPathFn()
	if cfgPath == "" {
		return nil, errors.New("guest ssh.config path unavailable")
	}
	st, err := os.Stat(cfgPath)
	if err != nil {
		return nil, err
	}
	key := fmt.Sprintf("%s:%d:%d", cfgPath, st.Size(), st.ModTime().UnixNano())

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, errors.New("guest ssh pool closed")
	}
	if p.client != nil && p.cfgKey == key {
		c := p.client
		p.mu.Unlock()
		return c, nil
	}
	oldClient := p.client
	oldStop := p.stopKeep
	p.client = nil
	p.stopKeep = nil
	p.cfgKey = ""
	p.mu.Unlock()

	if oldStop != nil {
		oldStop()
	}
	if oldClient != nil {
		_ = oldClient.Close()
	}

	ep, err := ParseSSHConfig(cfgPath)
	if err != nil {
		return nil, err
	}
	client, err := dialEndpoint(ctx, ep)
	if err != nil {
		return nil, err
	}

	keepCtx, stopKeep := context.WithCancel(context.Background())
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		stopKeep()
		_ = client.Close()
		return nil, errors.New("guest ssh pool closed")
	}
	if p.client != nil && p.cfgKey == key {
		// Another goroutine raced and established a live client first.
		existing := p.client
		p.mu.Unlock()
		stopKeep()
		_ = client.Close()
		return existing, nil
	}
	p.client = client
	p.cfgKey = key
	p.stopKeep = stopKeep
	p.mu.Unlock()

	go p.runKeepalive(keepCtx, client)
	return client, nil
}

func (p *Pool) runKeepalive(ctx context.Context, client *ssh.Client) {
	ticker := time.NewTicker(keepaliveInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			done := make(chan error, 1)
			go func() {
				_, _, err := client.SendRequest("keepalive@openssh.com", true, nil)
				done <- err
			}()
			select {
			case <-ctx.Done():
				return
			case err := <-done:
				if err != nil {
					p.invalidate(client)
					return
				}
			case <-time.After(keepaliveTimeout):
				p.invalidate(client)
				return
			}
		}
	}
}

func dialEndpoint(ctx context.Context, ep Endpoint) (*ssh.Client, error) {
	signers, err := loadSigners(ep.IdentityFiles)
	if err != nil {
		return nil, err
	}
	hostKeyCB, err := buildHostKeyCallback(ep)
	if err != nil {
		return nil, err
	}
	sshCfg := &ssh.ClientConfig{
		User:            ep.User,
		Auth:            []ssh.AuthMethod{ssh.PublicKeys(signers...)},
		HostKeyCallback: hostKeyCB,
		Timeout:         defaultConnectTimeout,
	}
	addr := net.JoinHostPort(ep.Host, strconv.Itoa(ep.Port))
	dialer := &net.Dialer{Timeout: defaultConnectTimeout, KeepAlive: keepaliveInterval}
	rawConn, err := dialer.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = rawConn.Close() })
	defer stop()
	if deadline, ok := ctx.Deadline(); ok {
		_ = rawConn.SetDeadline(deadline)
	} else {
		_ = rawConn.SetDeadline(time.Now().Add(defaultConnectTimeout))
	}
	c, chans, reqs, err := ssh.NewClientConn(rawConn, addr, sshCfg)
	if err != nil {
		_ = rawConn.Close()
		return nil, err
	}
	_ = rawConn.SetDeadline(time.Time{})
	return ssh.NewClient(c, chans, reqs), nil
}

func loadSigners(paths []string) ([]ssh.Signer, error) {
	var signers []ssh.Signer
	var lastErr error
	for _, p := range paths {
		raw, err := os.ReadFile(p)
		if err != nil {
			lastErr = err
			continue
		}
		signer, err := ssh.ParsePrivateKey(raw)
		if err != nil {
			lastErr = err
			continue
		}
		signers = append(signers, signer)
	}
	if len(signers) == 0 {
		if lastErr != nil {
			return nil, fmt.Errorf("load ssh identity: %w", lastErr)
		}
		return nil, errors.New("no usable ssh identity keys found")
	}
	return signers, nil
}

func buildHostKeyCallback(ep Endpoint) (ssh.HostKeyCallback, error) {
	var existing []string
	for _, f := range ep.KnownHostsFiles {
		if st, err := os.Stat(f); err == nil && st.Mode().IsRegular() && st.Size() > 0 {
			existing = append(existing, f)
		}
	}
	if len(existing) > 0 {
		if cb, err := knownhosts.New(existing...); err == nil {
			return cb, nil
		}
	}
	if ep.StrictHostKey == "no" || ep.StrictHostKey == "accept-new" || (ep.StrictHostKey == "" && len(existing) == 0) {
		// The loopback ssh.config explicitly disables strict host key checks
		// on freshly generated ephemeral VM host keys; safe because dialEndpoint
		// restricts connections strictly to loopback + key-only auth.
		// When StrictHostKey == "yes", missing/empty known_hosts fails closed below.
		return ssh.InsecureIgnoreHostKey(), nil //nolint:gosec // loopback-only VM transport
	}
	return nil, errors.New("known_hosts verification unavailable")
}
