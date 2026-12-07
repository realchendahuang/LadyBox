package mobile

import (
	"context"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type fakeMobileProviderController struct {
	info core.ActiveProviderInfo
}

func (f fakeMobileProviderController) ActiveProvider() core.ActiveProviderInfo { return f.info }
func (f fakeMobileProviderController) EnsureActiveBridge(context.Context) error { return nil }
func (f fakeMobileProviderController) DeactivateForAccountSwitch(context.Context) error {
	return nil
}

func TestPrepareMobileLaunchBlockedWhenCustomProviderActive(t *testing.T) {
	h := testServer(t)
	h.runtime.SetReady(true)
	h.svc.deps.Providers = fakeMobileProviderController{
		info: core.ActiveProviderInfo{
			Active: true,
			ID:     "deepseek-1",
			Name:   "DeepSeek",
		},
	}
	_, _, _, err := h.svc.prepareMobileLaunch(&core.MobileRecord{Workspace: "/tmp"})
	if err == nil || !strings.Contains(err.Error(), "自定义模型供应商") || !strings.Contains(err.Error(), "DeepSeek") {
		t.Fatalf("expected prepareMobileLaunch to block when custom provider is active, got %v", err)
	}
}

func TestAdoptedMobileTurns(t *testing.T) {
	legacy := []core.MobileTurn{
		{ID: "failed", Prompt: "failed first", Status: "failed", Error: "not started"},
		{ID: "mobile", Prompt: "hello", Text: "old partial", Status: "completed"},
	}
	current := []core.MobileTurn{
		{ID: "cli", Prompt: "hello", Text: "complete", Status: "completed"},
		{ID: "new", Prompt: "next", Status: "running"},
	}
	got := adoptedMobileTurns(legacy, current)
	if len(got) != 3 || got[0].ID != "failed" || got[1].ID != "mobile" || got[1].Text != "complete" || got[2].ID != "new" {
		t.Fatalf("history or request identity lost: %#v", got)
	}
	// A channel preparing its first frame must not erase cached history.
	if got := adoptedMobileTurns(legacy, nil); len(got) != 2 || got[1].Text != "old partial" {
		t.Fatal(got)
	}
}
