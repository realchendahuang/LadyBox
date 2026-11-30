package env

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// Only distribution/tool origins are reachable through this temporary channel.
// Guest business traffic continues through EgressGate without any grant here.
var maintenanceOrigins = map[string]bool{
	"deb.debian.org": true, "security.debian.org": true,
	"github.com": true, "objects.githubusercontent.com": true, "release-assets.githubusercontent.com": true,
	"registry.npmjs.org": true, "downloads.claude.ai": true, "deb.nodesource.com": true,
}

type maintenanceProxy struct {
	token       string
	ctx         context.Context
	dial        func(context.Context, string, string) (net.Conn, error)
	transport   *http.Transport
	mu          sync.Mutex
	connections map[net.Conn]bool
	closed      bool
}

func maintenanceDestination(address string, connect bool) bool {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return false
	}
	if connect && port != "443" {
		return false
	}
	if !connect && port != "80" {
		return false
	}
	host = strings.ToLower(host)
	switch host {
	case "mirrors.nju.edu.cn", "mirrors.ustc.edu.cn", "cdn.npmmirror.com", "open-vsx.org", "openvsx.eclipsecontent.org", "api.snapcraft.io", "storage.snapcraftcontent.com", "canonical-lgw01.cdn.snapcraftcontent.com", "canonical-lcy01.cdn.snapcraftcontent.com", "canonical-lcy02.cdn.snapcraftcontent.com", "canonical-bos01.cdn.snapcraftcontent.com", "cloudfront.cdn.snapcraftcontent.com", "codeload.github.com":
		return connect
	}
	return maintenanceOrigins[host]
}

func (p *maintenanceProxy) track(conn net.Conn) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		_ = conn.Close()
		return false
	}
	p.connections[conn] = true
	return true
}

func (p *maintenanceProxy) close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	for conn := range p.connections {
		_ = conn.Close()
	}
	p.transport.CloseIdleConnections()
}

func (p *maintenanceProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	expected := "Basic " + base64.StdEncoding.EncodeToString([]byte("cage-install:"+p.token))
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Proxy-Authorization")), []byte(expected)) != 1 {
		w.Header().Set("Proxy-Authenticate", `Basic realm="LadyBox maintenance"`)
		http.Error(w, "Maintenance authentication required", http.StatusProxyAuthRequired)
		return
	}
	if r.Method == http.MethodConnect {
		if !maintenanceDestination(r.Host, true) {
			http.Error(w, "Not a LadyBox software source", http.StatusForbidden)
			return
		}
		remote, err := p.dial(p.ctx, "tcp", r.Host)
		if err != nil {
			http.Error(w, "Software source proxy unavailable", http.StatusBadGateway)
			return
		}
		if !p.track(remote) {
			return
		}
		defer func() {
			_ = remote.Close()
			p.mu.Lock()
			delete(p.connections, remote)
			p.mu.Unlock()
		}()
		hijacker, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "Tunnel unavailable", http.StatusInternalServerError)
			return
		}
		local, buffer, err := hijacker.Hijack()
		if err != nil {
			return
		}
		if !p.track(local) {
			return
		}
		defer func() {
			_ = local.Close()
			p.mu.Lock()
			delete(p.connections, local)
			p.mu.Unlock()
		}()
		if _, err = buffer.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
			return
		}
		if err = buffer.Flush(); err != nil {
			return
		}
		var g errgroup.Group
		g.Go(func() error {
			_, _ = io.Copy(remote, buffer)
			_ = remote.Close()
			return nil
		})
		g.Go(func() error {
			_, _ = io.Copy(local, remote)
			_ = local.Close()
			_ = remote.Close()
			return nil
		})
		_ = g.Wait()
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "Read-only software source", http.StatusMethodNotAllowed)
		return
	}
	address := r.URL.Host
	if r.URL.Port() == "" {
		address = net.JoinHostPort(r.URL.Hostname(), "80")
	}
	if r.URL.Scheme != "http" || r.URL.User != nil || !maintenanceDestination(address, false) {
		http.Error(w, "Not a LadyBox software source", http.StatusForbidden)
		return
	}
	request := r.Clone(p.ctx)
	request.RequestURI = ""
	request.Header = r.Header.Clone()
	request.Header.Del("Proxy-Authorization")
	request.Header.Del("Proxy-Connection")
	response, err := p.transport.RoundTrip(request)
	if err != nil {
		http.Error(w, "Software source proxy unavailable", http.StatusBadGateway)
		return
	}
	defer func() { _ = response.Body.Close() }()
	for name, values := range response.Header {
		if strings.EqualFold(name, "Connection") {
			continue
		}
		for _, value := range values {
			w.Header().Add(name, value)
		}
	}
	w.WriteHeader(response.StatusCode)
	_, _ = io.Copy(w, response.Body)
}

