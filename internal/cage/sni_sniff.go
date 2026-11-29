package cage

import (
	"bytes"
	"context"
	"encoding/binary"
	"net"
	"strings"
	"sync"
	"time"
)

const (
	maxSniffBytes = 16 << 10
	sniffWaitMax  = 120 * time.Millisecond
)

// sniffTargetHost inspects initial client payload bytes without modifying them
// and extracts a valid domain name from either a TLS ClientHello SNI extension
// or an explicit HTTP/1.x Host header.
func sniffTargetHost(buf []byte) (host string, needMore bool) {
	if len(buf) == 0 {
		return "", true
	}
	if buf[0] == 0x16 {
		return extractTLSServerName(buf)
	}
	if looksLikeHTTPMethod(buf) {
		return extractHTTPHost(buf)
	}
	return "", false
}

func extractTLSServerName(buf []byte) (string, bool) {
	if len(buf) < 5 {
		return "", true
	}
	// TLS record header: ContentType=22 (0x16), LegacyVersion=0x0301..0x0304, Length (uint16).
	if buf[1] != 0x03 || buf[2] > 0x04 {
		return "", false
	}
	recLen := int(binary.BigEndian.Uint16(buf[3:5]))
	if recLen <= 0 || recLen > maxSniffBytes {
		return "", false
	}
	if len(buf) < 5+recLen {
		return "", true
	}
	payload := buf[5 : 5+recLen]
	// Handshake header: HandshakeType=1 (ClientHello), Length (uint24).
	if len(payload) < 4 || payload[0] != 0x01 {
		return "", false
	}
	hsLen := int(payload[1])<<16 | int(payload[2])<<8 | int(payload[3])
	if hsLen <= 0 || len(payload) < 4+hsLen {
		return "", false
	}
	body := payload[4 : 4+hsLen]
	// legacy_version (2) + random (32) + session_id_len (1)
	if len(body) < 35 {
		return "", false
	}
	pos := 34
	sessLen := int(body[pos])
	pos++
	if len(body) < pos+sessLen+2 {
		return "", false
	}
	pos += sessLen

	// cipher_suites
	csLen := int(binary.BigEndian.Uint16(body[pos : pos+2]))
	pos += 2
	if len(body) < pos+csLen+1 {
		return "", false
	}
	pos += csLen

	// compression_methods
	compLen := int(body[pos])
	pos++
	if len(body) < pos+compLen {
		return "", false
	}
	pos += compLen
	if len(body) == pos {
		return "", false
	}
	if len(body) < pos+2 {
		return "", false
	}

	// extensions
	extTotal := int(binary.BigEndian.Uint16(body[pos : pos+2]))
	pos += 2
	if len(body) < pos+extTotal {
		return "", false
	}
	exts := body[pos : pos+extTotal]
	for len(exts) >= 4 {
		extType := binary.BigEndian.Uint16(exts[0:2])
		extLen := int(binary.BigEndian.Uint16(exts[2:4]))
		exts = exts[4:]
		if len(exts) < extLen {
			return "", false
		}
		extData := exts[:extLen]
		exts = exts[extLen:]
		if extType != 0x0000 { // server_name
			continue
		}
		if len(extData) < 2 {
			return "", false
		}
		listLen := int(binary.BigEndian.Uint16(extData[0:2]))
		if len(extData) < 2+listLen {
			return "", false
		}
		list := extData[2 : 2+listLen]
		for len(list) >= 3 {
			nameType := list[0]
			nameLen := int(binary.BigEndian.Uint16(list[1:3]))
			list = list[3:]
			if len(list) < nameLen {
				return "", false
			}
			rawName := string(list[:nameLen])
			list = list[nameLen:]
			if nameType == 0x00 {
				candidate := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(rawName), "."))
				if validProxyDomain(candidate) {
					return candidate, false
				}
				return "", false
			}
		}
		return "", false
	}
	return "", false
}

func looksLikeHTTPMethod(buf []byte) bool {
	prefixes := []string{"GET ", "POST ", "HEAD ", "PUT ", "DELETE ", "OPTIONS ", "PATCH "}
	for _, p := range prefixes {
		if len(buf) < len(p) {
			if strings.HasPrefix(p, string(buf)) {
				return true
			}
		} else if string(buf[:len(p)]) == p {
			return true
		}
	}
	return false
}

