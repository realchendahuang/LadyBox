package projects

import (
	"context"
	"errors"
	"io"
	"net/http"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/containerenv"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/net/http/httpguts"
	"golang.org/x/sync/errgroup"
)

// GuestClientShareQuery binds the ephemeral share ID query parameter.
type GuestClientShareQuery struct {
	ID string `form:"id" json:"id"`
}

// GuestClientShareResponse confirms an active guest client mount path.
type GuestClientShareResponse struct {
	Workspace string `json:"workspace"`
}

// This namespace exists only in the Linux guest. Never resolve its paths on
// the server host or persist them as grants across connections.
const clientMountRoot = "/run/ws-client-projects"

var clientMountID = regexp.MustCompile(`^[0-9a-f]{32}$`)
var errClientMountGone = errors.New("本机项目共享已断开，请在本机重新选择文件夹")

type guestClientMount struct {
	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}
	ready  bool // protected by Service.mu
}

// Caller holds Service.mu. Cancellation closes admission before unmount cleanup.
func (m *guestClientMount) live() bool { return m.ready && m.ctx.Err() == nil }

// IsClientMountPath reports whether path lies inside the ephemeral guest client-share namespace.
func (s *Service) IsClientMountPath(path string) bool {
	return path == clientMountRoot || strings.HasPrefix(path, clientMountRoot+"/")
}

// IsClientMountLive reports whether an active client mount exists and is verified for path.
func (s *Service) IsClientMountLive(path string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	m := s.clientMounts[path]
	return m != nil && m.live()
}

func (s *Service) clientMountWorkspace(path string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if mount := s.clientMounts[path]; mount != nil && mount.live() {
		return path, nil
	}
	return "", errClientMountGone
}

func (s *Service) appendClientMounts(paths []string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var live []string
	for p, mount := range s.clientMounts {
		if mount.live() && !slices.Contains(paths, p) {
			live = append(live, p)
		}
	}
	sort.Strings(live)
	return append(paths, live...)
}

func (s *Service) closeClientMounts() {
	s.mu.Lock()
	var mounts []*guestClientMount
	for _, m := range s.clientMounts {
		m.cancel()
		mounts = append(mounts, m)
	}
	s.mu.Unlock()
	for _, m := range mounts {
		<-m.done
	}
}

// RecoverClientMounts cleans up stale FUSE mounts under /run/ws-client-projects after a crash.
func (s *Service) RecoverClientMounts(ctx context.Context) error {
	s.mu.Lock()
	initialized := s.clientMounts != nil
	s.mu.Unlock()
	if initialized {
		return nil
	}
	const recoverScript = `set -eu
root=` + clientMountRoot + `
[ ! -L "$root" ] || exit 1
[ -d "$root" ] || exit 0
for p in "$root"/*; do
  [[ ${p##*/} =~ ^[a-f0-9]{32}$ ]] || continue
  [ ! -L "$p" ] || continue
  kind=$(findmnt -rn --nocanonicalize -o FSTYPE --mountpoint "$p") || kind=
  case "$kind" in
    fuse.sshfs) sudo -n umount -l -- "$p";;
    "") ;;
    *) continue;;
  esac
  sudo -n rmdir -- "$p" || true
done`
	if s.deps.Guest == nil {
		return errors.New("无法清理上次连接遗留的本机项目挂载")
	}
	if _, err := s.deps.Guest.Guest(ctx, recoverScript); err != nil {
		return errors.New("无法清理上次连接遗留的本机项目挂载")
	}
	s.mu.Lock()
	if s.clientMounts == nil {
		s.clientMounts = make(map[string]*guestClientMount)
	}
	s.mu.Unlock()
	return nil
}

