package mobile

import (
	"context"
	"errors"
	"os/exec"
	"slices"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/cliconversation"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) mobileAuthorized(ctx context.Context) bool {
	if s.deps.Runtime != nil && s.deps.Runtime.LifetimeContext().Err() != nil {
		return false
	}
	return s.lifetimeContext().Err() == nil && (ctx == nil || ctx.Err() == nil)
}

func (s *Service) mobileRunner(prefix []string) cliconversation.Runner {
	supervisor := s.deps.Assets.MobileCLISupervisorPy
	return cliconversation.Runner{
		SupervisedStdin: true,
		Command: func(ctx context.Context, workspace string, args []string) (*exec.Cmd, error) {
			if s.deps.Projects == nil || s.deps.Guest == nil {
				return nil, core.ErrTerminalNotReady
			}
			directories, err := s.deps.Projects.ProjectAdditionalDirectories(workspace)
			if err != nil {
				return nil, err
			}
			args = slices.Clone(args)
			for _, directory := range directories {
				args = append(args, "--add-dir", directory)
			}
			// The login shell supplies the guest's PATH and Claude provider configuration.
			// Shell startup output goes to stderr so stdout contains only CLI JSON.
			guestWS := s.cliWorkspace(workspace)
			login := `exec 3>&1 1>&2; exec /bin/bash -lc ` + shellescape.Quote(`exec 1>&3 3>&-; cd -- "$1" && shift && exec "$@"`) + ` "$0" "$@"`
			argv := []string{"/usr/bin/python3", "-I", "-c", supervisor, guestWS, "/bin/bash", "-c",
				login, "mobile-cli", guestWS}
			argv = append(argv, s.mobileIdentityCommand(prefix, args)...)
			command := "exec " + shellescape.QuoteCommand(argv)
			return s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", command), nil
		},
	}
}

// prepareMobileLaunch runs with the environment operation lock held. The mobile
// request selects only a previously granted workspace. Account identity and the
// launcher are fixed on the first accepted turn, including subsequent resumes.
func (s *Service) prepareMobileLaunch(record *core.MobileRecord) (core.ClaudeSelection, string, cliconversation.Runner, error) {
	var empty cliconversation.Runner
	configured := ""
	if s.deps.Prefs != nil {
		configured = s.deps.Prefs.ClaudeTerminalCommand()
	}
	update := s.deps.Runtime != nil && s.deps.Runtime.IsGuestUpdateRequired()
	busy := s.deps.Jobs != nil && s.deps.Jobs.Busy()
	if !s.isReadyAndOpen() || s.deps.Runtime == nil || !s.deps.Runtime.IsVMRunning() || busy {
		return core.ClaudeSelection{}, "", empty, core.ErrTerminalNotReady
	}
	if s.deps.Providers != nil {
		if activeProv := s.deps.Providers.ActiveProvider(); activeProv.Active {
			label := activeProv.Name
			if label == "" {
				label = activeProv.ID
			}
			return core.ClaudeSelection{}, "", empty, errors.New("当前正在使用自定义模型供应商（" + label + "），手机端会话暂不支持直接调度自定义供应商；为防止误消耗官方订阅额度或触发跨出口风险，请先切回官方 Claude 订阅后再发起对话")
		}
	}
	if s.deps.Projects == nil {
		return core.ClaudeSelection{}, "", empty, core.ErrTerminalNotReady
	}
	if _, err := s.deps.Projects.ConnectProject(record.Workspace, false); err != nil {
		return core.ClaudeSelection{}, "", empty, err
	}
	selection, launcher := record.Account, record.Launcher
	if launcher == "" {
		launcher = configured
		if s.deps.Accounts == nil {
			return selection, "", empty, core.ErrTerminalNotReady
		}
		var err error
		selection, err = s.deps.Accounts.SelectTerminalClaudeAccount(launcher, "", false, record.Workspace)
		if err != nil {
			return selection, "", empty, err
		}
		// An existing default subscription can use the same guest-side subject
		// check as a registered account, without enrolling it in scheduling.
		if launcher == "claude" && selection.ID == "" && !update {
			if subject := s.deps.Accounts.DefaultClaudeSubject(s.lifetimeContext()); subject != "" {
				selection = core.ClaudeSelection{GuestID: "default", Subject: subject}
			}
		}
	} else if launcher != configured {
		return selection, "", empty, errors.New("主机已更改 Claude 启动命令。请恢复原配置或新建会话")
	}
	if selection.ID != "" {
		if update {
			return selection, "", empty, core.ErrGuestUpdateRequired
		}
		if s.deps.Accounts == nil {
			return selection, "", empty, core.ErrTerminalNotReady
		}
		if err := s.deps.Accounts.ValidateClaudeSelection(selection); err != nil {
			return selection, "", empty, err
		}
		if s.deps.Terminals != nil {
			if _, err := s.deps.Terminals.ExistingClaudeLogin(selection.ID, false); err != nil {
				return selection, "", empty, err
			}
		}
	}
	prefix, err := core.MobileLaunchArgs(launcher, selection)
	return selection, launcher, s.mobileRunner(prefix), err
}

func findMobileTurn(record *core.MobileRecord, id string) *core.MobileTurn {
	for i := range record.Turns {
		if record.Turns[i].ID == id {
			return &record.Turns[i]
		}
	}
	return nil
}
