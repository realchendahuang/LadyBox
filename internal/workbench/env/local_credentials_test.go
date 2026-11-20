package env

import (
	"bytes"
	"encoding/base64"
	"path/filepath"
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
