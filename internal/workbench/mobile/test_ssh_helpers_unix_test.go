//go:build !windows

package mobile

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/creack/pty"
	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/crypto/ssh"
)

func startTestPTYSession(h *testHarness, cmd *exec.Cmd, workspace, kind string) (*testTerminalSession, error) {
	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: 100, Rows: 36})
	if err != nil {
		return nil, err
	}
	sess := &testTerminalSession{
		id:        uuid.NewString(),
		workspace: workspace,
		kind:      kind,
		done:      make(chan struct{}),
	}
	var writeMu sync.Mutex
	sess.enqueueFn = func(ctx context.Context, input string) error {
		if ctx != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		_, err := io.WriteString(ptmx, input)
		return err
	}
	sess.ptyKillFn = func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = ptmx.Close()
	}
	h.terminals.mu.Lock()
	h.terminals.sessions[sess.id] = sess
	h.terminals.mu.Unlock()
	go func() {
		defer close(sess.done)
		defer ptmx.Close()
		buf := make([]byte, 8192)
		for {
			n, rErr := ptmx.Read(buf)
			if n > 0 {
				sess.appendOutput(buf[:n])
			}
			if rErr != nil {
				break
			}
		}
		_ = cmd.Wait()
		sess.mu.Lock()
		sess.closed = true
		sess.mu.Unlock()
	}()
	return sess, nil
}

// mobileTestSSH runs a temporary loopback OpenSSH endpoint standing in for the guest.
func mobileTestSSH(t *testing.T, s *testHarness, home string, env []string) {
	mobileTestSSHRewrite(t, s, home, env, nil)
}

func mobileTestSSHRewrite(t *testing.T, s *testHarness, home string, env []string, rewrite func(string) string) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	hostPublic, hostKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	hostSigner, err := ssh.NewSignerFromKey(hostKey)
	if err != nil {
		t.Fatal(err)
	}
	clientKey, _ := ssh.NewPublicKey(public)
	config := &ssh.ServerConfig{PublicKeyCallback: func(_ ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
		if !bytes.Equal(key.Marshal(), clientKey.Marshal()) {
			return nil, errors.New("unknown test client")
		}
		return nil, nil
	}}
	config.AddHostKey(hostSigner)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	dir := s.instanceDir()
	if err = os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	keyFile := filepath.Join(dir, "fixture-key")
	block, err := ssh.MarshalPrivateKey(private, "cage-test")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(keyFile, pem.EncodeToMemory(block), 0600); err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	pub, _ := ssh.NewPublicKey(hostPublic)
	known := filepath.Join(dir, "fixture-known-hosts")
	if err = os.WriteFile(known, append([]byte(fmt.Sprintf("[127.0.0.1]:%d ", port)), ssh.MarshalAuthorizedKey(pub)...), 0600); err != nil {
		t.Fatal(err)
	}
	settings := fmt.Sprintf("Host *\n HostName 127.0.0.1\n Port %d\n User cage\n StrictHostKeyChecking yes\n UserKnownHostsFile %q\n IdentityFile %q\n", port, known, keyFile)
	if err = os.WriteFile(filepath.Join(dir, "ssh.config"), []byte(settings), 0600); err != nil {
		t.Fatal(err)
	}
	if err = core.WritePrivate(filepath.Join(dir, "cage-running.json"), map[string]int{"pid": os.Getpid()}); err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				server, channels, requests, err := ssh.NewServerConn(conn, config)
				if err != nil {
					conn.Close()
					return
				}
				defer server.Close()
				go ssh.DiscardRequests(requests)
				for target := range channels {
					if target.ChannelType() != "session" {
						_ = target.Reject(ssh.UnknownChannelType, "session required")
						continue
					}
					ch, reqs, err := target.Accept()
					if err != nil {
						return
					}
					func() {
						defer ch.Close()
						withPTY := false
						for req := range reqs {
							if req.Type == "pty-req" {
								withPTY = true
								_ = req.Reply(true, nil)
								continue
							}
							if req.Type != "exec" {
								_ = req.Reply(false, nil)
								continue
							}
							var in struct{ Command string }
							if ssh.Unmarshal(req.Payload, &in) != nil {
								return
							}
							_ = req.Reply(true, nil)
							if rewrite != nil {
								in.Command = rewrite(in.Command)
							}
							cmd := exec.Command("/bin/sh", "-c", in.Command)
							cmd.Dir, cmd.Env = home, env
							if withPTY {
								ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: 100, Rows: 36})
								if err != nil {
									return
								}
								defer ptmx.Close()
								go func() { _, _ = io.Copy(ch, ptmx) }()
								go func() {
									_, _ = io.Copy(ptmx, ch)
									if cmd.Process != nil {
										_ = cmd.Process.Kill()
									}
									_ = ptmx.Close()
								}()
								_ = cmd.Wait()
								_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
								return
							}
							cmd.Stdout, cmd.Stderr = ch, ch.Stderr()
							input, err := cmd.StdinPipe()
							if err != nil {
								return
							}
							go func() { _, _ = io.Copy(input, ch); _ = input.Close() }()
							status := uint32(0)
							if err := cmd.Run(); err != nil {
								status = 1
							}
							_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{status}))
							return
						}
					}()
				}
			}()
		}
	}()
}

