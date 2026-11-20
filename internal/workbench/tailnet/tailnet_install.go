package tailnet

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"

	"github.com/sylvinus/agent-vm/internal/tailnetassets"
)

// Stage beside the installed executable so a running node can finish on its old
// inode. Identity and user data live elsewhere and are never part of installation.
const tailnetInstallScript = `set -eu; tmp=$(mktemp /tmp/ws-tailnet.XXXXXX); stage=; trap 'rm -f "$tmp"; if test -n "$stage"; then sudo rm -f "$stage"; fi' EXIT; cat > "$tmp"; stage=$(sudo mktemp /usr/local/bin/.ws-tailnet.XXXXXX); sudo install -m 0755 "$tmp" "$stage"; sudo mv -f "$stage" /usr/local/bin/ws-tailnet; printf 'webuser ALL=(devuser) NOPASSWD: /usr/local/bin/ws-tailnet\n' | sudo tee /etc/sudoers.d/ws-tailnet >/dev/null; sudo chmod 0440 /etc/sudoers.d/ws-tailnet`

// RefreshInstalledTailnet updates /usr/local/bin/ws-tailnet inside Linux guests when already installed.
func (s *Service) RefreshInstalledTailnet() error {
	if s.deps.Jobs == nil || s.deps.Guest == nil {
		return errors.New("Tailscale 服务依赖未就绪")
	}
	ctx, cancel := context.WithTimeout(s.deps.Jobs.OperationContext(), 15*time.Second)
	defer cancel()
	installed, err := s.deps.Guest.Guest(ctx, "if test -x /usr/local/bin/ws-tailnet; then printf installed; fi")
	if err != nil {
		return err
	}
	if strings.TrimSpace(string(installed)) == "installed" {
		return s.InstallTailnet()
	}
	return nil
}

// InstallTailnet deploys the Linux ws-tailnet binary payload into the running guest atomically.
func (s *Service) InstallTailnet() error {
	if s.deps.Runtime == nil || s.deps.Guest == nil || s.deps.Jobs == nil {
		return errors.New("Tailscale 服务依赖未就绪")
	}
	if s.deps.Runtime.MacOSProfile() != nil || s.deps.Runtime.WindowsProfile() != nil {
		return errTailnetNativeInstall
	}
	if !s.deps.Runtime.IsVMRunning() {
		return errors.New("请先启动 Cage 环境")
	}
	ctx, cancel := context.WithTimeout(s.deps.Jobs.OperationContext(), 2*time.Minute)
	defer cancel()
	arch, err := s.deps.Guest.Guest(ctx, "uname -m")
	if err != nil {
		return err
	}
	name := "amd64"
	switch string(bytes.TrimSpace(arch)) {
	case "aarch64":
		name = "arm64"
	case "x86_64":
	default:
		return errors.New("当前客机架构尚不支持 Tailscale")
	}
	payload, err := tailnetassets.Linux(name)
	if err != nil {
		return errors.New("此构建缺少 Tailscale 客机组件，请安装完整的 Cage 构建")
	}
	defer payload.Close()
	reader, err := gzip.NewReader(payload)
	if err != nil {
		return err
	}
	defer reader.Close()
	script, err := s.deps.Guest.LinuxTemplate(tailnetInstallScript)
	if err != nil {
		return err
	}
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", "/bin/bash -c "+shellescape.Quote(script))
	cmd.Stdin = reader
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	s.deps.Jobs.SetMessage("正在安装 Tailscale，已有终端和浏览器保持运行…")
	if err := cmd.Run(); err != nil {
		s.logger.Error("tailnet installation failed", slog.Any("err", err))
		return errors.New("Tailscale 安装未完成，请检查客机连接后重试")
	}
	return nil
}
