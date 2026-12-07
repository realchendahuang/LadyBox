package env

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/workbench/guestconn"
	"golang.org/x/crypto/ssh"
)

const (
	guestdPath            = "/usr/local/libexec/ws-sessiond"
	guestdRetryDelay      = 20 * time.Second
	guestdVsockRetryDelay = 1 * time.Second
	guestdIdleTimeout     = 60 * time.Second
)

// guestdSession manages one persistent NDJSON RPC stream to ws-sessiond
// multiplexed over native AF_VSOCK (preferred) or the shared guestconn.Pool SSH transport.
type guestdSession struct {
	mu           sync.Mutex
	client       *guestd.Client
	sess         *ssh.Session
	isVsock      bool
	capabilities []string
	retryAt      time.Time
	vsockRetryAt time.Time
	idle         *time.Timer
	gen          uint64
	closeGen     uint64
	inFlight     int
	uploadSem    chan struct{}
	uploadedHash string
	binaryLoader func(arch string) ([]byte, error)
}

func (g *guestdSession) close() {
	g.mu.Lock()
	g.gen++
	g.closeGen++
	if g.idle != nil {
		g.idle.Stop()
		g.idle = nil
	}
	c := g.client
	s := g.sess
	g.client = nil
	g.sess = nil
	g.isVsock = false
	g.capabilities = nil
	g.retryAt = time.Time{}
	g.vsockRetryAt = time.Time{}
	g.uploadedHash = ""
	g.mu.Unlock()
	if c != nil {
		_ = c.Close()
	}
	if s != nil {
		_ = s.Close()
	}
}

func (g *guestdSession) closeIfIdle(expectedGen uint64) {
	g.mu.Lock()
	if g.gen != expectedGen || g.inFlight > 0 {
		g.mu.Unlock()
		return
	}
	g.gen++
	if g.idle != nil {
		g.idle.Stop()
		g.idle = nil
	}
	c := g.client
	s := g.sess
	g.client = nil
	g.sess = nil
	g.isVsock = false
	g.capabilities = nil
	g.mu.Unlock()
	if c != nil {
		_ = c.Close()
	}
	if s != nil {
		_ = s.Close()
	}
}

func (g *guestdSession) acquireClient(ctx context.Context, pool *guestconn.Pool) (*guestd.Client, func(), error) {
	if pool == nil {
		return nil, nil, errors.New("ssh pool unavailable")
	}
	g.mu.Lock()
	if g.client != nil && g.client.Alive() {
		g.inFlight++
		if g.idle != nil {
			g.idle.Stop()
		}
		c := g.client
		gen := g.gen
		g.mu.Unlock()
		return c, func() { g.releaseClient(gen) }, nil
	}
	if time.Now().Before(g.retryAt) {
		g.mu.Unlock()
		return nil, nil, errors.New("guestd temporarily unavailable")
	}
	startGen := g.gen
	startCloseGen := g.closeGen
	g.mu.Unlock()

	client, sess, caps, isVsock, err := g.openGuestdStream(ctx, pool)
	if err != nil {
		g.mu.Lock()
		if g.closeGen == startCloseGen {
			g.retryAt = time.Now().Add(guestdRetryDelay)
		}
		g.mu.Unlock()
		return nil, nil, err
	}

	g.mu.Lock()
	if g.closeGen != startCloseGen {
		g.mu.Unlock()
		_ = client.Close()
		if sess != nil {
			_ = sess.Close()
		}
		return nil, nil, errors.New("guestd session closed during connect")
	}
	if g.client != nil && g.client.Alive() {
		existing := g.client
		g.inFlight++
		if g.idle != nil {
			g.idle.Stop()
		}
		gen := g.gen
		g.mu.Unlock()
		_ = client.Close()
		if sess != nil {
			_ = sess.Close()
		}
		return existing, func() { g.releaseClient(gen) }, nil
	}
	if g.gen != startGen {
		g.mu.Unlock()
		_ = client.Close()
		if sess != nil {
			_ = sess.Close()
		}
		return nil, nil, errors.New("guestd session closed during connect")
	}
	g.gen++
	gen := g.gen
	g.client = client
	g.sess = sess
	g.isVsock = isVsock
	g.capabilities = caps
	g.retryAt = time.Time{}
	if isVsock {
		g.vsockRetryAt = time.Time{}
	}
	g.inFlight++
	if g.idle != nil {
		g.idle.Stop()
		g.idle = nil
	}
	g.mu.Unlock()
	return client, func() { g.releaseClient(gen) }, nil
}

