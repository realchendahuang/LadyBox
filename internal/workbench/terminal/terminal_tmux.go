package terminal

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	persistedTerminalsFile = "terminal-sessions.json"
	tmuxSocketName         = "ws-term"
)

type persistedTerminal struct {
	ID                   string `json:"id"`
	Title                string `json:"title"`
	Workspace            string `json:"workspace"`
	Kind                 string `json:"kind"`
	ClaudeAccountID      string `json:"claude_account_id,omitempty"`
	ClaudeAccountGuestID string `json:"claude_account_guest_id,omitempty"`
	ClaudeAccountSubject string `json:"claude_account_subject,omitempty"`
	ClaudeAccountSource  string `json:"claude_account_source,omitempty"`
	ProviderID           string `json:"provider_id,omitempty"`
	CLISessionID         string `json:"cli_session_id,omitempty"`
	TmuxSession          string `json:"tmux_session"`
}

func tmuxSessionName(id string) string {
	return "ws-" + id
}

func wrapTmuxTerminalScript(tmuxSession, innerScript string) string {
	tmuxName := shellescape.Quote(tmuxSession)
	cmd := "/bin/bash -c " + shellescape.Quote(innerScript)
	sock := shellescape.Quote(tmuxSocketName)
	// Write a minimal tmux config file before creating the first session so the
	// initial pane/window immediately receives default-terminal and history-limit 10000.
	return `if command -v tmux >/dev/null 2>&1 && [ "${WS_DISABLE_TMUX:-}" != "1" ]; then ` +
		`if ! tmux -L ` + sock + ` has-session -t ` + tmuxName + ` 2>/dev/null; then ` +
		`_ws_tmux_cfg="${XDG_RUNTIME_DIR:-/tmp}/.ws-tmux-$(id -u).conf"; ` +
		`umask 077; printf '%s\n' ` +
		`'set-option -s escape-time 10' ` +
		`'set-option -g status off' ` +
		`'set-option -g default-terminal "xterm-256color"' ` +
		`'set-option -g history-limit 10000' ` +
		`'set-option -g set-clipboard on' ` +
		`'set-option -ga terminal-overrides ",xterm-256color:Tc"' ` +
		`> "$_ws_tmux_cfg" 2>/dev/null || _ws_tmux_cfg=/dev/null; ` +
		`tmux -L ` + sock + ` -f "$_ws_tmux_cfg" new-session -d -s ` + tmuxName + ` -x 100 -y 30 -- ` + shellescape.Quote(cmd) + `; ` +
		`tmux -L ` + sock + ` set-option -s escape-time 10 2>/dev/null || true; ` +
		`tmux -L ` + sock + ` set-option -g status off 2>/dev/null || true; ` +
		`tmux -L ` + sock + ` set-option -g default-terminal "xterm-256color" 2>/dev/null || true; ` +
		`tmux -L ` + sock + ` set-option -g history-limit 10000 2>/dev/null || true; ` +
		`tmux -L ` + sock + ` set-option -t ` + tmuxName + ` default-terminal "xterm-256color" 2>/dev/null || true; ` +
		`tmux -L ` + sock + ` set-option -t ` + tmuxName + ` history-limit 10000 2>/dev/null || true; ` +
		`tmux -L ` + sock + ` set-option -g set-clipboard on 2>/dev/null || true; ` +
		`tmux -L ` + sock + ` set-option -g allow-passthrough on 2>/dev/null || true; ` +
		`tmux -L ` + sock + ` set-option -ga terminal-overrides ",xterm-256color:Tc" 2>/dev/null || true; ` +
		`fi; ` +
		`exec tmux -L ` + sock + ` attach-session -t ` + tmuxName + `; ` +
		`fi; ` + innerScript
}

