package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func TestClaudeAccountPanelConcurrentWindowsAndLock(t *testing.T) {
	h := newTestHarness(t)
	accountID := strings.Repeat("a", 24)
	list := claudeAccountList{Accounts: []ClaudeAccount{{ID: accountID, Label: "原名称", Enabled: true, Status: "ready"}}}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for _, mutation := range []string{`"label":"工作"`, `"enabled":false`} {
		wg.Add(1)
		go func(mutation string) {
			defer wg.Done()
			w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"update","id":"`+accountID+`",`+mutation+`}`, true)
			if w.Code != http.StatusOK {
				t.Errorf("update: %d %s", w.Code, w.Body)
			}
		}(mutation)
	}
	wg.Wait()
	list, err := h.svc.loadClaudeAccounts()
	if err != nil || len(list.Accounts) != 1 || list.Accounts[0].Enabled || list.Accounts[0].Label != "工作" {
		t.Fatalf("lost concurrent edit: %+v %v", list, err)
	}
	a := list.Accounts[0]
	w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"update","id":"`+a.ID+`","label":"已归档","enabled":false}`, true)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	reopened := New(Deps{Runtime: h.runtime})
	t.Cleanup(func() { _ = reopened.Close() })
	list, err = reopened.loadClaudeAccounts()
	if err != nil || list.Accounts[0].Enabled || list.Accounts[0].Label != "已归档" {
		t.Fatalf("updated settings did not persist: %+v %v", list, err)
	}
	w = h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"update","id":"`+a.ID+`","enabled":true}`, true)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"enabled":true`) {
		t.Fatal(w.Code, w.Body)
	}
	h.events.mu.Lock()
	defer h.events.mu.Unlock()
	if len(h.events.events) == 0 || h.events.events[len(h.events.events)-1].typ != string(controlws.EventClaudeAccounts) {
		t.Fatalf("expected claude.accounts Control WS publish, got %+v", h.events.events)
	}
	reg := openapi.NewRegistry("test", "1.0.0")
	h.svc.RegisterRoutes(reg)
	if reg.Spec().Paths["/api/claude-accounts"] == nil {
		t.Fatal("missing OpenAPI paths for accounts")
	}
}

