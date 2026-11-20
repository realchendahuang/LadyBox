package projects

import (
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestProjectAuthorizationProtectsCredentials(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	credentials := filepath.Join(home, ".ssh")
	siblingState := filepath.Join(home, ".ladybox", "state")
	for _, directory := range []string{credentials, siblingState} {
		if err := os.MkdirAll(directory, 0700); err != nil {
			t.Fatal(err)
		}
	}
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	for _, directory := range []string{credentials, siblingState} {
		body, _ := json.Marshal(map[string]any{"workspace": directory, "add": true})
		response := h.trustedRequest(http.MethodPost, "/api/projects/open", body)
		if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "共享") {
			t.Fatalf("credential project admission: status=%d body=%s", response.Code, response.Body.String())
		}
		paths, err := h.service.ProjectPaths()
		if err != nil || slices.Contains(paths, directory) || h.service.ProjectShareCount() != 0 {
			t.Fatalf("rejected project retained a grant or connection: %v", err)
		}
		response = h.trustedRequest(http.MethodGet, "/api/projects/directories?path="+url.QueryEscape(directory), nil)
		if response.Code == http.StatusOK {
			var listing struct{ Selectable bool }
			if json.Unmarshal(response.Body.Bytes(), &listing) != nil || listing.Selectable {
				t.Fatal("directory browser offered a protected project")
			}
		}
	}
}

func TestProjectRestoreRevalidatesExistingCredentialGrant(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	h := newProjectsHarness(t)
	credentials := filepath.Join(home, ".ssh")
	if err := os.Mkdir(credentials, 0700); err != nil {
		t.Fatal(err)
	}
	// Existing versions could persist this grant. A new connection must apply
	// the current authorization rule before starting a transport.
	if err := h.service.rememberSharedProject(credentials); err != nil {
		t.Fatal(err)
	}
	h.service.RestoreProjectShares()
	errs := h.service.ProjectErrors()
	if h.service.ProjectShareCount() != 0 || len(errs) != 1 || errs[0].Path != credentials {
		t.Fatalf("old credential grant was not rejected on restore: %+v", errs)
	}
	if !strings.Contains(errs[0].Message, "凭据") {
		t.Fatalf("restore did not report the authorization failure: %+v", errs)
	}
}
