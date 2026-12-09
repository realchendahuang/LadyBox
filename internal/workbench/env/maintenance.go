package env

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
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
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"al.essio.dev/pkg/shellescape"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/guestconn"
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

const (
	maintenancePort                = 18961
	maintenanceVsockExecTimeoutSec = 300
	verifiedExitProbeEnv           = "LADYBOX_VERIFIED_EXIT_PROBE"
	verifiedExitProbeMaxAge        = 45 * time.Second
	verifiedExitProbeKeyFile       = ".verified-exit-probe.key"
	verifiedExitProbeDomain        = "ladybox-verified-exit-probe-v1\x00"
	instantResumeRPCTimeout        = 4 * time.Second
)

// Unexported test seams; nil/default in production.
var (
	probeExitIPWithLocFn      = cage.ProbeExitIPWithLoc
	maintenanceNowFn          = time.Now
	maintenanceHASockOverride func(configPath string) string
	maintenanceSSHRunner      func(ctx context.Context, s *Service, maintenance bool, args ...string) *exec.Cmd
	runOfflineGuestScriptFn   = runOfflineGuestScript
	runMaintenanceSSHScriptFn = runMaintenanceSSHScript

	processProbeKeyOnce sync.Once
	processProbeKey     []byte
)

type verifiedExitProbe struct {
	Version     int    `json:"v"`
	Nonce       string `json:"nonce"`
	ParentPID   int    `json:"ppid"`
	JobID       string `json:"job_id,omitempty"`
	VerifiedAt  int64  `json:"verified_at_ms"`
	Fingerprint string `json:"fingerprint"`
	ExitIP      string `json:"exit_ip"`
	CountryCode string `json:"country_code"`
}

type verifiedExitProbeKeyRecord struct {
	Version int    `json:"v"`
	PID     int    `json:"pid"`
	JobID   string `json:"job_id,omitempty"`
	Key     []byte `json:"key"`
}

func getProcessExitProbeKey() ([]byte, error) {
	var initErr error
	processProbeKeyOnce.Do(func() {
		key := make([]byte, 32)
		if _, err := rand.Read(key); err != nil {
			initErr = err
			return
		}
		processProbeKey = key
	})
	if initErr != nil || len(processProbeKey) != 32 {
		if initErr == nil {
			initErr = errors.New("exit probe HMAC key unavailable")
		}
		return nil, initErr
	}
	return processProbeKey, nil
}

func computeVerifiedExitProbeMAC(key []byte, payloadB64 string) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(verifiedExitProbeDomain))
	_, _ = mac.Write([]byte(payloadB64))
	return mac.Sum(nil)
}

func signVerifiedExitProbeWithKey(key []byte, cfg cage.Config, exitIP, countryCode string, verifiedAt time.Time, jobID string) (string, error) {
	exitIP = strings.TrimSpace(exitIP)
	countryCode = strings.TrimSpace(countryCode)
	if len(key) != 32 || exitIP == "" || verifiedAt.IsZero() {
		return "", errors.New("incomplete verified exit probe")
	}
	if state, _ := exitpolicy.CheckBasicPolicy(cfg.ExitPolicy, exitIP, countryCode); state != exitpolicy.Passed {
		return "", errors.New("exit probe does not satisfy basic policy")
	}
	nonceBytes := make([]byte, 16)
	if _, err := rand.Read(nonceBytes); err != nil {
		return "", err
	}
	raw, err := json.Marshal(verifiedExitProbe{
		Version:     1,
		Nonce:       hex.EncodeToString(nonceBytes),
		ParentPID:   os.Getpid(),
		JobID:       strings.TrimSpace(jobID),
		VerifiedAt:  verifiedAt.UnixMilli(),
		Fingerprint: cfg.Fingerprint(),
		ExitIP:      exitIP,
		CountryCode: countryCode,
	})
	if err != nil {
		return "", err
	}
	payloadB64 := base64.RawURLEncoding.EncodeToString(raw)
	sigB64 := base64.RawURLEncoding.EncodeToString(computeVerifiedExitProbeMAC(key, payloadB64))
	return payloadB64 + "." + sigB64, nil
}

func encodeVerifiedExitProbe(cfg cage.Config, exitIP, countryCode string, verifiedAt time.Time, jobID string) (string, error) {
	key, err := getProcessExitProbeKey()
	if err != nil {
		return "", err
	}
	return signVerifiedExitProbeWithKey(key, cfg, exitIP, countryCode, verifiedAt, jobID)
}

