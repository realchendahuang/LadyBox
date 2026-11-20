package terminal

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/sync/errgroup"
)

var _ core.TerminalHandle = (*TerminalSession)(nil)

var errTerminalInputFull = errors.New("terminal input queue is full")

// TerminalSession manages a single running PTY/ConPTY process and broadcasts output to viewers.
type TerminalSession struct {
	mu                    sync.Mutex
	id, title             string
	sharedID              string
	connectionID          string
	conversationEnded     bool
	workspace             string
	kind, claudeAccountID string
	loginGuestID          string
	tmuxSession           string
	loginLinkMu           sync.Mutex
	loginLinkCleanup      sync.Once
	claudeAccountSource   string
	cmd                   *exec.Cmd
	file                  core.TerminalPTY
	history               []byte
	closed                bool
	clients               map[chan []byte]bool
	done                  chan struct{}
	inputs                chan string
	stopping              chan struct{}
	closeOnce             sync.Once
	cliStartupDone        chan struct{}
}

func newTerminalSession(file core.TerminalPTY) *TerminalSession {
	return &TerminalSession{
		file:     file,
		clients:  make(map[chan []byte]bool),
		done:     make(chan struct{}),
		inputs:   make(chan string, 8),
		stopping: make(chan struct{}),
	}
}

// ID returns the stable hex session identifier.
func (t *TerminalSession) ID() string {
	return t.id
}

// Done returns a channel closed once the PTY has exited and been reaped.
func (t *TerminalSession) Done() <-chan struct{} {
	return t.done
}

// History returns a defensive copy of the retained output scrollback buffer.
func (t *TerminalSession) History() []byte {
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]byte(nil), t.history...)
}

// OwnsConversation reports whether this live terminal owns its bound mobile/CLI conversation.
func (t *TerminalSession) OwnsConversation() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return !t.closed && !t.conversationEnded
}

// SetConversation binds this session to shared conversation ID and connection ID.
func (t *TerminalSession) SetConversation(sharedID, connID string) {
	t.mu.Lock()
	t.sharedID = sharedID
	t.connectionID = connID
	t.mu.Unlock()
}

// SetConversationEnded marks the bound conversation as ended while leaving the PTY open.
func (t *TerminalSession) SetConversationEnded() {
	t.mu.Lock()
	t.conversationEnded = true
	t.mu.Unlock()
}

// Summary returns public metadata describing this terminal session.
func (t *TerminalSession) Summary() map[string]any {
	t.mu.Lock()
	defer t.mu.Unlock()
	closed := t.closed
	if t.done != nil {
		select {
		case <-t.done:
			closed = true
		default:
			closed = false
		}
	}
	return map[string]any{
		"id":                    t.id,
		"title":                 t.title,
		"closed":                closed,
		"workspace":             t.workspace,
		"kind":                  t.kind,
		"claude_account_id":     t.claudeAccountID,
		"claude_account_source": t.claudeAccountSource,
		"cli_session_id":        t.sharedID,
		"cli_starting":          t.cliStartupPendingLocked(),
		"tmux_session":          t.tmuxSession,
	}
}

func (t *TerminalSession) cliStartupPendingLocked() bool {
	if t.cliStartupDone == nil || t.closed {
		return false
	}
	select {
	case <-t.cliStartupDone:
		return false
	default:
		return true
	}
}

// StartCLIStartup initializes the CLI startup barrier before initial attach/handshake.
func (t *TerminalSession) StartCLIStartup() {
	t.mu.Lock()
	if t.cliStartupDone == nil {
		t.cliStartupDone = make(chan struct{})
	}
	t.mu.Unlock()
}

// FinishCLIStartup clears the CLI startup pending barrier and notifies attached viewers.
func (t *TerminalSession) FinishCLIStartup() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cliStartupPendingLocked() {
		close(t.cliStartupDone)
	}
}

func (t *TerminalSession) stopPTY() {
	t.closeOnce.Do(func() {
		t.mu.Lock()
		t.closed = true
		t.mu.Unlock()
		if t.stopping != nil {
			close(t.stopping)
		}
		if t.file != nil {
			// Close may wait inside ConPTY. Never hold the session mutex while
			// the reader needs it to drain the final output and finish.
			_ = t.file.Kill()
			_ = t.file.Close()
		}
	})
}

func (t *TerminalSession) close() {
	t.stopPTY()
	if t.done != nil {
		<-t.done
	}
}

// EnqueueInput queues input bytes for delivery without blocking the HTTP/WebSocket handler inside PTY writes.
func (t *TerminalSession) EnqueueInput(ctx context.Context, input string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return os.ErrClosed
	}
	select {
	case t.inputs <- input:
		return nil
	default:
		return errTerminalInputFull
	}
}

func (t *TerminalSession) writeInput() {
	for {
		select {
		case <-t.stopping:
			return
		case input := <-t.inputs:
			if _, err := io.WriteString(t.file, input); err != nil {
				t.stopPTY()
				return
			}
		}
	}
}

type terminalSubscription struct {
	History     []byte
	Output      <-chan []byte
	CLIStartup  <-chan struct{}
	CLIStarting bool
	session     *TerminalSession
	channel     chan []byte
}

// subscribe captures history and registers live output under the same lock.
// Every byte belongs to exactly one side of this history/live boundary.
func (t *TerminalSession) subscribe() *terminalSubscription {
	t.mu.Lock()
	defer t.mu.Unlock()
	channel := make(chan []byte, 64)
	if t.closed {
		close(channel)
	} else {
		t.clients[channel] = true
	}
	history := append([]byte(nil), t.history...)
	if t.kind == "claude-login" {
		history = []byte("请在 Cage 浏览器的临时登录页完成授权。若页面提供验证码，可返回此终端输入。\r\n")
	}
	return &terminalSubscription{
		History:     history,
		Output:      channel,
		CLIStartup:  t.cliStartupDone,
		CLIStarting: t.cliStartupPendingLocked(),
		session:     t,
		channel:     channel,
	}
}

// Close detaches the viewer; the PTY and its process continue running.
func (s *terminalSubscription) Close() {
	s.session.mu.Lock()
	defer s.session.mu.Unlock()
	if s.session.clients[s.channel] {
		delete(s.session.clients, s.channel)
		close(s.channel)
	}
}

func (t *TerminalSession) run() {
	var eg errgroup.Group
	eg.Go(func() error {
		t.writeInput()
		return nil
	})
	t.read()
	// An SSH process can remain alive after its output side closes. Once no
	// output can be read, terminate and reap it before completing the session.
	t.stopPTY()
	_ = t.file.Wait()
	_ = eg.Wait()
	// Admission is sealed under mu before stopping the writer. Release queued
	// input even when the closed terminal remains visible with its history.
	for len(t.inputs) > 0 {
		<-t.inputs
	}
	t.mu.Lock()
	for channel := range t.clients {
		close(channel)
		delete(t.clients, channel)
	}
	t.mu.Unlock()
	close(t.done)
}

func (t *TerminalSession) read() {
	buffer := make([]byte, 16<<10)
	for {
		n, err := t.file.Read(buffer)
		if n > 0 {
			chunk := append([]byte(nil), buffer[:n]...)
			t.mu.Lock()
			if t.kind != "claude-login" {
				t.history = append(t.history, chunk...)
				if len(t.history) > 512<<10 {
					t.history = t.history[len(t.history)-(512<<10):]
				}
			}
			for channel := range t.clients {
				select {
				case channel <- chunk:
				default:
					close(channel)
					delete(t.clients, channel)
				}
			}
			t.mu.Unlock()
		}
		if err != nil {
			break
		}
	}
}
