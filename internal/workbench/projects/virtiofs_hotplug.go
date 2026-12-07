package projects

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/vzengine"
)

var (
	errHotplugUnsupported  = errors.New("virtiofs hotplug unsupported")
	errHotplugNoFreeSlots  = errors.New("virtiofs hotplug slots exhausted")
	errHotplugSlotNotFound = errors.New("virtiofs hotplug slot not found")
	errHotplugInvalidPath  = errors.New("virtiofs hotplug invalid host path")
	errHotplugVMNotRunning = errors.New("virtiofs hotplug vm not running")
	errHotplugTimeout      = errors.New("virtiofs hotplug timed out")
	errGitProtectFailed    = errors.New("无法为项目 .git 目录施加只读保护，已取消连接")
)

type virtioFSSlotInfo struct {
	Tag      string `json:"tag"`
	InUse    bool   `json:"in_use"`
	HostPath string `json:"host_path,omitempty"`
	ReadOnly bool   `json:"read_only,omitempty"`
}

type virtioFSSlotsResponse struct {
	Supported bool               `json:"supported"`
	Total     int                `json:"total"`
	Available int                `json:"available"`
	Slots     []virtioFSSlotInfo `json:"slots"`
}

type virtioFSHotplugClient interface {
	Slots(ctx context.Context) (*virtioFSSlotsResponse, error)
	Mount(ctx context.Context, hostPath string, readOnly bool) (string, error)
	Unmount(ctx context.Context, tag, hostPath string) error
}

type haSockVirtioFSClient struct {
	socketPath string
	httpClient *http.Client
}

func newHASockVirtioFSClient(socketPath string) *haSockVirtioFSClient {
	dialer := &net.Dialer{Timeout: 2 * time.Second}
	transport := &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", socketPath)
		},
	}
	return &haSockVirtioFSClient{
		socketPath: socketPath,
		httpClient: &http.Client{
			Transport: transport,
			Timeout:   5 * time.Second,
		},
	}
}

func decodeHostAgentError(body []byte, status int) string {
	var errPayload struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(body, &errPayload) == nil && strings.TrimSpace(errPayload.Message) != "" {
		return strings.TrimSpace(errPayload.Message)
	}
	return fmt.Sprintf("hostagent returned HTTP %d", status)
}

func (c *haSockVirtioFSClient) Slots(ctx context.Context) (*virtioFSSlotsResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://vz-hostagent/v1/virtiofs/slots", nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if err != nil {
		return nil, err
	}
	switch resp.StatusCode {
	case http.StatusOK:
		var out virtioFSSlotsResponse
		if err := json.Unmarshal(body, &out); err != nil {
			return nil, fmt.Errorf("invalid hostagent virtiofs slots response: %w", err)
		}
		return &out, nil
	case http.StatusNotFound, http.StatusNotImplemented:
		return nil, fmt.Errorf("%w: %s", errHotplugUnsupported, decodeHostAgentError(body, resp.StatusCode))
	default:
		return nil, errors.New(decodeHostAgentError(body, resp.StatusCode))
	}
}

func (c *haSockVirtioFSClient) Mount(ctx context.Context, hostPath string, readOnly bool) (string, error) {
	payload, err := json.Marshal(struct {
		HostPath string `json:"host_path"`
		ReadOnly bool   `json:"read_only"`
	}{
		HostPath: hostPath,
		ReadOnly: readOnly,
	})
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://vz-hostagent/v1/virtiofs/mount", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if err != nil {
		return "", err
	}
	switch resp.StatusCode {
	case http.StatusOK:
		var out struct {
			Tag string `json:"tag"`
		}
		if err := json.Unmarshal(body, &out); err != nil {
			return "", fmt.Errorf("invalid hostagent virtiofs mount response: %w", err)
		}
		if !isSafeVirtioFSTag(out.Tag) {
			return "", fmt.Errorf("hostagent returned invalid virtiofs tag %q", out.Tag)
		}
		return out.Tag, nil
	case http.StatusNotFound, http.StatusNotImplemented:
		return "", fmt.Errorf("%w: %s", errHotplugUnsupported, decodeHostAgentError(body, resp.StatusCode))
	case http.StatusBadRequest:
		return "", fmt.Errorf("%w: %s", errHotplugInvalidPath, decodeHostAgentError(body, resp.StatusCode))
	case http.StatusConflict:
		return "", fmt.Errorf("%w: %s", errHotplugNoFreeSlots, decodeHostAgentError(body, resp.StatusCode))
	case http.StatusServiceUnavailable:
		return "", fmt.Errorf("%w: %s", errHotplugVMNotRunning, decodeHostAgentError(body, resp.StatusCode))
	case http.StatusGatewayTimeout:
		return "", fmt.Errorf("%w: %s", errHotplugTimeout, decodeHostAgentError(body, resp.StatusCode))
	default:
		return "", errors.New(decodeHostAgentError(body, resp.StatusCode))
	}
}

