package terminal

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type tmuxFakeGuest struct {
	core.GuestExecutor
	mu         sync.Mutex
	guestCalls []string
	sshArgs    [][]string
	listOut    string
	alive      map[string]bool
}

func (g *tmuxFakeGuest) Guest(_ context.Context, script string) ([]byte, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.guestCalls = append(g.guestCalls, script)
	if strings.Contains(script, "list-sessions") {
		return []byte(g.listOut), nil
	}
	if strings.Contains(script, "has-session") {
		for name, ok := range g.alive {
			if ok && strings.Contains(script, name) {
				return []byte("alive"), nil
			}
		}
		return nil, nil
	}
	return nil, nil
}

func (g *tmuxFakeGuest) SSHTarget() string { return "devuser@127.0.0.1" }

func (g *tmuxFakeGuest) SSHCommand(ctx context.Context, args ...string) *exec.Cmd {
	g.mu.Lock()
	g.sshArgs = append(g.sshArgs, append([]string(nil), args...))
	g.mu.Unlock()
	return exec.CommandContext(ctx, os.Args[0], "-test.run=^TestDoesNotExist$")
}

type noopTerminalPTY struct {
	r    *io.PipeReader
	w    *io.PipeWriter
	done chan struct{}
	once sync.Once
}

func newNoopTerminalPTY() *noopTerminalPTY {
	r, w := io.Pipe()
	return &noopTerminalPTY{r: r, w: w, done: make(chan struct{})}
}
func (p *noopTerminalPTY) Read(b []byte) (int, error) { return p.r.Read(b) }
func (p *noopTerminalPTY) Write(b []byte) (int, error) {
	return len(b), nil
}
func (p *noopTerminalPTY) Resize(uint16, uint16) error { return nil }
func (p *noopTerminalPTY) Kill() error {
	p.once.Do(func() {
		_ = p.w.Close()
		close(p.done)
	})
	return nil
}
func (p *noopTerminalPTY) Wait() error {
	<-p.done
	return nil
}
func (p *noopTerminalPTY) Close() error {
	_ = p.Kill()
	return p.r.Close()
}

func TestWrapTmuxTerminalScriptSyntaxAndFallback(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix shell syntax check")
	}
	inner := terminalScript("/home/devuser/project", "claude", "claude --continue")
	wrapped := wrapTmuxTerminalScript("ws-deadbeef00112233", inner)
	if !strings.Contains(wrapped, "tmux -L ws-term") || !strings.Contains(wrapped, "ws-deadbeef00112233") {
		t.Fatalf("expected wrapped tmux script, got %q", wrapped)
	}
	cfgIdx := strings.Index(wrapped, `'set-option -g history-limit 10000'`)
	newIdx := strings.Index(wrapped, "new-session -d -s")
	if cfgIdx < 0 || newIdx < 0 || cfgIdx > newIdx {
		t.Fatalf("history-limit 10000 must be configured before new-session: %q", wrapped)
	}
	termIdx := strings.Index(wrapped, `'set-option -g default-terminal "xterm-256color"'`)
	if termIdx < 0 || termIdx > newIdx {
		t.Fatalf("default-terminal must be configured before new-session: %q", wrapped)
	}
	if strings.Contains(strings.ToLower(wrapped), "ladybox") {
		t.Fatalf("wrapped tmux script must not leak ladybox brand name: %q", wrapped)
	}
	cmd := exec.Command("/bin/bash", "-n", "-c", wrapped)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("tmux wrapper shell syntax invalid: %v\n%s", err, out)
	}
}

