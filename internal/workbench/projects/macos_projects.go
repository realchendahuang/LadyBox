package projects

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// MacOSProjectPath returns the deterministic FSKit guest mount point for hostDirectory under /Users/<user>/Projects.
func (s *Service) MacOSProjectPath(user, hostDirectory string) string {
	digest := sha256.Sum256([]byte(hostDirectory))
	return path.Join("/Users", user, "Projects", fmt.Sprintf("%x", digest[:12]))
}

// MacOSLegacyProjectPath returns the historical pre-migration macOS mount path under /Users/<user>/Cage/Projects.
func (s *Service) MacOSLegacyProjectPath(user, hostDirectory string) string {
	digest := sha256.Sum256([]byte(hostDirectory))
	return path.Join("/Users", user, "Cage", "Projects", fmt.Sprintf("%x", digest[:12]))
}

// ErrMacOSProjectApproval indicates a macOS guest project mount requires interactive GUI approval before becoming readable.
var ErrMacOSProjectApproval = &core.ProjectShareError{
	Recovery: "project-approval",
	Message:  "请在 Cage 显示的客机授权窗口中允许此项目，然后验证授权。",
}

const macProjectAgent = "/Applications/WsProjectAccess.app/Contents/MacOS/WsProjectAccess"
const macProjectLoginCheck = `test "$(/usr/bin/stat -f %u /dev/console)" = "$(/usr/bin/id -u)" && /bin/launchctl print "gui/$(/usr/bin/id -u)" >/dev/null 2>&1`

func macOSProjectPrepareError(err error) error {
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		switch exit.ExitCode() {
		case 73:
			return &core.ProjectShareError{Recovery: "guest-login", Message: "请先登录虚拟 Mac 的客机账户。登录完成后，Cage 会自动连接项目。"}
		case 74, 79:
			return &core.ProjectShareError{Recovery: "environment-update", Message: "客机项目共享组件尚未就绪。请同步环境组件，完成后重新连接项目。"}
		case 76:
			return &core.ProjectShareError{Recovery: "environment-restart", Message: "此项目还保留着旧的客机挂载。请保存工作，在环境设置中停止并重新启动虚拟 Mac，再连接项目。"}
		case 77, 78:
			return &core.ProjectShareError{Recovery: "project-directory", Message: "客机的项目挂载位置包含文件、链接或权限异常。请先保留其中的文件，再通过诊断记录检查该位置。"}
		}
	}
	return &core.ProjectShareError{Recovery: "project-retry", Message: "工作台暂时无法连接客机项目服务。连接恢复后会自动重试，也可以重新连接项目。"}
}

// IsMacOSProjectApproved reports whether hostPath has completed interactive macOS GUI folder approval.
func (s *Service) IsMacOSProjectApproved(hostPath string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	share := s.projectShares[hostPath]
	return share != nil && share.detach != nil
}

func (s *Service) ensureMacOSProjectShare(hostDir string) error {
	mg := s.macosProfile()
	if mg == nil {
		return errors.New("macOS guest profile is unavailable")
	}
	ctx, cancel := context.WithTimeout(s.operationContext(), 18*time.Second)
	defer cancel()
	guestDir := s.MacOSProjectPath(mg.User, hostDir)
	s.mu.Lock()
	share := s.projectShares[hostDir]
	s.mu.Unlock()
	if share != nil {
		select {
		case <-share.done:
			share.close()
			share = nil
		default:
		}
	}
	if share == nil {
		var err error
		share, err = s.startMacOSProjectShare(ctx, mg.User, hostDir, guestDir)
		if err != nil {
			return err
		}
		s.mu.Lock()
		if s.projectShares == nil {
			s.projectShares = make(map[string]*projectShare)
		}
		s.projectShares[hostDir] = share
		s.mu.Unlock()
	}
	err := s.probeMacOSProject(ctx, hostDir, guestDir, share)
	if err == nil && share.detach == nil {
		// FSKit assigns an independent volume UUID after mount. Pin the volume
		// only after the signed-in app returned this host directory's challenge.
		share.detach, err = s.macOSMountCleanup(ctx, mg.User, guestDir)
	}
	if errors.Is(err, ErrMacOSProjectApproval) {
		s.beginMacOSProjectApproval(hostDir, share)
	} else if err == nil {
		s.mu.Lock()
		share.approval = ""
		if share.approvalTimer != nil {
			share.approvalTimer.Stop()
			share.approvalTimer = nil
		}
		s.mu.Unlock()
	}
	if err != nil && !errors.Is(err, ErrMacOSProjectApproval) {
		share.close()
		s.mu.Lock()
		delete(s.projectShares, hostDir)
		s.mu.Unlock()
	}
	return err
}