const maintenancePort = 18961

// The script and one-use local credential travel on SSH stdin, never argv.
// APT_CONFIG is passed explicitly through sudo by the owned install scripts.
func maintenanceScript(script, token string) string {
	return fmt.Sprintf(`set -euo pipefail
umask 077
cage_maintenance_dir=$(mktemp -d)
trap 'rm -rf "$cage_maintenance_dir"' EXIT
export CAGE_INSTALL_PROXY='http://cage-install:%s@127.0.0.1:%d'
export CAGE_APT_CONFIG="$cage_maintenance_dir/apt.conf"
printf 'Acquire::http::Proxy "%%s";\nAcquire::https::Proxy "%%s";\nAcquire::Retries "1";\nAcquire::http::Timeout "15";\nAcquire::https::Timeout "15";\n' "$CAGE_INSTALL_PROXY" "$CAGE_INSTALL_PROXY" > "$CAGE_APT_CONFIG"
unset ALL_PROXY all_proxy NO_PROXY no_proxy FTP_PROXY ftp_proxy
export http_proxy="$CAGE_INSTALL_PROXY" https_proxy="$CAGE_INSTALL_PROXY" HTTP_PROXY="$CAGE_INSTALL_PROXY" HTTPS_PROXY="$CAGE_INSTALL_PROXY"
(
umask 022
%s
)
`, token, maintenancePort, script)
}

func offlineGuestScript(script string) string {
	return fmt.Sprintf(`set -euo pipefail
unset ALL_PROXY all_proxy NO_PROXY no_proxy FTP_PROXY ftp_proxy HTTP_PROXY http_proxy HTTPS_PROXY https_proxy CAGE_INSTALL_PROXY CAGE_APT_CONFIG
(
umask 022
%s
)
`, script)
}

func runOfflineGuestScript(ctx context.Context, configPath string, cfg cage.Config, script string, stdout, stderr io.Writer) error {
	profile := filepath.Dir(configPath)
	s := &Service{profile: profile, configPath: configPath}
	command := "sudo systemd-run --quiet --pipe --wait --collect --unit=ws-maint-op --property=User=devuser --property=RuntimeMaxSec=infinity --property=KillMode=control-group --setenv=HOME=/home/devuser "
	command = cfg.GuestProfile.Linux(command) + "--working-directory=" + shellescape.Quote(s.GuestWorkspaceDir()) + " /bin/bash -se"
	cmd := s.SSHCommand(ctx, "-T", s.SSHTarget(), "--", command)
	cmd.Stdin = strings.NewReader(offlineGuestScript(script))
	var output FailureOutput
	cmd.Stdout = output.Writer(stdout)
	cmd.Stderr = output.Writer(stderr)
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			cleanup, finish := context.WithTimeout(context.Background(), 5*time.Second)
			defer finish()
			_, _ = s.Guest(cleanup, "sudo systemctl stop ws-maint-op.service")
			return ctx.Err()
		}
		core.NewDomainLogger(nil, "maintenance").Error("offline guest service start failed", slog.String("source", "maintenance"), slog.Any("error", err))
		return core.ExecutionFailure("启动环境本地服务", err, output.String())
	}
	return nil
}

// StartGuestServices starts guest workbench services, using an allowlisted
// maintenance channel when a validated managed proxy is available and falling
// back to a strictly offline local start (no port forwarding, no host direct
// fallback) when running without a proxy.
func StartGuestServices(ctx context.Context, configPath string, stdout, stderr io.Writer) error {
	prefs, err := loadPreferencesTolerant(filepath.Dir(configPath))
	if err != nil {
		return err
	}
	scale := "2"
	if prefs.BalancedDisplay {
		scale = "1.5"
	}
	lockStd := "0"
	if prefs.LockStandardResolution {
		lockStd = "1"
	}
	cfg, err := cage.Load(configPath)
	if err != nil {
		return err
	}
	startScript := "export CAGE_DISPLAY_SCALE=" + scale + " CAGE_LOCK_STANDARD_RESOLUTION=" + lockStd + "\n" + cfg.StartScript()
	return runMaintenanceScriptWithConfig(ctx, configPath, cfg, startScript, stdout, stderr, true)
}