func (s *Service) guestClientShare(c *gin.Context) {
	if runtime.GOOS != "linux" || !containerenv.Configured(s.profile()) {
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return
	}
	id := c.Query("id")
	if !clientMountID.MatchString(id) {
		core.AbortError(c, http.StatusBadRequest, "本机项目标识无效")
		return
	}
	p := clientMountRoot + "/" + id
	if c.Request.Method == http.MethodGet {
		if _, err := s.clientMountWorkspace(p); err != nil {
			core.AbortError(c, http.StatusConflict, "本机项目尚未连接")
			return
		}
		c.JSON(http.StatusOK, GuestClientShareResponse{Workspace: p})
		return
	}
	r := c.Request
	if !httpguts.HeaderValuesContainsToken(r.Header.Values("Connection"), "upgrade") || !strings.EqualFold(r.Header.Get("Upgrade"), "cage-sftp-v1") || r.ContentLength != 0 {
		core.AbortError(c, http.StatusBadRequest, "需要项目共享连接")
		return
	}
	if s.deps.Runtime == nil || !s.deps.Runtime.OpTryLock() {
		core.AbortError(c, http.StatusConflict, "环境正在处理其他操作")
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	mount := &guestClientMount{ctx: ctx, cancel: cancel, done: make(chan struct{})}
	s.mu.Lock()
	available := s.ready() && !s.closing() && len(s.clientMounts) < 16 && s.clientMounts[p] == nil && !s.busy()
	if available {
		if s.clientMounts == nil {
			s.clientMounts = make(map[string]*guestClientMount)
		}
		s.clientMounts[p] = mount
	}
	s.mu.Unlock()
	s.deps.Runtime.OpUnlock()
	if !available {
		core.AbortError(c, http.StatusConflict, "环境未就绪、共享已存在或已达共享上限")
		return
	}
	defer func() {
		s.mu.Lock()
		delete(s.clientMounts, p)
		// Keep a revoked active selection until another project is selected.
		// New tasks must fail, not silently start in the previous cloud folder.
		s.mu.Unlock()
		close(mount.done)
	}()

	// A disconnected mount exposes an inaccessible underlying directory until
	// teardown removes it. Never let an old cwd accept writes into the cloud.
	target := shellescape.Quote(p)
	setup, finishSetup := context.WithTimeout(ctx, 10*time.Second)
	_, err := s.deps.Guest.Guest(setup, "sudo -n install -d -m 0755 "+clientMountRoot+" && sudo -n mkdir -m 000 -- "+target)
	finishSetup()
	if err != nil {
		core.AbortError(c, http.StatusConflict, "无法准备云端容器挂载位置")
		return
	}
	defer func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanupCancel()
		_, _ = s.deps.Guest.Guest(cleanupCtx, "if findmnt -rn --nocanonicalize --mountpoint "+target+" >/dev/null; then sudo -n umount -l -- "+target+"; fi; sudo -n rmdir -- "+target)
	}()
	conn, buffer, err := http.NewResponseController(c.Writer).Hijack()
	if err != nil {
		core.AbortError(c, http.StatusServiceUnavailable, "无法建立项目共享数据流")
		return
	}
	defer conn.Close()
	stopClose := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stopClose()
	if _, err = buffer.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: cage-sftp-v1\r\n\r\n"); err != nil || buffer.Flush() != nil {
		return
	}
	// sshfs runs inside the guest. Its only SFTP transport is this stream.
	// Keep normal mmap/read-ahead support for compilers and search tools.
	// Present files as the guest user so ownership checks (e.g. Git) work
	// when the workstation uses a different UID or Windows ACLs.
	script := "exec sudo -n sshfs -f :/ " + target + ` -o "slave,allow_other,cache=no,nodev,nosuid,uid=$(id -u),gid=$(id -g)"`
	cmd := s.deps.Guest.SSHCommand(ctx, "-T", s.deps.Guest.SSHTarget(), "--", script)
	cmd.Stdout = conn
	input, err := cmd.StdinPipe()
	if err != nil {
		return
	}
	defer input.Close()
	if err = cmd.Start(); err != nil {
		return
	}
	var eg errgroup.Group
	eg.Go(func() error {
		_, _ = io.Copy(input, buffer.Reader)
		cancel()
		return nil
	})
	// Wait for the actual kernel mount and a successful SFTP stat before
	// admitting any terminal, editor or Claude session to this workspace.
	eg.Go(func() error {
		probe, end := context.WithTimeout(ctx, 15*time.Second)
		defer end()
		verify := "until [ \"$(findmnt -n -o FSTYPE --mountpoint " + target + ")\" = fuse.sshfs ] && stat -- " + target + "/. >/dev/null 2>&1; do sleep 0.1; done"
		if _, err := s.deps.Guest.Guest(probe, verify); err != nil {
			cancel()
			return nil
		}
		s.mu.Lock()
		mount.ready = ctx.Err() == nil
		s.mu.Unlock()
		return nil
	})
	_ = cmd.Wait()
	cancel()
	_ = eg.Wait()
}
