package mobile

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf16"

	"al.essio.dev/pkg/shellescape"
	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func terminalScriptForTest(workspace, kind, command string) string {
	prefix := "cd " + shellescape.Quote(workspace) + " && exec env TERM=xterm-256color COLORTERM=truecolor WORKBENCH_TERMINAL=1 "
	if kind != "claude" {
		return prefix + "bash -l"
	}
	return prefix + "WS_TERMINAL_COMMAND=" + shellescape.Quote(command) + " bash -lic " + shellescape.Quote("eval \"$WS_TERMINAL_COMMAND\"; unset WS_TERMINAL_COMMAND; exec bash -il")
}

func wireTerminalPTYLauncher(t *testing.T, s *testHarness) {
	t.Helper()
	s.terminals.createHook = func(input core.TerminalRequest) (core.TerminalHandle, error) {
		if input.Kind == "claude" && input.SharedID != "" {
			s.svc.mobileCLI.mu.Lock()
			rec, err := s.svc.mobileCLI.record(s.profile, input.SharedID)
			s.svc.mobileCLI.mu.Unlock()
			if err == nil && rec.TerminalID != "" {
				if existing := s.terminals.GetTerminal(rec.TerminalID); existing != nil && existing.OwnsConversation() {
					return existing, nil
				}
			}
		}
		script, rec, err := s.svc.PrepareTerminalConversation(input.Workspace, core.ClaudeSelection{}, input.SharedID)
		if err != nil {
			return nil, err
		}
		cmd := s.guest.SSHCommand(s.runtime.LifetimeContext(), "-tt", s.guest.SSHTarget(), "--", script)
		sess, err := startTestPTYSession(s, cmd, input.Workspace, input.Kind)
		if err != nil {
			return nil, err
		}
		sess.SetConversation(rec.ID, rec.Connection)
		if err := s.svc.SaveMobileRecordTerminalID(rec.ID, sess.ID()); err != nil {
			s.terminals.Remove(sess.ID())
			return nil, err
		}
		s.svc.PrepareCLIConnection(sess, rec.ID)
		return sess, nil
	}
}

func TestCLIChannelProtocol(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}
	cmd := exec.Command(python, "-I", "../cli_channel_test.py")
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("channel protocol: %v\n%s", err, output)
	}
}

func TestCLIChannelCommandStaysBounded(t *testing.T) {
	s := testServer(t)
	// Keep embedded command payload compact enough for login-shell quoting and SSH transport.
	command := s.svc.cliChannelCommand("launch", `{"id":"`+uuid.NewString()+`","prefix":["claude"]}`)
	t.Logf("embedded command: %d UTF-16 units", len(utf16.Encode([]rune(command))))
	if size := len(utf16.Encode([]rune(command))); size > 16000 {
		t.Fatalf("channel command uses %d UTF-16 units", size)
	}
}

func TestSharedSendReceiptSurvivesReadFailure(t *testing.T) {
	s, id, project := metadataFixture(t)
	home := t.TempDir()
	mobileTestSSH(t, s, home, []string{"HOME=" + home, "PATH=/usr/bin:/bin:/usr/local/bin"})
	record, err := s.svc.mobileCLI.record(s.profile, id)
	if err != nil {
		t.Fatal(err)
	}
	record.Terminal = true
	record.Connection = uuid.NewString()
	record.GuestWorkspace = core.GuestPath(project)
	if err = core.WritePrivate(mobileRecordPath(s.profile, id), record); err != nil {
		t.Fatal(err)
	}
	assets := loadEmbeddedAssetsForTest(t)
	sum := sha256.Sum256([]byte(assets.CLIChannelPy + assets.CLIChannelResumeMD + assets.ClaudeAccountResumeMD))
	helper := filepath.Join(home, ".local/share/workbench/cli-channel-code", fmt.Sprintf("%x.py", sum))
	if err = os.MkdirAll(filepath.Dir(helper), 0700); err != nil {
		t.Fatal(err)
	}
	code := "import json,sys\nrequest=json.load(sys.stdin)\nif sys.argv[1]=='rpc': print(json.dumps({'ok':True}))\nelse: sys.exit(3)\n"
	if err = os.WriteFile(helper, []byte(code), 0600); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	requestID := uuid.NewString()
	view, err := s.svc.terminalConversationAction(ctx, id, map[string]any{"action": "send", "request_id": requestID, "text": "accepted message"})
	if err != nil || view.AcknowledgedRequestID != requestID {
		t.Fatalf("admitted send lost its receipt: %#v %v", view, err)
	}
	if len(view.Turns) != len(record.Turns)+1 || view.Turns[len(view.Turns)-1].Text != "" || view.Turns[len(view.Turns)-1].Status != "queued" {
		t.Fatal("receipt did not preserve the accepted message without inventing a reply")
	}
}

