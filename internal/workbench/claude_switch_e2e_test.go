//go:build !windows

package workbench

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/creack/pty"
	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/accounts"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/mobile"
	"golang.org/x/crypto/ssh"
)

func rootMobileTestModel(t *testing.T, resumed *atomic.Bool) *httptest.Server {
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

func rootMobileOfficialTestProxy(t *testing.T, model *httptest.Server) (string, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), DNSNames: []string{"api.anthropic.com"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	certFile := filepath.Join(t.TempDir(), "fixture-ca.pem")
	if err = os.WriteFile(certFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0600); err != nil {
		t.Fatal(err)
	}
	tlsModel := httptest.NewUnstartedServer(model.Config.Handler)
	tlsModel.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	tlsModel.StartTLS()
	t.Cleanup(tlsModel.Close)
	p := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodConnect || req.Host != "api.anthropic.com:443" {
			http.Error(w, "unknown test destination", http.StatusForbidden)
			return
		}
		upstream, err := net.Dial("tcp", tlsModel.Listener.Addr().String())
		if err != nil {
			http.Error(w, "fixture unavailable", http.StatusBadGateway)
			return
		}
		defer upstream.Close()
		client, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer client.Close()
		if _, err = io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
			return
		}
		go func() { _, _ = io.Copy(upstream, client); _ = upstream.Close() }()
		_, _ = io.Copy(client, upstream)
	}))
	t.Cleanup(p.Close)
	return p.URL, certFile
}

