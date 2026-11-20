package mobile

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestMobileOpenAPIRegistration(t *testing.T) {
	h := testServer(t)
	doc := h.registry.Spec()
	for _, path := range []string{
		"/api/mobile-pair",
		"/api/mobile/device",
		"/api/mobile/browser/favorites",
		"/api/mobile/browser/open",
		"/api/mobile/browser/{id}/frame",
		"/api/mobile/browser/{id}/action",
		"/api/mobile/browser/{id}/close",
		"/api/mobile/desktop/open",
		"/api/mobile/desktop/{id}/frame",
		"/api/mobile/desktop/{id}/action",
		"/api/mobile/desktop/{id}/close",
		"/api/cli/sessions",
		"/api/cli/sessions/{id}",
		"/api/cli/sessions/{id}/open",
		"/api/cli/sessions/{id}/metadata",
		"/api/cli/sessions/{id}/archive",
		"/api/cli/sessions/{id}/restore",
		"/api/cli/sessions/{id}/purge",
		"/api/terminals/{id}/metadata",
		"/api/mobile/cli/projects",
		"/api/mobile/cli/sessions",
		"/api/mobile/cli/sessions/{id}",
		"/api/mobile/cli/sessions/{id}/media",
		"/api/mobile/cli/sessions/{id}/messages",
		"/api/mobile/cli/sessions/{id}/stop",
		"/api/mobile/cli/sessions/{id}/approval",
		"/api/mobile/cli/sessions/{id}/open",
		"/api/mobile/cli/sessions/{id}/metadata",
		"/api/mobile/cli/sessions/{id}/delete",
		"/api/mobile/cli/sessions/{id}/archive",
		"/api/mobile/cli/sessions/{id}/restore",
		"/api/mobile/cli/sessions/{id}/purge",
	} {
		if _, ok := doc.Paths[path]; !ok {
			t.Fatalf("missing OpenAPI path %s", path)
		}
	}
}

