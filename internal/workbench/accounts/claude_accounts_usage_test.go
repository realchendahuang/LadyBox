package accounts

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func usageServer(t *testing.T, n int) (*testHarness, claudeAccountList) {
	t.Helper()
	h := newTestHarness(t)
	h.runtime.SetReady(true)
	t.Cleanup(func() { h.runtime.Shutdown(); h.svc.WaitBackground() })
	list := claudeAccountList{Accounts: []ClaudeAccount{}}
	for i := 1; i <= n; i++ {
		id := fmt.Sprintf("%024x", i)
		list.Accounts = append(list.Accounts, ClaudeAccount{ID: id, Source: "managed", Status: "ready", Email: id + "@example.org", Enabled: true})
	}
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	h.svc.state.probe = func(_ context.Context, id string) (core.ClaudeGuestSnapshot, error) {
		if id == "default" {
			return core.ClaudeGuestSnapshot{}, nil
		}
		return core.ClaudeGuestSnapshot{LoggedIn: true, Email: id + "@example.org"}, nil
	}
	return h, list
}

func TestClaudeUsagePanelAndManualRefreshUseOfficialProbe(t *testing.T) {
	h, list := usageServer(t, 2)
	list.Accounts[1].Enabled = false // participation doesn't hide a subscription's quota.
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	var mode atomic.Int32
	now := time.Now().Unix()
	h.svc.state.usageProbe = func(_ context.Context, id, subject string) (core.ClaudeGuestSnapshot, error) {
		calls.Add(1)
		email := id + "@example.org"
		if core.ClaudeIdentityHash(email, "") != subject {
			t.Errorf("missing or misbound expected identity")
		}
		r := core.ClaudeGuestSnapshot{LoggedIn: true, Email: email}
		switch mode.Load() {
		case 0:
			r.UsageStatus = "reported"
			r.Quota = &core.ClaudeQuota{ObservedAt: now - 120, FiveHour: &core.ClaudeWindow{UsedPercentage: 40, ResetsAt: now + 3600}, SevenDay: &core.ClaudeWindow{UsedPercentage: 61, ResetsAt: now + 86400}}
		case 1:
			r.UsageStatus = "partial"
			r.Quota = &core.ClaudeQuota{ObservedAt: now - 30, FiveHour: &core.ClaudeWindow{UsedPercentage: 45}}
		case 2:
			return core.ClaudeGuestSnapshot{}, errors.New("simulated guest failure")
		case 3:
			r.UsageStatus = "unavailable"
		case 4:
			r.UsageStatus = "cached"
			r.Quota = &core.ClaudeQuota{ObservedAt: now - 200, FiveHour: &core.ClaudeWindow{UsedPercentage: 7, ResetsAt: now + 3600}}
		case 6:
			r.UsageStatus = "not_applicable"
		case 5:
			r.UsageStatus = "reported"
			r.Email = "wrong@example.org"
			r.Quota = &core.ClaudeQuota{ObservedAt: now, FiveHour: &core.ClaudeWindow{UsedPercentage: 99, ResetsAt: now + 999}}
		}
		return r, nil
	}
	panel := func(method, path, body string) ClaudePanel {
		t.Helper()
		w := h.request(method, path, h.runtime.Origin(), body, true)
		var v ClaudePanel
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &v) != nil {
			t.Fatalf("status %d: %s", w.Code, w.Body)
		}
		h.svc.WaitBackground()
		return v
	}
	panel("GET", "/api/claude-accounts", "")
	panel("GET", "/api/claude-accounts?panel=visible", "")
	if calls.Load() != 0 {
		t.Fatal("passive GET ran /usage")
	}
	panel("POST", "/api/claude-accounts", `{"action":"usage_panel"}`)
	if calls.Load() != 2 {
		t.Fatalf("opening a panel checked %d accounts", calls.Load())
	}
	panel("POST", "/api/claude-accounts", `{"action":"usage_panel"}`)
	panel("GET", "/api/claude-accounts?panel=visible", "")
	if calls.Load() != 2 {
		t.Fatal("reopen/read amplified upstream traffic")
	}
	body := `{"action":"refresh","id":"` + list.Accounts[0].ID + `"}`
	for i, status := range []string{"partial", "error", "unavailable", "cached", "identity_changed", "not_applicable"} {
		mode.Store(int32(i + 1))
		v := panel("POST", "/api/claude-accounts", body)
		a := v.Accounts[0]
		if a.UsageStatus != status || a.UsageCheckedAt < now || a.Quota.FiveHour.UsedPercentage != 45 || a.Quota.FiveHour.ObservedAt != now-30 || a.Quota.SevenDay.ObservedAt != now-120 || a.Quota.SevenDay.UsedPercentage != 61 {
			t.Fatalf("%s replaced the last valid observation: %+v %+v", status, a, a.Quota)
		}
		if v.Accounts[1].UsageStatus != "reported" || v.Accounts[1].Quota.FiveHour.UsedPercentage != 40 {
			t.Fatal("manual refresh affected unrelated account")
		}
	}
}