func (c *haSockVirtioFSClient) Unmount(ctx context.Context, tag, hostPath string) error {
	payload, err := json.Marshal(struct {
		Tag      string `json:"tag,omitempty"`
		HostPath string `json:"host_path,omitempty"`
	}{
		Tag:      tag,
		HostPath: hostPath,
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://vz-hostagent/v1/virtiofs/unmount", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if err != nil {
		return err
	}
	switch resp.StatusCode {
	case http.StatusOK:
		return nil
	case http.StatusNotFound:
		return fmt.Errorf("%w: %s", errHotplugSlotNotFound, decodeHostAgentError(body, resp.StatusCode))
	case http.StatusNotImplemented:
		return fmt.Errorf("%w: %s", errHotplugUnsupported, decodeHostAgentError(body, resp.StatusCode))
	default:
		return errors.New(decodeHostAgentError(body, resp.StatusCode))
	}
}

func isSafeVirtioFSTag(tag string) bool {
	if tag == "" || len(tag) >= 36 {
		return false
	}
	for i := range len(tag) {
		ch := tag[i]
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_' || ch == '.' {
			continue
		}
		return false
	}
	return true
}

func (s *Service) hotplugClient() virtioFSHotplugClient {
	s.mu.Lock()
	injected := s.hotplugClientOverride
	s.mu.Unlock()
	if injected != nil {
		return injected
	}
	if s.deps.Guest == nil {
		return nil
	}
	instDir := strings.TrimSpace(s.deps.Guest.InstanceDir())
	if instDir == "" {
		return nil
	}
	sockPath := filepath.Join(instDir, vzengine.HostAgentSock)
	if _, err := os.Stat(sockPath); err != nil {
		return nil
	}
	return newHASockVirtioFSClient(sockPath)
}

// strictRelativeSubpath resolves symlinks on both paths and verifies targetPath is
// strictly nested inside parentPath without any ".." traversal or symlink escape.
func strictRelativeSubpath(parentPath, targetPath string) (string, bool) {
	if parentPath == "" || targetPath == "" || strings.ContainsRune(parentPath, 0) || strings.ContainsRune(targetPath, 0) {
		return "", false
	}
	if !filepath.IsAbs(parentPath) || !filepath.IsAbs(targetPath) {
		return "", false
	}
	parentReal, err := filepath.EvalSymlinks(parentPath)
	if err != nil {
		return "", false
	}
	targetReal, err := filepath.EvalSymlinks(targetPath)
	if err != nil {
		return "", false
	}
	parentReal = filepath.Clean(parentReal)
	targetReal = filepath.Clean(targetReal)
	if equalProjectPath(parentReal, targetReal) {
		return "", false
	}
	parentSlash := strings.TrimRight(filepath.ToSlash(parentReal), "/")
	targetSlash := strings.TrimRight(filepath.ToSlash(targetReal), "/")
	parentSegs := strings.Split(parentSlash, "/")
	targetSegs := strings.Split(targetSlash, "/")
	if len(targetSegs) <= len(parentSegs) {
		return "", false
	}
	for i := range parentSegs {
		if paths.Fold(targetSegs[i]) != paths.Fold(parentSegs[i]) {
			return "", false
		}
	}
	relSegs := targetSegs[len(parentSegs):]
	for _, seg := range relSegs {
		if seg == "" || seg == "." || seg == ".." {
			return "", false
		}
	}
	return strings.Join(relSegs, "/"), true
}

type virtioFSParentCandidate struct {
	hostPath string
	guestDir string
	isBind   bool
}

