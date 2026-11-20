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
	wrapped := wrapTmuxTerminalScript("lb-deadbeef00112233", inner)
	if !strings.Contains(wrapped, "tmux -L ladybox") || !strings.Contains(wrapped, "lb-deadbeef00112233") {
		t.Fatalf("expected wrapped tmux script, got %q", wrapped)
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