func extractHTTPHost(buf []byte) (string, bool) {
	headerEnd := bytes.Index(buf, []byte("\r\n\r\n"))
	if headerEnd < 0 {
		if len(buf) < 8192 {
			return "", true
		}
		headerEnd = len(buf)
	}
	lines := bytes.Split(buf[:headerEnd], []byte("\r\n"))
	for i := 1; i < len(lines); i++ {
		line := lines[i]
		colon := bytes.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		if !strings.EqualFold(strings.TrimSpace(string(line[:colon])), "host") {
			continue
		}
		val := strings.TrimSpace(string(line[colon+1:]))
		if h, _, err := net.SplitHostPort(val); err == nil {
			val = h
		}
		candidate := strings.ToLower(strings.TrimSuffix(val, "."))
		if validProxyDomain(candidate) {
			return candidate, false
		}
		return "", false
	}
	return "", false
}

// sniffConn defers target address negotiation on an already-connected proxy
// socket solely when multiple domains share the same Anycast IPv4 address,
// peeking at the first client write (TLS SNI / HTTP Host) so exact domain names
// reach the proxy without exposing synthetic 198.18.0.0/15 Fake-IPs to the guest.
type sniffConn struct {
	egress       *Egress
	rawConn      net.Conn
	fallbackAddr string
	port         string
	allowedHosts map[string]struct{}
	ctx          context.Context
	cancel       context.CancelFunc

	mu          sync.Mutex
	closed      bool
	negotiating bool
	target      string
	pending     []byte
	tunnel      net.Conn
	negErr      error
	doneOnce    sync.Once
	ready       chan struct{}
	waitTimer   *time.Timer
	deadlineR   time.Time
	deadlineW   time.Time
}

func newSniffConn(parent context.Context, e *Egress, rawConn net.Conn, fallbackAddr, port string, allowedHosts map[string]struct{}) *sniffConn {
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithCancel(parent)
	return &sniffConn{
		egress:       e,
		rawConn:      rawConn,
		fallbackAddr: fallbackAddr,
		port:         port,
		allowedHosts: allowedHosts,
		ctx:          ctx,
		cancel:       cancel,
		ready:        make(chan struct{}),
	}
}

func (s *sniffConn) selectTarget(host string) string {
	if host == "" || !validProxyDomain(host) {
		return s.fallbackAddr
	}
	if _, ok := s.allowedHosts[host]; !ok {
		return s.fallbackAddr
	}
	return net.JoinHostPort(host, s.port)
}

func (s *sniffConn) ensureNegotiated(targetAddr string) (net.Conn, error) {
	s.doneOnce.Do(func() {
		s.mu.Lock()
		s.negotiating = true
		if s.waitTimer != nil {
			s.waitTimer.Stop()
			s.waitTimer = nil
		}
		if s.closed {
			s.pending = nil
			s.mu.Unlock()
			_ = s.rawConn.Close()
			s.negErr = net.ErrClosed
			close(s.ready)
			return
		}
		buffered := s.pending
		s.pending = nil
		if s.target != "" {
			targetAddr = s.target
		}
		dlR, dlW := s.deadlineR, s.deadlineW
		s.mu.Unlock()

		ctx, cancel := context.WithTimeout(s.ctx, 20*time.Second)
		defer cancel()
		tun, err := s.egress.negotiateUpstream(ctx, s.rawConn, targetAddr)
		if err != nil {
			_ = s.rawConn.Close()
			s.negErr = err
			close(s.ready)
			return
		}
		if !dlR.IsZero() {
			_ = tun.SetReadDeadline(dlR)
		}
		if !dlW.IsZero() {
			_ = tun.SetWriteDeadline(dlW)
		}
		if len(buffered) > 0 {
			if _, werr := tun.Write(buffered); werr != nil {
				_ = tun.Close()
				s.negErr = werr
				close(s.ready)
				return
			}
		}
		s.mu.Lock()
		alreadyClosed := s.closed
		latestR, latestW := s.deadlineR, s.deadlineW
		s.tunnel = tun
		s.mu.Unlock()
		if alreadyClosed {
			_ = tun.Close()
			s.negErr = net.ErrClosed
		} else {
			if latestR != dlR {
				_ = tun.SetReadDeadline(latestR)
			}
			if latestW != dlW {
				_ = tun.SetWriteDeadline(latestW)
			}
		}
		close(s.ready)
	})
	<-s.ready
	return s.tunnel, s.negErr
}