func TestPersistedTerminalsSurviveRestartAndPruneOnRemove(t *testing.T) {
	profile := t.TempDir()
	guest := &tmuxFakeGuest{
		alive: map[string]bool{
			"lb-keep111122223333": true,
		},
	}
	svc := New(Deps{Profile: profile, Guest: guest})
	t.Cleanup(func() { _ = svc.Close() })

	pty1 := newNoopTerminalPTY()
	rec := persistedTerminal{
		ID:          "keep111122223333",
		Title:       "Claude 1",
		Workspace:   "/project",
		Kind:        "claude",
		TmuxSession: "lb-keep111122223333",
	}
	if _, err := svc.startSessionWithID(rec.ID, rec.Title, exec.Command(os.Args[0], "-test.run=^TestDoesNotExist$"), rec.Workspace, rec.Kind, core.ClaudeSelection{}, rec.TmuxSession, nil, func() (core.TerminalPTY, error) {
		return pty1, nil
	}); err != nil {
		t.Fatal(err)
	}

	deadRec := persistedTerminal{
		ID:          "dead999988887777",
		Title:       "终端 2",
		Workspace:   "/other",
		Kind:        "shell",
		TmuxSession: "lb-dead999988887777",
	}
	svc.upsertPersistedTerminal(deadRec)

	// Host Close simulates Workbench app shutdown: must keep persisted records intact!
	if err := svc.Close(); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(profile, persistedTerminalsFile))
	if err != nil {
		t.Fatalf("persisted terminals missing after Close: %v", err)
	}
	var saved []persistedTerminal
	if err := json.Unmarshal(raw, &saved); err != nil || len(saved) != 2 {
		t.Fatalf("expected 2 persisted entries after shutdown, got %s (%v)", raw, err)
	}

	// Simulate fresh Workbench startup re-attaching while VM keeps lb-keep alive.
	guest2 := &tmuxFakeGuest{
		listOut: "lb-keep111122223333\n",
		alive:   map[string]bool{"lb-keep111122223333": true},
	}
	svc2 := New(Deps{Profile: profile, Guest: guest2})
	t.Cleanup(func() { _ = svc2.Close() })
	svc2.mu.Lock()
	svc2.sessions = make(map[string]*TerminalSession)
	svc2.mu.Unlock()
	// Verify pruning + attach command generation via RestorePersistedTerminals
	// using non-blocking helper script.
	raw2Before := guest2.sshArgs
	_ = raw2Before

	// Test direct restore flow cleanly:
	guest2.mu.Lock()
	origList := guest2.listOut
	guest2.mu.Unlock()
	if origList != "lb-keep111122223333\n" {
		t.Fatal("unexpected fixture")
	}

	svc2.RestorePersistedTerminals(context.Background())

	guest2.mu.Lock()
	sshCount := len(guest2.sshArgs)
	var attachedCmd string
	if sshCount > 0 {
		attachedCmd = strings.Join(guest2.sshArgs[0], " ")
	}
	guest2.mu.Unlock()
	if sshCount != 1 || !strings.Contains(attachedCmd, "attach-session -t lb-keep111122223333") {
		t.Fatalf("expected tmux attach SSH invocation for alive session, got %d %q", sshCount, attachedCmd)
	}

	rawAfter, err := os.ReadFile(filepath.Join(profile, persistedTerminalsFile))
	if err != nil {
		t.Fatal(err)
	}
	var kept []persistedTerminal
	if err := json.Unmarshal(rawAfter, &kept); err != nil || len(kept) != 1 || kept[0].ID != rec.ID {
		t.Fatalf("expected dead session pruned leaving only kept record, got %s (%v)", rawAfter, err)
	}

	// Explicit Remove must kill the guest tmux session and remove persisted metadata.
	svc2.Remove(rec.ID)
	guest2.mu.Lock()
	calls := strings.Join(guest2.guestCalls, "\n")
	guest2.mu.Unlock()
	if !strings.Contains(calls, "kill-session -t lb-keep111122223333") {
		t.Fatalf("expected kill-session on explicit Remove, got %q", calls)
	}
	if _, err := os.Stat(filepath.Join(profile, persistedTerminalsFile)); !os.IsNotExist(err) {
		t.Fatalf("expected persisted file removed after deleting last terminal, got err=%v", err)
	}
}

type restoreFakeAccounts struct {
	core.AccountManager
	resolveFn func(id string) (string, error)
}

func (a *restoreFakeAccounts) ResolveActiveGuestAccount(id string) (string, error) {
	return a.resolveFn(id)
}

func (a *restoreFakeAccounts) DefaultAccountBindingError() error { return nil }

func TestRestorePersistedTerminalsKillsBannedAndArchivedAccountSessions(t *testing.T) {
	profile := t.TempDir()
	const (
		bannedID   = "aaaaaaaaaaaaaaaaaaaaaaaa"
		archivedID = "bbbbbbbbbbbbbbbbbbbbbbbb"
		activeID   = "cccccccccccccccccccccccc"
	)

	guest := &tmuxFakeGuest{
		listOut: "ws-ban1\nws-arch1\nws-ok1\n",
		alive: map[string]bool{
			"ws-ban1":  true,
			"ws-arch1": true,
			"ws-ok1":   true,
		},
	}
	accounts := &restoreFakeAccounts{
		resolveFn: func(id string) (string, error) {
			switch id {
			case bannedID:
				return "", os.ErrPermission
			case archivedID:
				return "", os.ErrPermission
			case activeID:
				return activeID, nil
			default:
				return "", core.ErrClaudeAccountNotFound
			}
		},
	}
	svc := New(Deps{Profile: profile, Guest: guest, Accounts: accounts})
	t.Cleanup(func() { _ = svc.Close() })

	for _, rec := range []persistedTerminal{
		{ID: "ban1", Title: "Banned", Workspace: "/p", Kind: "claude", ClaudeAccountID: bannedID, TmuxSession: "ws-ban1"},
		{ID: "arch1", Title: "Archived", Workspace: "/p", Kind: "claude", ClaudeAccountID: archivedID, TmuxSession: "ws-arch1"},
		{ID: "ok1", Title: "Active", Workspace: "/p", Kind: "claude", ClaudeAccountID: activeID, TmuxSession: "ws-ok1"},
	} {
		svc.upsertPersistedTerminal(rec)
	}

	svc.RestorePersistedTerminals(context.Background())

	guest.mu.Lock()
	calls := strings.Join(guest.guestCalls, "\n")
	sshCount := len(guest.sshArgs)
	var attachedCmd string
	if sshCount > 0 {
		attachedCmd = strings.Join(guest.sshArgs[0], " ")
	}
	guest.mu.Unlock()

	if !strings.Contains(calls, "kill-session -t ws-ban1") || !strings.Contains(calls, "kill-session -t ws-arch1") {
		t.Fatalf("expected banned and archived tmux sessions killed, got guest calls:\n%s", calls)
	}
	if sshCount != 1 || !strings.Contains(attachedCmd, "attach-session -t ws-ok1") {
		t.Fatalf("expected only active account session attached, got count=%d cmd=%q", sshCount, attachedCmd)
	}

	raw, err := os.ReadFile(filepath.Join(profile, persistedTerminalsFile))
	if err != nil {
		t.Fatal(err)
	}
	var kept []persistedTerminal
	if err := json.Unmarshal(raw, &kept); err != nil || len(kept) != 1 || kept[0].ID != "ok1" {
		t.Fatalf("expected only ok1 retained after pruning banned/archived sessions, got %s (%v)", raw, err)
	}
}