func TestClaudeAccountOnlyEmptyRegistryFallsBack(t *testing.T) {
	h := newTestHarness(t)
	if id, err := h.svc.SelectClaudeAccount("", false, ""); err != nil || id.ID != "" {
		t.Fatalf("existing user compatibility: %q %v", id, err)
	}
	list := claudeAccountList{Accounts: []ClaudeAccount{{ID: strings.Repeat("a", 24), Label: "A", Enabled: true, Status: "pending"}}}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.SelectClaudeAccount("", false, ""); err == nil {
		t.Fatal("unsigned managed account silently switched to legacy")
	}
	list.Accounts[0].Enabled = false
	list.Accounts[0].Status = "ready"
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.SelectClaudeAccount("", false, ""); err == nil {
		t.Fatal("disabled pool silently switched to legacy")
	}
	if id, err := h.svc.SelectClaudeAccount(list.Accounts[0].ID, true, ""); err != nil || id.ID != list.Accounts[0].ID {
		t.Fatalf("cannot reauthenticate paused profile: %q %v", id, err)
	}
	// Semantically invalid registry JSON must still fail closed rather than silently switching to legacy.
	if err := os.WriteFile(filepath.Join(h.runtime.Profile(), "claude-accounts.json"), []byte(`{"accounts":[{"id":"invalid!","source":"managed"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.SelectClaudeAccount("", false, ""); err == nil {
		t.Fatal("semantically invalid registry silently switched to legacy")
	}

	// Truncated syntax or 0-byte claude-accounts.json must be atomically quarantined to .corrupt.<ts> and recover safely.
	for _, tc := range []struct {
		name string
		raw  []byte
	}{
		{name: "truncated syntax", raw: []byte("{")},
		{name: "zero bytes", raw: []byte{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sub := newTestHarness(t)
			acctPath := filepath.Join(sub.runtime.Profile(), "claude-accounts.json")
			if err := os.WriteFile(acctPath, tc.raw, 0600); err != nil {
				t.Fatal(err)
			}
			sel, err := sub.svc.SelectClaudeAccount("", false, "")
			if err != nil || sel.ID != "" {
				t.Fatalf("expected safe empty fallback after quarantining %s, got sel=%+v err=%v", tc.name, sel, err)
			}
			if _, statErr := os.Stat(acctPath); !os.IsNotExist(statErr) {
				t.Fatalf("expected corrupt file moved away, stat=%v", statErr)
			}
			matches, globErr := filepath.Glob(acctPath + ".corrupt.*")
			if globErr != nil || len(matches) != 1 {
				t.Fatalf("expected 1 corrupt backup, got %v err=%v", matches, globErr)
			}
			gotRaw, readErr := os.ReadFile(matches[0])
			if readErr != nil || string(gotRaw) != string(tc.raw) {
				t.Fatalf("backup content = %q want %q err=%v", gotRaw, tc.raw, readErr)
			}
		})
	}
}

func TestClaudeGuestIdentityAndPartialQuota(t *testing.T) {
	now := time.Unix(1700000000, 0)
	list := claudeAccountList{Accounts: []ClaudeAccount{{ID: "one"}, {ID: "two"}}}
	first := core.ClaudeGuestSnapshot{LoggedIn: true, Email: "Work@example.org", Organization: "work", Quota: &core.ClaudeQuota{
		FiveHour: &core.ClaudeWindow{UsedPercentage: 80, ResetsAt: now.Add(time.Hour).Unix()}, SevenDay: &core.ClaudeWindow{UsedPercentage: 100, ResetsAt: now.Add(48 * time.Hour).Unix()}, ObservedAt: now.Unix(),
	}}
	_ = list.observe("one", first, now)
	_ = list.observe("two", first, now)
	if list.Accounts[0].Status != "ready" || list.Accounts[1].Status != "duplicate" || list.Accounts[1].Quota != nil {
		t.Fatalf("same signed-in subscription counted twice: %+v", list)
	}
	first.Quota = &core.ClaudeQuota{FiveHour: &core.ClaudeWindow{UsedPercentage: 32, ResetsAt: now.Add(3 * time.Hour).Unix()}, ObservedAt: now.Add(time.Hour).Unix()}
	_ = list.observe("one", first, now.Add(time.Hour))
	// A batched response can also carry an older weekly window together
	// with the new short-window timestamp.
	first.Quota.SevenDay = &core.ClaudeWindow{UsedPercentage: 100, ResetsAt: now.Add(48 * time.Hour).Unix(), ObservedAt: now.Unix()}
	_ = list.observe("one", first, now.Add(time.Hour))
	if list.Accounts[0].Quota.SevenDay.ObservedAt != now.Unix() {
		t.Fatal("missing weekly window updated its timestamp")
	}
	if _, eligible := list.Accounts[0].headroom(now.Add(time.Hour)); eligible {
		t.Fatal("stale exhausted weekly window became available")
	}
	if score, eligible := list.Accounts[0].headroom(now.Add(49 * time.Hour)); !eligible || score != -1 {
		t.Fatal("reset became a fabricated live reading", score, eligible)
	}
	first.Email = "new@example.org"
	_ = list.observe("one", first, now.Add(time.Hour))
	if list.Accounts[0].Status != "changed" || list.Accounts[0].Quota == nil || list.Accounts[0].Email != "work@example.org" {
		t.Fatal("silent replacement of a bound identity", list.Accounts[0])
	}
}

func TestClaudeAllocationReadsGuestWithoutOpeningPanel(t *testing.T) {
	h := newTestHarness(t)
	list := claudeAccountList{Accounts: []ClaudeAccount{
		{ID: strings.Repeat("a", 24), Label: "A", Enabled: true, Status: "ready", Email: "a@example.org"},
		{ID: strings.Repeat("b", 24), Label: "B", Enabled: true, Status: "ready", Email: "b@example.org"},
		{ID: strings.Repeat("c", 24), Label: "C", Enabled: false, Status: "ready"},
	}}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	var calls int
	read := func(ctx context.Context, ids []string) (map[string]claudeGuestQuota, error) {
		calls++
		if !sort.StringsAreSorted(ids) || len(ids) != 2 {
			t.Fatalf("expected one batch of participating profiles: %v", ids)
		}
		q := core.ClaudeQuota{FiveHour: &core.ClaudeWindow{UsedPercentage: 100, ResetsAt: now.Add(time.Hour).Unix()}, ObservedAt: now.Unix()}
		return map[string]claudeGuestQuota{
			ids[0]: {ClaudeQuota: q, Identity: core.ClaudeIdentityHash("a@example.org", "")},
			ids[1]: {ClaudeQuota: q, Identity: core.ClaudeIdentityHash("someoneelse@example.org", "")},
		}, nil
	}
	want := list.Accounts[1].ID
	id, err := h.svc.allocateClaudeAccount(list, "", read)
	if err != nil || id.ID != want || calls != 1 {
		t.Fatalf("did not react to A's new quota or accepted another identity's reading: %q %v", id, err)
	}
	id, err = h.svc.allocateClaudeAccount(list, "", func(context.Context, []string) (map[string]claudeGuestQuota, error) {
		return nil, errors.New("VM temporarily unavailable")
	})
	if err != nil || id.ID != want {
		t.Fatalf("guest failure erased confirmed exhaustion: %q %v", id, err)
	}
	saved, _ := h.svc.loadClaudeAccounts()
	if saved.Accounts[1].Quota != nil || saved.Accounts[0].Quota.FiveHour.UsedPercentage != 100 {
		t.Fatal("new observations did not persist with their source identity")
	}
}

func TestClaudeAccountRotationReservesActiveSessions(t *testing.T) {
	list := claudeAccountList{Accounts: []ClaudeAccount{{ID: "one", Enabled: true, Status: "ready"}, {ID: "two", Enabled: true, Status: "ready"}}}
	now := time.Now()
	if id := pickClaudeAccount(list, map[string]int{"one": 1}, nil, "two", "", now); id != "two" {
		t.Fatal("did not account for occupied terminal", id)
	}
	if id := pickClaudeAccount(list, nil, nil, "one", "", now); id != "two" {
		t.Fatal("equal profiles did not rotate", id)
	}
	if id := pickClaudeAccount(list, nil, map[string]bool{"two": true}, "one", "", now); id != "one" {
		t.Fatal("assigned profile currently signing in", id)
	}
}

func TestClaudeQuotaWireFormat(t *testing.T) {
	var q claudeGuestQuota
	if err := json.Unmarshal([]byte(`{"identity":"digest","five_hour":{"used_percentage":39,"resets_at":150},"observed_at":100}`), &q); err != nil || q.FiveHour == nil || q.FiveHour.UsedPercentage != 39 || q.Identity != "digest" {
		t.Fatalf("guest/host envelope mismatch: %+v %v", q, err)
	}
}

func TestClaudeProjectAffinityYieldsToAvailabilityAndLoad(t *testing.T) {
	h := newTestHarness(t)
	list := claudeAccountList{Accounts: []ClaudeAccount{
		{ID: strings.Repeat("a", 24), Enabled: true, Status: "ready"},
		{ID: strings.Repeat("b", 24), Enabled: true, Status: "ready"},
	}}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	noReadings := func(context.Context, []string) (map[string]claudeGuestQuota, error) { return nil, nil }
	a, b := list.Accounts[0].ID, list.Accounts[1].ID
	h.svc.NoteClaudeSelection(a, "/project")
	check := func(project, want string) {
		t.Helper()
		if id, err := h.svc.allocateClaudeAccount(list, project, noReadings); err != nil || id.ID != want {
			t.Fatalf("project %q selected %q, want %q (%v)", project, id, want, err)
		}
	}
	check("/project", a)
	check("/other", b)
	if id := pickClaudeAccount(list, map[string]int{a: 1}, nil, a, a, time.Now()); id != b {
		t.Fatal("affinity overrode a busier terminal", id)
	}
	list.Accounts[0].Enabled = false
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	check("/project", b)
	list.Accounts[0].Enabled = true
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	h.svc.state.recent["/project"] = claudeProjectPick{id: a, at: time.Now().Add(-2 * claudeProjectAffinity)}
	check("/project", b)
}

func TestClaudeDraftCancellationRespectsAdmissionsAndBoundIdentities(t *testing.T) {
	h := newTestHarness(t)
	draft := strings.Repeat("a", 24)
	list := claudeAccountList{Accounts: []ClaudeAccount{{ID: draft, Label: "新账号", Status: "pending", Enabled: true}}}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	cancel := func(want int) {
		t.Helper()
		w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"cancel","id":"`+draft+`"}`, true)
		if w.Code != want {
			t.Fatalf("cancel got %d, want %d: %s", w.Code, want, w.Body)
		}
	}
	// A login has selected its profile but not yet published its terminal.
	h.runtime.OpLocker().Lock()
	cancel(409)
	h.runtime.OpLocker().Unlock()
	h.terminals.mu.Lock()
	h.terminals.snapshots = []map[string]any{{"kind": "claude-login", "claude_account_id": draft, "closed": false}}
	h.terminals.mu.Unlock()
	cancel(409)
	h.terminals.mu.Lock()
	h.terminals.snapshots = nil
	h.terminals.mu.Unlock()
	h.svc.state.mu.Lock()
	poll := h.svc.state.claim(draft)
	h.svc.state.mu.Unlock()
	cancel(409)
	h.svc.state.finish(draft, poll, nil)
	cancel(200)
	cancel(200)
	if id, err := h.svc.SelectClaudeAccount("", false, ""); err != nil || id.ID != "" {
		t.Fatalf("cancelling the last draft did not restore existing behavior: %q %v", id, err)
	}
	list.Accounts[0].Email = "original@example.org"
	list.Accounts[0].Status = "signed_out"
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	cancel(409)
	kept, _ := h.svc.loadClaudeAccounts()
	if kept.find(draft) == nil {
		t.Fatal("cancellation removed a previously bound identity")
	}
}