func (s *sniffConn) Write(p []byte) (int, error) {
	select {
	case <-s.ready:
		if s.negErr != nil {
			return 0, s.negErr
		}
		return s.tunnel.Write(p)
	default:
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return 0, net.ErrClosed
	}
	if s.negotiating {
		// Upstream negotiation has already frozen s.pending; wait for the tunnel
		// to finish establishing and write p directly so bytes are never lost.
		s.mu.Unlock()
		<-s.ready
		if s.negErr != nil {
			return 0, s.negErr
		}
		return s.tunnel.Write(p)
	}
	select {
	case <-s.ready:
		s.mu.Unlock()
		if s.negErr != nil {
			return 0, s.negErr
		}
		return s.tunnel.Write(p)
	default:
	}

	s.pending = append(s.pending, p...)
	host, needMore := sniffTargetHost(s.pending)
	if needMore && len(s.pending) < maxSniffBytes {
		if s.waitTimer == nil {
			s.waitTimer = time.AfterFunc(sniffWaitMax, func() {
				_, _ = s.ensureNegotiated(s.fallbackAddr)
			})
		}
		n := len(p)
		s.mu.Unlock()
		return n, nil
	}
	s.negotiating = true
	if s.waitTimer != nil {
		s.waitTimer.Stop()
		s.waitTimer = nil
	}
	target := s.selectTarget(host)
	s.target = target
	s.mu.Unlock()

	if _, err := s.ensureNegotiated(target); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (s *sniffConn) Read(b []byte) (int, error) {
	select {
	case <-s.ready:
		if s.negErr != nil {
			return 0, s.negErr
		}
		return s.tunnel.Read(b)
	default:
	}

	timer := time.NewTimer(sniffWaitMax)
	select {
	case <-s.ready:
		timer.Stop()
	case <-timer.C:
		_, _ = s.ensureNegotiated(s.fallbackAddr)
	}
	if s.negErr != nil {
		return 0, s.negErr
	}
	return s.tunnel.Read(b)
}

func (s *sniffConn) CloseWrite() error {
	tun, err := s.ensureNegotiated(s.fallbackAddr)
	if err != nil {
		return err
	}
	return closeWrite(tun)
}

func (s *sniffConn) Close() error {
	s.mu.Lock()
	s.closed = true
	if s.waitTimer != nil {
		s.waitTimer.Stop()
		s.waitTimer = nil
	}
	s.pending = nil
	tun := s.tunnel
	s.mu.Unlock()

	// Cancel any in-flight upstream negotiation immediately and close rawConn
	// before doneOnce.Do so a concurrent ensureNegotiated blocked on rawConn
	// unblocks instead of deadlocking.
	s.cancel()
	rawErr := s.rawConn.Close()
	if tun != nil {
		_ = tun.Close()
	}
	s.doneOnce.Do(func() {
		s.negErr = net.ErrClosed
		close(s.ready)
	})
	return rawErr
}

func (s *sniffConn) LocalAddr() net.Addr {
	return s.rawConn.LocalAddr()
}

func (s *sniffConn) RemoteAddr() net.Addr {
	return s.rawConn.RemoteAddr()
}

func (s *sniffConn) SetDeadline(t time.Time) error {
	_ = s.SetReadDeadline(t)
	return s.SetWriteDeadline(t)
}

func (s *sniffConn) SetReadDeadline(t time.Time) error {
	s.mu.Lock()
	s.deadlineR = t
	tun := s.tunnel
	s.mu.Unlock()
	if tun != nil {
		return tun.SetReadDeadline(t)
	}
	return nil
}

func (s *sniffConn) SetWriteDeadline(t time.Time) error {
	s.mu.Lock()
	s.deadlineW = t
	tun := s.tunnel
	s.mu.Unlock()
	if tun != nil {
		return tun.SetWriteDeadline(t)
	}
	return nil
}