func TestClaudeUsageUnregisteredDefaultRequiresTheDisplayedIdentity(t *testing.T) {
	h, _ := usageServer(t, 0)
	a := core.ClaudeGuestSnapshot{LoggedIn: true, Email: "a@example.org", Organization: "team"}
	current := a
	h.svc.state.probe = func(context.Context, string) (core.ClaudeGuestSnapshot, error) { return current, nil }
	calls := 0
	h.svc.state.usageProbe = func(_ context.Context, id, subject string) (core.ClaudeGuestSnapshot, error) {
		calls++
		if id != "default" || subject != snapshotSubject(a) {
			t.Error("unexpected default identity")
		}
		r := a
		r.UsageStatus = "partial"
		r.Quota = &core.ClaudeQuota{ObservedAt: time.Now().Unix() - 20, FiveHour: &core.ClaudeWindow{UsedPercentage: 58}}
		return r, nil
	}
	wOpen := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"usage_panel"}`, true)
	if wOpen.Code != 200 {
		t.Fatal(wOpen.Code, wOpen.Body)
	}
	h.svc.WaitBackground()
	if calls != 1 {
		t.Fatal("panel did not proactively check detected, unregistered default")
	}
	body := `{"action":"refresh_default","identity":"` + snapshotSubject(a) + `"}`
	w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), body, true)
	var v ClaudePanel
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &v) != nil || len(v.Accounts) != 0 || v.Detected == nil || v.Detected.Quota == nil || v.Detected.Quota.FiveHour.UsedPercentage != 58 || v.Detected.UsageStatus != "partial" {
		t.Fatal(w.Code, w.Body.String())
	}
	current = core.ClaudeGuestSnapshot{LoggedIn: true, Email: "b@example.org"}
	if w = h.request("POST", "/api/claude-accounts", h.runtime.Origin(), body, true); w.Code != 409 || calls != 2 {
		t.Fatal("stale A triggered usage for B", w.Code, calls)
	}
	v, _, err := h.svc.claudePanelView(context.Background())
	if err != nil || v.Detected == nil || v.Detected.Quota != nil || v.Detected.UsageStatus != "" {
		t.Fatal("B inherited A's readings", v, err)
	}
	current = a
	if err := h.svc.joinClaudeDefault(context.Background(), snapshotSubject(a)); err != nil {
		t.Fatal(err)
	}
	saved, _ := h.svc.loadClaudeAccounts()
	if saved.Accounts[0].Quota == nil || saved.Accounts[0].Quota.FiveHour.UsedPercentage != 58 || saved.Accounts[0].UsageStatus != "partial" {
		t.Fatal("joining lost this identity's last reading")
	}
}

func TestClaudeUsageBatchBoundedAndCancellable(t *testing.T) {
	for _, how := range []string{"close", "stop"} {
		t.Run(how, func(t *testing.T) {
			h, list := usageServer(t, 40)
			entered := make(chan string, 40)
			release := make(chan struct{})
			var calls atomic.Int32
			h.svc.state.usageProbe = func(ctx context.Context, id, subj string) (core.ClaudeGuestSnapshot, error) {
				calls.Add(1)
				entered <- id
				select {
				case <-ctx.Done():
					return core.ClaudeGuestSnapshot{}, ctx.Err()
				case <-release:
				}
				return core.ClaudeGuestSnapshot{LoggedIn: true, Email: id + "@example.org", UsageStatus: "unavailable"}, nil
			}
			open := func() {
				w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"usage_panel"}`, true)
				if w.Code != 200 {
					t.Fatal(w.Code, w.Body)
				}
			}
			open()
			if id := <-entered; id != list.Accounts[0].ID {
				t.Fatal("wrong account at queue start")
			}
			open()
			ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
			defer cancel()
			if err := h.svc.refreshClaudeUsage(ctx, ClaudeAccountInput{Action: "refresh", ID: list.Accounts[0].ID}); !errors.Is(err, context.DeadlineExceeded) {
				t.Fatal("same-account check did not join existing call", err)
			}
			second := make(chan error, 1)
			go func() {
				second <- h.svc.refreshClaudeUsage(context.Background(), ClaudeAccountInput{Action: "refresh", ID: list.Accounts[1].ID})
			}()
			<-entered
			body := `{"action":"refresh","id":"` + list.Accounts[2].ID + `"}`
			if w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), body, true); w.Code != http.StatusConflict {
				t.Fatal("per-account probes exceeded global limit", w.Code)
			}
			if how == "close" {
				h.runtime.Shutdown()
			} else {
				h.runtime.SetReady(false)
			}
			close(release)
			<-second
			h.svc.WaitBackground()
			got, _ := h.svc.loadClaudeAccounts()
			if calls.Load() != 2 {
				t.Fatalf("after %s, started %d commands", how, calls.Load())
			}
			for _, a := range got.Accounts {
				if a.UsageCheckedAt != 0 {
					t.Fatal("wrote late results after", how)
				}
			}
		})
	}
}