func attachTmuxTerminalScript(tmuxSession string) string {
	return `exec tmux -L ` + shellescape.Quote(tmuxSocketName) + ` attach-session -t ` + shellescape.Quote(tmuxSession)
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

func (s *Service) updatePersistedCLISession(id, cliSessionID string) {
	if id == "" || cliSessionID == "" {
		return
	}
	s.persistMu.Lock()
	defer s.persistMu.Unlock()
	records := s.readPersistedLocked()
	changed := false
	for i := range records {
		if records[i].ID == id {
			records[i].CLISessionID = cliSessionID
			changed = true
			break
		}
	}
	if changed {
		s.writePersistedLocked(records)
	}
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
	_, _ = s.deps.Guest.Guest(ctx, `tmux -L `+shellescape.Quote(tmuxSocketName)+` kill-session -t `+shellescape.Quote(tmuxSession)+` 2>/dev/null || true`)
}

func (s *Service) checkAndPruneExitedTmuxSession(id, tmuxSession string) {
	if tmuxSession == "" || s.isClosing() {
		return
	}
	if s.deps.Guest != nil {
		ctx, cancel := context.WithTimeout(s.lifetimeContext(), 4*time.Second)
		out, err := s.deps.Guest.Guest(ctx, `if tmux -L `+shellescape.Quote(tmuxSocketName)+` has-session -t `+shellescape.Quote(tmuxSession)+` 2>/dev/null; then printf alive; fi`)
		cancel()
		if err == nil && strings.TrimSpace(string(out)) == "alive" {
			return
		}
	}
	s.removePersistedTerminal(id)
}

func (s *Service) isWorkspaceAuthorized(workspace string, authorized []string) bool {
	if workspace == "" {
		return true
	}
	if ws := s.workspace(); ws != "" && paths.Equal(paths.Host(workspace), paths.Host(ws)) {
		return true
	}
	for _, proj := range authorized {
		if paths.Equal(paths.Host(workspace), paths.Host(proj)) {
			return true
		}
	}
	return false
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
	out, err := s.deps.Guest.Guest(queryCtx, `tmux -L `+shellescape.Quote(tmuxSocketName)+` list-sessions -F '#{session_name}' 2>/dev/null || true`)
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

	var activeProvider core.ActiveProviderInfo
	hasProviderService := s.deps.Providers != nil
	if hasProviderService {
		activeProvider = s.deps.Providers.ActiveProvider()
	}

	var authorizedProjects []string
	checkProjects := false
	if s.deps.Projects != nil {
		if list, err := s.deps.Projects.ProjectPaths(); err == nil {
			authorizedProjects = list
			checkProjects = true
		}
	}

	pruneIDs := make(map[string]bool)
	for _, rec := range records {
		if rec.ID == "" || rec.TmuxSession == "" || !alive[rec.TmuxSession] {
			if rec.ID != "" {
				pruneIDs[rec.ID] = true
			}
			continue
		}
		// Reject sessions whose project mount has been revoked/removed.
		if checkProjects && !s.isWorkspaceAuthorized(rec.Workspace, authorizedProjects) {
			s.killGuestTmuxSession(rec.TmuxSession)
			pruneIDs[rec.ID] = true
			continue
		}
		// Enforce custom provider consistency across workbench restarts/switches.
		if hasProviderService {
			providerMismatch := false
			if rec.ProviderID != "" {
				providerMismatch = !activeProvider.Active || activeProvider.ID != rec.ProviderID
			} else if rec.Kind == "claude" && rec.ClaudeAccountID == "" && rec.ClaudeAccountSource == "" && activeProvider.Active {
				providerMismatch = true
			}
			if providerMismatch {
				s.killGuestTmuxSession(rec.TmuxSession)
				pruneIDs[rec.ID] = true
				continue
			}
		}
		// Enforce mobile/CLI conversation validity when linked to a CLI session.
		var mobileConnID string
		if rec.CLISessionID != "" && s.deps.Mobile != nil {
			mobileRec, mErr := s.deps.Mobile.MobileRecord(rec.CLISessionID)
			if mErr != nil || mobileRec == nil || mobileRec.Archived || mobileRec.Deleted {
				s.killGuestTmuxSession(rec.TmuxSession)
				pruneIDs[rec.ID] = true
				continue
			}
			mobileConnID = mobileRec.Connection
		}
		// Enforce account lifecycle (not banned/archived/removed) and explicit
		// account-to-exit-node binding before reattaching surviving tmux sessions
		// so a restarted workbench never resumes an ineligible account or mismatched exit.
		if s.deps.Accounts != nil {
			var bindErr error
			if rec.ClaudeAccountID != "" {
				_, bindErr = s.deps.Accounts.ResolveActiveGuestAccount(rec.ClaudeAccountID)
			} else if rec.ClaudeAccountSource == "default" {
				bindErr = s.deps.Accounts.DefaultAccountBindingError()
			}
			if bindErr != nil {
				s.killGuestTmuxSession(rec.TmuxSession)
				pruneIDs[rec.ID] = true
				continue
			}
		}
		if existing := s.getSession(rec.ID); existing != nil && s.IsTerminalReady(rec.ID) {
			continue
		}
		cmd := s.deps.Guest.SSHCommand(s.lifetimeContext(), "-tt", s.deps.Guest.SSHTarget(), "--", attachTmuxTerminalScript(rec.TmuxSession))
		sel := core.ClaudeSelection{
			ID:      rec.ClaudeAccountID,
			GuestID: rec.ClaudeAccountGuestID,
			Subject: rec.ClaudeAccountSubject,
		}
		if sel.GuestID == "" && rec.ClaudeAccountSource == "default" {
			sel.GuestID = "default"
		}
		// Pass nil finished callback because startSessionWithID already hooks
		// checkAndPruneExitedTmuxSession for all tmux-backed sessions.
		restored, _ := s.startSessionWithMetadata(rec.ID, rec.Title, cmd, rec.Workspace, rec.Kind, sel, rec.ProviderID, rec.CLISessionID, rec.TmuxSession, nil, func() (core.TerminalPTY, error) {
			return startTerminal(cmd, 100, 30)
		})
		if restored != nil && rec.CLISessionID != "" {
			restored.SetConversation(rec.CLISessionID, mobileConnID)
		}
	}

	if len(pruneIDs) > 0 {
		s.persistMu.Lock()
		current := s.readPersistedLocked()
		filtered := current[:0]
		for _, rec := range current {
			if !pruneIDs[rec.ID] {
				filtered = append(filtered, rec)
			}
		}
		s.writePersistedLocked(filtered)
		s.persistMu.Unlock()
	}
}
