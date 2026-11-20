package env

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/guestos"
)

func (s *Service) nativeGuestDiagnostics(ctx context.Context) ([]byte, error) {
	var data []byte
	var err error
	if s.windowsGuest != nil {
		cmd, err := guestos.WindowsRelayCommand(ctx, s.profile, "diagnostics")
		if err != nil {
			return nil, err
		}
		cmd.Stdin = strings.NewReader("{\"action\":\"read\"}\n")
		pipe, err := cmd.StdoutPipe()
		if err != nil {
			return nil, err
		}
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		data, err = io.ReadAll(io.LimitReader(pipe, (64<<10)+1))
		if err != nil || len(data) > 64<<10 {
			_ = cmd.Process.Kill()
		}
		err = errors.Join(err, cmd.Wait())
		if err != nil || len(data) > 64<<10 {
			return nil, errors.New("Windows 客机诊断记录未完整返回")
		}
	} else {
		script := s.deps.Assets.MacOSDiagnosticsPy
		if script == "" {
			return nil, errors.New("macOS guest diagnostics script missing")
		}
		command := "exec " + shellescape.QuoteCommand([]string{macCLIInstall + "/bin/python3", "-I", "-c", script})
		data, err = s.GuestControl(ctx, command, "guest-diagnostics")
		if err != nil {
			return nil, err
		}
	}
	var result struct {
		Version int    `json:"version"`
		Lines   string `json:"lines"`
	}
	if json.Unmarshal(data, &result) != nil || result.Version != 1 || len(result.Lines) > 48<<10 || strings.Count(result.Lines, "\n") > 150 {
		return nil, errors.New("客机诊断记录格式或大小无效")
	}
	return []byte(result.Lines), nil
}