func TestClaudeUnknownResetOnlyBlocksWhileFresh(t *testing.T) {
	now := time.Now()
	a := ClaudeAccount{Quota: &core.ClaudeQuota{FiveHour: &core.ClaudeWindow{UsedPercentage: 100, ObservedAt: now.Unix()}}}
	if _, ok := a.headroom(now); ok {
		t.Fatal("ignored exhausted window without a known reset")
	}
	if room, ok := a.headroom(now.Add(core.ClaudeQuotaFresh + time.Second)); !ok || room != -1 {
		t.Fatal("treated missing reset as permanent exhaustion", room, ok)
	}
}

func TestClaudeUsageHiddenPanelStopsDispatching(t *testing.T) {
	h, _ := usageServer(t, 4)
	entered, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	h.svc.state.usageProbe = func(_ context.Context, id, subject string) (core.ClaudeGuestSnapshot, error) {
		if calls.Add(1) == 1 {
			close(entered)
			<-release
		}
		return core.ClaudeGuestSnapshot{LoggedIn: true, Email: id + "@example.org", UsageStatus: "unavailable"}, nil
	}
	w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"usage_panel"}`, true)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	<-entered
	h.svc.state.mu.Lock()
	h.svc.state.panelUntil = time.Now().Add(-time.Second)
	h.svc.state.mu.Unlock()
	// A workspace GET must neither renew the lease nor start another batch.
	w = h.request("GET", "/api/claude-accounts", "", "", true)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	close(release)
	h.svc.WaitBackground()
	if calls.Load() != 1 {
		t.Fatal("hidden panel kept issuing upstream queries", calls.Load())
	}
}

func TestClaudeUsageKeepsExpiredHistoricalWindowsForBothSources(t *testing.T) {
	h, list := usageServer(t, 1)
	now := time.Now()
	history := &core.ClaudeQuota{ObservedAt: now.Add(-time.Hour).Unix(), FiveHour: &core.ClaudeWindow{UsedPercentage: 100, ResetsAt: now.Add(-time.Minute).Unix()}, SevenDay: &core.ClaudeWindow{UsedPercentage: 63, ResetsAt: now.Add(time.Hour).Unix()}}
	list.Accounts[0].mergeQuota(history, now)
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	candidate := core.ClaudeGuestSnapshot{LoggedIn: true, Email: "default@example.org", Quota: history}
	// Only a passive CLI snapshot has ever reported this unregistered account.
	h.svc.state.probe = func(_ context.Context, id string) (core.ClaudeGuestSnapshot, error) {
		if id == "default" {
			return candidate, nil
		}
		return core.ClaudeGuestSnapshot{LoggedIn: true, Email: list.find(id).Email}, nil
	}
	if _, _, err := h.svc.claudePanelView(context.Background()); err != nil {
		t.Fatal(err)
	}
	candidate.Quota = nil
	h.svc.state.usageProbe = func(_ context.Context, id, expected string) (core.ClaudeGuestSnapshot, error) {
		if id == "default" {
			return core.ClaudeGuestSnapshot{LoggedIn: true, Email: candidate.Email, UsageStatus: "unavailable"}, nil
		}
		return core.ClaudeGuestSnapshot{LoggedIn: true, Email: list.find(id).Email, UsageStatus: "unavailable"}, nil
	}
	for _, body := range []string{`{"action":"refresh","id":"` + list.Accounts[0].ID + `"}`, `{"action":"refresh_default","identity":"` + snapshotSubject(candidate) + `"}`} {
		w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), body, true)
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body)
		}
		h.svc.WaitBackground()
	}
	view, _, err := h.svc.claudePanelView(context.Background())
	if err != nil || view.Detected == nil {
		t.Fatal(view, err)
	}
	for _, q := range []*core.ClaudeQuota{view.Accounts[0].Quota, view.Detected.Quota} {
		if q == nil || q.FiveHour == nil || q.SevenDay == nil || q.FiveHour.UsedPercentage != 100 || q.FiveHour.ObservedAt != history.ObservedAt || q.SevenDay.ObservedAt != history.ObservedAt {
			t.Fatal("missing read discarded or retimestamped historical quota", q)
		}
		if _, eligible := (ClaudeAccount{Quota: q}).headroom(now); !eligible {
			t.Fatal("closed 5h window still blocked allocation")
		}
	}
}

func TestClaudeUsageFailedBatchOnlyRetriesOnOpeningAfterDebounce(t *testing.T) {
	h, list := usageServer(t, 1)
	var calls atomic.Int32
	h.svc.state.usageProbe = func(context.Context, string, string) (core.ClaudeGuestSnapshot, error) {
		calls.Add(1)
		return core.ClaudeGuestSnapshot{}, errors.New("unavailable")
	}
	get := func() ClaudePanel {
		w := h.request("GET", "/api/claude-accounts?panel=visible", "", "", true)
		h.svc.WaitBackground()
		var v ClaudePanel
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &v) != nil {
			t.Fatal(w.Code, w.Body)
		}
		return v
	}
	open := func() ClaudePanel {
		w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"usage_panel"}`, true)
		h.svc.WaitBackground()
		var v ClaudePanel
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &v) != nil {
			t.Fatal(w.Code, w.Body)
		}
		return v
	}
	open()
	if v := get(); v.UsagePanelRunning || v.Accounts[0].UsageStatus != "error" || v.Accounts[0].UsageChecking {
		t.Fatal("failed batch never ended", v)
	}
	if v := open(); v.UsagePanelRunning || calls.Load() != 1 {
		t.Fatal("recent failure started an empty batch")
	}
	list, _ = h.svc.loadClaudeAccounts()
	list.Accounts[0].UsageCheckedAt = time.Now().Add(-(claudeUsageMaxInterval + time.Second)).Unix()
	if err := h.svc.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	if v := get(); v.UsagePanelRunning || calls.Load() != 1 {
		t.Fatal("ordinary visible poll restarted an expired failed batch")
	}
	open()
	if calls.Load() != 2 || get().UsagePanelRunning {
		t.Fatal("did not retry on the next real panel open")
	}
}