type fakeHostBrowserForDraftCleanup struct {
	mu       sync.Mutex
	switched []string
	cleaned  []string
}

func (f *fakeHostBrowserForDraftCleanup) Audit(context.Context) ([]byte, error) { return nil, nil }
func (f *fakeHostBrowserForDraftCleanup) BrowserAction(context.Context, string, any) ([]byte, error) {
	return nil, nil
}
func (f *fakeHostBrowserForDraftCleanup) SetBrowserHome(context.Context, string) error { return nil }
func (f *fakeHostBrowserForDraftCleanup) Close()                                       {}
func (f *fakeHostBrowserForDraftCleanup) BrowserStateForHost(b []byte) ([]byte, error) { return b, nil }
func (f *fakeHostBrowserForDraftCleanup) IsHostBrowserMode() bool                      { return true }
func (f *fakeHostBrowserForDraftCleanup) BrowserMode() string                          { return "host-native" }
func (f *fakeHostBrowserForDraftCleanup) SetHostBrowser(string, string, string) error  { return nil }
func (f *fakeHostBrowserForDraftCleanup) PushRuntimePolicy(context.Context) error      { return nil }
func (f *fakeHostBrowserForDraftCleanup) SyncGuestOpenReverseBridge(context.Context) error {
	return nil
}
func (f *fakeHostBrowserForDraftCleanup) ClearGuestOpenReverseBridge(context.Context) {}
func (f *fakeHostBrowserForDraftCleanup) CloseActiveProxyConnections()                {}
func (f *fakeHostBrowserForDraftCleanup) SwitchHostAccount(_ context.Context, id string) error {
	f.mu.Lock()
	f.switched = append(f.switched, id)
	f.mu.Unlock()
	return nil
}
func (f *fakeHostBrowserForDraftCleanup) CleanupHostAccount(_ context.Context, id string) error {
	f.mu.Lock()
	f.cleaned = append(f.cleaned, id)
	f.mu.Unlock()
	return nil
}