// RunMaintenanceScript runs a Linux guest maintenance script using the profile's exit policy.
func RunMaintenanceScript(ctx context.Context, configPath, script string, stdout, stderr io.Writer) error {
	cfg, err := cage.Load(configPath)
	if err != nil {
		return err
	}
	return runMaintenanceScriptWithConfig(ctx, configPath, cfg, cfg.GuestProfile.Linux(script), stdout, stderr, false)
}

// RunMaintenanceScript satisfies core.GuestExecutor using this Service's configPath.
func (s *Service) RunMaintenanceScript(ctx context.Context, script string, stdout, stderr io.Writer) error {
	return RunMaintenanceScript(ctx, s.configPath, script, stdout, stderr)
}

func runMaintenanceScriptWithConfig(ctx context.Context, configPath string, cfg cage.Config, script string, stdout, stderr io.Writer, allowOffline bool) error {
	profile := filepath.Dir(configPath)
	if err := cfg.RequireManagedProxy(profile); err != nil {
		if allowOffline {
			return runOfflineGuestScript(ctx, configPath, cfg, script, stdout, stderr)
		}
		return err
	}
	probeCtx, cancelProbe := context.WithTimeout(ctx, 20*time.Second)
	exitIP, traceLoc, probeErr := cage.ProbeExitIPWithLoc(probeCtx, cfg)
	cancelProbe()
	if probeErr != nil {
		if allowOffline {
			return runOfflineGuestScript(ctx, configPath, cfg, script, stdout, stderr)
		}
		return fmt.Errorf("软件维护通道开启前出口校验失败: %w", probeErr)
	}
	if state, msg := exitpolicy.CheckBasicPolicy(cfg.ExitPolicy, exitIP, traceLoc); state != exitpolicy.Passed {
		if allowOffline {
			return runOfflineGuestScript(ctx, configPath, cfg, script, stdout, stderr)
		}
		return fmt.Errorf("软件维护通道拒绝在不合规出口 (%s) 运行: %s", exitIP, msg)
	}
	egress, err := cage.NewEgress(cfg)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	proxy := &maintenanceProxy{token: core.RandomToken(), ctx: ctx, dial: egress.DialContext, connections: make(map[net.Conn]bool)}
	proxy.transport = &http.Transport{Proxy: nil, DialContext: egress.DialContext, DisableKeepAlives: true}
	server := &http.Server{Handler: proxy, ReadHeaderTimeout: 10 * time.Second}
	var srvGroup errgroup.Group
	srvGroup.Go(func() error {
		if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	})
	defer func() {
		_ = server.Close()
		proxy.close()
		_ = srvGroup.Wait()
	}()
	stop := context.AfterFunc(ctx, func() { _ = server.Close(); proxy.close() })
	defer stop()

	s := &Service{profile: profile, configPath: configPath}
	forward := fmt.Sprintf("127.0.0.1:%d:%s", maintenancePort, listener.Addr().String())
	command := "sudo systemd-run --quiet --pipe --wait --collect --unit=ws-maint-op --property=User=devuser --property=RuntimeMaxSec=infinity --property=KillMode=control-group --setenv=HOME=/home/devuser "
	command = cfg.GuestProfile.Linux(command) + "--working-directory=" + shellescape.Quote(s.GuestWorkspaceDir()) + " /bin/bash -se"
	cmd := s.SSHCommandWithForwarding(ctx, "-o", "ExitOnForwardFailure=yes", "-R", forward, "-T", s.SSHTarget(), "--", command)
	cmd.Stdin = strings.NewReader(maintenanceScript(cage.DebianPrepareScript+"\n"+script, proxy.token))
	var output FailureOutput
	cmd.Stdout = output.Writer(stdout)
	cmd.Stderr = output.Writer(stderr)
	if err = cmd.Run(); err != nil {
		if ctx.Err() != nil {
			cleanup, finish := context.WithTimeout(context.Background(), 5*time.Second)
			defer finish()
			_, _ = s.Guest(cleanup, "sudo systemctl stop ws-maint-op.service")
			return ctx.Err()
		}
		core.NewDomainLogger(nil, "maintenance").Error("software installation failed", slog.String("source", "maintenance"), slog.Any("error", err))
		return core.ExecutionFailure("安装或更新环境软件", err, output.String())
	}
	return nil
}