// encodeVerifiedExitProbeForProfile creates a per-invocation HMAC-authenticated
// verified exit probe token and persists its 0600 verification key inside profile
// for the direct child process (`cage up`), returning a cleanup func that deletes
// the key file as soon as the child exits.
func encodeVerifiedExitProbeForProfile(profile string, cfg cage.Config, exitIP, countryCode string, verifiedAt time.Time, jobID string) (string, func(), error) {
	if strings.TrimSpace(profile) == "" {
		tok, err := encodeVerifiedExitProbe(cfg, exitIP, countryCode, verifiedAt, jobID)
		return tok, func() {}, err
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return "", func() {}, err
	}
	tok, err := signVerifiedExitProbeWithKey(key, cfg, exitIP, countryCode, verifiedAt, jobID)
	if err != nil {
		clear(key)
		return "", func() {}, err
	}
	keyPath := filepath.Join(profile, verifiedExitProbeKeyFile)
	rec := verifiedExitProbeKeyRecord{
		Version: 1,
		PID:     os.Getpid(),
		JobID:   strings.TrimSpace(jobID),
		Key:     key,
	}
	if err := core.WritePrivate(keyPath, rec); err != nil {
		clear(key)
		return "", func() {}, err
	}
	clear(key)
	cleanup := func() {
		_ = os.Remove(keyPath)
	}
	return tok, cleanup, nil
}

