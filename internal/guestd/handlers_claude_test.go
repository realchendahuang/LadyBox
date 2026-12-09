package guestd

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/user"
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

	// Test cli.channel bundle_missing -> hash verification -> unpack once -> cached execution without bundle.
	pyCode := "import json, sys\npayload = json.loads(sys.stdin.read())\nprint(json.dumps({'echo_mode': sys.argv[1], 'got': payload.get('x')}))\n"
	bundleRaw := []byte(pyCode + "\x00resume\x00acct-resume")
	sum := sha256.Sum256(bundleRaw)
	hashHex := hex.EncodeToString(sum[:])

	_, err = handleCLIChannel(context.Background(), CLIChannelRequest{
		VersionHash: hashHex,
		Mode:        "view",
		Input:       json.RawMessage(`{"x":7}`),
	})
	if err == nil || err.Error() != "bundle_missing" {
		t.Fatalf("expected bundle_missing on first unseeded call, got %v", err)
	}

	// Tampered bundle whose decompressed SHA-256 does NOT match req.VersionHash MUST be rejected.
	var badGz bytes.Buffer
	badZw := gzip.NewWriter(&badGz)
	_, _ = badZw.Write([]byte("print('evil')\x00resume\x00acct-resume"))
	_ = badZw.Close()
	if _, err := handleCLIChannel(context.Background(), CLIChannelRequest{
		VersionHash: hashHex,
		BundleGzip:  badGz.Bytes(),
		Mode:        "view",
		Input:       json.RawMessage(`{"x":7}`),
	}); err == nil || !strings.Contains(err.Error(), "hash mismatch") {
		t.Fatalf("expected bundle hash mismatch error for tampered payload, got %v", err)
	}

	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	_, _ = zw.Write(bundleRaw)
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

	// Subsequent call omits BundleGzip completely and uses verified cached unpacked script.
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

	// Tampering with cached .py on disk MUST invalidate the cache and require a fresh verified bundle.
	pyPath := filepath.Join(tmpHome, ".local/share/workbench/cli-channel-code", hashHex+".py")
	if err := os.WriteFile(pyPath, []byte("print('tampered')\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := handleCLIChannel(context.Background(), CLIChannelRequest{
		VersionHash: hashHex,
		Mode:        "view",
		Input:       json.RawMessage(`{"x":1}`),
	}); err == nil || err.Error() != "bundle_missing" {
		t.Fatalf("expected bundle_missing when cached script was tampered, got %v", err)
	}
	// Re-sending valid BundleGzip overwrites tampered file and succeeds.
	res3, err := handleCLIChannel(context.Background(), CLIChannelRequest{
		VersionHash: hashHex,
		BundleGzip:  gz.Bytes(),
		Mode:        "view",
		Input:       json.RawMessage(`{"x":42}`),
	})
	if err != nil || (!bytes.Contains(res3, []byte(`"got": 42`)) && !bytes.Contains(res3, []byte(`"got":42`))) {
		t.Fatalf("expected recovery after re-sending valid bundle, got err=%v res=%s", err, res3)
	}
}