func (s *Service) findVirtioFSParent(hostPath string) (parentHostPath, parentGuestDir, relSubpath string, ok bool) {
	s.mu.Lock()
	candidates := make([]virtioFSParentCandidate, 0, len(s.projectShares))
	for p, share := range s.projectShares {
		if share == nil || !share.virtiofs || strings.TrimSpace(share.guestDir) == "" {
			continue
		}
		if share.done != nil {
			select {
			case <-share.done:
				continue
			default:
			}
		}
		candidates = append(candidates, virtioFSParentCandidate{
			hostPath: p,
			guestDir: share.guestDir,
			isBind:   share.parentBindFrom != "",
		})
	}
	s.mu.Unlock()

	var best virtioFSParentCandidate
	bestRel := ""
	found := false
	for _, cand := range candidates {
		rel, valid := strictRelativeSubpath(cand.hostPath, hostPath)
		if !valid {
			continue
		}
		if !found {
			best, bestRel, found = cand, rel, true
			continue
		}
		// Prefer direct (non-bind) virtiofs roots over bind-mounted ancestors so
		// removing an intermediate bind child does not disturb deeper children.
		if best.isBind && !cand.isBind {
			best, bestRel = cand, rel
			continue
		}
		if best.isBind == cand.isBind && len(cand.hostPath) > len(best.hostPath) {
			best, bestRel = cand, rel
		}
	}
	if !found {
		return "", "", "", false
	}
	return best.hostPath, best.guestDir, bestRel, true
}

const guestUnmountTreeHelper = `
unmount_tree() {
  local target="${1%/}"
  [ -n "$target" ] || return 0
  if [ -x /usr/bin/python3 ] && [ -r /proc/self/mountinfo ]; then
    while IFS= read -r -d '' mp; do
      [ -n "$mp" ] || continue
      umount "$mp" 2>/dev/null || umount -l "$mp" 2>/dev/null || fusermount3 -uz "$mp" 2>/dev/null || true
    done < <(/usr/bin/python3 - "$target" <<'PYUNMOUNT'
import re, sys
target = sys.argv[1].rstrip('/')
if not target:
    sys.exit(0)
_MAP = {'040': ' ', '011': '\t', '012': '\n', '134': '\\'}
def unescape(s):
    return re.sub(r'\\(040|011|012|134)', lambda m: _MAP[m.group(1)], s)
prefix = target + '/'
seen = set()
mounts = []
with open('/proc/self/mountinfo', 'r', encoding='utf-8', errors='surrogateescape') as f:
    for line in f:
        parts = line.split(' ')
        if len(parts) < 5:
            continue
        mp = unescape(parts[4])
        if mp == target or mp.startswith(prefix):
            if mp not in seen:
                seen.add(mp)
                mounts.append(mp)
mounts.sort(key=len, reverse=True)
out = sys.stdout.buffer
for mp in mounts:
    out.write(mp.encode('utf-8', errors='surrogateescape') + b'\0')
PYUNMOUNT
    )
  else
    local p
    for p in "$target/.git/hooks" "$target/.git/config"; do
      if findmnt -n --mountpoint "$p" >/dev/null 2>&1; then
        umount "$p" 2>/dev/null || umount -l "$p" 2>/dev/null || true
      fi
    done
    if findmnt -n --mountpoint "$target" >/dev/null 2>&1; then
      umount "$target" 2>/dev/null || umount -l "$target" 2>/dev/null || fusermount3 -uz "$target" 2>/dev/null || true
    fi
  fi
}
`

