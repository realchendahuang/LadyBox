package accounts

import (
	"strings"
	"testing"
)

func TestPanelAutoUsageLimitAndDefaultBindingGuard(t *testing.T) {
	shared := claudeAccountList{Accounts: []ClaudeAccount{
		{ID: strings.Repeat("a", 24), Source: "managed", Status: "ready", Email: "a@example.org", Enabled: true},
		{ID: strings.Repeat("b", 24), Source: "managed", Status: "ready", Email: "b@example.org", Enabled: true},
	}}
	if got := panelAutoUsageLimit(shared, false); got != 1 {
		t.Fatalf("expected shared production panel usage cap=1, got %d", got)
	}
	isolated := claudeAccountList{Accounts: []ClaudeAccount{
		{ID: strings.Repeat("a", 24), Source: "managed", Status: "ready", Email: "a@example.org", Enabled: true, BoundExitNode: "n1"},
		{ID: strings.Repeat("b", 24), Source: "managed", Status: "ready", Email: "b@example.org", Enabled: true, BoundExitNode: "n2"},
	}}
	if got := panelAutoUsageLimit(isolated, false); got != maxPanelAutoUsageTargets {
		t.Fatalf("expected isolated panel usage cap=%d, got %d", maxPanelAutoUsageTargets, got)
	}
}
