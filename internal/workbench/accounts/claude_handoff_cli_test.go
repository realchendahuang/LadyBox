//go:build !windows

package accounts

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Exercise the published CLI with two synthetic subscription identities. The
// sandbox denies personal credentials and Internet access.
func TestClaudeCrossAccountTranscriptResume(t *testing.T) {
	binary := os.Getenv("CAGE_TEST_CLAUDE_CLI")
	if !filepath.IsAbs(binary) || runtime.GOOS != "darwin" {
		t.Skip("requires an absolute CAGE_TEST_CLAUDE_CLI and macOS sandbox-exec")
	}
	binary, err := filepath.EvalSymlinks(binary)
	if err != nil {
		t.Fatal(err)
	}
	home, project := t.TempDir(), t.TempDir()
	realHome, _ := os.UserHomeDir()
	quote := func(s string) string { b, _ := json.Marshal(s); return string(b) }
	policy := "(version 1)(allow default)(deny mach-lookup)(deny file-read* (subpath " + quote(realHome) + ") (subpath \"/Library/Keychains\"))(allow file-read* (literal " + quote(binary) + "))(deny network-outbound)(allow network-outbound (remote ip \"localhost:*\"))"
	var resumed atomic.Bool
	model := mobileTestModel(t, &resumed)
	defer model.Close()
	var aRequests, bRequests atomic.Int32
	var target atomic.Int32
	fixture := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/messages" {
			if target.Load() == 0 {
				aRequests.Add(1)
			} else {
				bRequests.Add(1)
			}
		}
		recorder := httptest.NewRecorder()
		model.Config.Handler.ServeHTTP(recorder, r)
		for k, values := range recorder.Header() {
			w.Header()[k] = values
		}
		w.WriteHeader(recorder.Code)
		body := strings.ReplaceAll(recorder.Body.String(), `printf approved \u003e mobile-approved.txt`, `printf performed \u003e\u003e handoff-tool-count.txt`)
		_, _ = w.Write([]byte(body))
	}))
	defer fixture.Close()
	proxy, ca := mobileOfficialTestProxy(t, fixture)
	configs := []string{filepath.Join(home, "account-a"), filepath.Join(home, "account-b")}
	save := func(path string, value any) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		b, _ := json.Marshal(value)
		if err := os.WriteFile(path, b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	for i, config := range configs {
		save(filepath.Join(config, ".claude.json"), map[string]any{"hasCompletedOnboarding": true, "oauthAccount": map[string]string{"accountUuid": uuid.NewString(), "emailAddress": fmt.Sprintf("account-%d@example.invalid", i), "organizationUuid": uuid.NewString()}})
		save(filepath.Join(config, ".credentials.json"), map[string]any{"claudeAiOauth": map[string]any{"accessToken": fmt.Sprintf("sk-ant-oat01-synthetic-%d", i), "refreshToken": "synthetic", "expiresAt": time.Now().Add(time.Hour).UnixMilli(), "scopes": []string{"user:inference", "user:profile"}, "subscriptionType": "pro"}})
	}
	ctx, cancel := context.WithTimeout(context.Background(), 65*time.Second)
	defer cancel()
	run := func(account int, args ...string) []byte {
		t.Helper()
		cmd := exec.CommandContext(ctx, "/usr/bin/sandbox-exec", append([]string{"-p", policy, binary}, args...)...)
		cmd.Dir = project
		cmd.Env = []string{"HOME=" + home, "PATH=/usr/bin:/bin", "CLAUDE_CONFIG_DIR=" + configs[account], "HTTP_PROXY=" + proxy, "HTTPS_PROXY=" + proxy, "NO_PROXY=localhost,127.0.0.1", "NODE_EXTRA_CA_CERTS=" + ca, "SSL_CERT_FILE=" + ca, "DISABLE_AUTOUPDATER=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("isolated account %d: %v\n%s", account, err, out)
		}
		return out
	}
	for i := range configs {
		out := run(i, "auth", "status")
		if !strings.Contains(string(out), fmt.Sprintf("account-%d@example.invalid", i)) || !strings.Contains(string(out), "claude.ai") {
			t.Fatal("synthetic subscription identity was not selected", string(out))
		}
	}
	flags := []string{"--model", "sonnet", "-p", "--output-format", "stream-json", "--verbose", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", `{"mcpServers":{}}`, "--dangerously-skip-permissions", "--max-turns", "4"}
	sourceID, targetID := uuid.NewString(), uuid.NewString()
	firstOutput := run(0, append(append([]string{}, flags...), "--session-id", sourceID, "initial mobile prompt")...)
	marker := filepath.Join(project, "handoff-tool-count.txt")
	before, err := os.ReadFile(marker)
	if err != nil || len(before) == 0 {
		t.Fatalf("the real CLI did not execute the tool: %v\n%s", err, firstOutput)
	}
	paths, _ := filepath.Glob(filepath.Join(configs[0], "projects", "*", sourceID+".jsonl"))
	if len(paths) != 1 {
		t.Fatal("source transcript missing", paths)
	}
	sourceBefore, _ := os.ReadFile(paths[0])
	if !strings.Contains(string(sourceBefore), "tool_result") {
		t.Fatal("completed tool result absent")
	}
	target.Store(1)
	cleanSummary := "Prior conversation context (plain-text summary; completed steps must not be re-executed):\n[Turn 1 User]\ninitial mobile prompt\n[Completed Tool] Bash: completed\n[Turn 1 Assistant]\nisolated tool completed"
	out := run(1, append(append([]string{}, flags...), "--session-id", targetID, "--append-system-prompt", cleanSummary, "<context_handoff>\n"+cleanSummary+"\n</context_handoff>\n\nfollow-up")...)
	after, _ := os.ReadFile(marker)
	sourceAfter, _ := os.ReadFile(paths[0])
	if string(before) != string(after) {
		t.Fatal("completed tool ran again")
	}
	if string(sourceBefore) != string(sourceAfter) {
		t.Fatal("source account history changed")
	}
	if !resumed.Load() || aRequests.Load() < 2 || bRequests.Load() != 1 {
		t.Fatalf("history was not reused: resumed=%t requests=%d/%d", resumed.Load(), aRequests.Load(), bRequests.Load())
	}
	if !strings.Contains(string(out), targetID) {
		t.Fatal("target CLI session identity missing")
	}
	paths, _ = filepath.Glob(filepath.Join(configs[1], "projects", "*", targetID+".jsonl"))
	if len(paths) != 1 {
		t.Fatal("resumed history not persisted in target account")
	}
	t.Logf("official CLI: two isolated subscription identities; source requests=%d target requests=%d; completed tool count unchanged; source transcript unchanged; target history persisted", aRequests.Load(), bRequests.Load())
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
			_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", kind, b)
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

func mobileOfficialTestProxy(t *testing.T, model *httptest.Server) (string, string) {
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