const guestGitProtectHelpers = `
RO_EMPTY_DIR=/run/ws-ro-empty
STAGE_BASE=/run/ws-mount-stage

is_ro_mountpoint() {
  findmnt -n -o OPTIONS --mountpoint "$1" 2>/dev/null | tail -n 1 | tr ',' '\n' | grep -qx ro
}

bind_mask_ro() {
  local src="$1" dst="$2"
  if [ -L "$dst" ]; then
    printf 'WS_GIT_PROTECT_ERR: refusing symlink at %s\n' "$dst" >&2
    return 1
  fi
  if is_ro_mountpoint "$dst"; then
    return 0
  fi
  if ! mount --bind "$src" "$dst"; then
    printf 'WS_GIT_PROTECT_ERR: bind mount failed at %s\n' "$dst" >&2
    return 1
  fi
  if ! mount -o remount,ro,bind "$dst"; then
    umount "$dst" 2>/dev/null || umount -l "$dst" 2>/dev/null || true
    printf 'WS_GIT_PROTECT_ERR: remount ro failed at %s\n' "$dst" >&2
    return 1
  fi
  if ! is_ro_mountpoint "$dst"; then
    umount "$dst" 2>/dev/null || umount -l "$dst" 2>/dev/null || true
    printf 'WS_GIT_PROTECT_ERR: mountpoint not ro after remount at %s\n' "$dst" >&2
    return 1
  fi
}

protect_git_meta_dir() {
  local meta="$1"
  [ ! -L "$meta" ] && [ -d "$meta" ] || return 0
  install -d -m 0555 "$RO_EMPTY_DIR"
  local hooks="$meta/hooks"
  if [ -L "$hooks" ]; then
    printf 'WS_GIT_PROTECT_ERR: refusing symlink at %s\n' "$hooks" >&2
    return 1
  fi
  if [ -e "$hooks" ]; then
    if [ ! -d "$hooks" ]; then
      printf 'WS_GIT_PROTECT_ERR: unexpected non-directory at %s\n' "$hooks" >&2
      return 1
    fi
    bind_mask_ro "$hooks" "$hooks" || return 1
  else
    mkdir "$hooks" || { printf 'WS_GIT_PROTECT_ERR: failed to create hooks mountpoint at %s\n' "$hooks" >&2; return 1; }
    if ! bind_mask_ro "$RO_EMPTY_DIR" "$hooks"; then
      rmdir "$hooks" 2>/dev/null || true
      return 1
    fi
  fi
  local cfg
  for cfg in "$meta/config" "$meta/config.worktree"; do
    if [ -L "$cfg" ]; then
      printf 'WS_GIT_PROTECT_ERR: refusing symlink at %s\n' "$cfg" >&2
      return 1
    fi
    if [ -e "$cfg" ]; then
      bind_mask_ro "$cfg" "$cfg" || return 1
    fi
  done
}

protect_git_subcontainer() {
  local container="$1"
  local depth="$2"
  [ -e "$container" ] || [ -L "$container" ] || return 0
  if [ -L "$container" ]; then
    printf 'WS_GIT_PROTECT_ERR: refusing symlink at %s\n' "$container" >&2
    return 1
  fi
  [ -d "$container" ] || return 0
  if [ "$depth" -gt 8 ]; then
    return 0
  fi
  local child
  while IFS= read -r -d '' child; do
    if [ -L "$child" ]; then
      printf 'WS_GIT_PROTECT_ERR: refusing symlink at %s\n' "$child" >&2
      return 1
    fi
    [ -d "$child" ] || continue
    if [ -e "$child/HEAD" ] || [ -e "$child/config" ] || [ -L "$child/config" ] || [ -e "$child/hooks" ] || [ -L "$child/hooks" ] || [ -e "$child/commondir" ] || [ -e "$child/gitdir" ] || [ -d "$child/objects" ] || [ -d "$child/refs" ]; then
      protect_git_meta_dir "$child" || return 1
      protect_git_subcontainer "$child/modules" $((depth + 1)) || return 1
      protect_git_subcontainer "$child/worktrees" $((depth + 1)) || return 1
    else
      protect_git_subcontainer "$child" $((depth + 1)) || return 1
    fi
  done < <(find "$container" -mindepth 1 -maxdepth 1 \( -type d -o -type l \) -print0)
}

protect_git_dir() {
  local gitdir="$1"
  [ ! -L "$gitdir" ] && [ -d "$gitdir" ] || return 0
  protect_git_meta_dir "$gitdir" || return 1
  protect_git_subcontainer "$gitdir/modules" 0 || return 1
  protect_git_subcontainer "$gitdir/worktrees" 0 || return 1
}

protect_git_tree() {
  local root="$1"
  [ -d "$root" ] || return 0
  while IFS= read -r -d '' gitdir; do
    protect_git_dir "$gitdir" || return 1
  done < <(find "$root" -maxdepth 3 \( -name node_modules -o -name .venv -o -name __pycache__ -o -name target -o -name dist -o -name build -o -name .cache \) -prune -o -name .git -type d -print0 -prune)
}
`

const guestAtomicVirtioFSMountScript = `set -euo pipefail
mode="$1"
target_uid="$2"
target_gid="$3"
guest_dir="$4"
probe_name="$5"
challenge="$6"
src_or_tag="$7"
parent_guest_dir="${8:-}"
` + guestUnmountTreeHelper + guestGitProtectHelpers + `
install -d -m 0700 "$STAGE_BASE"
if ! findmnt -n --mountpoint "$STAGE_BASE" >/dev/null 2>&1; then
  mount --bind "$STAGE_BASE" "$STAGE_BASE"
fi
mount --make-private "$STAGE_BASE"

if [ "$mode" = bind ]; then
  if [ "$(findmnt -n -o FSTYPE --mountpoint "$parent_guest_dir" 2>/dev/null | tail -n 1)" != virtiofs ]; then
    exit 1
  fi
  if [ ! -d "$src_or_tag" ] || [ -L "$src_or_tag" ]; then
    exit 1
  fi
  protect_git_tree "$src_or_tag" || exit 42
fi

stage="$(mktemp -d "$STAGE_BASE/mnt.XXXXXX")"
chmod 0700 "$stage"
committed=0
cleanup() {
  local rc=$?
  if [ "$committed" != 1 ] && [ -n "${stage:-}" ]; then
    unmount_tree "$stage"
    rmdir "$stage" 2>/dev/null || true
  fi
  return "$rc"
}
trap cleanup EXIT

if [ "$mode" = bind ]; then
  mount --bind "$src_or_tag" "$stage"
else
  mount -t virtiofs -o rw,relatime "$src_or_tag" "$stage"
fi
mount --make-private "$stage"

if [ "$(findmnt -n -o FSTYPE --mountpoint "$stage" 2>/dev/null | tail -n 1)" != virtiofs ]; then
  exit 1
fi
if [ "$(cat -- "$stage/$probe_name" 2>/dev/null)" != "$challenge" ]; then
  exit 1
fi

protect_git_tree "$stage" || exit 42

unmount_tree "$guest_dir"
mkdir -p "$guest_dir"
parent_dir="$(dirname "$guest_dir")"
if [ "$(basename "$parent_dir")" = Projects ]; then
  chown "$target_uid:$target_gid" "$parent_dir" 2>/dev/null || true
fi
chown "$target_uid:$target_gid" "$guest_dir"

mount --move "$stage" "$guest_dir"
committed=1
rmdir "$stage" 2>/dev/null || true
[ "$(findmnt -n -o FSTYPE --mountpoint "$guest_dir" 2>/dev/null | tail -n 1)" = virtiofs ]
`

