package terminal

import (
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestCCSTerminalKeepsItsOwnIdentityWhenPoolExists(t *testing.T) {
	h := newTerminalHarness(t)
	workspace := t.TempDir()
	h.accounts.selectHook = func(command, requested string, login bool, ws string) (core.ClaudeSelection, error) {
		t.Fatalf("unexpected SelectTerminalClaudeAccount call for command=%q request=%q", command, requested)
		return core.ClaudeSelection{}, nil
	}

	for _, request := range []string{"", "auto"} {
		selected, err := h.service.selectTerminalClaudeAccount("ccs sample", request, false, workspace)
		if err != nil {
			t.Fatalf("selectTerminalClaudeAccount(%q) returned unexpected error: %v", request, err)
		}
		if selected != (core.ClaudeSelection{}) {
			t.Fatalf("expected empty ClaudeSelection for ccs command with request=%q, got %+v", request, selected)
		}
	}
	h.accounts.mu.Lock()
	calls := h.accounts.calls
	h.accounts.mu.Unlock()
	if calls != 0 {
		t.Fatalf("expected 0 pool account lookups for ccs command, got %d", calls)
	}
}

func TestCCSTerminalRejectsAnExplicitCageAccount(t *testing.T) {
	h := newTerminalHarness(t)
	workspace := t.TempDir()

	_, err := h.service.selectTerminalClaudeAccount("ccs sample", strings.Repeat("a", 24), false, workspace)
	if err == nil {
		t.Fatal("expected error when explicit Cage account is requested for ccs terminal")
	}
}
