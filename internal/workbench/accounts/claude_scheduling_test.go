package accounts

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestClaudeAutomaticSwitchRequiresQuotaAndConsent(t *testing.T) {
	h := newTestHarness(t)
	h.runtime.SetReady(true)
	a, b := strings.Repeat("a", 24), strings.Repeat("b", 24)
	list := claudeAccountList{Accounts: []ClaudeAccount{
		{ID: a, Label: "A", Email: "a@example.test", Enabled: true, Status: "ready", HandoffGroup: "personal", BoundExitNode: "node-a"},
		{ID: b, Label: "B", Email: "b@example.test", Enabled: true, Status: "ready", HandoffGroup: "personal", BoundExitNode: "node-b"},
	}}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	id := uuid.NewString()
	cliID := uuid.NewString()
	h.mobile.putRecord(&core.MobileRecord{
		MobileSession: core.MobileSession{MobileSummary: core.MobileSummary{ID: id, Workspace: h.runtime.Profile()}},
		CLIID:         cliID,
		Terminal:      true,
		Launcher:      "claude",
		Account:       core.ClaudeSelection{ID: a, GuestID: a, Subject: core.ClaudeIdentityHash("a@example.test", "")},
	})
	ctx := context.Background()
	for _, scenario := range []struct{ policy, failure, reason string }{
		{"ask", "rate_limit", "手动确认"},
		{"allow", "overloaded", "手动确认"},
		{"allow", "rate_limit", "尚未确认"},
	} {
		rec, _ := h.mobile.MobileRecord(id)
		rec.SwitchPolicy, rec.AccountFailure = scenario.policy, scenario.failure
		h.mobile.putRecord(rec)
		err := h.svc.SwitchClaudeAccount(ctx, id, core.ClaudeSwitchInput{SourceID: rec.CLIID, Target: b}, true)
		if err == nil || !strings.Contains(err.Error(), scenario.reason) {
			t.Fatal(scenario, err)
		}
		stored, _ := h.mobile.MobileRecord(id)
		if stored.Switch != nil || stored.Account.ID != a {
			t.Fatal("preflight changed ownership")
		}
	}
	list.Accounts[0].Quota = &core.ClaudeQuota{FiveHour: &core.ClaudeWindow{UsedPercentage: 100, ResetsAt: time.Now().Add(time.Hour).Unix(), ObservedAt: time.Now().Unix()}}
	list.Accounts[1].BoundExitNode = "node-a"
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	rec, _ := h.mobile.MobileRecord(id)
	rec.SwitchPolicy, rec.AccountFailure = "allow", "rate_limit"
	h.mobile.putRecord(rec)
	if err := h.svc.SwitchClaudeAccount(ctx, id, core.ClaudeSwitchInput{SourceID: rec.CLIID, Target: b}, true); err == nil || !strings.Contains(err.Error(), "出口节点") {
		t.Fatalf("expected same BoundExitNode automatic handoff to be blocked, got %v", err)
	}
}

func TestClaudeSchedulingModesAndPersistence(t *testing.T) {
	h := newTestHarness(t)
	a, b := strings.Repeat("a", 24), strings.Repeat("b", 24)
	list := claudeAccountList{Accounts: []ClaudeAccount{
		{ID: a, Label: "A", Enabled: true, Status: "ready", Email: "a@example.test"},
		{ID: b, Label: "B", Enabled: true, Status: "ready", Email: "b@example.test"},
	}}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	loaded, err := h.svc.loadClaudeAccounts()
	if err != nil || loaded.Scheduling.Mode != "balanced" || loaded.Scheduling.SwitchPolicy != "ask" {
		t.Fatal("legacy defaults", loaded, err)
	}
	if id := pickClaudeAccount(loaded, map[string]int{a: 2}, nil, "", "", time.Now()); id != b {
		t.Fatal("balance ignored occupancy", id)
	}
	response := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"scheduling","scheduling":{"mode":"sequential","switch_policy":"allow"},"order":["`+b+`","`+a+`"]}`, true)
	if response.Code != 200 {
		t.Fatal(response.Code, response.Body.String())
	}
	loaded, err = h.svc.loadClaudeAccounts()
	if err != nil || loaded.Scheduling.Mode != "sequential" || loaded.Accounts[0].ID != b {
		t.Fatal(loaded, err)
	}
	if id := pickClaudeAccount(loaded, map[string]int{b: 3}, nil, "", "", time.Now()); id != b {
		t.Fatal("sequential did not keep priority", id)
	}
	loaded.Accounts[0].Quota = &core.ClaudeQuota{FiveHour: &core.ClaudeWindow{UsedPercentage: 100, ResetsAt: time.Now().Add(time.Hour).Unix(), ObservedAt: time.Now().Unix()}}
	if id := pickClaudeAccount(loaded, nil, nil, "", "", time.Now()); id != a {
		t.Fatal("exhausted account selected", id)
	}
	response = h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"scheduling","scheduling":{"mode":"sequential","switch_policy":"allow"},"order":["`+b+`","`+b+`"]}`, true)
	if response.Code == 200 {
		t.Fatal("duplicate order accepted")
	}
}