func (s *Service) startMacOSProjectShare(ctx context.Context, user, hostDir, guestDir string) (*projectShare, error) {
	folder := shellescape.Quote(guestDir)

	prepare := `set -e; ` + macProjectLoginCheck + ` || exit 73
		test -x /usr/local/libexec/ws-sshfs && test -x ` + macProjectAgent + ` || exit 74
		p=` + folder + `; if /sbin/mount | /usr/bin/grep -Fq " on $p ("; then exit 76; fi; for d in "$HOME/Projects" "$p"; do
		test ! -L "$d" || exit 77; if test ! -e "$d"; then /bin/mkdir -m 700 "$d" || exit 78; fi; test -d "$d" && test -O "$d" || exit 77
	done; entries=$(/bin/ls -A "$p") || exit 78; test -z "$entries" || exit 77
	/usr/bin/open -gj -a /Applications/WsProjectAccess.app || exit 79
	if /usr/local/libexec/ws-sshfs --help 2>/dev/null | /usr/bin/grep -Fq 'ws_openwith='; then
		printf '\nCAGE_SSHFS_OPENWITH\n'
	fi`
	capabilities, err := s.deps.Guest.GuestControl(ctx, prepare, "macos-project-prepare")
	if err != nil {
		return nil, macOSProjectPrepareError(err)
	}
	command := "exec /usr/local/libexec/ws-sshfs :/ " + folder +
		" -f -o slave,backend=fskit,nodev,nosuid,dir_cache=no"
	if strings.Contains("\n"+string(capabilities)+"\n", "\nCAGE_SSHFS_OPENWITH\n") {
		metadata := path.Join("/Users", user, "Library/Caches/local.ws.GuestClaudeWindow/openwith.data")
		command += " -o " + shellescape.Quote("ws_openwith="+metadata)
	}
	cmd := s.deps.Guest.SSHCommand(s.lifetimeContext(), "-T", s.deps.Guest.SSHTarget(), "--", command)
	stderr := &core.FileControlStderr{}
	cmd.Stderr = stderr
	conn, err := startProjectTransport(cmd, hostDir)
	if err != nil {
		return nil, err
	}
	conn.stderr = stderr
	return conn, nil
}

func (s *Service) macOSMountCleanup(ctx context.Context, user, guestDir string) (func(), error) {
	query := "/sbin/mount | /usr/bin/grep -F -- " + shellescape.Quote(" on "+guestDir+" (")
	out, err := s.deps.Guest.Guest(ctx, query)
	line := strings.TrimSpace(string(out))
	device, options, ok := strings.Cut(line, " on "+guestDir+" (")
	id := strings.TrimPrefix(device, "macfuse://")
	_, parseErr := uuid.Parse(id)
	legacy := macOSLegacyMountDevice.MatchString(device)
	if err != nil || !ok || (!legacy && (id == device || parseErr != nil)) || strings.Contains(line, "\n") ||
		!strings.Contains(options, "fskit") || !strings.Contains(options, "mounted by "+user+")") {
		return nil, errors.New("无法核对本次挂载的 macOS 卷标识")
	}
	detach := "if test \"$(" + query + ")\" = " + shellescape.Quote(line) + "; then /sbin/umount -f " + shellescape.Quote(guestDir) + "; fi"
	if legacy {
		// A BSD name can be reused. Pin the kernel media object, which remains
		// queryable after SFTP exits. diskutil may block on a disconnected FSKit
		// volume and cannot safely identify it during cleanup.
		info := macOSLegacyMountIdentityQuery(device)
		data, infoErr := s.deps.Guest.Guest(ctx, info)
		id, err := macOSLegacyMountID(data)
		if infoErr != nil || err != nil {
			return nil, errors.New("无法核对本次挂载的 macOS 卷标识")
		}
		detach = "if test \"$(" + query + ")\" = " + shellescape.Quote(line) +
			" && test \"$(" + info + ")\" = " + shellescape.Quote(id) +
			"; then /sbin/umount -f " + shellescape.Quote(guestDir) + "; fi"
	}
	return func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, _ = s.deps.Guest.Guest(cleanup, detach)
	}, nil
}

var macOSLegacyMountDevice = regexp.MustCompile(`^/dev/disk[0-9]+s[0-9]+$`)

const macOSMediaIdentityMatch = `my $id; while (<STDIN>) { $id=$1 if /^[\s|]*\+-o .*<class [^,]+, id (0x[0-9a-f]+),/; if (/^[\s|]*"BSD Name" = "\Q$ARGV[0]\E"/) { print "$id\n" if defined $id; exit(defined($id) ? 0 : 1); } } exit 1;`

