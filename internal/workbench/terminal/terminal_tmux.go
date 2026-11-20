package terminal

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const persistedTerminalsFile = "terminal-sessions.json"

type persistedTerminal struct {
	ID                  string `json:"id"`
	Title               string `json:"title"`
	Workspace           string `json:"workspace"`
	Kind                string `json:"kind"`
	ClaudeAccountID     string `json:"claude_account_id,omitempty"`
	ClaudeAccountSource string `json:"claude_account_source,omitempty"`
	TmuxSession         string `json:"tmux_session"`
}

func tmuxSessionName(id string) string {
	return "lb-" + id
}

func wrapTmuxTerminalScript(tmuxSession, innerScript string) string {
	tmuxName := shellescape.Quote(tmuxSession)
	cmd := "/bin/bash -c " + shellescape.Quote(innerScript)
	return `if command -v tmux >/dev/null 2>&1 && [ "${WS_DISABLE_TMUX:-}" != "1" ]; then ` +
		`if ! tmux -L ladybox has-session -t ` + tmuxName + ` 2>/dev/null; then ` +
		`tmux -L ladybox -f /dev/null new-session -d -s ` + tmuxName + ` -x 100 -y 30 -- ` + shellescape.Quote(cmd) + `; ` +
		`tmux -L ladybox set-option -s escape-time 10 2>/dev/null || true; ` +
		`tmux -L ladybox set-option -g status off 2>/dev/null || true; ` +
		`tmux -L ladybox set-option -g default-terminal "xterm-256color" 2>/dev/null || true; ` +
		`tmux -L ladybox set-option -g history-limit 10000 2>/dev/null || true; ` +
		`tmux -L ladybox set-option -g set-clipboard on 2>/dev/null || true; ` +
		`tmux -L ladybox set-option -g allow-passthrough on 2>/dev/null || true; ` +
		`tmux -L ladybox set-option -ga terminal-overrides ",xterm-256color:Tc" 2>/dev/null || true; ` +
		`fi; ` +
		`exec tmux -L ladybox attach-session -t ` + tmuxName + `; ` +
		`fi; ` + innerScript
}

func attachTmuxTerminalScript(tmuxSession string) string {
	return `exec tmux -L ladybox attach-session -t ` + shellescape.Quote(tmuxSession)
}

func (s *Service) persistedPath() string {
	profile := s.profile()
	if profile == "" {
		return ""
	}
	return filepath.Join(profile, persistedTerminalsFile)
}

func (s *Service) readPersistedLocked() []persistedTerminal {
	path := s.persistedPath()
	if path == "" {
		return nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var records []persistedTerminal
	if json.Unmarshal(data, &records) != nil {
		return nil
	}
	return records
}

func (s *Service) writePersistedLocked(records []persistedTerminal) {
	path := s.persistedPath()
	if path == "" {
		return
	}
	if len(records) == 0 {
		_ = os.Remove(path)
		return
	}
	_ = core.WritePrivate(path, records)
}

func (s *Service) upsertPersistedTerminal(rec persistedTerminal) {
	if rec.TmuxSession == "" {
		return
	}
	s.persistMu.Lock()
	defer s.persistMu.Unlock()
	records := s.readPersistedLocked()
	replaced := false
	for i := range records {
		if records[i].ID == rec.ID {
			records[i] = rec
			replaced = true
			break
		}
	}
	if !replaced {
		records = append(records, rec)
	}
	s.writePersistedLocked(records)
}

func (s *Service) removePersistedTerminal(id string) {
	s.persistMu.Lock()
	defer s.persistMu.Unlock()
	records := s.readPersistedLocked()
	filtered := records[:0]
	for _, rec := range records {
		if rec.ID != id {
			filtered = append(filtered, rec)
		}
	}
	s.writePersistedLocked(filtered)
}

func (s *Service) isClosing() bool {
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if closed {
		return true
	}
	return s.closing() || s.lifetimeContext().Err() != nil
}

func (s *Service) killGuestTmuxSession(tmuxSession string) {
	if tmuxSession == "" || s.deps.Guest == nil || s.isClosing() {
		return
	}
	ctx, cancel := context.WithTimeout(s.lifetimeContext(), 4*time.Second)
	defer cancel()
	_, _ = s.deps.Guest.Guest(ctx, `tmux -L ladybox kill-session -t `+shellescape.Quote(tmuxSession)+` 2>/dev/null || true`)
}

func (s *Service) checkAndPruneExitedTmuxSession(id, tmuxSession string) {
	if tmuxSession == "" || s.isClosing() {
		return
	}
	if s.deps.Guest != nil {
		ctx, cancel := context.WithTimeout(s.lifetimeContext(), 4*time.Second)
		out, err := s.deps.Guest.Guest(ctx, `if tmux -L ladybox has-session -t `+shellescape.Quote(tmuxSession)+` 2>/dev/null; then printf alive; fi`)
		cancel()
		if err == nil && strings.TrimSpace(string(out)) == "alive" {
			return
		}
	}
	s.removePersistedTerminal(id)
}

// RestorePersistedTerminals reattaches host SSH PTY sessions for surviving guest tmux terminals.
func (s *Service) RestorePersistedTerminals(ctx context.Context) {
	if s.deps.Guest == nil {
		return
	}
	s.persistMu.Lock()
	records := s.readPersistedLocked()
	s.persistMu.Unlock()
	if len(records) == 0 {
		return
	}

	queryCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := s.deps.Guest.Guest(queryCtx, `tmux -L ladybox list-sessions -F '#{session_name}' 2>/dev/null || true`)
	if err != nil {
		return
	}
	alive := make(map[string]bool)
	for _, line := range strings.Split(string(out), "\n") {
		name := strings.TrimSpace(line)
		if name != "" {
			alive[name] = true
		}
	}

	var kept []persistedTerminal
	for _, rec := range records {
		if rec.ID == "" || rec.TmuxSession == "" || !alive[rec.TmuxSession] {
			continue
		}
		kept = append(kept, rec)
		if existing := s.getSession(rec.ID); existing != nil && s.IsTerminalReady(rec.ID) {
			continue
		}
		cmd := s.deps.Guest.SSHCommand(s.lifetimeContext(), "-tt", s.deps.Guest.SSHTarget(), "--", attachTmuxTerminalScript(rec.TmuxSession))
		sel := core.ClaudeSelection{ID: rec.ClaudeAccountID}
		if rec.ClaudeAccountSource == "default" {
			sel.GuestID = "default"
		}
		idCopy := rec.ID
		tmuxCopy := rec.TmuxSession
		_, _ = s.startSessionWithID(rec.ID, rec.Title, cmd, rec.Workspace, rec.Kind, sel, tmuxCopy, func() {
			s.checkAndPruneExitedTmuxSession(idCopy, tmuxCopy)
		}, func() (core.TerminalPTY, error) {
			return startTerminal(cmd, 100, 30)
		})
	}

	s.persistMu.Lock()
	s.writePersistedLocked(kept)
	s.persistMu.Unlock()
}