func TestMobileCLIRecoveryDoesNotReplayAndChangesEpoch(t *testing.T) {
	s := testServer(t)
	project, _ := filepath.EvalSymlinks(t.TempDir())
	if err := core.WritePrivate(filepath.Join(s.profile, "environment.json"), map[string]string{"directory": project}); err != nil {
		t.Fatal(err)
	}
	if err := s.projects.rememberSharedProject(project); err != nil {
		t.Fatal(err)
	}
	id := uuid.NewString()
	old, err := s.svc.mobileCLI.create(s.profile, project, id)
	if err != nil {
		t.Fatal(err)
	}
	lookup, err := s.svc.mobileCLI.record(s.profile, id)
	if err != nil {
		t.Fatal(err)
	}
	if lookup.CLIID == id {
		t.Fatal("caller selected the runtime transcript ID")
	}
	lookup.Turns = append(lookup.Turns, core.MobileTurn{ID: uuid.NewString(), Prompt: "test accepted request", Status: "running"})
	lookup.Resume = true
	touchMobileRecord(lookup)
	path := mobileRecordPath(s.profile, id)
	if err = core.WritePrivate(path, lookup); err != nil {
		t.Fatal(err)
	}
	s.svc.mobileCLI = mobileCLIStore{}
	url := "/api/mobile/cli/sessions/" + id
	w := request(s, "GET", url+"?after=3&epoch="+old.Generation, "", "", true)
	if w.Code != 200 {
		t.Fatalf("recovery returned %d (%s)", w.Code, w.Body.String())
	}
	var recovered core.MobileSession
	if err = json.Unmarshal(w.Body.Bytes(), &recovered); err != nil {
		t.Fatal(err)
	}
	if recovered.Generation == old.Generation || recovered.Turns[0].Status != "interrupted" {
		t.Fatal("unfinished turn was not reconciled")
	}
	message, _ := json.Marshal(map[string]string{"request_id": lookup.Turns[0].ID, "text": lookup.Turns[0].Prompt})
	if rep := request(s, "POST", url+"/messages", s.runtime.Origin(), string(message), true); rep.Code != 200 {
		t.Fatal("same request should resolve to its accepted result", rep.Code, rep.Body.String())
	}
	message, _ = json.Marshal(map[string]string{"request_id": lookup.Turns[0].ID, "text": "other prompt"})
	if rep := request(s, "POST", url+"/messages", s.runtime.Origin(), string(message), true); rep.Code != 409 {
		t.Fatal("request ID reused for different content")
	}
	if err = os.WriteFile(path, []byte("{broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = s.svc.mobileCLI.create(s.profile, project, id); err == nil {
		t.Fatal("corrupted record was overwritten")
	}
}

func TestMobileCLIAccountAndConnectionBoundaries(t *testing.T) {
	s := testServer(t)
	path := "/api/mobile/cli/projects"
	if w := request(s, "GET", path, "", "", false); w.Code != 401 {
		t.Fatal("unauthenticated project read", w.Code)
	}
	if w := request(s, "POST", "/api/mobile/cli/sessions", "https://outside.example", "{}", true); w.Code != 403 {
		t.Fatal("cross-origin create", w.Code)
	}
	s.remote.SetRemote(true)
	// Even if the desktop switches into SSH mode the mobile link is for this
	// host. Disconnected SSH routing would reject this request with HTTP 409.
	if w := request(s, "GET", path, "", "", true); w.Code != 200 {
		t.Fatal("mobile route escaped host scope", w.Code)
	}
	s.runtime.mu.Lock()
	s.runtime.clientOnly = true
	s.runtime.mu.Unlock()
	if w := request(s, "GET", path, "", "", true); w.Code != 409 {
		t.Fatal("client-only host allowed work", w.Code)
	}
}

func TestMobileCLILaunchScopeAndOldApproval(t *testing.T) {
	for _, command := range []string{"claude --dangerously-skip-permissions", "ccs a;id", "ccs --yes", "bash -c anything", "claude | other"} {
		if _, err := core.MobileLaunchArgs(command, core.ClaudeSelection{}); err == nil {
			t.Fatal("accepted launcher", command)
		}
	}
	for _, command := range []string{"claude", "ccs klink"} {
		if _, err := core.MobileLaunchArgs(command, core.ClaudeSelection{}); err != nil {
			t.Fatal(err)
		}
	}
	s := testServer(t)
	project, _ := filepath.EvalSymlinks(t.TempDir())
	if err := core.WritePrivate(filepath.Join(s.profile, "environment.json"), map[string]string{"directory": project}); err != nil {
		t.Fatal(err)
	}
	if err := s.projects.rememberSharedProject(project); err != nil {
		t.Fatal(err)
	}
	id := uuid.NewString()
	if _, err := s.svc.mobileCLI.create(s.profile, project, id); err != nil {
		t.Fatal(err)
	}
	record, err := s.svc.mobileCLI.record(s.profile, id)
	if err != nil {
		t.Fatal(err)
	}
	turnID, approvalID := uuid.NewString(), uuid.NewString()
	record.Turns = []core.MobileTurn{{ID: turnID, Status: "running", Approval: &core.MobileApproval{ID: approvalID, Tool: "Bash"}}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	decision := &mobileDecision{ctx: ctx, reply: make(chan bool, 1)}
	s.svc.mobileCLI.active = map[string]*mobileRun{id: {record: record, pending: decision, cancel: cancel}}
	answer := func(approval string) int {
		body, _ := json.Marshal(map[string]any{"request_id": turnID, "approval_id": approval, "allow": true})
		return request(s, "POST", "/api/mobile/cli/sessions/"+id+"/approval", s.runtime.Origin(), string(body), true).Code
	}
	if answer(uuid.NewString()) != 409 {
		t.Fatal("stale approval accepted")
	}
	if answer(approvalID) != 200 || !<-decision.reply {
		t.Fatal("exact approval not delivered")
	}
	if answer(approvalID) != 409 {
		t.Fatal("decision replay accepted")
	}
}

func TestDesktopCLIViewBlocksDirectDesktopEntryWithoutRemoteTarget(t *testing.T) {
	s := testServer(t)
	s.runtime.mu.Lock()
	s.runtime.desktop = true
	s.runtime.mu.Unlock()
	if w := request(s, "GET", "/api/mobile/cli/projects", "", "", true); w.Code != http.StatusConflict {
		t.Fatalf("desktopEntry mobile path did not require host connection: %d", w.Code)
	}
}

func TestMobileCLIStopFromPreviousUnlock(t *testing.T) {
	s := testServer(t)
	project, _ := filepath.EvalSymlinks(t.TempDir())
	if err := core.WritePrivate(filepath.Join(s.profile, "environment.json"), map[string]string{"directory": project}); err != nil {
		t.Fatal(err)
	}
	if err := s.projects.rememberSharedProject(project); err != nil {
		t.Fatal(err)
	}
	id, turnID := uuid.NewString(), uuid.NewString()
	if _, err := s.svc.mobileCLI.create(s.profile, project, id); err != nil {
		t.Fatal(err)
	}
	record, err := s.svc.mobileCLI.record(s.profile, id)
	if err != nil {
		t.Fatal(err)
	}
	record.Turns = []core.MobileTurn{{ID: turnID, Status: "running"}}
	run, cancel := context.WithCancel(context.Background())
	defer cancel()
	s.svc.mobileCLI.active = map[string]*mobileRun{id: {record: record, cancel: cancel}}
	stop := func(reqCtx context.Context) int {
		req := httptest.NewRequest("POST", "/", strings.NewReader(`{"request_id":"`+turnID+`"}`)).WithContext(reqCtx)
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		c.Request = req
		c.Params = gin.Params{{Key: "id", Value: id}}
		s.svc.mobileStop(c)
		return w.Code
	}
	canceledCtx, cancelReq := context.WithCancel(context.Background())
	cancelReq()
	if code := stop(canceledCtx); code != http.StatusForbidden || run.Err() != nil {
		t.Fatalf("canceled request stopped active turn: HTTP %d, %v", code, run.Err())
	}
	if code := stop(context.Background()); code != http.StatusOK || run.Err() == nil {
		t.Fatalf("current request failed to stop active turn: HTTP %d, %v", code, run.Err())
	}
}
