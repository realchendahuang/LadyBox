package guestd

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
	"sync/atomic"
	"time"
)

const defaultClientWriteTimeout = 5 * time.Second

type writeRequest struct {
	ctx  context.Context
	wire []byte
	done chan error
}

type writeDeadliner interface {
	SetWriteDeadline(time.Time) error
}

// Client multiplexes concurrent NDJSON RPC calls onto a single stream
// (typically a persistent SSH session running `ws-sessiond --stdio`).
type Client struct {
	w         io.Writer
	closer    io.Closer
	writeCh   chan writeRequest
	closing   chan struct{}
	closeOnce sync.Once
	closeErr  error

	mu           sync.Mutex
	pending      map[uint64]chan Response
	closed       bool
	writeTimeout time.Duration
	done         chan struct{}
	nextID       atomic.Uint64
}

// NewClient attaches an RPC client to r/w and starts reading responses until
// EOF or Close.
func NewClient(r io.Reader, w io.Writer, closer io.Closer) *Client {
	c := &Client{
		w:            w,
		closer:       closer,
		writeCh:      make(chan writeRequest, 64),
		closing:      make(chan struct{}),
		pending:      make(map[uint64]chan Response),
		writeTimeout: defaultClientWriteTimeout,
		done:         make(chan struct{}),
	}
	go c.writeLoop()
	go c.readLoop(r)
	return c
}

// SetWriteTimeout overrides the per-frame write timeout before a stalled stream is torn down.
func (c *Client) SetWriteTimeout(d time.Duration) {
	c.mu.Lock()
	c.writeTimeout = d
	c.mu.Unlock()
}

func (c *Client) effectiveWriteTimeout() time.Duration {
	c.mu.Lock()
	d := c.writeTimeout
	c.mu.Unlock()
	if d <= 0 {
		return defaultClientWriteTimeout
	}
	return d
}

func writeFull(w io.Writer, data []byte) error {
	for len(data) > 0 {
		n, err := w.Write(data)
		if err != nil {
			return err
		}
		if n <= 0 {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	return nil
}

func (c *Client) writeLoop() {
	for {
		select {
		case <-c.done:
			return
		case <-c.closing:
			return
		case wreq := <-c.writeCh:
			if wreq.ctx != nil && wreq.ctx.Err() != nil {
				wreq.done <- wreq.ctx.Err()
				continue
			}
			timeout := c.effectiveWriteTimeout()
			if dw, ok := c.w.(writeDeadliner); ok {
				_ = dw.SetWriteDeadline(time.Now().Add(timeout))
			}
			killTimer := time.AfterFunc(timeout, func() {
				_ = c.Close()
			})
			err := writeFull(c.w, wreq.wire)
			timedOut := !killTimer.Stop()
			if dw, ok := c.w.(writeDeadliner); ok {
				_ = dw.SetWriteDeadline(time.Time{})
			}
			if err != nil || timedOut {
				if err == nil {
					err = errors.New("guestd write timeout")
				}
				_ = c.Close()
				wreq.done <- err
				return
			}
			wreq.done <- nil
		}
	}
}

func (c *Client) readLoop(r io.Reader) {
	defer func() {
		c.mu.Lock()
		c.closed = true
		for id, ch := range c.pending {
			close(ch)
			delete(c.pending, id)
		}
		c.mu.Unlock()
		close(c.done)
	}()

	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64<<10), 128<<20)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var resp Response
		if err := json.Unmarshal(line, &resp); err != nil {
			continue
		}
		c.mu.Lock()
		ch := c.pending[resp.ID]
		delete(c.pending, resp.ID)
		c.mu.Unlock()
		if ch != nil {
			ch <- resp
		}
	}
}

// Alive reports whether the underlying transport stream is still open and readable.
func (c *Client) Alive() bool {
	select {
	case <-c.done:
		return false
	case <-c.closing:
		return false
	default:
		return true
	}
}

// Call sends one RPC method invocation and unmarshals the reply into out.
func (c *Client) Call(ctx context.Context, method string, params any, out any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	var rawParams json.RawMessage
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			return err
		}
		rawParams = b
	}
	id := c.nextID.Add(1)
	ch := make(chan Response, 1)

	c.mu.Lock()
	if c.closed || !c.Alive() {
		c.mu.Unlock()
		return errors.New("guestd client closed")
	}
	c.pending[id] = ch
	c.mu.Unlock()

	wire, err := json.Marshal(Request{ID: id, Method: method, Params: rawParams})
	if err != nil {
		c.dropPending(id)
		return err
	}
	wire = append(wire, '\n')

	wreq := writeRequest{
		ctx:  ctx,
		wire: wire,
		done: make(chan error, 1),
	}

	// Per-frame write timeout is enforced inside writeLoop once the frame is
	// actually being written (via SetWriteDeadline + timer), so queued bursts on
	// a healthy stream never tear it down while callers still respect ctx.Done().
	select {
	case c.writeCh <- wreq:
	case <-ctx.Done():
		c.dropPending(id)
		return ctx.Err()
	case <-c.closing:
		c.dropPending(id)
		return errors.New("guestd stream closed")
	case <-c.done:
		c.dropPending(id)
		return errors.New("guestd stream closed")
	}

	select {
	case err = <-wreq.done:
		if err != nil {
			c.dropPending(id)
			return err
		}
	case <-ctx.Done():
		c.dropPending(id)
		return ctx.Err()
	case <-c.closing:
		c.dropPending(id)
		return errors.New("guestd stream closed")
	case <-c.done:
		c.dropPending(id)
		return errors.New("guestd stream closed")
	}

	select {
	case <-ctx.Done():
		c.dropPending(id)
		return ctx.Err()
	case resp, ok := <-ch:
		if !ok {
			return errors.New("guestd stream closed")
		}
		if !resp.OK {
			if resp.Error == "" {
				return fmt.Errorf("guestd %s failed", method)
			}
			return errors.New(resp.Error)
		}
		if out != nil && len(resp.Result) > 0 {
			return json.Unmarshal(resp.Result, out)
		}
		return nil
	}
}

func (c *Client) dropPending(id uint64) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

// Close closes the underlying transport stream.
func (c *Client) Close() error {
	c.closeOnce.Do(func() {
		close(c.closing)
		if c.closer != nil {
			c.closeErr = c.closer.Close()
		}
	})
	return c.closeErr
}
