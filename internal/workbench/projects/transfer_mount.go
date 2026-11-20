package projects

import (
	"github.com/sylvinus/agent-vm/internal/containerenv"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// RequireCurrentLinuxTransferMount ensures a running Linux Lima VM does not continue
// serving a stale base transfer mount after storage migration.
func (s *Service) RequireCurrentLinuxTransferMount() error {
	if s.macosProfile() != nil || s.windowsProfile() != nil || containerenv.Configured(s.profile()) {
		return nil
	}
	if s.deps.Runtime == nil || !s.deps.Runtime.IsVMRunning() {
		return nil
	}
	if s.deps.Guest != nil {
		if shares, _ := s.deps.Guest.InspectVMLayout(); shares {
			return nil
		}
	}
	failure := &core.ProjectShareError{
		Recovery: "environment-restart",
		Message:  "下载目录与运行中的文件共享不一致。请先保存工作，停止环境后重新启动；项目文件、会话和登录状态会保留。",
	}
	s.deps.Runtime.SetReady(false)
	if s.deps.Proxy != nil {
		_ = s.deps.Proxy.CloseProxyGate(failure.Message)
	}
	return failure
}
