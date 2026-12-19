package managedproxy

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/host"
)

func TestPrepareSocketIsRandomPrivateAndRefusesPredictablePath(t *testing.T) {
	profile := t.TempDir()
	if got := Socket(profile); got != "" {
		t.Fatalf("Socket before PrepareSocket = %q, want empty", got)
	}
	h := sha256.Sum256([]byte(filepath.Clean(profile)))
	legacyPredictable := filepath.Join("/tmp", fmt.Sprintf("cage-proxy-%d-%x", os.Getuid(), h[:8]), "control.sock")

	sock1, err := PrepareSocket(profile)
	if err != nil {
		t.Fatalf("PrepareSocket failed: %v", err)
	}
	t.Cleanup(func() { cleanupControlSocket(profile) })
	if sock1 == legacyPredictable {
		t.Fatalf("PrepareSocket returned predictable legacy path: %q", sock1)
	}
	if len(sock1) > maxUnixSocketPathLen {
		t.Fatalf("socket path %q exceeds unix limit %d", sock1, maxUnixSocketPathLen)
	}
	if got := Socket(profile); got != sock1 {
		t.Fatalf("Socket(profile) = %q, want %q", got, sock1)
	}
	if err := host.CheckPrivateFile(controlSocketRecordPath(profile)); err != nil {
		t.Fatalf("control-socket.json is not private: %v", err)
	}
	if err := verifyPrivateSocketDir(filepath.Dir(sock1)); err != nil {
		t.Fatalf("socket directory is not private 0700: %v", err)
	}

	// Re-preparing allocates a fresh random directory and cleans up the old one.
	sock2, err := PrepareSocket(profile)
	if err != nil {
		t.Fatalf("second PrepareSocket failed: %v", err)
	}
	if sock2 == sock1 {
		t.Fatalf("PrepareSocket reused previous path %q", sock1)
	}
	if _, err := os.Lstat(filepath.Dir(sock1)); !os.IsNotExist(err) {
		t.Fatalf("old socket directory was not cleaned up: %v", err)
	}
}