// acquireVsockClient returns a live native AF_VSOCK guestd client and its cached
// ping capabilities without ever falling back to SSH session creation or binary upload.
func (g *guestdSession) acquireVsockClient(ctx context.Context, pool *guestconn.Pool) (*guestd.Client, []string, func(), bool) {
	if pool == nil {
		return nil, nil, nil, false
	}
	g.mu.Lock()
	if g.client != nil && g.client.Alive() {
		if !g.isVsock {
			g.mu.Unlock()
			return nil, nil, nil, false
		}
		g.inFlight++
		if g.idle != nil {
			g.idle.Stop()
		}
		c := g.client
		caps := append([]string(nil), g.capabilities...)
		gen := g.gen
		g.mu.Unlock()
		return c, caps, func() { g.releaseClient(gen) }, true
	}
	if time.Now().Before(g.vsockRetryAt) {
		g.mu.Unlock()
		return nil, nil, nil, false
	}
	startGen := g.gen
	startCloseGen := g.closeGen
	g.mu.Unlock()

	client, caps, dialedSock, ok := g.openVsockGuestdStream(ctx, pool)
	if !ok {
		if dialedSock && ctx.Err() == nil {
			g.mu.Lock()
			if g.closeGen == startCloseGen {
				g.vsockRetryAt = time.Now().Add(guestdVsockRetryDelay)
			}
			g.mu.Unlock()
		}
		return nil, nil, nil, false
	}

	g.mu.Lock()
	if g.closeGen != startCloseGen {
		g.mu.Unlock()
		_ = client.Close()
		return nil, nil, nil, false
	}
	if g.client != nil && g.client.Alive() {
		if !g.isVsock {
			g.mu.Unlock()
			_ = client.Close()
			return nil, nil, nil, false
		}
		existing := g.client
		existingCaps := append([]string(nil), g.capabilities...)
		g.inFlight++
		if g.idle != nil {
			g.idle.Stop()
		}
		gen := g.gen
		g.mu.Unlock()
		_ = client.Close()
		return existing, existingCaps, func() { g.releaseClient(gen) }, true
	}
	if g.gen != startGen {
		g.mu.Unlock()
		_ = client.Close()
		return nil, nil, nil, false
	}
	g.gen++
	gen := g.gen
	g.client = client
	g.sess = nil
	g.isVsock = true
	g.capabilities = append([]string(nil), caps...)
	g.retryAt = time.Time{}
	g.vsockRetryAt = time.Time{}
	g.inFlight++
	if g.idle != nil {
		g.idle.Stop()
		g.idle = nil
	}
	outCaps := append([]string(nil), g.capabilities...)
	g.mu.Unlock()
	return client, outCaps, func() { g.releaseClient(gen) }, true
}

func (g *guestdSession) releaseClient(gen uint64) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.inFlight > 0 {
		g.inFlight--
	}
	if g.inFlight > 0 || g.gen != gen || g.client == nil {
		return
	}
	if g.idle != nil {
		g.idle.Stop()
	}
	g.idle = time.AfterFunc(guestdIdleTimeout, func() { g.closeIfIdle(gen) })
}