func TestCancelClaudeDraftAndAbandonedPendingCleanupHostBrowserPartition(t *testing.T) {
	h := newTestHarness(t)
	hb := &fakeHostBrowserForDraftCleanup{}
	h.svc.deps.Browser = hb

	draft := strings.Repeat("e", 24)
	if err := h.svc.saveClaudeAccounts(claudeAccountList{
		Accounts: []ClaudeAccount{{ID: draft, Label: "新账号", Source: "managed", Status: "pending", Enabled: true}},
	}); err != nil {
		t.Fatal(err)
	}
	h.svc.state.mu.Lock()
	h.svc.state.activeBrowserAccount = draft
	h.svc.state.mu.Unlock()

	w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"cancel","id":"`+draft+`"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("cancel draft got %d: %s", w.Code, w.Body.String())
	}

	hb.mu.Lock()
	switched := append([]string(nil), hb.switched...)
	cleaned := append([]string(nil), hb.cleaned...)
	hb.mu.Unlock()
	if len(switched) != 1 || switched[0] != "default" {
		t.Fatalf("expected active draft cancellation to switch host browser back to default, got %v", switched)
	}
	if len(cleaned) != 1 || cleaned[0] != draft {
		t.Fatalf("expected cancelled draft partition %s to be cleaned up, got %v", draft, cleaned)
	}

	// Abandoned PendingLogin on terminal exit (unfinished login) also wipes its host browser partition.
	pendingID := strings.Repeat("f", 24)
	if err := h.svc.saveClaudeAccounts(claudeAccountList{PendingLogin: pendingID}); err != nil {
		t.Fatal(err)
	}
	h.svc.SetProbeForTest(func(context.Context, string) (core.ClaudeGuestSnapshot, error) {
		return core.ClaudeGuestSnapshot{LoggedIn: false}, nil
	})
	if err := h.svc.ConfirmClaudeLogin(context.Background(), pendingID); err != nil {
		t.Fatalf("ConfirmClaudeLogin: %v", err)
	}
	hb.mu.Lock()
	cleanedAfter := append([]string(nil), hb.cleaned...)
	hb.mu.Unlock()
	if len(cleanedAfter) != 2 || cleanedAfter[1] != pendingID {
		t.Fatalf("expected abandoned PendingLogin partition %s to be cleaned up, got %v", pendingID, cleanedAfter)
	}
}

func TestClaudeBoundExitNodeSharedExitWarning(t *testing.T) {
	h := newTestHarness(t)
	aID, bID := strings.Repeat("a", 24), strings.Repeat("b", 24)
	list := claudeAccountList{
		Accounts: []ClaudeAccount{
			{ID: aID, Label: "A", Source: "managed", Status: "ready", Email: "a@example.org", Enabled: true},
			{ID: bID, Label: "B", Source: "managed", Status: "ready", Email: "b@example.org", Enabled: true},
		},
	}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	panel, _, err := h.svc.claudePanelView(t.Context())
	if err != nil || panel.SharedExitWarning == "" {
		t.Fatalf("expected shared exit warning when two ready accounts lack BoundExitNode: %+v %v", panel, err)
	}
	// Reject control characters in bound_exit_node with 400 Bad Request.
	w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"update","id":"`+aID+`","bound_exit_node":"bad\u0007node"}`, true)
	if w.Code != 400 {
		t.Fatalf("expected 400 on control char in bound_exit_node, got %d", w.Code)
	}
	// Bind distinct exit nodes -> SharedExitWarning clears!
	for id, node := range map[string]string{aID: "us-west-residential-1", bID: "us-east-residential-2"} {
		w = h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"update","id":"`+id+`","bound_exit_node":"`+node+`"}`, true)
		if w.Code != 200 {
			t.Fatalf("update bound_exit_node failed: %d %s", w.Code, w.Body)
		}
	}
	panel, _, err = h.svc.claudePanelView(t.Context())
	if err != nil || panel.SharedExitWarning != "" {
		t.Fatalf("expected no shared exit warning with distinct exit nodes, got %q (%v)", panel.SharedExitWarning, err)
	}
}

