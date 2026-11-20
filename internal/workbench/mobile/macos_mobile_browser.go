package mobile

import (
	"context"
	"os/exec"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func (s *Service) macOSPhoneBrowserClient(parent context.Context) core.NativeBrowserClient {
	if s.deps.Browser == nil {
		return nil
	}
	return s.deps.Browser.NewMacOSPhoneBrowser(parent, func(ctx context.Context) (*exec.Cmd, error) {
		const base = "/usr/local/libexec/ws-workbench-browser-4.145.0-pw1.65.0/"
		cfgPath := ""
		if s.deps.Runtime != nil {
			cfgPath = s.deps.Runtime.ConfigPath()
		}
		configuration, err := core.LoadConfig(cfgPath)
		if err != nil {
			return nil, err
		}
		if s.deps.Guest == nil {
			return nil, core.ErrTerminalNotReady
		}
		command := "exec " + shellescape.QuoteCommand([]string{
			"env",
			"LANG=" + configuration.Locale,
			"LC_ALL=" + configuration.Locale,
			base + "editor/lib/node",
			base + "controller/macos-phone-browser.mjs",
		})
		return s.deps.Guest.MacOSSSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", command), nil
	})
}