func TestAPIVerifiesSocketOwnershipPermissionsAndSymlinksBeforeSendingAuth(t *testing.T) {
	profile := t.TempDir()
	s, err := Load(profile)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Save(profile); err != nil {
		t.Fatal(err)
	}

	sockPath, err := PrepareSocket(profile)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cleanupControlSocket(profile) })

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := host.ProtectFile(sockPath); err != nil {
		t.Fatal(err)
	}
	var hits atomic.Int32
	var sawAuth atomic.Value
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		sawAuth.Store(r.Header.Get("Authorization"))
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close(); _ = ln.Close() })

	ctx := context.Background()

	// 1. Socket with wide permissions (e.g. 0644/0755) must be refused without dialing.
	if err := os.Chmod(sockPath, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := API(ctx, profile, "GET", "/configs", nil, nil); err == nil || !IsTransportError(err) {
		t.Fatalf("expected transport rejection for 0644 socket, got: %v", err)
	}
	if hits.Load() != 0 {
		t.Fatalf("API dialed insecure 0644 socket and leaked auth (%v)", sawAuth.Load())
	}

	// 2. Socket with 0600 inside 0755 directory must be refused without dialing.
	if err := host.ProtectFile(sockPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Dir(sockPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := API(ctx, profile, "GET", "/configs", nil, nil); err == nil || !IsTransportError(err) {
		t.Fatalf("expected transport rejection for 0755 socket dir, got: %v", err)
	}
	if hits.Load() != 0 {
		t.Fatalf("API dialed socket in 0755 dir and leaked auth")
	}
	if err := os.Chmod(filepath.Dir(sockPath), 0o700); err != nil {
		t.Fatal(err)
	}

	// 3. Valid 0700 dir + 0600 socket owned by current UID succeeds.
	var reply map[string]any
	if err := API(ctx, profile, "GET", "/configs", nil, &reply); err != nil {
		t.Fatalf("API failed on verified private socket: %v", err)
	}
	if hits.Load() != 1 || sawAuth.Load() != "Bearer "+s.Auth {
		t.Fatalf("unexpected auth/hits: hits=%d auth=%v", hits.Load(), sawAuth.Load())
	}

	// 4. Mismatched UID must refuse before sending Authorization header.
	origUID := currentUID
	currentUID = func() int { return origUID() + 1 }
	if err := API(ctx, profile, "GET", "/configs", nil, nil); err == nil || !IsTransportError(err) {
		currentUID = origUID
		t.Fatalf("expected UID mismatch rejection, got: %v", err)
	}
	currentUID = origUID
	if hits.Load() != 1 {
		t.Fatalf("API leaked auth across UID mismatch: hits=%d", hits.Load())
	}

	// 5. Symlinked socket directory or socket file must be refused.
	realDir := filepath.Dir(sockPath)
	symlinkDir, err := os.MkdirTemp("/tmp", "cage-proxy-sym-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(symlinkDir) })
	symSock := filepath.Join(symlinkDir, "control.sock")
	if err := os.Symlink(sockPath, symSock); err != nil {
		t.Fatal(err)
	}
	recBytes, _ := json.Marshal(controlSocketRecord{Socket: symSock})
	if err := Write(controlSocketRecordPath(profile), recBytes); err != nil {
		t.Fatal(err)
	}
	if err := API(ctx, profile, "GET", "/configs", nil, nil); err == nil || !IsTransportError(err) {
		t.Fatalf("expected symlink socket rejection, got: %v", err)
	}
	if hits.Load() != 1 {
		t.Fatalf("API followed symlinked socket and leaked auth")
	}

	// 6. Symlink parent directory must be refused.
	symParent := realDir + "-link"
	if err := os.Symlink(realDir, symParent); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(symParent) })
	recBytes, _ = json.Marshal(controlSocketRecord{Socket: filepath.Join(symParent, "control.sock")})
	if err := Write(controlSocketRecordPath(profile), recBytes); err != nil {
		t.Fatal(err)
	}
	if err := API(ctx, profile, "GET", "/configs", nil, nil); err == nil || !IsTransportError(err) {
		t.Fatalf("expected symlink parent dir rejection, got: %v", err)
	}
	if hits.Load() != 1 {
		t.Fatalf("API followed symlinked dir and leaked auth")
	}

	// 7. World-readable control-socket.json must be refused.
	recBytes, _ = json.Marshal(controlSocketRecord{Socket: sockPath})
	if err := Write(controlSocketRecordPath(profile), recBytes); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(controlSocketRecordPath(profile), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := API(ctx, profile, "GET", "/configs", nil, nil); err == nil || !IsTransportError(err) {
		t.Fatalf("expected 0644 control-socket.json rejection, got: %v", err)
	}
	if hits.Load() != 1 {
		t.Fatalf("API trusted 0644 control-socket.json")
	}
	_ = host.ProtectFile(controlSocketRecordPath(profile))
}

func TestStoreLoadChecksPrivacySameFileAndCollisionRetry(t *testing.T) {
	profile := t.TempDir()
	dir := Dir(profile)
	if err := host.EnsurePrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	srcPath := filepath.Join(dir, "sources.json")

	// 1. World-readable sources.json must be rejected.
	if err := os.WriteFile(srcPath, []byte(`{"version":1,"port":17896,"auth":"`+Token()+`","sources":[]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(profile); err == nil {
		t.Fatal("Load accepted world-readable 0644 sources.json")
	}

	// 2. Symlink sources.json must be rejected without quarantining.
	target := filepath.Join(dir, "other.json")
	if err := os.WriteFile(target, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(srcPath)
	if err := os.Symlink(target, srcPath); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(profile); err == nil {
		t.Fatal("Load accepted symlink sources.json")
	}
	if _, err := os.Lstat(srcPath); err != nil {
		t.Fatalf("symlink was unexpectedly removed: %v", err)
	}
	_ = os.Remove(srcPath)

	// 3. SameFile guard: quarantineCorruptJSON refuses to rename a newly replaced inode.
	if err := os.WriteFile(srcPath, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	oldInfo, err := os.Lstat(srcPath)
	if err != nil {
		t.Fatal(err)
	}
	// Concurrently replace with a fresh valid store on a new inode.
	fresh := defaultEmptyStore()
	if err := fresh.Save(profile); err != nil {
		t.Fatal(err)
	}
	backup, replaced, qErr := quarantineCorruptJSON(srcPath, oldInfo)
	if qErr != nil || !replaced || backup != "" {
		t.Fatalf("expected replaced=true backup=\"\" nil, got backup=%q replaced=%v err=%v", backup, replaced, qErr)
	}
	loaded, err := Load(profile)
	if err != nil || loaded.Auth != fresh.Auth {
		t.Fatalf("newly written valid sources.json was clobbered: loaded=%+v err=%v", loaded, err)
	}

	// 4. Collision retry: pre-existing .corrupt.<ts> file must not be overwritten.
	if err := os.WriteFile(srcPath, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Create a second corrupt quarantine right after one already exists and verify both survive.
	b1, _, err := quarantineCorruptJSON(srcPath, nil)
	if err != nil || b1 == "" {
		t.Fatalf("first quarantine failed: %q %v", b1, err)
	}
	if err := os.WriteFile(srcPath, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Millisecond)
	b2, _, err := quarantineCorruptJSON(srcPath, nil)
	if err != nil || b2 == "" || b2 == b1 {
		t.Fatalf("second quarantine failed or collided: b1=%q b2=%q err=%v", b1, b2, err)
	}
	if !strings.HasPrefix(filepath.Base(b2), "sources.json.corrupt.") {
		t.Fatalf("unexpected backup name: %q", b2)
	}
}

func TestCloseAllConnectionsIssuesDeleteToVerifiedControlSocket(t *testing.T) {
	profile := t.TempDir()
	s, err := Load(profile)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Save(profile); err != nil {
		t.Fatal(err)
	}
	sockPath, err := PrepareSocket(profile)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cleanupControlSocket(profile) })

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := host.ProtectFile(sockPath); err != nil {
		t.Fatal(err)
	}
	var gotMethod atomic.Value
	var gotPath atomic.Value
	var gotAuth atomic.Value
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod.Store(r.Method)
		gotPath.Store(r.URL.Path)
		gotAuth.Store(r.Header.Get("Authorization"))
		w.WriteHeader(http.StatusNoContent)
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close(); _ = ln.Close() })

	if err := CloseAllConnections(context.Background(), profile); err != nil {
		t.Fatalf("CloseAllConnections failed: %v", err)
	}
	if gotMethod.Load() != http.MethodDelete || gotPath.Load() != "/connections" || gotAuth.Load() != "Bearer "+s.Auth {
		t.Fatalf("unexpected Mihomo API call: method=%v path=%v auth=%v", gotMethod.Load(), gotPath.Load(), gotAuth.Load())
	}
}