const guestProtectGitTreeScript = `set -euo pipefail
root="$1"
` + guestGitProtectHelpers + `
if findmnt -n --mountpoint "$root" >/dev/null 2>&1; then
  mount --make-private "$root" 2>/dev/null || true
fi
protect_git_tree "$root" || exit 42
`

const guestUnmountTreeScript = `set -euo pipefail
target="$1"
` + guestUnmountTreeHelper + `
unmount_tree "$target"
`

func buildAtomicVirtioFSMountCommand(mode, guestDir, probeName, challenge, srcOrTag, parentGuestDir string) string {
	return `sudo -n bash -c ` + shellescape.Quote(guestAtomicVirtioFSMountScript) +
		` _ ` + shellescape.Quote(mode) +
		` "$(id -u)" "$(id -g)" ` +
		shellescape.Quote(guestDir) + ` ` +
		shellescape.Quote(probeName) + ` ` +
		shellescape.Quote(challenge) + ` ` +
		shellescape.Quote(srcOrTag) + ` ` +
		shellescape.Quote(parentGuestDir)
}

func buildProtectGitTreeCommand(guestDir string) string {
	return `sudo -n bash -c ` + shellescape.Quote(guestProtectGitTreeScript) + ` _ ` + shellescape.Quote(guestDir)
}

func buildUnmountGuestDirCommand(guestDir string) string {
	return `sudo -n bash -c ` + shellescape.Quote(guestUnmountTreeScript) + ` _ ` + shellescape.Quote(strings.TrimRight(guestDir, "/"))
}

type vsockGuestExecError struct {
	code   int
	stderr string
}

func (e *vsockGuestExecError) Error() string {
	if e.stderr != "" {
		return fmt.Sprintf("vsock guest exec exited with status %d: %s", e.code, e.stderr)
	}
	return fmt.Sprintf("vsock guest exec exited with status %d", e.code)
}

func (s *Service) resolveGuestWorkUser() string {
	if p := s.profile(); p != "" {
		if gp, err := guestprofile.Load(p); err == nil && gp != nil && strings.TrimSpace(gp.WorkUser()) != "" {
			return strings.TrimSpace(gp.WorkUser())
		}
	}
	if s.deps.Guest != nil {
		if instDir := strings.TrimSpace(s.deps.Guest.InstanceDir()); instDir != "" {
			if cfg, err := vzengine.LoadInstanceConfig(instDir); err == nil && cfg != nil && strings.TrimSpace(cfg.WorkUser) != "" {
				return strings.TrimSpace(cfg.WorkUser)
			}
		}
	}
	return "devuser"
}

func (s *Service) buildVsockAtomicVirtioFSMountScript(mode, guestDir, probeName, challenge, srcOrTag, parentGuestDir string) string {
	workUser := shellescape.Quote(s.resolveGuestWorkUser())
	tailArgs := shellescape.Quote(guestAtomicVirtioFSMountScript) +
		` _ ` + shellescape.Quote(mode) +
		` "$target_uid" "$target_gid" ` +
		shellescape.Quote(guestDir) + ` ` +
		shellescape.Quote(probeName) + ` ` +
		shellescape.Quote(challenge) + ` ` +
		shellescape.Quote(srcOrTag) + ` ` +
		shellescape.Quote(parentGuestDir)
	return `export PATH="${PATH:+$PATH:}/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
target_uid="$(id -u -- ` + workUser + ` 2>/dev/null || id -u)"
target_gid="$(id -g -- ` + workUser + ` 2>/dev/null || id -g)"
if [ "$(id -u)" = 0 ]; then
  exec /bin/bash -c ` + tailArgs + `
else
  exec sudo -n /bin/bash -c ` + tailArgs + `
fi`
}

