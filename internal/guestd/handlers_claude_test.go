package guestd

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHandleClaudeQuotasAndCLIChannelRPC(t *testing.T) {
	tmpHome := t.TempDir()
	t.Setenv("HOME", tmpHome)

	acctID := strings.Repeat("a", 24)
	acctDir := filepath.Join(tmpHome, ".local/share/workbench/claude-accounts", acctID)
	if err := os.MkdirAll(acctDir, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	quotaPayload := map[string]any{
		"identity":    strings.Repeat("f", 64),
		"observed_at": now - 10,
		"five_hour": map[string]any{
			"used_percentage": 42.5,
			"resets_at":       now + 3600,
			"observed_at":     now - 10,
		},
	}
	rawQuota, _ := json.Marshal(quotaPayload)
	if err := os.WriteFile(filepath.Join(acctDir, "quota.json"), rawQuota, 0o600); err != nil {
		t.Fatal(err)
	}

	quotas, err := handleClaudeQuotas(ClaudeQuotasRequest{AccountIDs: []string{acctID}})
	if err != nil {
		t.Fatalf("handleClaudeQuotas: %v", err)
	}
	if len(quotas) != 1 || !bytes.Contains(quotas[acctID], []byte("42.5")) {
		t.Fatalf("unexpected quota map: %s", quotas[acctID])
	}

	// Test cli.channel bundle_missing -> unpack once -> subsequent cached execution without bundle.
	pyCode := "import json, sys\npayload = json.loads(sys.stdin.read())\nprint(json.dumps({'echo_mode': sys.argv[1], 'got': payload.get('x')}))\n"
	sum := sha256.Sum256([]byte(pyCode))
	hashHex := hex.EncodeToString(sum[:])

	_, err = handleCLIChannel(context.Background(), CLIChannelRequest{
		VersionHash: hashHex,
		Mode:        "view",
		Input:       json.RawMessage(`{"x":7}`),
	})
	if err == nil || err.Error() != "bundle_missing" {
		t.Fatalf("expected bundle_missing on first unseeded call, got %v", err)
	}

	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	_, _ = zw.Write([]byte(pyCode + "\x00resume\x00acct-resume"))
	_ = zw.Close()

	res1, err := handleCLIChannel(context.Background(), CLIChannelRequest{
		VersionHash: hashHex,
		BundleGzip:  gz.Bytes(),
		Mode:        "view",
		Input:       json.RawMessage(`{"x":7}`),
	})
	if err != nil {
		t.Fatalf("seeded handleCLIChannel failed: %v", err)
	}
	if !bytes.Contains(res1, []byte(`"got": 7`)) && !bytes.Contains(res1, []byte(`"got":7`)) {
		t.Fatalf("unexpected res1: %s", res1)
	}

	// Subsequent call omits BundleGzip completely and uses cached unpacked script.
	res2, err := handleCLIChannel(context.Background(), CLIChannelRequest{
		VersionHash: hashHex,
		Mode:        "discover",
		Input:       json.RawMessage(`{"x":99}`),
	})
	if err != nil {
		t.Fatalf("cached handleCLIChannel failed: %v", err)
	}
	if !bytes.Contains(res2, []byte(`"discover"`)) {
		t.Fatalf("unexpected res2: %s", res2)
	}
}
