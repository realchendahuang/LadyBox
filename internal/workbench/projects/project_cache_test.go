package projects

import (
	"net/http"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestProjectShareOptionsCacheNamesAndAttributes(t *testing.T) {
	off, on := projectShareOptions(false), projectShareOptions(true)
	// sshfs's own cache stays off in both: nothing can drop it on request.
	if !strings.Contains(off, "cache=no") || strings.Contains(off, "timeout") {
		t.Fatalf("uncached share: %q", off)
	}
	if on != off+",entry_timeout=20,attr_timeout=20" {
		t.Fatalf("cached share: %q", on)
	}
}

func TestProjectFileCacheSettingPreservedByProposedSettings(t *testing.T) {
	cfg := cage.DefaultConfig()
	input := core.Settings{
		Preferences: core.Preferences{
			Keyboard:         "mac",
			ProjectFileCache: false,
		},
		DNSURL:          cfg.DNSURL,
		Timezone:        cfg.Timezone,
		Locale:          cfg.Locale,
		BrowserLanguage: cfg.BrowserLanguage,
		ExitPolicy:      cfg.ExitPolicy,
	}
	_, nextPrefs, err := core.ProposedSettings(input, cfg, t.TempDir())
	if err != nil || nextPrefs.ProjectFileCache {
		t.Fatalf("proposed settings altered ProjectFileCache: err=%v cache=%v", err, nextPrefs.ProjectFileCache)
	}
}

func TestRefreshProjectFilesNeedsARunningLinuxGuest(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(false)
	if w := h.request(http.MethodPost, "/api/projects/refresh", h.origin, "{}", true); w.Code != http.StatusConflict {
		t.Fatalf("stopped environment: %d %s", w.Code, w.Body.String())
	}
}
