package guestd

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"
)

const ptyClientMaxReadBuffer = 4 << 20

// PTYConn is a cross-platform client handle to a framed AF_VSOCK interactive PTY
// session served by ws-sessiond --vsock-pty.
type PTYConn struct {
	conn      net.Conn
	writeMu   sync.Mutex
	closeOnce sync.Once
	closeErr  error

	mu        sync.Mutex
	cond      *sync.Cond
	spaceCond *sync.Cond
	buf       bytes.Buffer
	readErr   error
	closed    bool

	exitOnce sync.Once
	exitCh   chan struct{}
	exitCode int
	waitErr  error
}

// DialVsockPTY performs the PTY handshake over an already-connected stream
// (typically an AF_VSOCK connection to port 9003, or net.Pipe in tests) and
// returns a live interactive PTYConn. ctx governs handshake cancellation only;
// once DialVsockPTY returns, the session stays open until Close or remote exit.
func DialVsockPTY(ctx context.Context, conn net.Conn, req PTYStartRequest) (*PTYConn, error) {
	if conn == nil {
		return nil, errors.New("pty connection is nil")
	}
	if err := ctx.Err(); err != nil {
		_ = conn.Close()
		return nil, err
	}

	var deadlineMu sync.Mutex
	handshakeDone := false
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	stopCancel := context.AfterFunc(ctx, func() {
		deadlineMu.Lock()
		if !handshakeDone {
			_ = conn.SetDeadline(time.Now())
		}
		deadlineMu.Unlock()
	})

	clearHandshakeDeadline := func() {
		deadlineMu.Lock()
		handshakeDone = true
		_ = conn.SetDeadline(time.Time{})
		deadlineMu.Unlock()
		stopCancel()
	}

	reqWire, err := json.Marshal(req)
	if err != nil {
		clearHandshakeDeadline()
		_ = conn.Close()
		return nil, fmt.Errorf("marshal pty start request: %w", err)
	}
	if err := writePTYFrame(conn, PTYFrameStart, reqWire); err != nil {
		clearHandshakeDeadline()
		_ = conn.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("pty handshake write: %w", err)
	}

	frameType, payload, err := readPTYFrame(conn, ptyMaxHandshakePayload)
	clearHandshakeDeadline()
	if err != nil {
		_ = conn.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("pty handshake read: %w", err)
	}
	if frameType != PTYFrameStart {
		_ = conn.Close()
		return nil, fmt.Errorf("unexpected pty handshake frame type 0x%02x", frameType)
	}

	var resp PTYStartResponse
	if err := json.Unmarshal(payload, &resp); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("invalid pty handshake response: %w", err)
	}
	if !resp.OK {
		_ = conn.Close()
		if resp.Error == "" {
			return nil, errors.New("pty start rejected by guestd")
		}
		return nil, errors.New(resp.Error)
	}

	p := &PTYConn{
		conn:   conn,
		exitCh: make(chan struct{}),
	}
	p.cond = sync.NewCond(&p.mu)
	p.spaceCond = sync.NewCond(&p.mu)
	go p.readLoop()
	return p, nil
}

func (p *PTYConn) finishExit(code int, err error) {
	p.exitOnce.Do(func() {
		p.exitCode = code
		p.waitErr = err
		close(p.exitCh)
	})
}

func (p *PTYConn) isClosed() bool {
	p.mu.Lock()
	closed := p.closed
	p.mu.Unlock()
	return closed
}

func (p *PTYConn) readLoop() {
	for {
		frameType, payload, err := readPTYFrame(p.conn, ptyMaxFramePayload)
		if err != nil {
			p.mu.Lock()
			closed := p.closed
			if errors.Is(err, io.EOF) || closed || errors.Is(err, net.ErrClosed) {
				p.readErr = io.EOF
			} else {
				p.readErr = err
			}
			p.cond.Broadcast()
			p.spaceCond.Broadcast()
			p.mu.Unlock()

			if closed {
				p.finishExit(-1, net.ErrClosed)
			} else if errors.Is(err, io.EOF) {
				p.finishExit(-1, io.ErrUnexpectedEOF)
			} else {
				p.finishExit(-1, err)
			}
			return
		}

		switch frameType {
		case PTYFrameData:
			if len(payload) == 0 {
				continue
			}
			p.mu.Lock()
			for p.buf.Len() >= ptyClientMaxReadBuffer && !p.closed {
				p.spaceCond.Wait()
			}
			if p.closed {
				p.mu.Unlock()
				p.finishExit(-1, net.ErrClosed)
				return
			}
			_, _ = p.buf.Write(payload)
			p.cond.Signal()
			p.mu.Unlock()
		case PTYFrameExit:
			if len(payload) == 4 {
				code := int(int32(binary.BigEndian.Uint32(payload)))
				p.finishExit(code, nil)
			}
		}
	}
}

// Read reads terminal output bytes received from the remote PTY.
func (p *PTYConn) Read(b []byte) (int, error) {
	if len(b) == 0 {
		return 0, nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	for p.buf.Len() == 0 && p.readErr == nil && !p.closed {
		p.cond.Wait()
	}
	if p.buf.Len() > 0 {
		n, _ := p.buf.Read(b)
		p.spaceCond.Signal()
		return n, nil
	}
	if p.readErr != nil {
		return 0, p.readErr
	}
	return 0, io.EOF
}

// Write sends terminal input bytes to the remote PTY.
func (p *PTYConn) Write(b []byte) (int, error) {
	if len(b) == 0 {
		return 0, nil
	}
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	if p.isClosed() {
		return 0, net.ErrClosed
	}
	total := 0
	for len(b) > 0 {
		n := len(b)
		if n > ptyWriteChunkSize {
			n = ptyWriteChunkSize
		}
		if err := writePTYFrame(p.conn, PTYFrameData, b[:n]); err != nil {
			return total, err
		}
		total += n
		b = b[n:]
	}
	return total, nil
}

// Resize sends a TIOCSWINSZ window resize frame to the remote PTY.
func (p *PTYConn) Resize(cols, rows uint16) error {
	var payload [4]byte
	binary.BigEndian.PutUint16(payload[0:2], cols)
	binary.BigEndian.PutUint16(payload[2:4], rows)
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	if p.isClosed() {
		return net.ErrClosed
	}
	return writePTYFrame(p.conn, PTYFrameResize, payload[:])
}

// Signal delivers a POSIX signal number to the remote PTY process group.
func (p *PTYConn) Signal(sig int) error {
	var payload [4]byte
	binary.BigEndian.PutUint32(payload[0:4], uint32(int32(sig)))
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	if p.isClosed() {
		return net.ErrClosed
	}
	return writePTYFrame(p.conn, PTYFrameSignal, payload[:])
}

// Wait blocks until the remote PTY process exits (returning its exit code)
// or the connection closes unexpectedly.
func (p *PTYConn) Wait() (int, error) {
	<-p.exitCh
	return p.exitCode, p.waitErr
}

// Close tears down the underlying transport stream and unblocks any pending Read/Wait.
func (p *PTYConn) Close() error {
	p.closeOnce.Do(func() {
		p.mu.Lock()
		p.closed = true
		p.cond.Broadcast()
		p.spaceCond.Broadcast()
		p.mu.Unlock()
		p.closeErr = p.conn.Close()
	})
	return p.closeErr
}