func mobileTestModel(t *testing.T, resumed *atomic.Bool) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/messages/count_tokens" {
			_, _ = io.WriteString(w, `{"input_tokens":7}`)
			return
		}
		if r.URL.Path != "/v1/messages" {
			http.NotFound(w, r)
			return
		}
		var input struct {
			Messages json.RawMessage `json:"messages"`
			Model    string          `json:"model"`
		}
		if json.NewDecoder(r.Body).Decode(&input) != nil {
			http.Error(w, "bad fixture request", 400)
			return
		}
		history := string(input.Messages)
		needsTool := !strings.Contains(history, `"tool_result"`)
		if strings.Contains(history, "The user has reopened this same conversation") {
			var messages []struct {
				Content json.RawMessage `json:"content"`
			}
			if json.Unmarshal(input.Messages, &messages) == nil {
				needsTool = true
				for _, message := range messages {
					var blocks []struct {
						Type    string `json:"type"`
						IsError bool   `json:"is_error"`
					}
					if json.Unmarshal(message.Content, &blocks) != nil {
						continue
					}
					for _, block := range blocks {
						if block.Type == "tool_result" && !block.IsError {
							needsTool = false
						}
					}
				}
			}
		}
		w.Header().Set("Content-Type", "text/event-stream")
		event := func(kind string, fields map[string]any) {
			fields["type"] = kind
			b, _ := json.Marshal(fields)
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", kind, b)
			w.(http.Flusher).Flush()
		}
		event("message_start", map[string]any{"message": map[string]any{"id": "msg_" + uuid.NewString(), "type": "message", "role": "assistant", "model": input.Model, "content": []string{}, "stop_reason": nil, "usage": map[string]int{"input_tokens": 8, "output_tokens": 1}}})
		stop := "end_turn"
		if needsTool && !strings.Contains(history, "follow-up") {
			stop = "tool_use"
			event("content_block_start", map[string]any{"index": 0, "content_block": map[string]any{"type": "tool_use", "id": "toolu_" + uuid.NewString(), "name": "Bash", "input": map[string]any{}}})
			event("content_block_delta", map[string]any{"index": 0, "delta": map[string]string{"type": "input_json_delta", "partial_json": `{"command":"printf approved > mobile-approved.txt","description":"Create the isolated project marker"}`}})
		} else {
			text := "isolated tool completed"
			if strings.Contains(history, "follow-up") {
				resumed.Store(strings.Contains(history, "initial mobile prompt") && strings.Contains(history, "isolated tool completed"))
				text = "isolated continuation"
			}
			event("content_block_start", map[string]any{"index": 0, "content_block": map[string]string{"type": "text", "text": ""}})
			event("content_block_delta", map[string]any{"index": 0, "delta": map[string]string{"type": "text_delta", "text": text}})
		}
		event("content_block_stop", map[string]any{"index": 0})
		event("message_delta", map[string]any{"delta": map[string]string{"stop_reason": stop}, "usage": map[string]int{"output_tokens": 5}})
		event("message_stop", map[string]any{})
	}))
}

func (h *testHarness) instanceDir() string { return h.instDir }

func (t *testTerminalSession) appendOutput(p []byte) {
	t.mu.Lock()
	t.history = append(t.history, p...)
	t.mu.Unlock()
}