func TestSessionCatalogActivity(t *testing.T) {
	s, id, project := metadataFixture(t)
	record, err := s.svc.mobileCLI.record(s.profile, id)
	if err != nil {
		t.Fatal(err)
	}
	record.Terminal = true
	record.Active = true
	if err := core.WritePrivate(mobileRecordPath(s.profile, id), record); err != nil {
		t.Fatal(err)
	}
	s.svc.mobileCLI.catalog = nil
	list, err := s.svc.mobileCLI.summaries(s.profile, map[string]bool{project: true}, false)
	if err != nil || len(list) != 1 || !list[0].Active {
		t.Fatal("catalog lost task activity", list, err)
	}
	record.Terminal = false
	record.Active = false
	record.Turns = []core.MobileTurn{{Status: "running"}}
	s.svc.mobileCLI.active = map[string]*mobileRun{id: {record: record}}
	list, err = s.svc.mobileCLI.summaries(s.profile, map[string]bool{project: true}, false)
	if err != nil || !list[0].Active {
		t.Fatal("mobile turn activity missing", list, err)
	}
	record.Turns[0].Status = "completed"
	list, err = s.svc.mobileCLI.summaries(s.profile, map[string]bool{project: true}, false)
	if err != nil || list[0].Active {
		t.Fatal("completed turn stayed active", list, err)
	}
}

func TestImportedCLIUUIDIsIndependentOfPublicSessionID(t *testing.T) {
	profile, id := t.TempDir(), uuid.NewString()
	record := &core.MobileRecord{
		MobileSession: core.MobileSession{MobileSummary: core.MobileSummary{ID: id, Workspace: "/project"}, Turns: []core.MobileTurn{}},
		CLIID:         "c4cbf880-92e8-11f1-8596-0242ac120002",
		Terminal:      true,
	}
	if err := core.WritePrivate(mobileRecordPath(profile, id), record); err != nil {
		t.Fatal(err)
	}
	var store mobileCLIStore
	if _, err := store.record(profile, id); err != nil {
		t.Fatal(err)
	}
	if core.ValidMobileID(record.CLIID) {
		t.Fatal("CLI identity widened the client creation contract")
	}
}