func (g *guestdSession) openVsockGuestdStream(ctx context.Context, pool *guestconn.Pool) (client *guestd.Client, caps []string, dialedSock bool, ok bool) {
	vsockCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	conn, err := pool.DialVsockRPC(vsockCtx)
	if err != nil {
		dialedSock = err.Error() != "vz ha.sock unavailable"
		return nil, nil, dialedSock, false
	}
	c := guestd.NewClient(conn, conn, conn)
	pingCtx, pingCancel := context.WithTimeout(ctx, 2*time.Second)
	defer pingCancel()
	var ping guestd.PingResult
	if err := c.Call(pingCtx, "ping", nil, &ping); err == nil && ping.Protocol == guestd.ProtocolVersion {
		return c, append([]string(nil), ping.Capabilities...), true, true
	}
	_ = c.Close()
	return nil, nil, true, false
}

func (g *guestdSession) openGuestdStream(ctx context.Context, pool *guestconn.Pool) (*guestd.Client, *ssh.Session, []string, bool, error) {
	// Fast path: connect directly to guest ws-sessiond over native AF_VSOCK:9001 (zero SSH overhead).
	if client, caps, _, ok := g.openVsockGuestdStream(ctx, pool); ok {
		return client, nil, caps, true, nil
	}

	// Fallback path: ensure binary exists and open persistent SSH stdio stream.
	_ = g.ensureGuestdBinary(ctx, pool)

	sess, err := pool.NewSession(ctx)
	if err != nil {
		return nil, nil, nil, false, err
	}
	stdin, err := sess.StdinPipe()
	if err != nil {
		_ = sess.Close()
		return nil, nil, nil, false, err
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		_ = sess.Close()
		return nil, nil, nil, false, err
	}
	stopStart := context.AfterFunc(ctx, func() {
		_ = stdin.Close()
		_ = sess.Close()
	})
	startErr := sess.Start("exec " + guestdPath + " --stdio")
	stopStart()
	if startErr != nil {
		_ = stdin.Close()
		_ = sess.Close()
		if ctx.Err() != nil {
			return nil, nil, nil, false, ctx.Err()
		}
		return nil, nil, nil, false, startErr
	}
	closer := io.Closer(&guestdCloser{stdin: stdin, sess: sess})
	client := guestd.NewClient(stdout, stdin, closer)

	pingCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	var ping guestd.PingResult
	if err := client.Call(pingCtx, "ping", nil, &ping); err != nil || ping.Protocol != guestd.ProtocolVersion {
		_ = client.Close()
		if err == nil {
			err = fmt.Errorf("unexpected guestd protocol %d", ping.Protocol)
		}
		return nil, nil, nil, false, err
	}
	return client, sess, append([]string(nil), ping.Capabilities...), false, nil
}

type guestdCloser struct {
	stdin io.Closer
	sess  *ssh.Session
}

func (c *guestdCloser) Close() error {
	var err error
	if c.stdin != nil {
		err = errors.Join(err, c.stdin.Close())
	}
	if c.sess != nil {
		err = errors.Join(err, c.sess.Close())
	}
	return err
}

func normalizeGuestArch(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "aarch64", "arm64", "arm64v8":
		return "arm64", nil
	default:
		return "", fmt.Errorf("unsupported guest arch %q", strings.TrimSpace(raw))
	}
}

func runSSHSessionOutput(ctx context.Context, sess *ssh.Session, cmd string) ([]byte, error) {
	stop := context.AfterFunc(ctx, func() {
		_ = sess.Close()
	})
	defer stop()
	out, err := sess.Output(cmd)
	if err != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return out, err
}