func TestClaudeSwitchGroupAndDurableBinding(t *testing.T) {
	a, b := strings.Repeat("a", 24), strings.Repeat("b", 24)
	list := claudeAccountList{Accounts: []ClaudeAccount{
		{ID: a, Label: "A", Email: "a@example.test", Enabled: true, Status: "ready"},
		{ID: b, Label: "B", Email: "b@example.test", Enabled: true, Status: "ready"},
	}}
	record := &core.MobileRecord{Account: core.ClaudeSelection{ID: a, GuestID: a, Subject: core.ClaudeIdentityHash("a@example.test", "")}}
	if len(switchCandidates(list, record)) != 0 {
		t.Fatal("ungrouped history escaped")
	}
	for i := range list.Accounts {
		list.Accounts[i].HandoffGroup = "personal"
	}
	if got := switchCandidates(list, record); len(got) != 1 || got[0].ID != b {
		t.Fatal(got)
	}
	list.Accounts[1].HandoffGroup = "company"
	if len(switchCandidates(list, record)) != 0 {
		t.Fatal("organization boundary escaped")
	}
	list.Accounts[1].HandoffGroup = "personal"
	record.Account.Subject = "changed"
	if len(switchCandidates(list, record)) != 0 {
		t.Fatal("stale source identity accepted")
	}
	record.Switch = &core.ClaudeAccountSwitch{
		ID:     "receipt",
		Phase:  "starting",
		Source: core.ClaudeExecution{Config: "private-config"},
		Target: core.ClaudeSelection{Subject: "private-subject"},
	}
	raw, _ := json.Marshal(recordSnapshot(record))
	if strings.Contains(string(raw), "private-") {
		t.Fatal("internal authentication binding exposed", string(raw))
	}
}

func TestClaudeSwitchRoutesEndToEndWithMocks(t *testing.T) {
	h := newTestHarness(t)
	h.runtime.SetReady(true)
	a, b := strings.Repeat("a", 24), strings.Repeat("b", 24)
	list := claudeAccountList{
		Accounts: []ClaudeAccount{
			{ID: a, Label: "A", Email: "a@example.test", Enabled: true, Status: "ready", HandoffGroup: "team", BoundExitNode: "exit-a"},
			{ID: b, Label: "B", Email: "b@example.test", Enabled: true, Status: "ready", HandoffGroup: "team", BoundExitNode: "exit-b"},
		},
	}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	proxyStore, err := managedproxy.Load(h.runtime.Profile())
	if err != nil {
		t.Fatal(err)
	}
	if err := proxyStore.Import("test-exits", "", []byte("proxies:\n  - {name: exit-a, type: socks5, server: 127.0.0.1, port: 1081}\n  - {name: exit-b, type: socks5, server: 127.0.0.1, port: 1082}\n"), "test-exits", 0, ""); err != nil {
		t.Fatal(err)
	}
	nodes := proxyStore.Sources[len(proxyStore.Sources)-1].Nodes
	proxyStore.Selected = nodes[1].ID
	if err := proxyStore.Save(h.runtime.Profile()); err != nil {
		t.Fatal(err)
	}
	h.svc.state.probe = func(_ context.Context, guestID string) (core.ClaudeGuestSnapshot, error) {
		return core.ClaudeGuestSnapshot{LoggedIn: true, Email: guestID[:1] + "@example.test"}, nil
	}
	h.mobile.channelFn = func(_ context.Context, mode string, _ any, output any) error {
		switch mode {
		case "account-switch":
			raw, _ := json.Marshal(map[string]string{"transcript": "/home/devuser/.local/share/workbench/cli-channels/x/context-summary.md"})
			return json.Unmarshal(raw, output)
		case "active":
			raw, _ := json.Marshal(map[string]bool{"running": false})
			return json.Unmarshal(raw, output)
		case "account-switch-cancel":
			raw, _ := json.Marshal(map[string]bool{"ok": true})
			return json.Unmarshal(raw, output)
		}
		return nil
	}
	sessionID := uuid.NewString()
	cliID := uuid.NewString()
	h.mobile.putRecord(&core.MobileRecord{
		MobileSession: core.MobileSession{MobileSummary: core.MobileSummary{ID: sessionID, Workspace: "/workspace"}, Turns: []core.MobileTurn{{ID: "t1", Prompt: "hi", Status: "completed"}}},
		CLIID:         cliID,
		Terminal:      true,
		Launcher:      "claude",
		GuestConfig:   "/home/devuser/.local/share/workbench/claude-accounts/" + a + "/config",
		Connection:    "conn-1",
		TerminalID:    "old-term",
		Account:       core.ClaudeSelection{ID: a, GuestID: a, Subject: core.ClaudeIdentityHash("a@example.test", "")},
	})
	w := h.request("POST", "/api/cli/sessions/"+sessionID+"/account", h.runtime.Origin(), `{"action":"inspect"}`, true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"supported":true`) {
		t.Fatalf("inspect failed: %d %s", w.Code, w.Body.String())
	}
	reqID := uuid.NewString()
	body := `{"action":"switch","request_id":"` + reqID + `","source_id":"` + cliID + `","target":"` + b + `","confirm":true,"acknowledge_same_exit":true}`
	w = h.request("POST", "/api/mobile/cli/sessions/"+sessionID+"/account", h.runtime.Origin(), body, true)
	if w.Code != http.StatusOK {
		t.Fatalf("switch route failed: %d %s", w.Code, w.Body.String())
	}
	updated, _ := h.mobile.MobileRecord(sessionID)
	if updated.Account.ID != b || updated.Switch == nil || updated.Switch.Phase != "starting" || !strings.HasSuffix(updated.ResumeTranscript, "/context-summary.md") {
		t.Fatalf("switch did not transfer cleanly: %+v", updated)
	}
	if len(h.terminals.created) != 1 || h.terminals.created[0].SharedID != sessionID {
		t.Fatalf("expected CreateTerminalLocked for session %s, got %+v", sessionID, h.terminals.created)
	}
}
