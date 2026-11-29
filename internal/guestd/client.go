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
)

// Client multiplexes concurrent NDJSON RPC calls onto a single stream
// (typically a persistent SSH session running `ws-sessiond --stdio`).
type Client struct {
	w       io.Writer
	closer  io.Closer
	writeMu sync.Mutex

	mu      sync.Mutex
	pending map[uint64]chan Response
	closed  bool
	done    chan struct{}
	nextID  atomic.Uint64
}

// NewClient attaches an RPC client to r/w and starts reading responses until
// EOF or Close.
func NewClient(r io.Reader, w io.Writer, closer io.Closer) *Client {
	c := &Client{
		w:       w,
		closer:  closer,
		pending: make(map[uint64]chan Response),
		done:    make(chan struct{}),
	}
	go c.readLoop(r)
	return c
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
	scanner.Buffer(make([]byte, 64<<10), 8<<20)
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

// Alive reports whether the underlying transport reader is still active.
func (c *Client) Alive() bool {
	select {
	case <-c.done:
		return false
	default:
		return true
	}
}

// Call sends one RPC method invocation and unmarshals the reply into out.
func (c *Client) Call(ctx context.Context, method string, params any, out any) error {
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
	if c.closed {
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

	c.writeMu.Lock()
	_, err = c.w.Write(wire)
	c.writeMu.Unlock()
	if err != nil {
		c.dropPending(id)
		return err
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
	if c.closer != nil {
		return c.closer.Close()
	}
	return nil
}