func buildVsockRootBashScript(script, arg string) string {
	tailArgs := shellescape.Quote(script) + ` _ ` + shellescape.Quote(arg)
	return `export PATH="${PATH:+$PATH:}/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
if [ "$(id -u)" = 0 ]; then
  exec /bin/bash -c ` + tailArgs + `
else
  exec sudo -n /bin/bash -c ` + tailArgs + `
fi`
}

// execHotplugGuestCommand runs vsockScript over native AF_VSOCK RPC (VsockPortRPC)
// when no test hotplug override is injected and ha.sock is reachable, falling back
// seamlessly to s.deps.Guest.Guest (SSH) on any vsock dial or RPC transport error.
func (s *Service) execHotplugGuestCommand(ctx context.Context, vsockScript, fallbackSSHCmd string) ([]byte, error) {
	if s.deps.Guest == nil {
		return nil, errors.New("guest executor unavailable")
	}
	s.mu.Lock()
	hasOverride := s.hotplugClientOverride != nil
	s.mu.Unlock()

	if !hasOverride && strings.TrimSpace(vsockScript) != "" {
		if instDir := strings.TrimSpace(s.deps.Guest.InstanceDir()); instDir != "" {
			sockPath := filepath.Join(instDir, vzengine.HostAgentSock)
			if _, err := os.Stat(sockPath); err == nil {
				rpcCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
				conn, dialErr := vzengine.DialVsockViaHASock(rpcCtx, sockPath, vzengine.VsockPortRPC)
				if dialErr == nil {
					client := guestd.NewClient(conn, conn, conn)
					var res guestd.ExecResult
					callErr := client.Call(rpcCtx, "exec", guestd.ExecRequest{
						Script:     vsockScript,
						Cmd:        []string{"/bin/bash", "--noprofile", "--norc", "-c", vsockScript},
						TimeoutSec: 10,
					}, &res)
					_ = client.Close()
					cancel()
					if callErr == nil {
						if res.Code == 0 {
							return res.Stdout, nil
						}
						combined := append([]byte(nil), res.Stdout...)
						if len(res.Stderr) > 0 {
							if len(combined) > 0 && combined[len(combined)-1] != '\n' {
								combined = append(combined, '\n')
							}
							combined = append(combined, res.Stderr...)
						}
						return combined, &vsockGuestExecError{
							code:   res.Code,
							stderr: strings.TrimSpace(string(res.Stderr)),
						}
					}
				} else {
					cancel()
				}
			}
		}
	}
	return s.deps.Guest.Guest(ctx, fallbackSSHCmd)
}

func (s *Service) execProtectGitTree(ctx context.Context, guestDir string) ([]byte, error) {
	return s.execHotplugGuestCommand(
		ctx,
		buildVsockRootBashScript(guestProtectGitTreeScript, guestDir),
		buildProtectGitTreeCommand(guestDir),
	)
}

