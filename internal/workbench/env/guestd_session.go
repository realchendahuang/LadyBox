package env

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/workbench/guestconn"
	"golang.org/x/crypto/ssh"
)

const (
	guestdPath        = "/usr/local/libexec/ws-sessiond"
	guestdRetryDelay  = 20 * time.Second
	guestdIdleTimeout = 60 * time.Second
)

// guestdSession manages one persistent NDJSON RPC stream to ws-sessiond
// multiplexed over the shared guestconn.Pool SSH transport.
type guestdSession struct {
	mu           sync.Mutex
	client       *guestd.Client
	sess         *ssh.Session
	retryAt      time.Time
	idle         *time.Timer
	gen          uint64
	inFlight     int
	uploadMu     sync.Mutex
	uploadedHash string
}

func (g *guestdSession) close() {
	g.mu.Lock()
	g.gen++
	if g.idle != nil {
		g.idle.Stop()
		g.idle = nil
	}
	c := g.client
	s := g.sess
	g.client = nil
	g.sess = nil
	g.retryAt = time.Time{}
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
	g.mu.Unlock()

	client, sess, err := g.openGuestdStream(ctx, pool)
	if err != nil {
		g.mu.Lock()
		g.retryAt = time.Now().Add(guestdRetryDelay)
		g.mu.Unlock()
		return nil, nil, err
	}

	g.mu.Lock()
	if g.client != nil && g.client.Alive() {
		existing := g.client
		g.inFlight++
		if g.idle != nil {
			g.idle.Stop()
		}
		gen := g.gen
		g.mu.Unlock()
		_ = client.Close()
		_ = sess.Close()
		return existing, func() { g.releaseClient(gen) }, nil
	}
	g.gen++
	gen := g.gen
	g.client = client
	g.sess = sess
	g.retryAt = time.Time{}
	g.inFlight++
	if g.idle != nil {
		g.idle.Stop()
		g.idle = nil
	}
	g.mu.Unlock()
	return client, func() { g.releaseClient(gen) }, nil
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

func (g *guestdSession) openGuestdStream(ctx context.Context, pool *guestconn.Pool) (*guestd.Client, *ssh.Session, error) {
	// Ensure binary exists (and matches embedded digest when available).
	_ = g.ensureGuestdBinary(ctx, pool)

	sess, err := pool.NewSession(ctx)
	if err != nil {
		return nil, nil, err
	}
	stdin, err := sess.StdinPipe()
	if err != nil {
		_ = sess.Close()
		return nil, nil, err
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		_ = sess.Close()
		return nil, nil, err
	}
	if err := sess.Start("exec " + guestdPath + " --stdio"); err != nil {
		_ = stdin.Close()
		_ = sess.Close()
		return nil, nil, err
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
		return nil, nil, err
	}
	return client, sess, nil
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

func (g *guestdSession) ensureGuestdBinary(ctx context.Context, pool *guestconn.Pool) error {
	bin, err := guestd.Binary(runtime.GOARCH)
	if err != nil || len(bin) == 0 {
		return err
	}
	sum := sha256.Sum256(bin)
	wantHash := hex.EncodeToString(sum[:])

	// Serialize concurrent binary check/upload calls so parallel RPCs do not race
	// to upload duplicate temporary files into /tmp.
	g.uploadMu.Lock()
	defer g.uploadMu.Unlock()
	if g.uploadedHash == wantHash {
		return nil
	}

	checkCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	checkSess, err := pool.NewSession(checkCtx)
	if err != nil {
		return err
	}
	out, _ := checkSess.Output(fmt.Sprintf("if [ -x %s ]; then sha256sum %s | awk '{print $1}'; fi", guestdPath, guestdPath))
	_ = checkSess.Close()
	if strings.TrimSpace(string(out)) == wantHash {
		g.uploadedHash = wantHash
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
	if err := uploadSess.Run(installCmd); err != nil {
		return err
	}
	g.uploadedHash = wantHash
	return nil
}

// CallGuestRPC invokes a typed RPC method on the in-guest ws-sessiond daemon
// over the multiplexed SSH transport.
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