func loadVerifiedExitProbeKeyRecord(profile string) (verifiedExitProbeKeyRecord, bool) {
	if strings.TrimSpace(profile) == "" {
		return verifiedExitProbeKeyRecord{}, false
	}
	keyPath := filepath.Join(profile, verifiedExitProbeKeyFile)
	info, err := os.Lstat(keyPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > 4096 {
		return verifiedExitProbeKeyRecord{}, false
	}
	if err := host.CheckPrivateFile(keyPath); err != nil {
		return verifiedExitProbeKeyRecord{}, false
	}
	raw, err := os.ReadFile(keyPath)
	if err != nil {
		return verifiedExitProbeKeyRecord{}, false
	}
	var rec verifiedExitProbeKeyRecord
	if json.Unmarshal(raw, &rec) != nil || rec.Version != 1 || rec.PID <= 0 || len(rec.Key) != 32 {
		return verifiedExitProbeKeyRecord{}, false
	}
	return rec, true
}

func reusableVerifiedExitProbe(profile string, cfg cage.Config, now time.Time) (exitIP, countryCode string, ok bool) {
	encoded := strings.TrimSpace(os.Getenv(verifiedExitProbeEnv))
	if encoded == "" {
		return "", "", false
	}
	payloadB64, sigB64, hasSep := strings.Cut(encoded, ".")
	if !hasSep || payloadB64 == "" || sigB64 == "" || strings.Contains(sigB64, ".") {
		return "", "", false
	}
	gotMAC, err := base64.RawURLEncoding.DecodeString(sigB64)
	if err != nil || len(gotMAC) != sha256.Size {
		return "", "", false
	}
	raw, err := base64.RawURLEncoding.DecodeString(payloadB64)
	if err != nil {
		return "", "", false
	}
	var p verifiedExitProbe
	if err := json.Unmarshal(raw, &p); err != nil {
		return "", "", false
	}
	if p.Version != 1 || len(strings.TrimSpace(p.Nonce)) < 16 {
		return "", "", false
	}
	// Accept only when invoked by a direct child of the controller process that
	// created the token (or in-process during unit tests).
	sameProc := p.ParentPID > 0 && os.Getpid() == p.ParentPID
	childProc := p.ParentPID > 0 && os.Getppid() == p.ParentPID
	if !sameProc && !childProc {
		return "", "", false
	}

	macValid := false
	var keyRecJobID string
	if rec, hasRec := loadVerifiedExitProbeKeyRecord(profile); hasRec && rec.PID == p.ParentPID {
		expected := computeVerifiedExitProbeMAC(rec.Key, payloadB64)
		clear(rec.Key)
		if hmac.Equal(gotMAC, expected) {
			macValid = true
			keyRecJobID = strings.TrimSpace(rec.JobID)
		}
	}
	if !macValid && sameProc {
		if key, kerr := getProcessExitProbeKey(); kerr == nil {
			expected := computeVerifiedExitProbeMAC(key, payloadB64)
			if hmac.Equal(gotMAC, expected) {
				macValid = true
			}
		}
	}
	if !macValid {
		return "", "", false
	}

	envJob := strings.TrimSpace(os.Getenv(cage.JobEnv))
	if keyRecJobID != "" && p.JobID != keyRecJobID {
		return "", "", false
	}
	if p.JobID != "" {
		if childProc && envJob != p.JobID {
			return "", "", false
		}
		if sameProc && envJob != "" && envJob != p.JobID {
			return "", "", false
		}
	}
	if p.VerifiedAt <= 0 {
		return "", "", false
	}
	age := now.Sub(time.UnixMilli(p.VerifiedAt))
	if age < -2*time.Second || age > verifiedExitProbeMaxAge {
		return "", "", false
	}
	if p.Fingerprint == "" || p.Fingerprint != cfg.Fingerprint() {
		return "", "", false
	}
	ip := strings.TrimSpace(p.ExitIP)
	cc := strings.TrimSpace(p.CountryCode)
	if ip == "" {
		return "", "", false
	}
	if state, _ := exitpolicy.CheckBasicPolicy(cfg.ExitPolicy, ip, cc); state != exitpolicy.Passed {
		return "", "", false
	}
	return ip, cc, true
}

func resolveMaintenanceHASock(configPath string) string {
	if maintenanceHASockOverride != nil {
		return maintenanceHASockOverride(configPath)
	}
	profile := filepath.Dir(configPath)
	if profile == "" {
		return ""
	}
	s := &Service{profile: profile, configPath: configPath}
	instDir := strings.TrimSpace(s.InstanceDir())
	if instDir == "" {
		return ""
	}
	return filepath.Join(instDir, vzengine.HostAgentSock)
}

const instantResumeGuestProbeScript = `set -euo pipefail
export PATH="${PATH:+$PATH:}/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
work_home="${CAGE_RESUME_ROOT:-}$1"
browser_home="${CAGE_RESUME_ROOT:-}$2"
headless="${CAGE_HEADLESS_VM:-0}"
etc_dir="${CAGE_RESUME_ETC_DIR:-/etc/workbench}"
ro_empty_dir="${CAGE_RESUME_RO_EMPTY_DIR:-/run/ws-ro-empty}"
mountinfo_path="${CAGE_RESUME_MOUNTINFO:-/proc/self/mountinfo}"
unit_dirs_raw="${CAGE_RESUME_UNIT_DIRS:-/etc/systemd/system:/run/systemd/system:/usr/lib/systemd/system:/lib/systemd/system}"
netplan_dir="${CAGE_RESUME_NETPLAN_DIR:-${CAGE_RESUME_ROOT:-}/etc/netplan}"

run_root() {
  if [ "$(id -u)" = 0 ]; then
    "$@"
  else
    sudo -n "$@"
  fi
}

run_root test -s "$etc_dir/components.json" || exit 10
run_root test -s "$etc_dir/environment" || exit 11
if [ "$headless" != "1" ]; then
  run_root test -s "$work_home/.config/workbench/browser-password" || exit 12
  run_root test -s "$browser_home/.vnc/passwd" || exit 13
else
  run_root test -s "$etc_dir/browser-control.json" || exit 12
  run_root test -f "$etc_dir/host-browser-mode" || exit 13
fi
if [ -d "$netplan_dir" ]; then
  for _np_file in "$netplan_dir"/*.yaml "$netplan_dir"/*.yml; do
    run_root test -f "$_np_file" 2>/dev/null || continue
    if run_root grep -Eq '^[[:space:]]*nameservers:' "$_np_file" 2>/dev/null; then
      if run_root grep -Eo '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' "$_np_file" 2>/dev/null | grep -Evq '^(192\.168\.105\.|127\.)'; then
        exit 16
      fi
    fi
  done
fi

if [ "$headless" != "1" ]; then
  systemctl is-active --quiet ws-display ws-browser || exit 14
  IFS=':' read -r -a _unit_dirs <<< "$unit_dirs_raw"
  for _ud in "${_unit_dirs[@]+"${_unit_dirs[@]}"}"; do
    if [ -n "$_ud" ] && [ -e "$_ud/ws-browser-agent.service" ]; then
      systemctl is-active --quiet ws-browser-agent || exit 15
      break
    fi
  done
fi

is_ro_mountpoint() {
  findmnt -n -o OPTIONS --mountpoint "$1" 2>/dev/null | tail -n 1 | tr ',' '\n' | grep -qx ro
}

bind_mask_ro() {
  local src="$1" dst="$2"
  if [ -L "$dst" ]; then
    return 1
  fi
  if is_ro_mountpoint "$dst"; then
    return 0
  fi
  run_root mount --bind "$src" "$dst" || return 1
  run_root mount --make-private "$dst" 2>/dev/null || true
  if ! run_root mount -o remount,ro,bind "$dst" || ! is_ro_mountpoint "$dst"; then
    run_root umount "$dst" 2>/dev/null || run_root umount -l "$dst" 2>/dev/null || true
    return 1
  fi
}

protect_git_meta_dir() {
  local meta="$1"
  [ ! -L "$meta" ] && [ -d "$meta" ] || return 0
  run_root install -d -m 0555 "$ro_empty_dir"
  local hooks="$meta/hooks"
  if [ -L "$hooks" ]; then
    return 1
  fi
  if [ -e "$hooks" ]; then
    [ -d "$hooks" ] || return 1
    bind_mask_ro "$hooks" "$hooks" || return 1
  else
    run_root mkdir "$hooks" || return 1
    if ! bind_mask_ro "$ro_empty_dir" "$hooks"; then
      run_root rmdir "$hooks" 2>/dev/null || true
      return 1
    fi
  fi
  local cfg
  for cfg in "$meta/config" "$meta/config.worktree"; do
    if [ -L "$cfg" ]; then
      return 1
    fi
    if [ -e "$cfg" ]; then
      bind_mask_ro "$cfg" "$cfg" || return 1
    fi
  done
}

protect_git_subcontainer() {
  local container="$1" depth="$2"
  [ -e "$container" ] || [ -L "$container" ] || return 0
  if [ -L "$container" ]; then
    return 1
  fi
  [ -d "$container" ] || return 0
  [ "$depth" -le 8 ] || return 0
  local child
  while IFS= read -r -d '' child; do
    if [ -L "$child" ]; then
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
  done < <(find "$container" -mindepth 1 -maxdepth 1 \( -type d -o -type l \) -print0 2>/dev/null)
}

protect_git_dir() {
  local gitdir="$1"
  if [ -L "$gitdir" ]; then
    return 1
  fi
  [ -d "$gitdir" ] || return 0
  protect_git_meta_dir "$gitdir" || return 1
  protect_git_subcontainer "$gitdir/modules" 0 || return 1
  protect_git_subcontainer "$gitdir/worktrees" 0 || return 1
}

protect_git_paths() {
  local proj_dir="$1" gitdir
  [ -d "$proj_dir" ] || return 0
  if command -v findmnt >/dev/null 2>&1 && findmnt -n --mountpoint "$proj_dir" >/dev/null 2>&1; then
    run_root mount --make-private "$proj_dir" 2>/dev/null || true
  fi
  while IFS= read -r -d '' gitdir; do
    protect_git_dir "$gitdir" || exit 42
  done < <(find "$proj_dir" -maxdepth 3 \( -name node_modules -o -name .venv -o -name __pycache__ -o -name target -o -name dist -o -name build -o -name .cache \) -prune -o -name .git \( -type d -o -type l \) -print0 -prune 2>/dev/null)
}

unescape_mount_path() {
  local s="$1"
  local sentinel=$'\x01'
  s="${s//\\134/$sentinel}"
  s="${s//\\040/ }"
  s="${s//\\011/$'\t'}"
  s="${s//\\012/$'\n'}"
  s="${s//$sentinel/\\}"
  printf '%s' "$s"
}

ud_custom=""
if [ -r "$etc_dir/userdata-homes.env" ]; then
  while IFS= read -r _line; do
    case "$_line" in
      USERDATA_MOUNT=*)
        _v="${_line#USERDATA_MOUNT=}"
        _v="${_v#\"}"; _v="${_v%\"}"
        _v="${_v#\'}"; _v="${_v%\'}"
        ud_custom="${_v%/}"
        ;;
    esac
  done < "$etc_dir/userdata-homes.env"
fi

is_ignored_mount() {
  local p="${1%/}"
  [ -n "$p" ] && [ "$p" != "/" ] || return 0
  case "$p" in
    /proc|/proc/*|/sys|/sys/*|/dev|/dev/*|/run|/run/*|/tmp/lima|/tmp/lima/*|/mnt/lima-userdata|/mnt/lima-userdata/*|/mnt/lima-userdata-*|*/.git/hooks|*/.git/config|*/.git/config.worktree)
      return 0
      ;;
  esac
  if [ -n "$ud_custom" ] && { [ "$p" = "$ud_custom" ] || [[ "$p" == "$ud_custom/"* ]]; }; then
    return 0
  fi
  return 1
}

seen_targets=$'\n'
check_shared_dir() {
  local d="${1%/}"
  [ -n "$d" ] || return 0
  if is_ignored_mount "$d"; then
    return 0
  fi
  [ ! -L "$d" ] && [ -d "$d" ] || return 0
  case "$seen_targets" in
    *$'\n'"$d"$'\n'*) return 0 ;;
  esac
  seen_targets="${seen_targets}${d}"$'\n'
  protect_git_paths "$d"
}

if [ -r "$mountinfo_path" ]; then
  while IFS= read -r _mline; do
    _before="${_mline%% - *}"
    [ "$_before" != "$_mline" ] || continue
    _after="${_mline#* - }"
    _fstype="${_after%% *}"
    if [ "$_fstype" = "virtiofs" ]; then
      read -r _f1 _f2 _f3 _f4 _mp _rest <<< "$_before"
      if [ -n "${_mp:-}" ]; then
        check_shared_dir "$(unescape_mount_path "$_mp")"
      fi
    fi
  done < "$mountinfo_path"
fi

check_shared_dir "$work_home/Workspace"
if [ -d "$work_home/Projects" ] && [ ! -L "$work_home/Projects" ]; then
  for _proj in "$work_home/Projects"/*; do
    [ -e "$_proj" ] || continue
    check_shared_dir "$_proj"
  done
fi

b64_file() {
  if [ -r "$1" ]; then
    base64 < "$1" | tr -d '\r\n'
  elif run_root test -r "$1" 2>/dev/null; then
    run_root cat "$1" | base64 | tr -d '\r\n'
  fi
}

printf 'COMPONENTS=%s\n' "$(b64_file "$etc_dir/components.json")"
printf 'ENVIRONMENT=%s\n' "$(b64_file "$etc_dir/environment")"
printf 'BROWSER_ENV=%s\n' "$(b64_file "$etc_dir/browser.env")"
printf 'DISPLAY_SCALE=%s\n' "$(b64_file "$etc_dir/display-scale")"
printf 'BROWSER_CONTROL=%s\n' "$(b64_file "$etc_dir/browser-control.json")"
printf 'HOST_BROWSER_MODE=%s\n' "$(b64_file "$etc_dir/host-browser-mode")"
`

func isHeadlessVMEnv() bool {
	return strings.TrimSpace(os.Getenv("CAGE_HEADLESS_VM")) == "1" ||
		strings.EqualFold(strings.TrimSpace(os.Getenv("CAGE_HOST_BROWSER_MODE")), "electron") ||
		strings.EqualFold(strings.TrimSpace(os.Getenv("LADYBOX_HOST_BROWSER_MODE")), "electron")
}

func buildInstantResumeExecScriptForMode(workHome, browserHome string, headless bool) string {
	prefix := ""
	if headless {
		prefix = "CAGE_HEADLESS_VM=1 "
	}
	return prefix + "bash -c " + shellescape.Quote(instantResumeGuestProbeScript) + " _ " + shellescape.Quote(workHome) + " " + shellescape.Quote(browserHome)
}

func parseShellEnvMap(raw []byte) map[string]string {
	out := make(map[string]string)
	for _, line := range strings.Split(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.HasPrefix(trimmed, "export ") {
			trimmed = strings.TrimSpace(strings.TrimPrefix(trimmed, "export "))
		}
		k, v, ok := strings.Cut(trimmed, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if len(v) >= 2 && ((v[0] == '\'' && v[len(v)-1] == '\'') || (v[0] == '"' && v[len(v)-1] == '"')) {
			v = v[1 : len(v)-1]
		}
		if k != "" {
			out[k] = v
		}
	}
	return out
}

func collectEnvValues(m map[string]string, keys ...string) []string {
	var vals []string
	for _, k := range keys {
		if v, ok := m[k]; ok && strings.TrimSpace(v) != "" {
			vals = append(vals, strings.TrimSpace(v))
		}
	}
	return vals
}

func allStringsEqual(vals []string, want string) bool {
	for _, v := range vals {
		if v != want {
			return false
		}
	}
	return true
}

func validateInstantResumeProbeOutputForMode(stdout []byte, cfg cage.Config, wantScale, wantLockStd string, headless bool) bool {
	fields := make(map[string][]byte, 6)
	for _, line := range strings.Split(strings.TrimSpace(string(stdout)), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		if v == "" {
			fields[k] = nil
			continue
		}
		decoded, err := base64.StdEncoding.DecodeString(v)
		if err != nil {
			return false
		}
		fields[k] = decoded
	}

	// 1. Validate /etc/workbench/components.json against RequiredGuestManifest().
	compRaw := fields["COMPONENTS"]
	if len(compRaw) == 0 {
		return false
	}
	var manifest cage.GuestManifest
	if err := json.Unmarshal(compRaw, &manifest); err != nil || !manifest.Current() {
		return false
	}

	// 2. Validate timezone, locale, browser language, display scale, and lock_standard_resolution.
	envRaw := fields["ENVIRONMENT"]
	if len(envRaw) == 0 {
		return false
	}
	envMap := parseShellEnvMap(envRaw)
	browserEnvMap := parseShellEnvMap(fields["BROWSER_ENV"])

	tzVals := collectEnvValues(envMap, "CAGE_TZ", "TZ")
	if len(tzVals) == 0 || !allStringsEqual(tzVals, cfg.Timezone) {
		return false
	}
	localeVals := collectEnvValues(envMap, "CAGE_LOCALE", "LANG", "LC_ALL")
	if len(localeVals) == 0 || !allStringsEqual(localeVals, cfg.Locale) {
		return false
	}
	if strings.TrimSpace(envMap["WS_LANGUAGE"]) != cfg.BrowserLanguage {
		return false
	}

	hostModeVal := strings.TrimSpace(string(fields["HOST_BROWSER_MODE"]))
	if headless {
		return hostModeVal == "1"
	}
	if hostModeVal == "1" {
		return false
	}

	var ctrlScale string
	var ctrlLockStd string
	if ctrlRaw := fields["BROWSER_CONTROL"]; len(ctrlRaw) > 0 {
		var ctrl struct {
			DisplayScale           *float64 `json:"display_scale"`
			LockStandardResolution *bool    `json:"lock_standard_resolution"`
		}
		if json.Unmarshal(ctrlRaw, &ctrl) != nil {
			return false
		}
		if ctrl.DisplayScale != nil {
			ctrlScale = strconv.FormatFloat(*ctrl.DisplayScale, 'f', -1, 64)
		}
		if ctrl.LockStandardResolution != nil {
			if *ctrl.LockStandardResolution {
				ctrlLockStd = "1"
			} else {
				ctrlLockStd = "0"
			}
		}
	}

	var scaleVals []string
	if ds := strings.TrimSpace(string(fields["DISPLAY_SCALE"])); ds != "" {
		scaleVals = append(scaleVals, ds)
	}
	scaleVals = append(scaleVals, collectEnvValues(envMap, "CAGE_DISPLAY_SCALE")...)
	scaleVals = append(scaleVals, collectEnvValues(browserEnvMap, "CAGE_DISPLAY_SCALE")...)
	if ctrlScale != "" {
		scaleVals = append(scaleVals, ctrlScale)
	}
	if len(scaleVals) == 0 || !allStringsEqual(scaleVals, wantScale) {
		return false
	}

	// Prefer /etc/workbench/browser.env or /etc/workbench/environment because live
	// resolution toggles update browser.env in place without rewriting browser-control.json.
	lockVals := collectEnvValues(browserEnvMap, "CAGE_LOCK_STANDARD_RESOLUTION")
	lockVals = append(lockVals, collectEnvValues(envMap, "CAGE_LOCK_STANDARD_RESOLUTION")...)
	if len(lockVals) > 0 {
		if !allStringsEqual(lockVals, wantLockStd) {
			return false
		}
	} else if ctrlLockStd != "" {
		if ctrlLockStd != wantLockStd {
			return false
		}
	} else {
		return false
	}

	return true
}

func tryInstantResumeGuestServices(ctx context.Context, configPath string, cfg cage.Config, scale, lockStd string, stdout io.Writer) bool {
	haSock := resolveMaintenanceHASock(configPath)
	if haSock == "" {
		return false
	}
	if _, err := os.Stat(haSock); err != nil {
		return false
	}
	checkCtx, cancelCheck := context.WithTimeout(ctx, 2*time.Second)
	ds, err := vzengine.QueryDaemonStatus(checkCtx, haSock)
	cancelCheck()
	if err != nil || ds == nil || !ds.Running || !ds.Resumed || !ds.VsockReady {
		return false
	}

	rpcCtx, cancelRPC := context.WithTimeout(ctx, instantResumeRPCTimeout)
	defer cancelRPC()

	conn, err := vzengine.DialVsockViaHASock(rpcCtx, haSock, vzengine.VsockPortRPC)
	if err != nil {
		return false
	}
	client := guestd.NewClient(conn, conn, conn)
	defer func() { _ = client.Close() }()

	workHome := "/home/devuser"
	browserHome := "/home/webuser"
	if cfg.GuestProfile != nil {
		workHome = cfg.GuestProfile.WorkHomePath()
		browserHome = cfg.GuestProfile.BrowserHomePath()
	}

	headless := isHeadlessVMEnv()
	probeScript := buildInstantResumeExecScriptForMode(workHome, browserHome, headless)
	var res guestd.ExecResult
	if err := client.Call(rpcCtx, "exec", guestd.ExecRequest{
		Script:     probeScript,
		Cmd:        []string{"/bin/bash", "--noprofile", "--norc", "-c", probeScript},
		TimeoutSec: 4,
	}, &res); err != nil || res.Code != 0 {
		return false
	}

	if !validateInstantResumeProbeOutputForMode(res.Stdout, cfg, scale, lockStd, headless) {
		return false
	}

	clockCtx, cancelClock := context.WithTimeout(ctx, 2*time.Second)
	_ = vzengine.RequestDaemonClockSync(clockCtx, haSock)
	cancelClock()

	if stdout != nil {
		_, _ = fmt.Fprintf(stdout, "Services ready (instant-resume). Timezone=%s Locale=%s Browser=%s\n", cfg.Timezone, cfg.Locale, cfg.BrowserLanguage)
	}
	return true
}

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

func newMaintenanceService(profile, configPath string) (*Service, func()) {
	s := &Service{profile: profile, configPath: configPath}
	if runner := maintenanceSSHRunner; runner != nil {
		s.sshRunner = func(ctx context.Context, maintenance bool, args ...string) *exec.Cmd {
			return runner(ctx, s, maintenance, args...)
		}
	}
	s.sshPool = guestconn.NewPool(func() string {
		if haSock := resolveMaintenanceHASock(configPath); haSock != "" {
			return filepath.Join(filepath.Dir(haSock), "ssh.config")
		}
		dir := s.InstanceDir()
		if dir == "" {
			return ""
		}
		return filepath.Join(dir, "ssh.config")
	})
	cleanup := func() {
		s.guestdRPC.close()
		if s.sshPool != nil {
			_ = s.sshPool.Close()
		}
	}
	return s, cleanup
}

func resolveMaintenanceWorkUser(instDir string, cfg cage.Config) string {
	if instDir != "" {
		if raw, err := os.ReadFile(filepath.Join(instDir, "vz.json")); err == nil {
			var vzSpec struct {
				WorkUser string `json:"work_user"`
			}
			if json.Unmarshal(raw, &vzSpec) == nil {
				if u := strings.TrimSpace(vzSpec.WorkUser); u != "" && u != "root" {
					return u
				}
			}
		}
		if u := readSSHConfigUser(filepath.Join(instDir, "ssh.config")); u != "" && u != "root" {
			return u
		}
	}
	if u := strings.TrimSpace(cfg.GuestProfile.WorkUser()); u != "" && u != "root" {
		return u
	}
	return ""
}

func maintenanceExecTimeoutSec(ctx context.Context) int {
	timeoutSec := maintenanceVsockExecTimeoutSec
	if dl, ok := ctx.Deadline(); ok {
		rem := int(time.Until(dl).Seconds()) + 1
		if rem > timeoutSec {
			if rem > 3600 {
				rem = 3600
			}
			timeoutSec = rem
		}
	}
	return timeoutSec
}

func execMaintenanceViaVsock(ctx context.Context, s *Service, workUser, command string, stdinPayload []byte) (guestd.ExecResult, bool, error) {
	if s == nil || s.sshPool == nil || s.hasCustomSSHRunner() || workUser == "" || workUser == "root" {
		return guestd.ExecResult{}, false, nil
	}
	client, caps, release, ok := s.guestdRPC.acquireVsockClient(ctx, s.sshPool)
	if !ok {
		return guestd.ExecResult{}, false, nil
	}
	if !slices.Contains(caps, guestd.CapExecV2) {
		release()
		return guestd.ExecResult{}, false, nil
	}
	var res guestd.ExecResult
	callErr := client.Call(ctx, "exec", guestd.ExecRequest{
		User:       workUser,
		Cmd:        []string{"/bin/bash", "--noprofile", "--norc", "-c", command},
		Stdin:      stdinPayload,
		TimeoutSec: maintenanceExecTimeoutSec(ctx),
		MaxStdout:  16 << 20,
		MaxStderr:  4 << 20,
	}, &res)
	alive := client.Alive()
	release()
	if callErr != nil {
		if !alive {
			s.guestdRPC.close()
		}
		if ctx.Err() != nil {
			return guestd.ExecResult{}, true, ctx.Err()
		}
		return guestd.ExecResult{}, false, nil
	}
	return res, true, nil
}

func runOfflineGuestScript(ctx context.Context, configPath string, cfg cage.Config, script string, stdout, stderr io.Writer) error {
	profile := filepath.Dir(configPath)
	s, closeSvc := newMaintenanceService(profile, configPath)
	defer closeSvc()

	command := "sudo systemd-run --quiet --pipe --wait --collect --unit=ws-maint-op --property=User=devuser --property=RuntimeMaxSec=infinity --property=KillMode=control-group --setenv=HOME=/home/devuser "
	command = cfg.GuestProfile.Linux(command) + "--working-directory=" + shellescape.Quote(s.GuestWorkspaceDir()) + " /bin/bash -se"
	stdinText := offlineGuestScript(script)
	var output FailureOutput
	outW := output.Writer(stdout)
	errW := output.Writer(stderr)

	if !s.hasCustomSSHRunner() {
		if haSock := resolveMaintenanceHASock(configPath); haSock != "" {
			if _, statErr := os.Stat(haSock); statErr == nil {
				instDir := filepath.Dir(haSock)
				if workUser := resolveMaintenanceWorkUser(instDir, cfg); workUser != "" && s.HasVsockGuestdCapability(ctx, guestd.CapExecV2) {
					res, handled, execErr := execMaintenanceViaVsock(ctx, s, workUser, command, []byte(stdinText))
					if handled {
						if len(res.Stdout) > 0 {
							_, _ = outW.Write(res.Stdout)
						}
						if len(res.Stderr) > 0 {
							_, _ = errW.Write(res.Stderr)
						}
						if execErr == nil && res.Code == 0 {
							return nil
						}
						if execErr == nil && res.Code != 0 {
							execErr = &guestControlExitError{code: res.Code}
						}
						if ctx.Err() != nil {
							cleanup, finish := context.WithTimeout(context.Background(), 5*time.Second)
							defer finish()
							_, _ = s.Guest(cleanup, "sudo systemctl stop ws-maint-op.service")
							return ctx.Err()
						}
						core.NewDomainLogger(nil, "maintenance").Error("offline guest service start failed", slog.String("source", "maintenance"), slog.Any("error", execErr))
						return core.ExecutionFailure("启动环境本地服务", execErr, output.String())
					}
				}
			}
		}
	}

	cmd := s.SSHCommand(ctx, "-T", s.SSHTarget(), "--", command)
	cmd.Stdin = strings.NewReader(stdinText)
	cmd.Stdout = outW
	cmd.Stderr = errW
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
	if tryInstantResumeGuestServices(ctx, configPath, cfg, scale, lockStd, stdout) {
		return nil
	}
	headlessVal := "0"
	if isHeadlessVMEnv() {
		headlessVal = "1"
	}
	startScript := "export CAGE_DISPLAY_SCALE=" + scale + " CAGE_LOCK_STANDARD_RESOLUTION=" + lockStd + " CAGE_HEADLESS_VM=" + headlessVal + "\n" + cfg.StartScript()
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
			return runOfflineGuestScriptFn(ctx, configPath, cfg, script, stdout, stderr)
		}
		return err
	}
	_, _, reused := reusableVerifiedExitProbe(profile, cfg, maintenanceNowFn())
	if !reused {
		probeCtx, cancelProbe := context.WithTimeout(ctx, 20*time.Second)
		exitIP, traceLoc, probeErr := probeExitIPWithLocFn(probeCtx, cfg)
		cancelProbe()
		if probeErr != nil {
			if allowOffline {
				return runOfflineGuestScriptFn(ctx, configPath, cfg, script, stdout, stderr)
			}
			return fmt.Errorf("软件维护通道开启前出口校验失败: %w", probeErr)
		}
		if state, msg := exitpolicy.CheckBasicPolicy(cfg.ExitPolicy, exitIP, traceLoc); state != exitpolicy.Passed {
			if allowOffline {
				return runOfflineGuestScriptFn(ctx, configPath, cfg, script, stdout, stderr)
			}
			return fmt.Errorf("软件维护通道拒绝在不合规出口 (%s) 运行: %s", exitIP, msg)
		}
	}
	return runMaintenanceSSHScriptFn(ctx, configPath, cfg, script, stdout, stderr)
}