func TestExclusiveBoundExitNodeAndAutoSwitchOnQuotaExhaustion(t *testing.T) {
	h := newTestHarness(t)
	h.runtime.SetReady(true)

	p, err := managedproxy.Load(h.runtime.Profile())
	if err != nil {
		t.Fatal(err)
	}
	yamlNodes := `proxies:
  - {name: us-res-1, type: socks5, server: 127.0.0.1, port: 1081}
  - {name: us-res-2, type: socks5, server: 127.0.0.1, port: 1082}
`
	if err := p.Import("residential", "", []byte(yamlNodes), "res", 0, ""); err != nil {
		t.Fatal(err)
	}
	node1 := p.Sources[0].Nodes[0]
	node2 := p.Sources[0].Nodes[1]
	p.Selected = node1.ID
	if err := p.Save(h.runtime.Profile()); err != nil {
		t.Fatal(err)
	}

	aID, bID := strings.Repeat("a", 24), strings.Repeat("b", 24)
	now := time.Now()
	list := claudeAccountList{
		Accounts: []ClaudeAccount{
			{ID: aID, Label: "Acct1", Source: "managed", Status: "ready", Email: "a@example.org", Enabled: true, BoundExitNode: "us-res-1"},
			{ID: bID, Label: "Acct2", Source: "managed", Status: "ready", Email: "b@example.org", Enabled: true, BoundExitNode: "us-res-2"},
		},
	}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}

	// Binding two enabled accounts to the same exit node (even by ID vs Name) must be rejected (HTTP 409).
	w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"update","id":"`+bID+`","bound_exit_node":"`+node1.ID+`"}`, true)
	if w.Code != http.StatusConflict {
		t.Fatalf("expected 409 when binding two enabled accounts to same exit node, got %d: %s", w.Code, w.Body.String())
	}

	// Mark Acct1 (on active us-res-1) as 100% quota exhausted, while Acct2 (on us-res-2) has headroom.
	list.Accounts[0].Quota = &core.ClaudeQuota{
		ObservedAt: now.Unix(),
		FiveHour:   &core.ClaudeWindow{UsedPercentage: 100, ResetsAt: now.Add(2 * time.Hour).Unix(), ObservedAt: now.Unix()},
	}
	list.Accounts[1].Quota = &core.ClaudeQuota{
		ObservedAt: now.Unix(),
		FiveHour:   &core.ClaudeWindow{UsedPercentage: 15, ResetsAt: now.Add(2 * time.Hour).Unix(), ObservedAt: now.Unix()},
	}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}

	var switchedTo string
	h.svc.deps.ExitSwitcher = func(_ context.Context, nodeIDOrName string) error {
		switchedTo = nodeIDOrName
		loaded, loadErr := managedproxy.Load(h.runtime.Profile())
		if loadErr != nil {
			return loadErr
		}
		target, ok := loaded.FindByIDOrName(nodeIDOrName)
		if !ok {
			return errors.New("unknown node")
		}
		loaded.Selected = target.ID
		return loaded.Save(h.runtime.Profile())
	}

	sel, err := h.svc.allocateClaudeAccount(list, "", func(context.Context, []string) (map[string]claudeGuestQuota, error) {
		return nil, nil
	})
	if err != nil {
		t.Fatalf("expected automatic serial exit switch on quota exhaustion, got error: %v", err)
	}
	if sel.ID != bID || switchedTo != "us-res-2" {
		t.Fatalf("expected Acct2 (%s) after switching to us-res-2, got sel=%+v switchedTo=%q", bID, sel, switchedTo)
	}
	_ = node2
}

func TestBannedAndArchivedAccountStateMachineGuards(t *testing.T) {
	h := newTestHarness(t)
	h.runtime.SetReady(true)

	p, err := managedproxy.Load(h.runtime.Profile())
	if err != nil {
		t.Fatal(err)
	}
	yamlNodes := "proxies:\n  - {name: us-1, type: socks5, server: 127.0.0.1, port: 1081}\n  - {name: jp-2, type: socks5, server: 127.0.0.1, port: 1082}\n"
	if err := p.Import("residential", "", []byte(yamlNodes), "res", 0, ""); err != nil {
		t.Fatal(err)
	}
	nodeA := p.Sources[0].Nodes[0]
	nodeB := p.Sources[0].Nodes[1]
	p.Selected = nodeA.ID
	if err := p.Save(h.runtime.Profile()); err != nil {
		t.Fatal(err)
	}

	const (
		bannedID       = "aaaaaaaaaaaaaaaaaaaaaaaa"
		archivedID     = "bbbbbbbbbbbbbbbbbbbbbbbb"
		adoptedID      = "cccccccccccccccccccccccc"
		adoptedProfile = "dddddddddddddddddddddddd"
		bannedDefID    = "eeeeeeeeeeeeeeeeeeeeeeee"
		unknownID      = "ffffffffffffffffffffffff"
	)
	list := claudeAccountList{
		Accounts: []ClaudeAccount{
			{ID: bannedID, Label: "Banned", Source: "managed", Enabled: true, Banned: true, Status: "ready", Email: "ban@example.com"},
			{ID: archivedID, Label: "Archived", Source: "managed", Enabled: true, Archived: true, Status: "ready", Email: "arch@example.com"},
			{ID: adoptedID, ProfileID: adoptedProfile, Label: "Adopted", Source: "managed", Enabled: true, Status: "ready", Email: "adopt@example.com", BoundExitNode: "jp-2"},
			{ID: bannedDefID, Label: "OldDefault", Source: "default", Enabled: false, Banned: true, Status: "ready", Email: "olddef@example.com", BoundExitNode: "jp-2"},
		},
	}
	if err := h.svc.SaveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}

	// 1. list.change refuses enabling banned or archived accounts.
	tr := true
	if err := list.change(ClaudeAccountInput{Action: "update", ID: bannedID, Enabled: &tr}, h.runtime.Profile()); err == nil {
		t.Fatal("expected list.change to reject enabling banned account")
	}
	if err := list.change(ClaudeAccountInput{Action: "update", ID: archivedID, Enabled: &tr}, h.runtime.Profile()); err == nil {
		t.Fatal("expected list.change to reject enabling archived account")
	}

	// 2. DefaultManagedShellAccount ignores banned/archived accounts (and exit-mismatched adopted).
	if sel := h.svc.DefaultManagedShellAccount("/ws"); sel.ID != "" {
		t.Fatalf("expected no eligible managed shell account, got %+v", sel)
	}

	// 3. defaultAccountBindingError ignores banned/archived default records.
	if err := h.svc.DefaultAccountBindingError(); err != nil {
		t.Fatalf("expected banned default account record ignored, got %v", err)
	}

	// 4. refreshClaudeUsage rejects banned and archived accounts without probing.
	probed := false
	h.svc.state.usageProbe = func(context.Context, string, string) (core.ClaudeGuestSnapshot, error) {
		probed = true
		return core.ClaudeGuestSnapshot{}, nil
	}
	if err := h.svc.refreshClaudeUsage(context.Background(), ClaudeAccountInput{Action: "refresh", ID: bannedID}); err == nil {
		t.Fatal("expected refreshClaudeUsage to reject banned account")
	}
	if err := h.svc.refreshClaudeUsage(context.Background(), ClaudeAccountInput{Action: "refresh", ID: archivedID}); err == nil {
		t.Fatal("expected refreshClaudeUsage to reject archived account")
	}
	h.svc.startClaudePanelUsage(list, nil)
	if probed {
		t.Fatal("expected banned/archived/mismatched accounts skipped by startClaudePanelUsage")
	}

	// 5. ClaudeExitBindingErrorByID and ResolveActiveGuestAccount unify ID and ProfileID,
	// enforce exit-node binding on both, reject banned/archived, and return ErrClaudeAccountNotFound.
	if err := h.svc.ClaudeExitBindingErrorByID(adoptedID); err == nil {
		t.Fatal("expected exit-binding error when queried by adopted account ID")
	}
	if err := h.svc.ClaudeExitBindingErrorByID(adoptedProfile); err == nil {
		t.Fatal("expected exit-binding error when queried by adopted account ProfileID")
	}
	if _, err := h.svc.ResolveActiveGuestAccount(bannedID); err == nil {
		t.Fatal("expected ResolveActiveGuestAccount to reject banned account")
	}
	if _, err := h.svc.ResolveActiveGuestAccount(archivedID); err == nil {
		t.Fatal("expected ResolveActiveGuestAccount to reject archived account")
	}
	if _, err := h.svc.ResolveActiveGuestAccount(adoptedProfile); err == nil {
		t.Fatal("expected ResolveActiveGuestAccount to enforce exit binding via ProfileID")
	}
	if _, err := h.svc.ResolveActiveGuestAccount(unknownID); !errors.Is(err, core.ErrClaudeAccountNotFound) {
		t.Fatalf("expected ErrClaudeAccountNotFound for unknown account, got %v", err)
	}

	// Switching proxy to nodeB satisfies binding: both ID and ProfileID resolve to adoptedProfile.
	p.Selected = nodeB.ID
	if err := p.Save(h.runtime.Profile()); err != nil {
		t.Fatal(err)
	}
	for _, queryID := range []string{adoptedID, adoptedProfile} {
		gid, err := h.svc.ResolveActiveGuestAccount(queryID)
		if err != nil || gid != adoptedProfile {
			t.Fatalf("ResolveActiveGuestAccount(%q) = (%q, %v), want (%q, nil)", queryID, gid, err, adoptedProfile)
		}
	}

	// 6. allocateClaudeAccount skips Banned/Archived accounts (even with stale Enabled=true)
	// when probing guest quotas, and succeeds without self-deadlocking when the caller
	// holds Runtime.OpLocker() (as terminal.CreateTerminal / mobile.promoteMobileConversation do).
	var probedIDs []string
	h.runtime.OpLocker().Lock()
	defer h.runtime.OpLocker().Unlock()
	sel, err := h.svc.allocateClaudeAccount(list, "", func(_ context.Context, ids []string) (map[string]claudeGuestQuota, error) {
		probedIDs = append([]string(nil), ids...)
		return nil, nil
	})
	if err != nil {
		t.Fatalf("allocateClaudeAccount under caller OpLocker failed: %v", err)
	}
	if sel.ID != adoptedID || sel.GuestID != adoptedProfile {
		t.Fatalf("unexpected allocation result: %+v", sel)
	}
	if len(probedIDs) != 1 || probedIDs[0] != adoptedProfile {
		t.Fatalf("expected only active adopted profile probed (excluding banned/archived), got %v", probedIDs)
	}
}

func TestAllocateCrossExitBlockedHintAutoSwitchRollbackAndEventBroadcast(t *testing.T) {
	setupTwoNodes := func(t *testing.T, profile string) (node1, node2 managedproxy.Node) {
		t.Helper()
		p, err := managedproxy.Load(profile)
		if err != nil {
			t.Fatal(err)
		}
		yamlNodes := "proxies:\n  - {name: us-res-1, type: socks5, server: 127.0.0.1, port: 1081}\n  - {name: us-res-2, type: socks5, server: 127.0.0.1, port: 1082}\n"
		if err := p.Import("residential", "", []byte(yamlNodes), "res", 0, ""); err != nil {
			t.Fatal(err)
		}
		node1, node2 = p.Sources[0].Nodes[0], p.Sources[0].Nodes[1]
		p.Selected = node1.ID
		if err := p.Save(profile); err != nil {
			t.Fatal(err)
		}
		return node1, node2
	}

	aID, bID := strings.Repeat("a", 24), strings.Repeat("b", 24)
	now := time.Now()
	makeExhaustedList := func() claudeAccountList {
		return claudeAccountList{
			Accounts: []ClaudeAccount{
				{
					ID: aID, Label: "Acct1", Source: "managed", Status: "ready", Email: "a@example.org", Enabled: true, BoundExitNode: "us-res-1",
					Quota: &core.ClaudeQuota{ObservedAt: now.Unix(), FiveHour: &core.ClaudeWindow{UsedPercentage: 100, ResetsAt: now.Add(2 * time.Hour).Unix(), ObservedAt: now.Unix()}},
				},
				{
					ID: bID, Label: "Acct2", Source: "managed", Status: "ready", Email: "b@example.org", Enabled: true, BoundExitNode: "us-res-2",
					Quota: &core.ClaudeQuota{ObservedAt: now.Unix(), FiveHour: &core.ClaudeWindow{UsedPercentage: 10, ResetsAt: now.Add(2 * time.Hour).Unix(), ObservedAt: now.Unix()}},
				},
			},
		}
	}

	t.Run("live terminal on exhausted exit returns clear Chinese guidance instead of generic error", func(t *testing.T) {
		h := newTestHarness(t)
		h.runtime.SetReady(true)
		setupTwoNodes(t, h.runtime.Profile())
		list := makeExhaustedList()
		if err := h.svc.saveClaudeAccounts(list); err != nil {
			t.Fatal(err)
		}
		h.svc.deps.ExitSwitcherWithBeforeCheck = func(context.Context, string, func(context.Context) error) error {
			t.Fatal("ExitSwitcher must not run while live terminal exists")
			return nil
		}
		h.terminals.mu.Lock()
		h.terminals.snapshots = []map[string]any{{"claude_account_id": aID, "closed": false}}
		h.terminals.mu.Unlock()

		_, err := h.svc.allocateClaudeAccount(list, "", func(context.Context, []string) (map[string]claudeGuestQuota, error) {
			return nil, nil
		})
		if err == nil || !strings.Contains(err.Error(), "请先关闭旧账号活跃终端") || !strings.Contains(err.Error(), "Acct2") {
			t.Fatalf("expected clear live-terminal cross-exit hint mentioning Acct2, got: %v", err)
		}
	})

	t.Run("auto exit switch failure rolls back browser and invokes Safety.RunSafetyCheck", func(t *testing.T) {
		h := newTestHarness(t)
		h.runtime.SetReady(true)
		setupTwoNodes(t, h.runtime.Profile())
		list := makeExhaustedList()
		if err := h.svc.saveClaudeAccounts(list); err != nil {
			t.Fatal(err)
		}
		h.svc.state.activeBrowserAccount = aID
		var browserScripts []string
		h.svc.deps.Guest = &recordingAccountsGuest{
			controlFn: func(_ context.Context, script, _ string) ([]byte, error) {
				browserScripts = append(browserScripts, script)
				return nil, nil
			},
		}
		h.svc.deps.ExitSwitcherWithBeforeCheck = func(_ context.Context, _ string, _ func(context.Context) error) error {
			return errors.New("exit node offline")
		}

		_, err := h.svc.allocateClaudeAccount(list, "", func(context.Context, []string) (map[string]claudeGuestQuota, error) {
			return nil, nil
		})
		if err == nil {
			t.Fatal("expected error when auto exit switch fails")
		}
		if len(browserScripts) < 2 || !strings.Contains(browserScripts[len(browserScripts)-1], aID) {
			t.Fatalf("expected browser rolled back to %s, scripts=%v", aID, browserScripts)
		}
		h.safety.mu.Lock()
		checks := h.safety.checkCalls
		h.safety.mu.Unlock()
		if checks != 1 {
			t.Fatalf("expected Safety.RunSafetyCheck() called once to recover old exit, got %d", checks)
		}
	})

	t.Run("successful auto exit switch runs IDE sync in beforeCheck and broadcasts claude.accounts", func(t *testing.T) {
		h := newTestHarness(t)
		h.runtime.SetReady(true)
		_, node2 := setupTwoNodes(t, h.runtime.Profile())
		list := makeExhaustedList()
		if err := h.svc.saveClaudeAccounts(list); err != nil {
			t.Fatal(err)
		}
		h.svc.state.lastPick = aID
		h.svc.state.recent = map[string]claudeProjectPick{"/proj": {id: aID, at: now}}

		ideInBeforeCheck := false
		h.svc.deps.IDEAccountSwitcher = func(_ context.Context, id string) error {
			if id == bID {
				ideInBeforeCheck = true
			}
			return nil
		}
		h.svc.deps.ExitSwitcherWithBeforeCheck = func(ctx context.Context, _ string, beforeCheck func(context.Context) error) error {
			loaded, err := managedproxy.Load(h.runtime.Profile())
			if err != nil {
				return err
			}
			loaded.Selected = node2.ID
			if err := loaded.Save(h.runtime.Profile()); err != nil {
				return err
			}
			if beforeCheck != nil {
				return beforeCheck(ctx)
			}
			return nil
		}

		sel, err := h.svc.allocateClaudeAccount(list, "", func(context.Context, []string) (map[string]claudeGuestQuota, error) {
			return nil, nil
		})
		if err != nil || sel.ID != bID {
			t.Fatalf("expected allocation to %s, got sel=%+v err=%v", bID, sel, err)
		}
		if !ideInBeforeCheck {
			t.Fatal("expected IDEAccountSwitcher invoked inside beforeCheck")
		}
		h.events.mu.Lock()
		broadcasts := 0
		for _, ev := range h.events.events {
			if ev.typ == string(controlws.EventClaudeAccounts) {
				broadcasts++
			}
		}
		h.events.mu.Unlock()
		if broadcasts == 0 {
			t.Fatal("expected claude.accounts WS broadcast after cross-exit auto switch")
		}
	})
}

func TestConfirmClaudeLoginFailureDoesNotEnterOneMinuteBackoff(t *testing.T) {
	h := newTestHarness(t)
	h.runtime.SetReady(true)
	pendingID := strings.Repeat("c", 24)
	if err := h.svc.saveClaudeAccounts(claudeAccountList{
		Accounts:     []ClaudeAccount{},
		PendingLogin: pendingID,
	}); err != nil {
		t.Fatal(err)
	}

	probeCalls := 0
	h.svc.SetProbeForTest(func(_ context.Context, _ string) (core.ClaudeGuestSnapshot, error) {
		probeCalls++
		if probeCalls == 1 {
			return core.ClaudeGuestSnapshot{}, errors.New("transient ssh timeout")
		}
		return core.ClaudeGuestSnapshot{
			LoggedIn: true,
			Email:    "newuser@example.com",
		}, nil
	})

	if err := h.svc.ConfirmClaudeLogin(context.Background(), pendingID); err == nil {
		t.Fatal("expected first ConfirmClaudeLogin to fail")
	}
	h.svc.state.mu.Lock()
	_, inBackoff := h.svc.state.attempted[pendingID]
	h.svc.state.mu.Unlock()
	if inBackoff {
		t.Fatal("ConfirmClaudeLogin failure must not record 1-minute backoff in attempted")
	}

	// Immediate recoverClaudePending (force=false) must run without waiting 1 minute.
	if err := h.svc.recoverClaudePending(context.Background(), pendingID, false); err != nil {
		t.Fatalf("expected immediate retry after failed ConfirmClaudeLogin to succeed, got: %v", err)
	}
	if probeCalls != 2 {
		t.Fatalf("expected 2 probe calls, got %d", probeCalls)
	}
	list, err := h.svc.loadClaudeAccounts()
	if err != nil || len(list.Accounts) != 1 || list.Accounts[0].Email != "newuser@example.com" {
		t.Fatalf("expected newly enrolled account after retry, got %+v err=%v", list, err)
	}
}

func TestEvaluateSharedExitWarningNormalizesIDAndName(t *testing.T) {
	h := newTestHarness(t)
	p, err := managedproxy.Load(h.runtime.Profile())
	if err != nil {
		t.Fatal(err)
	}
	yamlNodes := "proxies:\n  - {name: Tokyo-Res-01, type: socks5, server: 127.0.0.1, port: 1081}\n  - {name: Osaka-Res-02, type: socks5, server: 127.0.0.1, port: 1082}\n"
	if err := p.Import("residential", "", []byte(yamlNodes), "res", 0, ""); err != nil {
		t.Fatal(err)
	}
	if err := p.Save(h.runtime.Profile()); err != nil {
		t.Fatal(err)
	}
	node1 := p.Sources[0].Nodes[0]

	aID, bID := strings.Repeat("a", 24), strings.Repeat("b", 24)
	list := claudeAccountList{
		Accounts: []ClaudeAccount{
			{ID: aID, Label: "A", Source: "managed", Status: "ready", Email: "a@example.org", Enabled: true, BoundExitNode: node1.ID},
			{ID: bID, Label: "B", Source: "managed", Status: "ready", Email: "b@example.org", Enabled: true, BoundExitNode: node1.Name},
		},
	}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}

	warn := h.svc.EvaluateSharedExitWarningForAccounts()
	if warn == "" || !strings.Contains(warn, node1.Name) {
		t.Fatalf("expected shared exit warning when one account stores node ID and another stores node Name, got %q", warn)
	}
	panel, _, err := h.svc.claudePanelView(context.Background())
	if err != nil || panel.SharedExitWarning == "" {
		t.Fatalf("expected panel SharedExitWarning for ID+Name collision, got %+v err=%v", panel, err)
	}
}

func TestPrepareWorkspaceLoginCreatesOrReusesPendingSlot(t *testing.T) {
	h := newTestHarness(t)
	// 1. When registry is empty and default account has no detected email, prepare_login targets "default".
	w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"prepare_login"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("prepare_login on empty registry: %d %s", w.Code, w.Body)
	}
	list, err := h.svc.loadClaudeAccounts()
	if err != nil || len(list.Accounts) != 0 {
		t.Fatalf("expected empty registry when default is unsigned, got %+v err=%v", list, err)
	}

	// 2. When an existing account already exists, prepare_login without ID creates a fresh managed pending slot.
	existingID := strings.Repeat("c", 24)
	if err := h.svc.saveClaudeAccounts(claudeAccountList{
		Accounts: []ClaudeAccount{{ID: existingID, Label: "主账号", Source: "managed", Status: "ready", Email: "main@example.com", Enabled: true}},
	}); err != nil {
		t.Fatal(err)
	}
	w = h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"prepare_login"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("prepare_login creating new slot: %d %s", w.Code, w.Body)
	}
	list, err = h.svc.loadClaudeAccounts()
	if err != nil || len(list.Accounts) != 2 {
		t.Fatalf("expected 2 accounts after prepare_login, got %+v err=%v", list, err)
	}
	pendingID := list.Accounts[1].ID
	if !core.ValidClaudeID(pendingID) || list.Accounts[1].Status != "pending" {
		t.Fatalf("expected valid pending managed slot, got %+v", list.Accounts[1])
	}

	// 3. Calling prepare_login again without ID reuses the existing pending slot instead of spawning duplicates.
	w = h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"prepare_login"}`, true)
	if w.Code != http.StatusOK {
		t.Fatalf("prepare_login reuse pending slot: %d %s", w.Code, w.Body)
	}
	list, err = h.svc.loadClaudeAccounts()
	if err != nil || len(list.Accounts) != 2 || list.Accounts[1].ID != pendingID {
		t.Fatalf("expected pending slot reuse, got %+v err=%v", list, err)
	}
}