func macOSLegacyMountIdentityQuery(device string) string {
	return "/usr/sbin/ioreg -r -c IOMedia -d 1 -l -w 0 | /usr/bin/perl -e " + shellescape.Quote(macOSMediaIdentityMatch) + " " + shellescape.Quote(strings.TrimPrefix(device, "/dev/"))
}

func macOSLegacyMountID(data []byte) (string, error) {
	id := strings.TrimSpace(string(data))
	if len(data) > 24 || !strings.HasPrefix(id, "0x") {
		return "", errors.New("invalid FSKit media identity")
	}
	value, err := strconv.ParseUint(id[2:], 16, 64)
	if err != nil || value == 0 || id != "0x"+strconv.FormatUint(value, 16) {
		return "", errors.New("invalid FSKit media identity")
	}
	return id, nil
}

func (s *Service) probeMacOSProject(ctx context.Context, hostDir, guestDir string, share *projectShare) error {
	probe, err := os.CreateTemp(hostDir, ".ws-mount-probe-*")
	if err != nil {
		return err
	}
	defer os.Remove(probe.Name())
	challenge := core.RandomToken()
	_, writeErr := probe.WriteString(challenge)
	if err := errors.Join(writeErr, probe.Close()); err != nil {
		return err
	}
	cmd := shellescape.QuoteCommand([]string{macProjectAgent, "probe", guestDir, filepath.Base(probe.Name()), challenge})
	for {
		output, err := s.deps.Guest.Guest(ctx, cmd)
		if err == nil && strings.TrimSpace(string(output)) == "OK" {
			return nil
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() == 75 {
			return ErrMacOSProjectApproval
		}
		select {
		case <-ctx.Done():
			return &core.ProjectShareError{Recovery: "project-retry", Message: "客机项目助手尚未确认此文件夹可用。请重新连接项目，持续失败时可查看诊断记录。"}
		case <-share.done:
			if share.stderr != nil && share.stderr.String() != "" {
				message := share.stderr.String()
				s.logger.Warn("macos project mount failed", slog.String("stderr", message))
				if strings.Contains(strings.ToLower(message), "not enabled") {
					return &core.ProjectShareError{Recovery: "filesystem-permission", Message: "虚拟 Mac 的文件系统扩展尚未启用。请打开客机授权设置，按提示打开 macFUSE 和 macFUSE (local) 两个开关，Cage 会自动检查并重新连接项目。"}
				}
			}
			return &core.ProjectShareError{Recovery: "project-retry", Message: "客机文件共享连接已中断。Cage 会自动重试，持续失败时可查看诊断记录。"}
		case <-time.After(200 * time.Millisecond):
		}
	}
}

// RetryMacOSProjectShares retries failed or disconnected macOS project streams without opening foreground prompts.
func (s *Service) RetryMacOSProjectShares() {
	s.retryMacOSProjectShares(s.lifetimeContext())
}

// A login check precedes retry so startup does not repeatedly open guest prompts.
func (s *Service) retryMacOSProjectShares(ctx context.Context) {
	s.mu.Lock()
	pending := make(map[string]bool)
	waitingForLogin := false
	waitingForFilesystem := false
	for _, failure := range s.projectErrors {
		if failure.Recovery == "guest-login" || failure.Recovery == "project-retry" || failure.Recovery == "filesystem-permission" {
			pending[failure.Path] = true
			waitingForLogin = waitingForLogin || failure.Recovery == "guest-login"
			waitingForFilesystem = waitingForFilesystem || failure.Recovery == "filesystem-permission"
		}
	}
	for p, share := range s.projectShares {
		select {
		case <-share.done:
			pending[p] = true
		default:
		}
	}
	retryAt := s.macProjectsRetryAt
	s.mu.Unlock()
	if len(pending) == 0 || (!waitingForLogin && time.Now().Before(retryAt)) {
		return
	}
	if _, err := s.deps.Guest.Guest(ctx, "set -e; "+macProjectLoginCheck+" || exit 73"); err != nil {
		for p := range pending {
			s.setProjectError(p, macOSProjectPrepareError(err))
		}
		return
	}
	s.mu.Lock()
	s.macProjectsRetryAt = time.Now().Add(15 * time.Second)
	s.mu.Unlock()
	if waitingForFilesystem && s.CheckMacOSSetupProjects(s.lifetimeContext()) != nil {
		return
	}
	for p := range pending {
		_ = s.EnsureProjectShare(p)
	}
}