func runMaintenanceSSHScript(ctx context.Context, configPath string, cfg cage.Config, script string, stdout, stderr io.Writer) error {
	profile := filepath.Dir(configPath)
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

	s, closeSvc := newMaintenanceService(profile, configPath)
	defer closeSvc()

	proxyAddr := listener.Addr().String()
	command := "sudo systemd-run --quiet --pipe --wait --collect --unit=ws-maint-op --property=User=devuser --property=RuntimeMaxSec=infinity --property=KillMode=control-group --setenv=HOME=/home/devuser "
	command = cfg.GuestProfile.Linux(command) + "--working-directory=" + shellescape.Quote(s.GuestWorkspaceDir()) + " /bin/bash -se"
	stdinText := maintenanceScript(cage.DebianPrepareScript+"\n"+script, proxy.token)
	var output FailureOutput
	outW := output.Writer(stdout)
	errW := output.Writer(stderr)

	if !s.hasCustomSSHRunner() {
		if haSock := resolveMaintenanceHASock(configPath); haSock != "" {
			if _, statErr := os.Stat(haSock); statErr == nil {
				instDir := filepath.Dir(haSock)
				if workUser := resolveMaintenanceWorkUser(instDir, cfg); workUser != "" {
					if setErr := vzengine.SetVsockReverseTargetForPort(instDir, vzengine.VsockPortMaintBridge, proxyAddr); setErr == nil {
						clearMaintTarget := sync.OnceFunc(func() {
							_ = vzengine.SetVsockReverseTargetForPort(instDir, vzengine.VsockPortMaintBridge, "")
						})
						defer clearMaintTarget()

						if s.HasVsockGuestdCapability(ctx, guestd.CapMaintBridge) && s.HasVsockGuestdCapability(ctx, guestd.CapExecV2) {
							res, handled, execErr := execMaintenanceViaVsock(ctx, s, workUser, command, []byte(stdinText))
							if handled {
								if len(res.Stdout) > 0 {
									_, _ = outW.Write(res.Stdout)
								}
								if len(res.Stderr) > 0 {
									_, _ = errW.Write(res.Stderr)
								}
								if execErr == nil && res.Code == 0 {
									return nil
								}
								if execErr == nil && res.Code != 0 {
									execErr = &guestControlExitError{code: res.Code}
								}
								if ctx.Err() != nil {
									cleanup, finish := context.WithTimeout(context.Background(), 5*time.Second)
									defer finish()
									_, _ = s.Guest(cleanup, "sudo systemctl stop ws-maint-op.service")
									return ctx.Err()
								}
								core.NewDomainLogger(nil, "maintenance").Error("software installation failed", slog.String("source", "maintenance"), slog.Any("error", execErr))
								return core.ExecutionFailure("安装或更新环境软件", execErr, output.String())
							}
						}
						clearMaintTarget()
					}
				}
			}
		}
	}

	forward := fmt.Sprintf("127.0.0.1:%d:%s", maintenancePort, proxyAddr)
	cmd := s.SSHCommandWithForwarding(ctx, "-o", "ExitOnForwardFailure=yes", "-R", forward, "-T", s.SSHTarget(), "--", command)
	cmd.Stdin = strings.NewReader(stdinText)
	cmd.Stdout = outW
	cmd.Stderr = errW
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
