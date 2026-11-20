package safety

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// BindMacOSExitRequest identifies the observed static exit IP selected for binding.
type BindMacOSExitRequest struct {
	IP string `json:"ip"`
}

func macOSStaticCandidate(config cage.Config, run, host string, terminal, browser core.NetworkObservation) *core.MacOSExitCandidate {
	if host == "" || run == "" || terminal.Status != 200 || browser.Status != 200 || host != terminal.IP || host != browser.IP {
		return nil
	}
	if config.ExitPolicy.Mode == "static" && config.ExitPolicy.IP == host {
		return nil
	}
	return &core.MacOSExitCandidate{IP: host, Fingerprint: config.Fingerprint(), Run: run, Observed: time.Now()}
}

func (s *Service) bindMacOSExit(c *gin.Context) {
	if s.macOSProfile() == nil {
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return
	}
	var input BindMacOSExitRequest
	if !core.ReadJSON(c, &input, 1<<20) {
		return
	}
	s.mu.Lock()
	sample := s.macOSExitCandidate
	s.mu.Unlock()
	if sample == nil || input.IP != sample.IP {
		core.AbortErrorCode(c, http.StatusConflict, "exit_candidate_missing", "请先运行联网检查，取得终端、浏览器与当前代理一致的出口")
		return
	}
	if s.deps.Jobs == nil {
		core.AbortErrorCode(c, http.StatusServiceUnavailable, "jobs_unavailable", "任务调度服务尚未就绪")
		return
	}
	candidate := *sample
	s.deps.Jobs.Launch(c, "settings", func() error {
		return s.saveMacOSStaticExit(s.operationContext(), candidate)
	})
}

func (s *Service) saveMacOSStaticExit(ctx context.Context, sample core.MacOSExitCandidate) error {
	cfg, err := core.LoadConfig(s.configPath())
	if err != nil {
		return err
	}
	if s.macOSProfile() == nil || sample.IP == "" || cfg.Fingerprint() != sample.Fingerprint || time.Since(sample.Observed) > 10*time.Minute || sample.Observed.After(time.Now()) {
		return errors.New("出口采样已过期或节点已变更，请重新运行联网检查")
	}
	if err := cfg.RequireManagedProxy(s.profile()); err != nil {
		return err
	}
	if s.deps.Proxy == nil {
		return errors.New("代理服务尚未就绪")
	}
	client, err := s.GateClient()
	if err != nil {
		return err
	}
	state, err := client.Status(ctx)
	if err != nil {
		return err
	}
	if state.RunID != sample.Run || state.Configuration != sample.Fingerprint {
		return errors.New("客机或网络配置已变化，请重新运行联网检查")
	}
	loc, err := s.deps.Proxy.ProbeLocation(ctx, cfg)
	if err != nil {
		return err
	}
	observed := exitLocation(loc)
	if observed.IP != sample.IP {
		return errors.New("当前出口与三处采样不一致，请重新确认节点")
	}
	next := (cage.ExitPolicy{Mode: "static"}).BindMissing(observed)
	if verdict, message := next.Evaluate(sample.IP, &observed); verdict != cage.CheckPassed {
		return errors.New(message)
	}
	cfg.ExitPolicy = next
	if err := cfg.Validate(); err != nil {
		return err
	}
	closed, err := client.Close(ctx, "固定出口已确认，重启客机后重新检测")
	if err != nil {
		return err
	}
	s.PublishGate(closed)
	if closed.Mode != cage.GateClosed || closed.RunID != sample.Run || closed.Configuration != sample.Fingerprint {
		return errors.New("无法确认当前客机已关闭外网")
	}
	if err := s.deps.Proxy.SaveExitPolicyConfig(cfg); err != nil {
		return err
	}
	s.mu.Lock()
	s.macOSExitCandidate = nil
	s.safetyError = "已保存固定出口。请重启 macOS 客机，登录后重新检测。"
	s.mu.Unlock()
	s.publishSafety()
	return nil
}