func runSSHSession(ctx context.Context, sess *ssh.Session, cmd string) error {
	stop := context.AfterFunc(ctx, func() {
		_ = sess.Close()
	})
	defer stop()
	err := sess.Run(cmd)
	if err != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

func (g *guestdSession) loadBinary(arch string) ([]byte, error) {
	if g.binaryLoader != nil {
		return g.binaryLoader(arch)
	}
	return guestd.Binary(arch)
}

func (g *guestdSession) ensureGuestdBinary(ctx context.Context, pool *guestconn.Pool) error {
	g.mu.Lock()
	if g.uploadedHash != "" {
		g.mu.Unlock()
		return nil
	}
	if g.uploadSem == nil {
		g.uploadSem = make(chan struct{}, 1)
	}
	sem := g.uploadSem
	g.mu.Unlock()

	// Serialize concurrent binary check/upload calls while respecting caller ctx cancellation.
	select {
	case sem <- struct{}{}:
		defer func() { <-sem }()
	case <-ctx.Done():
		return ctx.Err()
	}

	g.mu.Lock()
	if g.uploadedHash != "" {
		g.mu.Unlock()
		return nil
	}
	startGen := g.gen
	g.mu.Unlock()

	checkCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	checkSess, err := pool.NewSession(checkCtx)
	if err != nil {
		return err
	}
	checkCmd := fmt.Sprintf("uname -m && if [ -x %s ]; then sha256sum %s | awk '{print $1}'; fi", guestdPath, guestdPath)
	out, checkErr := runSSHSessionOutput(checkCtx, checkSess, checkCmd)
	_ = checkSess.Close()
	if checkErr != nil {
		return checkErr
	}

	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if len(lines) == 0 {
		return errors.New("empty remote arch response")
	}
	guestArch, err := normalizeGuestArch(lines[0])
	if err != nil {
		return err
	}
	remoteHash := ""
	if len(lines) > 1 {
		remoteHash = strings.TrimSpace(lines[1])
	}

	bin, err := g.loadBinary(guestArch)
	if err != nil || len(bin) == 0 {
		return err
	}
	sum := sha256.Sum256(bin)
	wantHash := hex.EncodeToString(sum[:])

	if remoteHash == wantHash {
		g.mu.Lock()
		if g.gen == startGen {
			g.uploadedHash = wantHash
		}
		g.mu.Unlock()
		return nil
	}

	uploadCtx, uploadCancel := context.WithTimeout(ctx, 15*time.Second)
	defer uploadCancel()
	uploadSess, err := pool.NewSession(uploadCtx)
	if err != nil {
		return err
	}
	defer uploadSess.Close()
	uploadSess.Stdin = bytes.NewReader(bin)
	installCmd := fmt.Sprintf(`tmp=$(mktemp /tmp/.ws-sessiond.XXXXXX); trap 'rm -f "$tmp"' EXIT; cat > "$tmp" && chmod 0755 "$tmp" && sudo install -D -m 0755 "$tmp" %s && sudo rm -f /usr/local/bin/ladybox-guestd`, guestdPath)
	if err := runSSHSession(uploadCtx, uploadSess, installCmd); err != nil {
		return err
	}
	g.mu.Lock()
	if g.gen == startGen {
		g.uploadedHash = wantHash
	}
	g.mu.Unlock()
	return nil
}

// CallGuestRPC invokes a typed RPC method on the in-guest ws-sessiond daemon
// over native AF_VSOCK (preferred) or the multiplexed SSH transport.
func (s *Service) CallGuestRPC(ctx context.Context, method string, params any, out any) error {
	client, release, err := s.guestdRPC.acquireClient(ctx, s.sshPool)
	if err != nil {
		return err
	}
	defer release()
	err = client.Call(ctx, method, params, out)
	if err != nil && !client.Alive() {
		s.guestdRPC.close()
	}
	return err
}

// HasVsockGuestdCapability reports whether the guest ws-sessiond is connected
// over a direct native AF_VSOCK stream (without any custom test SSHRunner/fake
// override) and advertises cap in its cached ping capabilities.
func (s *Service) HasVsockGuestdCapability(ctx context.Context, cap string) bool {
	if s == nil || s.sshPool == nil || s.hasCustomSSHRunner() || strings.TrimSpace(cap) == "" {
		return false
	}
	_, caps, release, ok := s.guestdRPC.acquireVsockClient(ctx, s.sshPool)
	if !ok {
		return false
	}
	defer release()
	return slices.Contains(caps, cap)
}