func TestClaudeAntiBurstUsageIntervalAndPollJitter(t *testing.T) {
	h, list := usageServer(t, 6)
	var calls atomic.Int32
	h.svc.state.usageProbe = func(_ context.Context, id, _ string) (core.ClaudeGuestSnapshot, error) {
		calls.Add(1)
		return core.ClaudeGuestSnapshot{LoggedIn: true, Email: id + "@example.org", UsageStatus: "unavailable"}, nil
	}
	w := h.request("POST", "/api/claude-accounts", h.runtime.Origin(), `{"action":"usage_panel"}`, true)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	h.svc.WaitBackground()
	if calls.Load() != maxPanelAutoUsageTargets {
		t.Fatalf("expected panel open to cap automatic burst at %d accounts, got %d", maxPanelAutoUsageTargets, calls.Load())
	}
	// Verify per-account interval is >= 30m and includes deterministic jitter across accounts.
	d0 := claudeUsageIntervalFor(list.Accounts[0].ID)
	d1 := claudeUsageIntervalFor(list.Accounts[1].ID)
	if d0 < 30*time.Minute || d0 > 40*time.Minute || d1 < 30*time.Minute || d1 > 40*time.Minute || d0 == d1 {
		t.Fatalf("unexpected usage intervals with jitter: d0=%v d1=%v", d0, d1)
	}
	// Checked 2 minutes ago must NOT be due again (old 1-minute burst regression check).
	recent := time.Now().Add(-2 * time.Minute).Unix()
	if claudeUsageDueFor(list.Accounts[0].ID, recent) {
		t.Fatal("2-minute-old reading was treated as stale")
	}
}
