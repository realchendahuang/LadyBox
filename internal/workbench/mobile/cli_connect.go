package mobile

import (
	"context"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

var cliStartupEscape = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`)
var cliOwnedChannel = regexp.MustCompile(`Channels:server:cage(?:[❯›>]?1\.|Iamusingthisforlocaldevelopment)`)

func cliStartupText(data []byte) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return r
	}, cliStartupEscape.ReplaceAllString(string(data), ""))
}

// Cage already owns this locally generated channel and the user has granted
// access to this project. Only their two startup dialogs can be completed here.
// Tool approvals, external MCP servers and login dialogs remain untouched.
func cliStartupDialog(text, workspace string) string {
	if strings.Contains(text, "WARNING:Loadingdevelopmentchannels") &&
		cliOwnedChannel.MatchString(text) &&
		strings.Contains(text, "Iamusingthisforlocaldevelopment") {
		return "channel"
	}
	if workspace != "" && strings.Contains(strings.ToLower(text), "quicksafetycheck:isthisaprojectyoucreatedoroneyoutrust?") &&
		strings.Contains(text, cliStartupText([]byte(workspace))) &&
		strings.Contains(text, "Yes,Itrustthisfolder") {
		return "project"
	}
	return ""
}

func (s *Service) prepareCLIConnection(terminal core.TerminalHandle, id string) {
	if terminal == nil {
		return
	}
	terminal.StartCLIStartup()
	var activityCtx context.Context
	finish := func() {}
	if s.deps.Runtime != nil {
		var err error
		activityCtx, finish, err = s.deps.Runtime.BeginActivity(context.Background())
		if err != nil {
			terminal.FinishCLIStartup()
			return
		}
	} else {
		activityCtx = context.Background()
	}
	s.bg.Go(func() error {
		defer finish()
		defer terminal.FinishCLIStartup()
		ctx, cancel := context.WithTimeout(activityCtx, 45*time.Second)
		stop := context.AfterFunc(s.lifetimeContext(), cancel)
		defer func() { stop(); cancel() }()
		s.mobileCLI.mu.Lock()
		record, err := s.mobileCLI.record(s.profile(), id)
		s.mobileCLI.mu.Unlock()
		if err != nil {
			return nil
		}
		ticker := time.NewTicker(200 * time.Millisecond)
		defer ticker.Stop()
		seen := map[string]time.Time{}
		completed := map[string]bool{}
		nextCheck := time.Now()
		for {
			select {
			case <-ctx.Done():
				return nil
			case <-terminal.Done():
				return nil
			case <-ticker.C:
			}
			if time.Now().After(nextCheck) {
				var current terminalConversation
				if err := s.runCLIChannel(ctx, "view", map[string]string{"cli_id": record.CLIID, "config": record.GuestConfig, "connection": record.Connection}, &current); err != nil {
					nextCheck = time.Now().Add(time.Second)
					continue
				}
				if current.ChannelReady || current.CanSend {
					var response struct {
						OK bool `json:"ok"`
					}
					if err := s.runCLIChannel(ctx, "rpc", map[string]string{"cli_id": record.CLIID, "connection": record.Connection, "action": "resume"}, &response); err != nil || !response.OK {
						continue
					}
					return nil
				}
				if current.Active || current.ConnectionNotice != "" {
					return nil
				}
				nextCheck = time.Now().Add(time.Second)
			}
			text := cliStartupText(terminal.History())
			dialog := cliStartupDialog(text, record.GuestWorkspace)
			if dialog == "" || completed[dialog] {
				continue
			}
			if seen[dialog].IsZero() {
				seen[dialog] = time.Now()
				continue
			}
			// The CLI ignores keys during a dialog's opening guard interval.
			if time.Since(seen[dialog]) < time.Second {
				continue
			}
			input := "\r"
			if dialog == "project" && strings.Contains(text, "❯No,exit") {
				input = "\x1b[B\r"
			}
			if err := terminal.EnqueueInput(ctx, input); err != nil {
				return nil
			}
			completed[dialog] = true
		}
	})
}