func TestArchivedCLIHistoryIsNotRediscovered(t *testing.T) {
	s, id, project := metadataFixture(t)
	home, _ := filepath.EvalSymlinks(t.TempDir())
	bin := filepath.Join(home, "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	cli := "#!/bin/sh\n[ \"$#\" -eq 2 ] && [ \"$1\" = agents ] && [ \"$2\" = --json ] || exit 64\nprintf '[]\\n'\n"
	if err := os.WriteFile(filepath.Join(bin, "claude"), []byte(cli), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".bash_profile"), []byte("export PATH="+shellescape.Quote(bin)+":/usr/bin:/bin\n"), 0600); err != nil {
		t.Fatal(err)
	}
	mobileTestSSH(t, s, home, []string{"HOME=" + home, "PATH=" + bin + ":/usr/bin:/bin", "CLAUDE_CONFIG_DIR=" + filepath.Join(home, ".claude")})
	record, err := s.svc.mobileCLI.record(s.profile, id)
	if err != nil {
		t.Fatal(err)
	}
	history := filepath.Join(home, ".claude", "projects", "fixture", record.CLIID+".jsonl")
	if err := os.MkdirAll(filepath.Dir(history), 0700); err != nil {
		t.Fatal(err)
	}
	row, _ := json.Marshal(map[string]any{"cwd": core.GuestPath(project), "type": "user", "uuid": uuid.NewString(), "message": map[string]string{"content": "guest title"}})
	if err := os.WriteFile(history, append(row, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.svc.mobileCLI.summaries(s.profile, map[string]bool{project: true}, false); err != nil {
		t.Fatal(err)
	}
	s.runtime.SetReady(true)
	if err := s.svc.discoverTerminalConversations(context.Background(), []string{project}); err != nil {
		t.Fatal(err)
	}
	if w := request(s, "POST", "/api/cli/sessions/"+id+"/metadata", s.runtime.Origin(), `{"title":"保留用户命名","pinned":true}`, true); w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	if err := s.svc.discoverTerminalConversations(context.Background(), []string{project}); err != nil {
		t.Fatal(err)
	}
	list, _ := s.svc.mobileCLI.summaries(s.profile, map[string]bool{project: true}, false)
	if len(list) != 1 || list[0].Title != "保留用户命名" || !list[0].Pinned {
		t.Fatal("discovery overwrote metadata", list)
	}
	if err := s.svc.setSessionArchived(id, true, nil); err != nil {
		t.Fatal(err)
	}
	s.svc.mobileCLI = mobileCLIStore{}
	if _, err := s.svc.mobileCLI.summaries(s.profile, map[string]bool{project: true}, false); err != nil {
		t.Fatal(err)
	}
	if err := s.svc.discoverTerminalConversations(context.Background(), []string{project}); err != nil {
		t.Fatal(err)
	}
	list, _ = s.svc.mobileCLI.summaries(s.profile, map[string]bool{project: true}, false)
	if len(list) != 0 {
		t.Fatal("guest history resurrected deleted entry", list)
	}
	if _, err := os.Stat(history); err != nil {
		t.Fatal("CLI history was removed", err)
	}
}

func TestDiscoveryRunningStateUpdatesCatalogAndClearsMissingHistory(t *testing.T) {
	s, id, project := metadataFixture(t)
	home, _ := filepath.EvalSymlinks(t.TempDir())
	mobileTestSSH(t, s, home, []string{"HOME=" + home, "PATH=/usr/bin:/bin:/usr/local/bin"})
	record, err := s.svc.mobileCLI.record(s.profile, id)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.svc.mobileCLI.summaries(s.profile, map[string]bool{project: true}, false); err != nil {
		t.Fatal(err)
	}
	observation := filepath.Join(home, "observation.json")
	assets := loadEmbeddedAssetsForTest(t)
	sum := sha256.Sum256([]byte(assets.CLIChannelPy + assets.CLIChannelResumeMD + assets.ClaudeAccountResumeMD))
	helper := filepath.Join(home, ".local/share/workbench/cli-channel-code", fmt.Sprintf("%x.py", sum))
	if err := os.MkdirAll(filepath.Dir(helper), 0700); err != nil {
		t.Fatal(err)
	}
	code := fmt.Sprintf("import json,sys\njson.load(sys.stdin)\nprint(open(%q).read())\n", observation)
	if err := os.WriteFile(helper, []byte(code), 0600); err != nil {
		t.Fatal(err)
	}
	s.runtime.SetReady(true)
	for _, phase := range []struct{ present, running bool }{
		{true, true}, {true, false}, {true, true}, {false, false},
	} {
		found := []terminalConversation{}
		if phase.present {
			found = append(found, terminalConversation{CLIID: record.CLIID, Workspace: core.GuestPath(project), Config: filepath.Join(home, ".claude"), Running: phase.running})
		}
		if err := core.WritePrivate(observation, found); err != nil {
			t.Fatal(err)
		}
		if err := s.svc.discoverTerminalConversations(context.Background(), []string{project}); err != nil {
			t.Fatal(err)
		}
		list, err := s.svc.mobileCLI.summaries(s.profile, map[string]bool{project: true}, false)
		if err != nil || len(list) != 1 || list[0].Running != phase.running {
			t.Fatalf("phase %+v: summaries = %+v, error = %v", phase, list, err)
		}
	}
}

func sharedCLIWorkbench(t *testing.T) (*testHarness, string, *atomic.Bool) {
	t.Helper()
	binary, flags := os.Getenv("CAGE_TEST_CLAUDE_CLI"), os.Getenv("CAGE_TEST_CHANNEL_FEATURES")
	if !filepath.IsAbs(binary) || !filepath.IsAbs(flags) {
		t.Skip("set CAGE_TEST_CLAUDE_CLI and CAGE_TEST_CHANNEL_FEATURES for the isolated interactive CLI test")
	}
	features, err := os.ReadFile(flags)
	if err != nil {
		t.Fatal(err)
	}
	var booleans map[string]bool
	if err := json.Unmarshal(features, &booleans); err != nil {
		t.Fatal(err)
	}
	s := testServer(t)
	wireTerminalPTYLauncher(t, s)
	home, _ := filepath.EvalSymlinks(t.TempDir())
	project, _ := filepath.EvalSymlinks(t.TempDir())
	s.runtime.SetReady(true)
	s.prefs.SetClientWorkspace(project)
	if err := core.WritePrivate(filepath.Join(s.profile, "environment.json"), map[string]string{"directory": project}); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(home, "bin")
	if err := os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	actual, _ := filepath.EvalSymlinks(binary)
	personal, _ := os.UserHomeDir()
	quote := func(value string) string { b, _ := json.Marshal(value); return string(b) }
	policy := "(version 1)(allow default)(deny mach-lookup)(deny file-read-data (subpath " + quote(personal) + ") (subpath \"/Library/Keychains\"))(allow file-read* (literal " + quote(actual) + "))(deny network-outbound)(allow network-outbound (remote ip \"localhost:*\"))"
	debug := filepath.Join(home, "cli-debug.log")
	t.Cleanup(func() {
		if t.Failed() {
			if data, err := os.ReadFile(debug); err == nil {
				if len(data) > 16000 {
					data = data[len(data)-16000:]
				}
				t.Log(string(data))
			}
		}
	})
	shim := "#!/bin/sh\nexec /usr/bin/sandbox-exec -p " + shellescape.Quote(policy) + " " + shellescape.Quote(actual) + " --debug-file " + shellescape.Quote(debug) + " --model sonnet --permission-mode manual \"$@\"\n"
	if err := os.WriteFile(filepath.Join(bin, "claude"), []byte(shim), 0700); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(t.Name(), "CCS") {
		if err := os.WriteFile(filepath.Join(bin, "ccs"), []byte("#!/bin/sh\n[ \"$1\" = cage-fixture ] || exit 1\nshift\nexec claude \"$@\"\n"), 0700); err != nil {
			t.Fatal(err)
		}
		s.prefs.mu.Lock()
		s.prefs.prefs.ClaudeTerminalCommand = "ccs cage-fixture"
		s.prefs.mu.Unlock()
	}
	if err := os.WriteFile(filepath.Join(home, ".bash_profile"), []byte("export PATH="+shellescape.Quote(bin)+":/usr/bin:/bin\n"), 0600); err != nil {
		t.Fatal(err)
	}
	key := "sk-ant-local-channel-test"
	config := map[string]any{
		"hasCompletedOnboarding": true, "theme": "dark", "cachedGrowthBookFeatures": booleans,
		"cachedGrowthBookFeaturesAt": time.Now().UnixMilli(),
		"customApiKeyResponses":      map[string]any{"approved": []string{key[len(key)-20:]}, "rejected": []string{}},
		"projects":                   map[string]any{project: map[string]bool{"hasTrustDialogAccepted": true}},
	}
	for _, path := range []string{filepath.Join(home, ".claude.json"), filepath.Join(home, ".claude", ".claude.json")} {
		if err := core.WritePrivate(path, config); err != nil {
			t.Fatal(err)
		}
	}
	var resumed atomic.Bool
	model := mobileTestModel(t, &resumed)
	t.Cleanup(model.Close)
	mobileTestSSH(t, s, home, []string{
		"HOME=" + home, "PATH=" + bin + ":/usr/bin:/bin", "CLAUDE_CONFIG_DIR=" + filepath.Join(home, ".claude"),
		"ANTHROPIC_API_KEY=" + key, "ANTHROPIC_BASE_URL=" + model.URL, "DISABLE_AUTOUPDATER=1", "TERM=xterm-256color",
		"HTTPS_PROXY=http://127.0.0.1:1", "HTTP_PROXY=http://127.0.0.1:1", "NO_PROXY=127.0.0.1,localhost",
	})
	t.Cleanup(func() {
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			output, _ := exec.Command("pgrep", "-f", regexp.QuoteMeta(home)).Output()
			if len(strings.TrimSpace(string(output))) == 0 {
				return
			}
			for _, value := range strings.Fields(string(output)) {
				pid, err := strconv.Atoi(value)
				if err == nil && pid > 0 {
					child, _ := os.FindProcess(pid)
					_ = child.Kill()
					_ = child.Release()
				}
			}
			time.Sleep(30 * time.Millisecond)
		}
		t.Error("isolated CLI children did not exit")
	})
	t.Cleanup(s.terminals.CloseAll)
	return s, project, &resumed
}

func TestFailedLegacyMobileSessionOpensOnDesktop(t *testing.T) {
	s, project, _ := sharedCLIWorkbench(t)
	id := uuid.NewString()
	if _, err := s.svc.mobileCLI.create(s.profile, project, id); err != nil {
		t.Fatal(err)
	}
	record, err := s.svc.mobileCLI.record(s.profile, id)
	if err != nil {
		t.Fatal(err)
	}
	record.Launcher = "claude"
	record.Turns = []core.MobileTurn{{ID: uuid.NewString(), Prompt: "original failed message", Status: "failed", Error: "preflight failed"}}
	if err := core.WritePrivate(mobileRecordPath(s.profile, id), record); err != nil {
		t.Fatal(err)
	}
	w := request(s, "POST", "/api/cli/sessions/"+id+"/open", s.runtime.Origin(), "{}", true)
	if w.Code != 200 {
		t.Fatal(w.Code, w.Body.String())
	}
	deadline := time.Now().Add(25 * time.Second)
	for {
		w = request(s, "GET", "/api/cli/sessions/"+id, s.runtime.Origin(), "", true)
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body.String())
		}
		var view core.MobileSession
		if err := json.Unmarshal(w.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		if view.CanSend != nil && *view.CanSend {
			if len(view.Turns) != 1 || view.Turns[0].Error != "preflight failed" {
				t.Fatalf("cached failure lost: %#v", view)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("failed legacy session never became usable: %#v", view)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func TestImportAndResumeDesktopConversation(t *testing.T) {
	s, project, resumed := sharedCLIWorkbench(t)
	originalLauncher := s.prefs.ClaudeTerminalCommand()
	cmd := s.guest.SSHCommand(s.runtime.LifetimeContext(), "-tt", s.guest.SSHTarget(), "--", terminalScriptForTest(core.GuestPath(project), "claude", "claude"))
	original, err := startTestPTYSession(s, cmd, project, "claude")
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(60 * time.Second)
	strip := regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]|\s+`)
	waitScreen := func(terminal interface{ History() []byte }, phrase string) {
		t.Helper()
		var text string
		for time.Now().Before(deadline) {
			text = strip.ReplaceAllString(string(terminal.History()), "")
			if strings.Contains(text, phrase) {
				return
			}
			time.Sleep(50 * time.Millisecond)
		}
		if len(text) > 6000 {
			text = text[len(text)-6000:]
		}
		t.Fatalf("terminal did not show %q: %s", phrase, text)
	}
	waitScreen(original, "manualmodeon")
	_ = original.EnqueueInput(context.Background(), "initial mobile prompt\r")
	waitScreen(original, "Doyouwanttoproceed?")
	waitScreen(original, "Tabtoamend")
	time.Sleep(700 * time.Millisecond)
	_ = original.EnqueueInput(context.Background(), "1\r")
	waitScreen(original, "isolatedtoolcompleted")
	var catalog struct {
		Sessions []core.MobileSummary `json:"sessions"`
	}
	for time.Now().Before(deadline) {
		response := request(s, "GET", "/api/cli/sessions", s.runtime.Origin(), "", true)
		if response.Code != 200 {
			t.Fatal(response.Code, response.Body.String())
		}
		if err := json.Unmarshal(response.Body.Bytes(), &catalog); err != nil {
			t.Fatal(err)
		}
		if len(catalog.Sessions) == 1 {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if len(catalog.Sessions) != 1 {
		t.Fatal("desktop history was not discovered")
	}
	id := catalog.Sessions[0].ID
	path := "/api/cli/sessions/" + id
	before := request(s, "GET", path, s.runtime.Origin(), "", true)
	var view core.MobileSession
	if before.Code != 200 || json.Unmarshal(before.Body.Bytes(), &view) != nil || len(view.Turns) != 1 || view.CanSend == nil || *view.CanSend {
		t.Fatalf("unexpected imported history: %s", before.Body.String())
	}
	if response := request(s, "POST", path+"/open", s.runtime.Origin(), "{}", true); response.Code != 409 {
		t.Fatal("opened a second live process for the same CLI history", response.Code)
	}
	var opened bool
	for time.Now().Before(deadline) {
		response := request(s, "POST", path+"/open", s.runtime.Origin(), `{"automatic":true}`, true)
		if response.Code == 200 {
			opened = true
			break
		}
		if response.Code != 409 {
			t.Fatal(response.Code, response.Body.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !opened {
		output := strip.ReplaceAllString(string(original.History()), "")
		t.Fatalf("original CLI did not exit: %s", output)
	}
	s.svc.mobileCLI.mu.Lock()
	record, err := s.svc.mobileCLI.record(s.profile, id)
	cliID, config := record.CLIID, record.GuestConfig
	s.svc.mobileCLI.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	terminal := s.terminals.GetTerminal(record.TerminalID)
	if terminal == nil || terminal == original {
		t.Fatal("history did not open in a shared terminal")
	}
	for time.Now().Before(deadline) {
		response := request(s, "GET", path, s.runtime.Origin(), "", true)
		if response.Code == 200 && json.Unmarshal(response.Body.Bytes(), &view) == nil && view.CanSend != nil && *view.CanSend {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err := terminal.EnqueueInput(context.Background(), "follow-up\r"); err != nil {
		t.Fatal(err)
	}
	waitScreen(terminal, "isolatedcontinuation")
	if !resumed.Load() {
		t.Fatal("resumed CLI lost the desktop context")
	}
	mutate := func(route string, body string) {
		t.Helper()
		response := request(s, "POST", route, s.runtime.Origin(), body, true)
		if response.Code != 200 {
			t.Fatalf("%s: %d %s", route, response.Code, response.Body.String())
		}
	}
	mutate(path+"/archive", `{}`)
	if len(s.terminals.TerminalSnapshots()) != 0 {
		t.Fatal("archive kept its terminal open")
	}
	mutate(path+"/restore", `{}`)
	s.prefs.mu.Lock()
	s.prefs.prefs.ClaudeTerminalCommand = "ccs changed"
	s.prefs.mu.Unlock()
	if response := request(s, "POST", path+"/open", s.runtime.Origin(), `{"automatic":true}`, true); response.Code != 422 || len(s.terminals.TerminalSnapshots()) != 0 {
		t.Fatal("changed launcher created a terminal during automatic resume", response.Code)
	}
	s.prefs.mu.Lock()
	s.prefs.prefs.ClaudeTerminalCommand = originalLauncher
	s.prefs.mu.Unlock()
	mutate(path+"/archive", `{}`)
	purged := false
	for attempt := 0; attempt < 20; attempt++ {
		response := request(s, "POST", path+"/purge", s.runtime.Origin(), `{"confirm":true}`, true)
		if response.Code == 200 {
			purged = true
			break
		}
		if attempt == 19 {
			t.Fatal(response.Code, response.Body.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !purged {
		t.Fatal("purge did not complete")
	}
	var removed terminalConversation
	if err := s.svc.runCLIChannel(context.Background(), "view", map[string]string{"cli_id": cliID, "config": config}, &removed); err != nil || removed.HasHistory || len(removed.Turns) != 0 {
		t.Fatal("purge retained the CLI transcript", err)
	}
	if response := request(s, "POST", path+"/restore", s.runtime.Origin(), `{}`, true); response.Code != 404 {
		t.Fatal("purged history was restored", response.Code)
	}
}

func TestSharedTerminalStartupBrowser(t *testing.T) {
	if os.Getenv("CAGE_TEST_CHANNEL_BROWSER") == "" {
		t.Skip("set browser and isolated CLI fixture inputs")
	}
	s, project, _ := sharedCLIWorkbench(t)
	server := httptest.NewServer(s.handler())
	defer server.Close()
	s.runtime.SetOrigin(server.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	input, _ := json.Marshal(map[string]string{"origin": s.runtime.Origin(), "cookie": s.auth.CookieName(), "session": s.auth.session, "project": project})
	driver := exec.CommandContext(ctx, "node", "../../../ui/scripts/terminal-startup-live-smoke.mjs")
	driver.Stdin = strings.NewReader(string(input))
	if output, err := driver.CombinedOutput(); err != nil {
		t.Fatalf("startup browser: %v\n%s", err, output)
	} else {
		t.Log(string(output))
	}
}

func TestPackCLIChannelAssetsBundleHashMatchesDecompressedGzip(t *testing.T) {
	assets := loadEmbeddedAssetsForTest(t)
	_, bundleSum, _, gzBytes := packCLIChannelAssets(assets)
	zr, err := gzip.NewReader(bytes.NewReader(gzBytes))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	defer zr.Close()
	unpacked, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("read unpacked bundle: %v", err)
	}
	want := sha256.Sum256(unpacked)
	if bundleSum != want {
		t.Fatalf("bundleSum=%s != sha256(unpacked)=%s", hex.EncodeToString(bundleSum[:]), hex.EncodeToString(want[:]))
	}
	if parts := strings.Split(string(unpacked), "\x00"); len(parts) != 3 {
		t.Fatalf("expected 3 NUL-delimited bundle parts, got %d", len(parts))
	}
}