func isGitProtectFailure(out []byte, err error) bool {
	if err == nil {
		return false
	}
	if strings.Contains(string(out), "WS_GIT_PROTECT_ERR:") || strings.Contains(err.Error(), "WS_GIT_PROTECT_ERR:") {
		return true
	}
	var vErr *vsockGuestExecError
	if errors.As(err, &vErr) && vErr.code == 42 {
		return true
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == 42 {
		return true
	}
	var exitCoder interface{ ExitCode() int }
	if errors.As(err, &exitCoder) && exitCoder.ExitCode() == 42 {
		return true
	}
	return false
}

func isAmbiguousHotplugMountError(err error) bool {
	if err == nil {
		return false
	}
	return !errors.Is(err, errHotplugUnsupported) &&
		!errors.Is(err, errHotplugNoFreeSlots) &&
		!errors.Is(err, errHotplugInvalidPath) &&
		!errors.Is(err, errHotplugVMNotRunning)
}

func (s *Service) scheduleHotplugSlotCleanup(client virtioFSHotplugClient, hostPath string) {
	if client == nil || strings.TrimSpace(hostPath) == "" {
		return
	}
	s.cleanupWG.Add(1)
	go func() {
		defer s.cleanupWG.Done()
		// Skip cleanup if another call has since recorded a live hotplug virtiofs share for this hostPath.
		s.mu.Lock()
		share := s.projectShares[hostPath]
		activeHotplug := false
		if share != nil && share.virtiofs && share.hotplugTag != "" {
			select {
			case <-share.done:
			default:
				activeHotplug = true
			}
		}
		s.mu.Unlock()
		if activeHotplug {
			return
		}
		ctx, cancel := context.WithTimeout(s.lifetimeContext(), 5*time.Second)
		defer cancel()
		if err := client.Unmount(ctx, "", hostPath); err != nil && !errors.Is(err, errHotplugSlotNotFound) && !errors.Is(err, errHotplugUnsupported) {
			s.logger.Debug("async virtiofs hotplug slot cleanup after ambiguous mount error failed",
				slog.String("path", hostPath),
				slog.Any("error", err),
			)
		}
	}()
}

func (s *Service) tryMountParentVirtioFSBind(ctx context.Context, hostPath, guestDir, probeName, challenge string) (*projectShare, error) {
	if s.deps.Guest == nil {
		return nil, nil
	}
	parentHostPath, parentGuestDir, relSubpath, ok := s.findVirtioFSParent(hostPath)
	if !ok {
		return nil, nil
	}
	srcGuestDir := strings.TrimRight(parentGuestDir, "/") + "/" + relSubpath
	bindCmd := buildAtomicVirtioFSMountCommand("bind", guestDir, probeName, challenge, srcGuestDir, parentGuestDir)
	vsockBindScript := s.buildVsockAtomicVirtioFSMountScript("bind", guestDir, probeName, challenge, srcGuestDir, parentGuestDir)
	if out, err := s.execHotplugGuestCommand(ctx, vsockBindScript, bindCmd); err != nil {
		if isGitProtectFailure(out, err) {
			s.logger.Error("parent virtiofs bind mount aborted: git read-only protection failed",
				slog.String("path", hostPath),
				slog.String("parent", parentHostPath),
				slog.Any("error", err),
			)
			return nil, errGitProtectFailed
		}
		s.logger.Debug("parent virtiofs bind mount skipped",
			slog.String("path", hostPath),
			slog.String("parent", parentHostPath),
			slog.Any("error", err),
		)
		return nil, nil
	}
	return &projectShare{
		virtiofs:       true,
		guestDir:       guestDir,
		parentBindFrom: parentHostPath,
		done:           make(chan struct{}),
	}, nil
}

func (s *Service) tryMountHotplugVirtioFS(ctx context.Context, hostPath, guestDir, probeName, challenge string) (*projectShare, error) {
	if s.deps.Guest == nil {
		return nil, nil
	}
	client := s.hotplugClient()
	if client == nil {
		return nil, nil
	}
	tag, err := client.Mount(ctx, hostPath, false)
	if err != nil {
		if errors.Is(err, errHotplugUnsupported) {
			s.logger.Debug("virtiofs hotplug unsupported by running hostagent",
				slog.String("path", hostPath),
				slog.Any("error", err),
			)
		} else {
			s.logger.Warn("virtiofs hotplug slot allocation failed",
				slog.String("path", hostPath),
				slog.Any("error", err),
			)
			if isAmbiguousHotplugMountError(err) {
				// Mount may have completed after client timeout (e.g. macOS wake stall);
				// trigger idempotent async unmount by hostPath so no slot leaks.
				s.scheduleHotplugSlotCleanup(client, hostPath)
			}
		}
		return nil, nil
	}

	mountCmd := buildAtomicVirtioFSMountCommand("hotplug", guestDir, probeName, challenge, tag, "")
	vsockMountScript := s.buildVsockAtomicVirtioFSMountScript("hotplug", guestDir, probeName, challenge, tag, "")
	if out, err := s.execHotplugGuestCommand(ctx, vsockMountScript, mountCmd); err != nil {
		_ = s.releaseHotplugSlot(tag, hostPath)
		if isGitProtectFailure(out, err) {
			s.logger.Error("virtiofs hotplug aborted: git read-only protection failed; slot released",
				slog.String("path", hostPath),
				slog.String("tag", tag),
				slog.Any("error", err),
			)
			return nil, errGitProtectFailed
		}
		s.logger.Warn("guest mount for virtiofs hotplug slot failed; slot released",
			slog.String("path", hostPath),
			slog.String("tag", tag),
			slog.Any("error", err),
		)
		return nil, nil
	}

	return &projectShare{
		virtiofs:   true,
		guestDir:   guestDir,
		hotplugTag: tag,
		done:       make(chan struct{}),
	}, nil
}

func parseVirtioFSBindSource(source string) (baseTag, relSubpath string, isBind bool) {
	source = strings.TrimSpace(source)
	idx := strings.IndexByte(source, '[')
	if idx <= 0 || !strings.HasSuffix(source, "]") {
		return source, "", false
	}
	baseTag = source[:idx]
	rawSub := source[idx+1 : len(source)-1]
	rawSub = unescapeMountOctal(rawSub)
	cleaned := strings.TrimPrefix(filepath.ToSlash(rawSub), "/")
	cleaned = strings.TrimRight(cleaned, "/")
	if cleaned == "" || cleaned == "." {
		return baseTag, "", false
	}
	return baseTag, cleaned, true
}

func unescapeMountOctal(s string) string {
	if !strings.ContainsRune(s, '\\') {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); {
		if s[i] == '\\' && i+3 < len(s) {
			switch s[i+1 : i+4] {
			case "040":
				b.WriteByte(' ')
				i += 4
				continue
			case "011":
				b.WriteByte('\t')
				i += 4
				continue
			case "012":
				b.WriteByte('\n')
				i += 4
				continue
			case "134":
				b.WriteByte('\\')
				i += 4
				continue
			}
		}
		b.WriteByte(s[i])
		i++
	}
	return b.String()
}

func (s *Service) recoverParentBindFrom(ctx context.Context, hostPath, baseTag, bindRel string) (parentHostPath, parentGuestDir, relSubpath string) {
	// 1. Check already-recovered active virtiofs parent shares first (RestoreProjectShares runs shallow-to-deep).
	if pHost, pGuest, rel, ok := s.findVirtioFSParent(hostPath); ok {
		s.mu.Lock()
		pShare := s.projectShares[pHost]
		pTag := ""
		if pShare != nil {
			pTag = pShare.hotplugTag
		}
		s.mu.Unlock()
		if (pTag != "" && baseTag != "" && pTag == baseTag) || rel == bindRel || strings.HasSuffix(bindRel, "/"+rel) {
			return pHost, pGuest, rel
		}
	}

	// 2. Match baseTag against hostagent hotplug slots to find the owning root host directory.
	if baseTag != "" {
		if client := s.hotplugClient(); client != nil {
			if status, err := client.Slots(ctx); err == nil && status != nil && status.Supported {
				for _, slot := range status.Slots {
					if slot.InUse && slot.Tag == baseTag && slot.HostPath != "" {
						if rel, valid := strictRelativeSubpath(slot.HostPath, hostPath); valid && (rel == bindRel || strings.HasSuffix(bindRel, "/"+rel)) {
							return slot.HostPath, s.CLIWorkspace(slot.HostPath), rel
						}
					}
				}
			}
		}
	}

	// 3. Fallback: match persisted authorized paths (e.g. static vz.json parent virtiofs mount).
	if paths, err := s.ProjectPaths(); err == nil {
		bestParent := ""
		bestRel := ""
		for _, cand := range paths {
			rel, valid := strictRelativeSubpath(cand, hostPath)
			if !valid {
				continue
			}
			if rel == bindRel || strings.HasSuffix(bindRel, "/"+rel) {
				if bestParent == "" || len(cand) > len(bestParent) {
					bestParent = cand
					bestRel = rel
				}
			}
		}
		if bestParent != "" {
			return bestParent, s.CLIWorkspace(bestParent), bestRel
		}
	}
	return "", "", ""
}

func (s *Service) lookupHotplugTagForPath(ctx context.Context, hostPath string) string {
	client := s.hotplugClient()
	if client == nil {
		return ""
	}
	status, err := client.Slots(ctx)
	if err != nil || status == nil || !status.Supported {
		return ""
	}
	canonical := hostPath
	if resolved, err := filepath.EvalSymlinks(hostPath); err == nil {
		canonical = filepath.Clean(resolved)
	}
	for _, slot := range status.Slots {
		if !slot.InUse {
			continue
		}
		if slot.HostPath == hostPath || slot.HostPath == canonical {
			return slot.Tag
		}
	}
	return ""
}

func (s *Service) releaseHotplugSlot(tag, hostPath string) error {
	client := s.hotplugClient()
	if client == nil {
		return errHotplugUnsupported
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return client.Unmount(ctx, tag, hostPath)
}

func (s *Service) unmountGuestProjectDir(ctx context.Context, guestDir string) {
	if s.deps.Guest == nil || strings.TrimSpace(guestDir) == "" {
		return
	}
	trimmed := strings.TrimRight(guestDir, "/")
	_, _ = s.execHotplugGuestCommand(
		ctx,
		buildVsockRootBashScript(guestUnmountTreeScript, trimmed),
		buildUnmountGuestDirCommand(guestDir),
	)
}
