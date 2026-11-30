package env

import (
	"bytes"
	"encoding/base64"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/host"
)

func TestLocalDesktopKeyIsPersistentAndPrivate(t *testing.T) {
	profile := t.TempDir()
	var creds localCredentials

	first, err := creds.desktopKey(profile)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := base64.RawStdEncoding.DecodeString(string(first))
	if err != nil || len(decoded) != 32 {
		t.Fatalf("expected 32-byte base64 key, got len=%d err=%v", len(decoded), err)
	}
	second, err := creds.desktopKey(profile)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first, second) {
		t.Fatal("desktop keyring key changed across calls")
	}
	if err := host.CheckPrivateFile(filepath.Join(profile, "desktop-keyring.json")); err != nil {
		t.Fatalf("desktop keyring file is not private: %v", err)
	}
}

func TestLocalDesktopKeyRejectsInsecureOversizedAndSymlinkFiles(t *testing.T) {
	profile := t.TempDir()
	var creds localCredentials
	path := filepath.Join(profile, "desktop-keyring.json")

	// Oversized file must fail cleanly via bounded read.
	if err := os.WriteFile(path, bytes.Repeat([]byte("a"), (64<<10)+1024), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := host.ProtectFile(path); err != nil {
		t.Fatal(err)
	}
	if _, err := creds.desktopKey(profile); err == nil || !strings.Contains(err.Error(), "损坏") {
		t.Fatalf("expected corrupt error for oversized keyring file, got %v", err)
	}

	if runtime.GOOS == "windows" {
		return
	}

	// Group/world-readable file must be rejected before parsing.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err := creds.desktopKey(profile); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := creds.desktopKey(profile); err == nil || !strings.Contains(err.Error(), "权限不安全") {
		t.Fatalf("expected insecure permission error for 0644 keyring, got %v", err)
	}

	// Symlink pointing to a valid 0600 keyring file must be rejected.
	realTarget := filepath.Join(t.TempDir(), "real-keyring.json")
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path, realTarget); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(realTarget, path); err != nil {
		t.Fatal(err)
	}
	if _, err := creds.desktopKey(profile); err == nil || !strings.Contains(err.Error(), "权限不安全") {
		t.Fatalf("expected insecure error for symlink keyring, got %v", err)
	}
}