func rootMobileTestSSHRewrite(t *testing.T, s *Server, home string, env []string, rewrite func(string) string) {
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
	dir := s.envSvc.InstanceDir()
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

func TestClaudeAccountSwitchThroughSharedSession(t *testing.T) {
	for _, automatic := range []bool{false, true} {
		name := "manual"
		if automatic {
			name = "automatic"
		}
		t.Run(name, func(t *testing.T) { testClaudeAccountSwitchThroughSharedSession(t, automatic) })
	}
}

func testClaudeAccountSwitchThroughSharedSession(t *testing.T, automatic bool) {
	binary := os.Getenv("CAGE_TEST_CLAUDE_CLI")
	if runtime.GOOS != "darwin" || !filepath.IsAbs(binary) {
		t.Skip("requires official CLI and macOS sandbox")
	}
	binary, _ = filepath.EvalSymlinks(binary)
	s := testServer(t)
	home, _ := filepath.EvalSymlinks(t.TempDir())
	project, _ := filepath.EvalSymlinks(t.TempDir())
	s.envSvc.SetReady(true)
	prefs := s.envSvc.GetPreferences()
	prefs.Workspace = project
	s.envSvc.SetPreferences(prefs)
	if err := core.WritePrivate(filepath.Join(s.profile, "environment.json"), map[string]string{"directory": project}); err != nil {
		t.Fatal(err)
	}
	personal, _ := os.UserHomeDir()
	quote := func(value string) string { b, _ := json.Marshal(value); return string(b) }
	policy := "(version 1)(allow default)(deny mach-lookup)(deny file-read-data (subpath " + quote(personal) + ") (subpath \"/Library/Keychains\"))(allow file-read* (literal " + quote(binary) + "))(deny network-outbound)(allow network-outbound (remote ip \"localhost:*\"))"
	bin := filepath.Join(home, "bin")
	_ = os.Mkdir(bin, 0700)
	shim := "#!/bin/sh\nexec /usr/bin/sandbox-exec -p " + shellescape.Quote(policy) + " " + shellescape.Quote(binary) + " --model sonnet --permission-mode manual \"$@\"\n"
	if err := os.WriteFile(filepath.Join(bin, "claude"), []byte(shim), 0700); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(home, ".bash_profile"), []byte("export PATH="+shellescape.Quote(bin)+":/usr/bin:/bin\n"), 0600)
	helper := filepath.Join(bin, "ws-cli-account")
	original, _ := os.ReadFile("../cage/claude-account.py")
	if err := os.WriteFile(helper, original, 0700); err != nil {
		t.Fatal(err)
	}
	runtimeHelper, err := os.ReadFile("../cage/client_runtime.py")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bin, "client_runtime.py"), runtimeHelper, 0600); err != nil {
		t.Fatal(err)
	}
	var resumed atomic.Bool
	model := rootMobileTestModel(t, &resumed)
	t.Cleanup(model.Close)
	var sharedContext atomic.Bool
	observed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/messages" {
			body, _ := io.ReadAll(r.Body)
			r.Body = io.NopCloser(bytes.NewReader(body))
			if strings.Contains(string(body), "follow-up") {
				sharedContext.Store(strings.Contains(string(body), "GLOBAL_SHARED_INSTRUCTION") && strings.Contains(string(body), "PROJECT_SHARED_INSTRUCTION") && strings.Contains(string(body), "shared-example-skill") && strings.Contains(string(body), "PROJECT_SHARED_MEMORY"))
			}
		}
		model.Config.Handler.ServeHTTP(w, r)
	}))
	t.Cleanup(observed.Close)
	proxyURL, ca := rootMobileOfficialTestProxy(t, observed)
	if err := os.MkdirAll(filepath.Join(home, ".claude/skills/shared-example-skill"), 0700); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(home, ".claude/skills/shared-example-skill/SKILL.md"), []byte("---\nname: shared-example-skill\ndescription: Fixture shared skill\n---\nUse for the fixture.\n"), 0600)
	_ = os.WriteFile(filepath.Join(home, ".claude/CLAUDE.md"), []byte("GLOBAL_SHARED_INSTRUCTION"), 0600)
	_ = os.WriteFile(filepath.Join(project, "CLAUDE.md"), []byte("PROJECT_SHARED_INSTRUCTION"), 0600)
	memory := filepath.Join(home, ".claude/projects", regexp.MustCompile(`[^a-zA-Z0-9]`).ReplaceAllString(project, "-"), "memory")
	_ = os.MkdirAll(memory, 0700)
	_ = os.WriteFile(filepath.Join(memory, "MEMORY.md"), []byte("PROJECT_SHARED_MEMORY"), 0600)
	list := accounts.ClaudeAccountList{Scheduling: accounts.ClaudeScheduling{Mode: "sequential", SwitchPolicy: "ask"}}
	features := map[string]bool{}
	if data, err := os.ReadFile(os.Getenv("CAGE_TEST_CHANNEL_FEATURES")); err == nil {
		_ = json.Unmarshal(data, &features)
	}
	if err := core.WritePrivate(filepath.Join(home, ".claude.json"), map[string]any{"hasCompletedOnboarding": true, "cachedGrowthBookFeatures": features, "cachedGrowthBookFeaturesAt": time.Now().UnixMilli()}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{strings.Repeat("a", 24), strings.Repeat("b", 24)} {
		email := id[:1] + "@example.invalid"
		list.Accounts = append(list.Accounts, accounts.ClaudeAccount{ID: id, Label: id[:1], Email: email, Enabled: true, Status: "ready", HandoffGroup: "test", BoundExitNode: "exit-" + id[:1]})
		config := filepath.Join(home, ".local/share/workbench/claude-accounts", id, "config")
		if err := core.WritePrivate(filepath.Join(config, ".claude.json"), map[string]any{"hasCompletedOnboarding": true, "cachedGrowthBookFeatures": features, "cachedGrowthBookFeaturesAt": time.Now().UnixMilli(), "oauthAccount": map[string]string{"accountUuid": uuid.NewString(), "emailAddress": email}, "projects": map[string]any{project: map[string]bool{"hasTrustDialogAccepted": true}}}); err != nil {
			t.Fatal(err)
		}
		if err := core.WritePrivate(filepath.Join(config, ".credentials.json"), map[string]any{"claudeAiOauth": map[string]any{"accessToken": "sk-ant-oat01-synthetic-" + id[:1], "refreshToken": "synthetic", "expiresAt": time.Now().Add(time.Hour).UnixMilli(), "scopes": []string{"user:inference", "user:profile"}, "subscriptionType": "pro"}}); err != nil {
			t.Fatal(err)
		}
		if err := core.WritePrivate(filepath.Join(config, "settings.json"), map[string]any{"skipDangerousModePermissionPrompt": true, "statusLine": map[string]string{"type": "command", "command": "printf test"}}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.accountsSvc.SaveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	proxyStore, err := managedproxy.Load(s.profile)
	if err != nil {
		t.Fatal(err)
	}
	if err := proxyStore.Import("test-exits", "", []byte("proxies:\n  - {name: exit-a, type: socks5, server: 127.0.0.1, port: 1081}\n  - {name: exit-b, type: socks5, server: 127.0.0.1, port: 1082}\n"), "test-exits", 0, ""); err != nil {
		t.Fatal(err)
	}
	exitNodeA := proxyStore.Sources[len(proxyStore.Sources)-1].Nodes[0]
	exitNodeB := proxyStore.Sources[len(proxyStore.Sources)-1].Nodes[1]
	proxyStore.Selected = exitNodeA.ID
	if err := proxyStore.Save(s.profile); err != nil {
		t.Fatal(err)
	}
	envVars := []string{"HOME=" + home, "PATH=" + bin + ":/usr/bin:/bin", "CAGE_CLAUDE_SHARE_RESOURCES=1", "HTTP_PROXY=" + proxyURL, "HTTPS_PROXY=" + proxyURL, "NO_PROXY=localhost,127.0.0.1", "NODE_EXTRA_CA_CERTS=" + ca, "SSL_CERT_FILE=" + ca, "DISABLE_AUTOUPDATER=1", "TERM=xterm-256color"}
	rootMobileTestSSHRewrite(t, s, home, envVars, func(command string) string {
		return strings.ReplaceAll(command, "/usr/local/bin/ws-cli-account", helper)
	})
	// Rewrite the helper path in decoded launch payloads at the test boundary.
	s.accountsSvc.SetProbeForTest(func(ctx context.Context, id string) (core.ClaudeGuestSnapshot, error) {
		return core.ClaudeGuestSnapshot{LoggedIn: true, Email: id[:1] + "@example.invalid"}, nil
	})
	t.Cleanup(func() {
		if t.Failed() {
			states, _ := filepath.Glob(filepath.Join(home, ".local/share/workbench/cli-channels/*/state.json"))
			for _, path := range states {
				b, _ := os.ReadFile(path)
				t.Log(string(b))
			}
		}
		output, _ := exec.Command("pgrep", "-f", regexp.QuoteMeta(home)).Output()
		for _, value := range strings.Fields(string(output)) {
			pid, err := strconv.Atoi(value)
			if err == nil && pid > 0 {
				if t.Failed() {
					out, _ := exec.Command("ps", "-o", "pid,ppid,stat,comm", "-p", value).Output()
					t.Log(string(out))
				}
				p, _ := os.FindProcess(pid)
				_ = p.Kill()
				_ = p.Release()
			}
		}
	})
	t.Cleanup(s.terminalSvc.CloseAll)
	id := uuid.NewString()
	call := func(method, path string, body any) core.MobileSession {
		t.Helper()
		raw, _ := json.Marshal(body)
		if body == nil {
			raw = nil
		}
		response := request(s, method, "/api/mobile/cli/sessions/"+id+path, s.origin, string(raw), true)
		if response.Code != 200 {
			t.Fatalf("%s %s: %d %s", method, path, response.Code, response.Body.String())
		}
		var view core.MobileSession
		if err := json.Unmarshal(response.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		return view
	}
	response := request(s, "POST", "/api/mobile/cli/sessions", s.origin, `{"id":"`+id+`","workspace":"`+project+`"}`, true)
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	wait := func(predicate func(core.MobileSession) bool) core.MobileSession {
		t.Helper()
		deadline := time.Now().Add(35 * time.Second)
		var view core.MobileSession
		for time.Now().Before(deadline) {
			view = call("GET", "", nil)
			if predicate(view) {
				return view
			}
			time.Sleep(100 * time.Millisecond)
		}
		for _, hist := range s.terminalSvc.SessionHistories() {
			t.Log(hist)
		}
		t.Fatalf("session did not reach expected state: %#v", view)
		return view
	}
	view := wait(func(v core.MobileSession) bool { return v.CanSend != nil && *v.CanSend })
	if view.AccountID != list.Accounts[0].ID {
		t.Fatal("source account was not selected", view.AccountID)
	}
	messageID := uuid.NewString()
	call("POST", "/messages", map[string]string{"request_id": messageID, "text": "initial mobile prompt"})
	view = wait(func(v core.MobileSession) bool { return len(v.Turns) > 0 && v.Turns[0].Approval != nil })
	call("POST", "/approval", map[string]any{"request_id": messageID, "approval_id": view.Turns[0].Approval.ID, "allow": true})
	view = wait(func(v core.MobileSession) bool {
		return len(v.Turns) > 0 && v.Turns[0].Text == "isolated tool completed" && v.Turns[0].Status == "completed"
	})
	before, err := os.ReadFile(filepath.Join(project, "mobile-approved.txt"))
	if err != nil {
		t.Fatal(err)
	}
	record, err := s.mobileSvc.MobileRecord(id)
	if err != nil {
		t.Fatal(err)
	}
	sourceID := record.CLIID
	proxyStore.Selected = exitNodeB.ID
	if err := proxyStore.Save(s.profile); err != nil {
		t.Fatal(err)
	}
	switchID := uuid.NewString()
	input := core.ClaudeSwitchInput{Action: "switch", RequestID: switchID, SourceID: sourceID, Target: list.Accounts[1].ID, Confirm: true, AcknowledgeSameExit: true}
	raw, _ := json.Marshal(input)
	if automatic {
		// The real channel's StopFailure observation and a known exhausted
		// quota are both required before the same production handoff can run.
		record.SwitchPolicy = "allow"
		if err := core.WritePrivate(mobile.MobileRecordPath(s.profile, id), record); err != nil {
			t.Fatal(err)
		}
		statePath := filepath.Join(home, ".local/share/workbench/cli-channels", record.Connection, "state.json")
		data, err := os.ReadFile(statePath)
		if err != nil {
			t.Fatal(err)
		}
		var state map[string]any
		if err := json.Unmarshal(data, &state); err != nil {
			t.Fatal(err)
		}
		state["account_failure"] = "rate_limit"
		if err := core.WritePrivate(statePath, state); err != nil {
			t.Fatal(err)
		}
		list.Accounts[0].Quota = &core.ClaudeQuota{FiveHour: &core.ClaudeWindow{UsedPercentage: 100, ResetsAt: time.Now().Add(time.Hour).Unix(), ObservedAt: time.Now().Unix()}}
		if err := s.accountsSvc.SaveClaudeAccounts(list); err != nil {
			t.Fatal(err)
		}
		ctx := context.Background()
		lastUsage := time.Now()
		s.accountsSvc.MaybeSwitchClaudeAccount(ctx, id, &lastUsage)
		latest, err := s.mobileSvc.MobileRecord(id)
		if err != nil || latest.Switch == nil {
			t.Fatalf("automatic handoff did not start: %v", err)
		}
		input.RequestID = latest.Switch.ID
		raw, _ = json.Marshal(input)
	}
	response = request(s, "POST", "/api/cli/sessions/"+id+"/account", s.origin, string(raw), true)
	if response.Code == 409 && strings.Contains(response.Body.String(), "原进程尚未退出") {
		// Shutdown can wait for a last hook. Reuse the same durable operation;
		// the retry must never create a second source or target execution.
		response = request(s, "POST", "/api/cli/sessions/"+id+"/account", s.origin, string(raw), true)
	}
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	view = wait(func(v core.MobileSession) bool {
		return v.CanSend != nil && *v.CanSend && v.AccountSwitch != nil && v.AccountSwitch.Phase == "completed"
	})
	if len(view.Turns) != 1 || view.AccountID != list.Accounts[1].ID {
		t.Fatalf("history or binding changed incorrectly: %#v", view)
	}
	// Replay an acknowledged pre-switch request through the new account channel.
	call("POST", "/messages", map[string]string{"request_id": messageID, "text": "initial mobile prompt"})
	call("POST", "/messages", map[string]string{"request_id": uuid.NewString(), "text": "follow-up"})
	view = wait(func(v core.MobileSession) bool { return len(v.Turns) == 2 && v.Turns[1].Text == "isolated continuation" })
	after, _ := os.ReadFile(filepath.Join(project, "mobile-approved.txt"))
	if string(before) != string(after) || !resumed.Load() || !sharedContext.Load() {
		t.Fatal("completed work lost or history not resumed")
	}
	response = request(s, "POST", "/api/cli/sessions/"+id+"/account", s.origin, string(raw), true)
	if response.Code != 200 || len(s.terminalSvc.TerminalSnapshots()) != 1 {
		t.Fatal("replayed switch created another execution", response.Code)
	}
	t.Log("shared session switched A to B through authenticated desktop/mobile routes, retained tool history, and deduplicated original message and switch")
}
