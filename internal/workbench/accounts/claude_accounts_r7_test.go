package accounts

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/sylvinus/agent-vm/internal/host"
)

func TestLoadClaudeAccountsChecksPrivateFileAndSameFileQuarantine(t *testing.T) {
	h := newTestHarness(t)
	acctPath := filepath.Join(h.runtime.Profile(), "claude-accounts.json")

	// 1. World-readable claude-accounts.json must be rejected without quarantining (Unix).
	if runtime.GOOS != "windows" {
		if err := os.WriteFile(acctPath, []byte(`{"accounts":[]}`), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := h.svc.loadClaudeAccounts(); err == nil {
			t.Fatal("loadClaudeAccounts accepted world-readable 0644 file")
		}
		if matches, _ := filepath.Glob(acctPath + ".corrupt.*"); len(matches) != 0 {
			t.Fatalf("world-readable file should not be quarantined: %v", matches)
		}
		_ = os.Remove(acctPath)

		// 2. Symlink claude-accounts.json must be rejected without quarantining.
		target := filepath.Join(h.runtime.Profile(), "real-accounts.json")
		if err := os.WriteFile(target, []byte(`{`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, acctPath); err != nil {
			t.Fatal(err)
		}
		if _, err := h.svc.loadClaudeAccounts(); err == nil {
			t.Fatal("loadClaudeAccounts accepted symlink")
		}
		if _, err := os.Lstat(acctPath); err != nil {
			t.Fatalf("symlink was unexpectedly removed: %v", err)
		}
		_ = os.Remove(acctPath)
	}

	// 3. SameFile guard: quarantineCorruptAccountsJSON must not clobber a concurrently replaced valid file.
	if err := os.WriteFile(acctPath, []byte(`{`), 0o600); err != nil {
		t.Fatal(err)
	}
	oldInfo, err := os.Lstat(acctPath)
	if err != nil {
		t.Fatal(err)
	}
	valid := defaultClaudeAccountList()
	const validID = "0123456789abcdef01234567"
	valid.Accounts = []ClaudeAccount{{ID: validID, Label: "Valid", Source: "managed", Enabled: true, Status: "ready", Email: "ok@example.com"}}
	if err := h.svc.saveClaudeAccounts(valid); err != nil {
		t.Fatal(err)
	}
	if b, err := quarantineCorruptAccountsJSON(acctPath, oldInfo); err != nil || b != "" {
		t.Fatalf("SameFile mismatch should not quarantine replacement file: (%q, %v)", b, err)
	}
	loaded, err := h.svc.loadClaudeAccounts()
	if err != nil || len(loaded.Accounts) != 1 || loaded.Accounts[0].ID != validID {
		t.Fatalf("valid replacement claude-accounts.json was lost: %+v err=%v", loaded, err)
	}

	// 4. Corrupt quarantine backup preserves private file permissions.
	if err := os.WriteFile(acctPath, []byte(`{broken`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.loadClaudeAccounts(); err != nil {
		t.Fatalf("loadClaudeAccounts recovery failed: %v", err)
	}
	matches, _ := filepath.Glob(acctPath + ".corrupt.*")
	if len(matches) != 1 {
		t.Fatalf("expected 1 quarantined backup, got %v", matches)
	}
	if err := host.CheckPrivateFile(matches[0]); err != nil {
		t.Fatalf("quarantined claude-accounts backup not private: %v", err)
	}
}