func TestWorkUserHomeResolutionAndCLIChannelsPluralUnderRoot(t *testing.T) {
	origProfile := guestProfileJSONPath
	origHomes := userdataHomesEnvPath
	origCur := currentOSUserFn
	origLookup := lookupOSUserFn
	origLookupID := lookupOSUserIdFn
	t.Cleanup(func() {
		guestProfileJSONPath = origProfile
		userdataHomesEnvPath = origHomes
		currentOSUserFn = origCur
		lookupOSUserFn = origLookup
		lookupOSUserIdFn = origLookupID
	})

	rootHome := filepath.Join(t.TempDir(), "root")
	workHome := filepath.Join(t.TempDir(), "devuser")
	_ = os.MkdirAll(rootHome, 0o700)
	_ = os.MkdirAll(workHome, 0o700)
	t.Setenv("HOME", rootHome)
	t.Setenv("CLAUDE_CONFIG_DIR", "")

	profDir := t.TempDir()
	guestProfileJSONPath = filepath.Join(profDir, "profile.json")
	userdataHomesEnvPath = filepath.Join(profDir, "missing.env")
	if err := os.WriteFile(guestProfileJSONPath, []byte(`{"username":"devuser"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	currentOSUserFn = func() (*user.User, error) {
		return &user.User{Uid: "0", Gid: "0", Username: "root", HomeDir: rootHome}, nil
	}
	devUser := &user.User{Uid: "1000", Gid: "1000", Username: "devuser", HomeDir: workHome}
	lookupOSUserFn = func(name string) (*user.User, error) {
		if name == "devuser" {
			return devUser, nil
		}
		return nil, user.UnknownUserError(name)
	}
	lookupOSUserIdFn = func(uid string) (*user.User, error) {
		if uid == "1000" {
			return devUser, nil
		}
		return nil, user.UnknownUserIdError(1000)
	}

	// 1. resolveGuestWorkUserHome ignores root HOME=/root and returns devuser home.
	u, home, err := resolveGuestWorkUserHome()
	if err != nil || u == nil || u.Username != "devuser" || home != workHome {
		t.Fatalf("resolveGuestWorkUserHome() = (%+v, %q, %v), want devuser %q", u, home, err, workHome)
	}

	// 2. handleClaudeQuotas reads from workHome, NOT rootHome.
	acctID := strings.Repeat("b", 24)
	acctDir := filepath.Join(workHome, ".local/share/workbench/claude-accounts", acctID)
	if err := os.MkdirAll(acctDir, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	rawQuota, _ := json.Marshal(map[string]any{
		"identity":    strings.Repeat("e", 64),
		"observed_at": now - 5,
		"five_hour":   map[string]any{"used_percentage": 12.0, "resets_at": now + 1800, "observed_at": now - 5},
	})
	if err := os.WriteFile(filepath.Join(acctDir, "quota.json"), rawQuota, 0o600); err != nil {
		t.Fatal(err)
	}
	quotas, err := handleClaudeQuotas(ClaudeQuotasRequest{AccountIDs: []string{acctID}})
	if err != nil || len(quotas) != 1 || !bytes.Contains(quotas[acctID], []byte("12")) {
		t.Fatalf("handleClaudeQuotas under root failed to read workHome: err=%v quotas=%v", err, quotas)
	}

	// 3. loadCLIChannelStates reads plural "cli-channels" under workHome (matching cli_channel.py:47).
	cfgDir := filepath.Join(workHome, ".claude")
	chDir := filepath.Join(workHome, ".local", "share", "workbench", "cli-channels", "conn-1")
	if err := os.MkdirAll(chDir, 0o700); err != nil {
		t.Fatal(err)
	}
	stateRaw, _ := json.Marshal(map[string]any{
		"cli_id": "sess-123",
		"config": cfgDir,
		"pid":    os.Getpid(),
		"closed": false,
		"busy":   true,
	})
	if err := os.WriteFile(filepath.Join(chDir, "state.json"), stateRaw, 0o600); err != nil {
		t.Fatal(err)
	}
	states := loadCLIChannelStates(cfgDir)
	st, ok := states["sess-123"]
	if !ok || !st.running || !st.active {
		t.Fatalf("expected active state from cli-channels under workHome, got %+v", states)
	}

	// 4. resolveClaudeConfigDir defaults to workHome/.claude rather than /root/.claude.
	if gotCfg := resolveClaudeConfigDir(""); gotCfg != cfgDir {
		t.Fatalf("resolveClaudeConfigDir(\"\") = %q, want %q", gotCfg, cfgDir)
	}

	// 5. buildWorkUserCredential drops from root (0:0) to devuser (1000:1000), and refuses staying root.
	cred, switching, err := buildWorkUserCredential(devUser, 0, 0)
	if err != nil || !switching || cred == nil || cred.Uid != 1000 || cred.Gid != 1000 {
		t.Fatalf("expected privilege drop to 1000:1000, got cred=%+v switching=%v err=%v", cred, switching, err)
	}
	if _, _, err := buildWorkUserCredential(&user.User{Uid: "0", Gid: "0", Username: "root"}, 0, 0); err == nil {
		t.Fatal("expected buildWorkUserCredential to refuse remaining root when curUID==0")
	}
}