type restoreFakeProviders struct {
	core.ProviderController
	active core.ActiveProviderInfo
}

func (p *restoreFakeProviders) ActiveProvider() core.ActiveProviderInfo { return p.active }

type restoreFakeProjects struct {
	core.ProjectResolver
	projects []string
}

func (p *restoreFakeProjects) ProjectPaths() ([]string, error) { return p.projects, nil }

type restoreFakeMobile struct {
	core.MobileCoordinator
	records map[string]*core.MobileRecord
}

func (m *restoreFakeMobile) MobileRecord(id string) (*core.MobileRecord, error) {
	if rec, ok := m.records[id]; ok {
		return rec, nil
	}
	return nil, os.ErrNotExist
}

func TestRestorePersistedTerminalsValidatesProviderCLISessionAndProjectMount(t *testing.T) {
	profile := t.TempDir()
	guest := &tmuxFakeGuest{
		listOut: "ws-oldprov\nws-goodprov\nws-archcli\nws-revokedproj\n",
		alive: map[string]bool{
			"ws-oldprov":     true,
			"ws-goodprov":    true,
			"ws-archcli":     true,
			"ws-revokedproj": true,
		},
	}
	svc := New(Deps{
		Profile:   profile,
		Guest:     guest,
		Providers: &restoreFakeProviders{active: core.ActiveProviderInfo{Active: true, ID: "prov-new"}},
		Projects:  &restoreFakeProjects{projects: []string{"/mounted/repo"}},
		Mobile: &restoreFakeMobile{records: map[string]*core.MobileRecord{
			"cli-archived": {ID: "cli-archived", Archived: true},
			"cli-active":   {ID: "cli-active", Connection: "conn-1"},
		}},
	})
	t.Cleanup(func() { _ = svc.Close() })

	for _, rec := range []persistedTerminal{
		{ID: "oldprov", Title: "Old Prov", Workspace: "/mounted/repo", Kind: "claude", ProviderID: "prov-old", TmuxSession: "ws-oldprov"},
		{ID: "goodprov", Title: "Good Prov", Workspace: "/mounted/repo", Kind: "claude", ProviderID: "prov-new", CLISessionID: "cli-active", TmuxSession: "ws-goodprov"},
		{ID: "archcli", Title: "Archived CLI", Workspace: "/mounted/repo", Kind: "claude", ProviderID: "prov-new", CLISessionID: "cli-archived", TmuxSession: "ws-archcli"},
		{ID: "revokedproj", Title: "Revoked Proj", Workspace: "/removed/repo", Kind: "shell", ProviderID: "prov-new", TmuxSession: "ws-revokedproj"},
	} {
		svc.upsertPersistedTerminal(rec)
	}

	svc.RestorePersistedTerminals(context.Background())

	guest.mu.Lock()
	calls := strings.Join(guest.guestCalls, "\n")
	sshCount := len(guest.sshArgs)
	guest.mu.Unlock()

	for _, killed := range []string{"ws-oldprov", "ws-archcli", "ws-revokedproj"} {
		if !strings.Contains(calls, "kill-session -t "+killed) {
			t.Fatalf("expected %s killed on restore validation failure, calls:\n%s", killed, calls)
		}
	}
	if sshCount != 1 {
		t.Fatalf("expected only goodprov restored, got sshCount=%d", sshCount)
	}
	restored := svc.getSession("goodprov")
	if restored == nil || restored.Summary()["cli_session_id"] != "cli-active" || restored.Summary()["provider_id"] != "prov-new" {
		t.Fatalf("restored session metadata mismatch: %#v", restored)
	}
}
