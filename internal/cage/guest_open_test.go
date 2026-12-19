package cage

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestGuestOpenScriptPropagatesAccountID(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node binary not available")
	}

	type recordedCall struct {
		Path string            `json:"path"`
		Auth string            `json:"auth"`
		Body map[string]string `json:"body"`
	}
	var (
		mu    sync.Mutex
		calls []recordedCall
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		var body map[string]string
		_ = json.Unmarshal(raw, &body)
		mu.Lock()
		calls = append(calls, recordedCall{
			Path: r.URL.Path,
			Auth: r.Header.Get("Authorization"),
			Body: body,
		})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"tab-1"}`))
	}))
	defer srv.Close()
	port := strings.Split(strings.TrimPrefix(srv.URL, "http://"), ":")[1]

	rawScript, err := os.ReadFile("guest-open.sh")
	if err != nil {
		t.Fatalf("read guest-open.sh: %v", err)
	}
	tmpRoot := t.TempDir()
	ctrlPath := filepath.Join(tmpRoot, "browser-control.json")
	if err := os.WriteFile(ctrlPath, []byte(`{"token":"tok-test-123"}`), 0o600); err != nil {
		t.Fatalf("write browser-control.json: %v", err)
	}

	// Replace root-owned /etc/workbench/browser-control.json, fixed port, and sudo browser_request
	// so we can execute the exact shell account-resolution and Node request logic unprivileged.
	patched := strings.ReplaceAll(string(rawScript), "/etc/workbench/browser-control.json", ctrlPath)
	patched = strings.Replace(patched, `browser_port="18500"`, `browser_port="`+port+`"`, 1)
	patched = strings.Replace(patched, "browser_request() {", "browser_request() {\n  \""+nodeBin+"\" \"$@\"; return $?\n", 1)
	scriptPath := filepath.Join(tmpRoot, "ws-open-test.sh")
	if err := os.WriteFile(scriptPath, []byte(patched), 0o700); err != nil {
		t.Fatalf("write patched ws-open: %v", err)
	}

	homeDir := filepath.Join(tmpRoot, "home")
	acctA := strings.Repeat("a", 24)
	acctB := strings.Repeat("b", 24)
	acctBCfg := filepath.Join(homeDir, ".local/share/workbench/claude-accounts", acctB, "config")
	if err := os.MkdirAll(acctBCfg, 0o700); err != nil {
		t.Fatalf("mkdir acctBCfg: %v", err)
	}
	aliasDir := filepath.Join(tmpRoot, "runtime-alias")
	if err := os.MkdirAll(aliasDir, 0o700); err != nil {
		t.Fatalf("mkdir aliasDir: %v", err)
	}
	aliasedCfg := filepath.Join(aliasDir, "aliased-cfg")
	if err := os.Symlink(acctBCfg, aliasedCfg); err != nil {
		t.Fatalf("symlink aliasedCfg: %v", err)
	}
	providerCfg := filepath.Join(homeDir, ".local/share/workbench/provider-config")
	if err := os.MkdirAll(providerCfg, 0o700); err != nil {
		t.Fatalf("mkdir providerCfg: %v", err)
	}

	run := func(extraEnv []string, args ...string) recordedCall {
		t.Helper()
		cmd := exec.Command("/bin/sh", append([]string{scriptPath}, args...)...)
		cmd.Env = append([]string{
			"HOME=" + homeDir,
			"PATH=" + os.Getenv("PATH"),
		}, extraEnv...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("ws-open %v failed: %v\n%s", args, err, string(out))
		}
		mu.Lock()
		defer mu.Unlock()
		last := calls[len(calls)-1]
		return last
	}

	const oauthURL = "https://claude.ai/oauth/authorize?client_id=claude-code&state=s1"

	// 1. --login-id <24hex> propagates account_id=<24hex>.
	c1 := run(nil, "--login-id", acctA, oauthURL)
	if c1.Path != "/login-open" || c1.Body["login"] != acctA || c1.Body["account_id"] != acctA || c1.Body["url"] != oauthURL {
		t.Fatalf("unexpected --login-id payload: %+v", c1)
	}

	// 2. Symlink-aliased CLAUDE_CONFIG_DIR resolves to .../claude-accounts/<acctB>/config -> account_id=acctB.
	c2 := run([]string{"CLAUDE_CONFIG_DIR=" + aliasedCfg}, oauthURL)
	if c2.Path != "/login-open" || c2.Body["account_id"] != acctB || c2.Body["login"] != "d35c70900000000000000001" {
		t.Fatalf("unexpected CLAUDE_CONFIG_DIR payload: %+v", c2)
	}

	// 3. Custom API provider CLAUDE_CONFIG_DIR omits account_id so OAuth stays ephemeral.
	c3 := run([]string{"CLAUDE_CONFIG_DIR=" + providerCfg}, oauthURL)
	if c3.Path != "/login-open" || c3.Body["account_id"] != "" {
		t.Fatalf("expected custom provider login to omit account_id, got %+v", c3)
	}

	// 4. Default home without CLAUDE_CONFIG_DIR override resolves account_id="default".
	c4 := run(nil, oauthURL)
	if c4.Path != "/login-open" || c4.Body["account_id"] != "default" {
		t.Fatalf("expected default login to resolve account_id=default, got %+v", c4)
	}

	// 4b. /new and --finish-login also propagate resolved account_id.
	c5 := run([]string{"CLAUDE_CONFIG_DIR=" + aliasedCfg}, "https://example.com/docs")
	if c5.Path != "/new" || c5.Body["account_id"] != acctB || c5.Body["url"] != "https://example.com/docs" {
		t.Fatalf("expected /new to propagate account_id=%s, got %+v", acctB, c5)
	}
	c6 := run(nil, "--login-id", acctA, "--finish-login")
	if c6.Path != "/login-finish" || c6.Body["login"] != acctA || c6.Body["account_id"] != acctA {
		t.Fatalf("expected /login-finish to propagate account_id=%s, got %+v", acctA, c6)
	}

	// 5. Run colocated Node unit tests for browser-login.mjs and browser-agent.mjs feedback tracker.
	nodeTest := exec.Command(nodeBin, "--test", "browser-login.test.mjs", "browser-agent.test.mjs")
	if out, err := nodeTest.CombinedOutput(); err != nil {
		t.Fatalf("node --test failed: %v\n%s", err, string(out))
	}
}
