package projects

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestos"
)

// CheckMacOSSetupProjects probes macOS guest macFUSE/FSKit filesystem extension readiness.
func (s *Service) CheckMacOSSetupProjects(parent context.Context) error {
	probeScript := s.deps.Assets.MacOSExtensionProbePL
	if probeScript == "" {
		return errors.New("缺少 macOS 扩展探测脚本")
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Second)
	defer cancel()
	probe := "exec /usr/bin/perl -"
	if mg := s.macosProfile(); mg != nil && mg.Backend == guestos.MacOSQEMU {
		probe += " server-readonly"
	}
	cmd := s.deps.Guest.MacOSSSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", probe)
	cmd.Stdin = strings.NewReader(probeScript)
	err := cmd.Run()
	if s.deps.Runtime != nil {
		if err != nil {
			s.deps.Runtime.SetMacSetupProjectsChecked(time.Time{})
		} else {
			s.deps.Runtime.SetMacSetupProjectsChecked(time.Now())
		}
	}
	if err != nil {
		return errors.New("文件共享权限尚未通过。请点击「文件系统扩展」，按引导完成 macFUSE 安装，并打开 macFUSE 和 macFUSE (local) 两个开关，Cage 会自动检查")
	}
	return nil
}
