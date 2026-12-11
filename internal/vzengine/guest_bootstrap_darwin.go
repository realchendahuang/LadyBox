//go:build darwin

package vzengine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"al.essio.dev/pkg/shellescape"

	"github.com/sylvinus/agent-vm/internal/cowdisk"
	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/vmname"
)

// DirectKernelFastBootArgs suppresses verbose kernel/systemd/udev console noise,
// disables kernel audit overhead, and disables soft lockup watchdog timers for
// faster cold boot and lower idle wakeups.
const DirectKernelFastBootArgs = "loglevel=3 systemd.show_status=auto rd.udev.log_level=3 audit=0 nowatchdog"

const wsSessiondServiceUnit = `[Unit]
Description=Native Vsock Control Daemon
After=local-fs.target
Before=network.target ssh.service

[Service]
Type=simple
EnvironmentFile=-/etc/workbench/environment
EnvironmentFile=-/etc/workbench/userdata-homes.env
ExecStart=/usr/local/libexec/ws-sessiond --vsock-rpc 9001 --vsock-dial 9002 --vsock-hostbridge 18970 --vsock-maintbridge 18961 --vsock-browseropen 18971 --vsock-pty 9003
Restart=always
RestartSec=1
TimeoutStopSec=3s

[Install]
WantedBy=multi-user.target
`

func formatDirectKernelCmdline(rootDevice string) string {
	return fmt.Sprintf("root=%s rw console=hvc0 quiet %s", strings.TrimSpace(rootDevice), DirectKernelFastBootArgs)
}

func normalizeDirectKernelCmdline(cmdline, rootDevice string) string {
	trimmed := strings.TrimSpace(cmdline)
	if trimmed == "" {
		if strings.TrimSpace(rootDevice) == "" {
			return ""
		}
		return formatDirectKernelCmdline(rootDevice)
	}
	tokens := strings.Fields(trimmed)
	present := make(map[string]struct{}, len(tokens))
	for _, tok := range tokens {
		key, _, _ := strings.Cut(tok, "=")
		present[key] = struct{}{}
		present[tok] = struct{}{}
	}
	for _, flag := range strings.Fields(DirectKernelFastBootArgs) {
		key, _, hasEq := strings.Cut(flag, "=")
		if hasEq {
			if _, ok := present[key]; ok {
				continue
			}
		} else if _, ok := present[flag]; ok {
			continue
		}
		tokens = append(tokens, flag)
	}
	return strings.Join(tokens, " ")
}

// bootstrapColdBootGuest runs inside the long-lived vz-hostagent daemon on cold
// boots (!resumed). Once AF_VSOCK:9001 first becomes reachable, it synchronously:
//  1. Verifies/hot-upgrades ws-sessiond binary & systemd unit (--vsock-maintbridge 18961)
//     and reconnects m.rpc before any external client sees VsockReady = true;
//  2. Executes fast idempotent instance initialization (<100ms): GuestIdentity
//     (/etc/hostname + /etc/machine-id), bare userdata mkfs.ext4 + home bind mounts,
//     static VirtioFS mounts, and Rosetta registration;
//  3. Publishes vsockReadyGate = true (so Engine.Start returns with mounts & identity
//     100% ready), and extracts vmlinuz + initrd.img in the background (with atomic
//     ../base/kernel/ backfill if missing).
//
// If AF_VSOCK:9001 is completely absent (first boot of a raw cloud image without
// ws-sessiond), it waits in the background for SSH to install ws-sessiond.
func bootstrapColdBootGuest(
	ctx context.Context,
	homeDir, instDir string,
	cfg *InstanceConfig,
	machine *Machine,
	netstack *Netstack,
	vsockReadyGate *atomic.Bool,
	bootstrapping *atomic.Bool,
	onReady func(),
	logger *slog.Logger,
) {
	if bootstrapping != nil {
		bootstrapping.Store(true)
		defer bootstrapping.Store(false)
	}
	rpc := machine.RPC()
	sshCfg := filepath.Join(instDir, SSHConfig)

	// Poll quickly for AF_VSOCK:9001 (typically up within 0.4~1.5s on direct-kernel/EFI)
	// while watching SSH in case this is a fresh unbaked image lacking ws-sessiond.
	deadline := time.Now().Add(90 * time.Second)
	vsockConnected := false
	sshAvailable := false

	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return
		}
		pingCtx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
		var pingRes guestd.PingResult
		err := rpc.Call(pingCtx, "ping", nil, &pingRes)
		cancel()
		if err == nil {
			vsockConnected = true
			break
		}

		if port := netstack.SSHLocalPort(); port > 0 && fileExists(sshCfg) && sshReady(ctx, port) {
			// Give vsock one final immediate check before concluding 9001 is absent.
			recheckCtx, recheckCancel := context.WithTimeout(ctx, 200*time.Millisecond)
			recheckErr := rpc.Call(recheckCtx, "ping", nil, &pingRes)
			recheckCancel()
			if recheckErr == nil {
				vsockConnected = true
			} else {
				sshAvailable = true
			}
			break
		}

		select {
		case <-ctx.Done():
			return
		case <-machine.Done():
			return
		case <-time.After(50 * time.Millisecond):
		}
	}

	if vsockConnected {
		bootCtx, bootCancel := context.WithTimeout(ctx, 35*time.Second)
		if bin, err := guestd.Binary("arm64"); err == nil && len(bin) > 0 {
			if upErr := ensureGuestSessiondViaRPC(bootCtx, rpc, bin, wsSessiondServiceUnit, logger); upErr != nil {
				if logger != nil {
					logger.Warn("guest ws-sessiond vsock hot-upgrade failed; trying SSH recovery", "err", upErr)
				}
				if fileExists(sshCfg) {
					if sshErr := installGuestSessiondViaSSH(bootCtx, sshCfg, bin, wsSessiondServiceUnit); sshErr != nil {
						if logger != nil {
							logger.Warn("guest ws-sessiond SSH recovery failed", "err", sshErr)
						}
					} else {
						rpc.Reset()
						_ = waitVsockRPCReady(bootCtx, rpc, 8*time.Second)
					}
				}
			}
		}
		if initErr := syncGuestInstanceInitViaRPC(bootCtx, rpc, cfg); initErr != nil {
			if logger != nil {
				logger.Warn("guest cold-boot instance init returned error", "err", initErr)
			}
			if fileExists(sshCfg) {
				initScript := buildColdBootInstanceInitScript(cfg)
				_ = exec.CommandContext(bootCtx, "ssh", "-F", sshCfg, "-o", "LogLevel=ERROR", "127.0.0.1", initScript).Run()
			}
		}
		bootCancel()

		vsockReadyGate.Store(true)
		if bootstrapping != nil {
			bootstrapping.Store(false)
		}
		if onReady != nil {
			onReady()
		}

		// Extract kernel + initrd asynchronously in daemon background (1~2s).
		if cfg.DirectKernel {
			kCtx, kCancel := context.WithTimeout(ctx, 45*time.Second)
			defer kCancel()
			extractAndCacheGuestKernel(kCtx, homeDir, instDir, cfg, rpc, sshCfg, false, logger)
		}
		return
	}

	if !sshAvailable {
		// Unblock readiness checks if neither came up within window.
		if bootstrapping != nil {
			bootstrapping.Store(false)
		}
		if onReady != nil {
			onReady()
		}
		return
	}

	// Fallback path: 9001 was completely unreachable (e.g. first boot of raw cloud image).
	// Keep bootstrapping=true until ws-sessiond deployment + userdata/$HOME mount init
	// finish synchronously so Engine.Start never races concurrent $HOME bind mounts!
	sshBootCtx, sshBootCancel := context.WithTimeout(ctx, 60*time.Second)
	defer sshBootCancel()

	if bin, err := guestd.Binary("arm64"); err == nil && len(bin) > 0 {
		if err := installGuestSessiondViaSSH(sshBootCtx, sshCfg, bin, wsSessiondServiceUnit); err == nil {
			rpc.Reset()
			if waitVsockRPCReady(sshBootCtx, rpc, 5*time.Second) {
				if initErr := syncGuestInstanceInitViaRPC(sshBootCtx, rpc, cfg); initErr != nil && logger != nil {
					logger.Warn("guest ssh-bootstrapped rpc init returned error", "err", initErr)
				}
				vsockReadyGate.Store(true)
				if bootstrapping != nil {
					bootstrapping.Store(false)
				}
				if onReady != nil {
					onReady()
				}
				if cfg.DirectKernel {
					kCtx, kCancel := context.WithTimeout(ctx, 45*time.Second)
					defer kCancel()
					extractAndCacheGuestKernel(kCtx, homeDir, instDir, cfg, rpc, sshCfg, false, logger)
				}
				return
			}
		}
	}

	// Pure SSH fallback if ws-sessiond could not start: still finish instance init
	// synchronously BEFORE clearing bootstrapping so $HOME mounts are 100% ready.
	initScript := buildColdBootInstanceInitScript(cfg)
	_ = exec.CommandContext(sshBootCtx, "ssh", "-F", sshCfg, "-o", "LogLevel=ERROR", "127.0.0.1", initScript).Run()
	if bootstrapping != nil {
		bootstrapping.Store(false)
	}
	if onReady != nil {
		onReady()
	}
	if cfg.DirectKernel {
		kCtx, kCancel := context.WithTimeout(ctx, 45*time.Second)
		defer kCancel()
		extractAndCacheGuestKernel(kCtx, homeDir, instDir, cfg, nil, sshCfg, false, logger)
	}
}

func ensureGuestSessiondViaRPC(
	ctx context.Context,
	rpc *persistentVsockRPC,
	bin []byte,
	unitContent string,
	logger *slog.Logger,
) error {
	if rpc == nil || len(bin) == 0 {
		return nil
	}
	var pingBefore guestd.PingResult
	pingCtx, pingCancel := context.WithTimeout(ctx, 2*time.Second)
	if err := rpc.Call(pingCtx, "ping", nil, &pingBefore); err != nil {
		pingCancel()
		return err
	}
	pingCancel()

	wantBinSum := sha256.Sum256(bin)
	wantBinHex := hex.EncodeToString(wantBinSum[:])
	wantUnitSum := sha256.Sum256([]byte(unitContent))
	wantUnitHex := hex.EncodeToString(wantUnitSum[:])

	checkScript := `b=$(sha256sum /usr/local/libexec/ws-sessiond 2>/dev/null | awk '{print $1}')
u=$(sha256sum /etc/systemd/system/ws-sessiond.service 2>/dev/null | awk '{print $1}')
printf '%s\n%s\n' "$b" "$u"`
	out, err := execGuestScriptViaRPC(ctx, rpc, checkScript, 5)
	if err != nil {
		return err
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	gotBinHex, gotUnitHex := "", ""
	if len(lines) >= 1 {
		gotBinHex = strings.TrimSpace(lines[0])
	}
	if len(lines) >= 2 {
		gotUnitHex = strings.TrimSpace(lines[1])
	}
	if gotBinHex == wantBinHex && gotUnitHex == wantUnitHex {
		return nil
	}

	hasWriteAtomic := pingBefore.HasCapability(guestd.CapFileWriteAtomic)

	if gotBinHex != wantBinHex {
		wrote := false
		if hasWriteAtomic {
			wCtx, wCancel := context.WithTimeout(ctx, 10*time.Second)
			var wRes guestd.FileWriteAtomicResult
			wErr := rpc.Call(wCtx, "file.write_atomic", guestd.FileWriteAtomicRequest{
				Path: "/usr/local/libexec/ws-sessiond",
				Data: bin,
				Mode: 0o755,
			}, &wRes)
			wCancel()
			wrote = (wErr == nil && wRes.SHA256 == wantBinHex)
		}
		if !wrote {
			if err := writeGuestBinaryChunkedViaExec(ctx, rpc, bin, "/usr/local/libexec/ws-sessiond", wantBinHex); err != nil {
				return fmt.Errorf("stage ws-sessiond binary via vsock exec: %w", err)
			}
		}
	}

	if gotUnitHex != wantUnitHex {
		wroteUnit := false
		if hasWriteAtomic {
			wCtx, wCancel := context.WithTimeout(ctx, 5*time.Second)
			var wRes guestd.FileWriteAtomicResult
			wErr := rpc.Call(wCtx, "file.write_atomic", guestd.FileWriteAtomicRequest{
				Path: "/etc/systemd/system/ws-sessiond.service",
				Data: []byte(unitContent),
				Mode: 0o644,
			}, &wRes)
			wCancel()
			wroteUnit = (wErr == nil && wRes.SHA256 == wantUnitHex)
		}
		if !wroteUnit {
			unitB64 := base64.StdEncoding.EncodeToString([]byte(unitContent))
			unitScript := fmt.Sprintf(`set -eu
as_root() { if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo -n "$@"; fi }
as_root mkdir -p /etc/systemd/system
tmp=/etc/systemd/system/.ws-sessiond.service.tmp.$$
printf '%%s' %s | base64 -d | as_root tee "$tmp" >/dev/null
as_root chmod 0644 "$tmp"
as_root mv -f "$tmp" /etc/systemd/system/ws-sessiond.service
`, shellescape.Quote(unitB64))
			if _, err := execGuestScriptViaRPC(ctx, rpc, unitScript, 10); err != nil {
				return fmt.Errorf("write ws-sessiond.service unit: %w", err)
			}
		}
	}

	// Trigger systemd daemon-reload and asynchronous restart so the current RPC
	// call can return (or cleanly EOF) while we reconnect m.rpc to the new PID.
	// Using --no-block after the service name avoids blocking the helper inside
	// ws-sessiond.service's cgroup while systemd stops a legacy daemon.
	restartScript := `set -eu
as_root() { if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo -n "$@"; fi }
as_root systemctl daemon-reload
as_root systemctl enable ws-sessiond.service 2>/dev/null || true
nohup sh -c 'sleep 0.03; if [ "$(id -u)" -eq 0 ]; then systemctl restart ws-sessiond.service --no-block; else sudo -n systemctl restart ws-sessiond.service --no-block; fi' >/dev/null 2>&1 &
`
	_, _ = execGuestScriptViaRPC(ctx, rpc, restartScript, 10)

	// Wait for the restarted ws-sessiond instance (new PID / new capabilities) to come online.
	// Allow up to 10s so upgrades from legacy ws-sessiond binaries still finish cleanly
	// after systemd's 3s TimeoutStopSec kills a stuck accept loop.
	reconnDeadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(reconnDeadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(45 * time.Millisecond):
		}
		rpc.Reset()
		pCtx, pCancel := context.WithTimeout(ctx, 350*time.Millisecond)
		var pingAfter guestd.PingResult
		pErr := rpc.Call(pCtx, "ping", nil, &pingAfter)
		pCancel()
		if pErr == nil && (pingBefore.PID == 0 || pingAfter.PID != pingBefore.PID) {
			if logger != nil {
				logger.Info("hot-upgraded guest ws-sessiond over AF_VSOCK",
					"old_pid", pingBefore.PID,
					"new_pid", pingAfter.PID,
					"capabilities", pingAfter.Capabilities,
				)
			}
			return nil
		}
	}
	// Final readiness check in case systemd reused or completed before loop.
	if waitVsockRPCReady(ctx, rpc, 1500*time.Millisecond) {
		return nil
	}
	return errors.New("timed out waiting for restarted ws-sessiond on AF_VSOCK:9001")
}

func writeGuestBinaryChunkedViaExec(
	ctx context.Context,
	rpc *persistentVsockRPC,
	bin []byte,
	dstPath, wantSHA256 string,
) error {
	const chunkSize = 1 << 20 // 1 MiB raw (~1.33 MiB base64, well below legacy 8 MiB scanner limit)
	tmpPath := dstPath + ".upgrade.tmp"

	initScript := fmt.Sprintf(`set -eu
as_root() { if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo -n "$@"; fi }
as_root mkdir -p %s
as_root rm -f %s
`, shellescape.Quote(filepath.Dir(dstPath)), shellescape.Quote(tmpPath))
	if _, err := execGuestScriptViaRPC(ctx, rpc, initScript, 10); err != nil {
		return err
	}

	for off := 0; off < len(bin); off += chunkSize {
		end := min(off+chunkSize, len(bin))
		b64 := base64.StdEncoding.EncodeToString(bin[off:end])
		appendScript := fmt.Sprintf(`set -eu
if [ "$(id -u)" -eq 0 ]; then
  printf '%%s' %s | base64 -d >> %s
else
  printf '%%s' %s | base64 -d | sudo -n tee -a %s >/dev/null
fi
`, shellescape.Quote(b64), shellescape.Quote(tmpPath), shellescape.Quote(b64), shellescape.Quote(tmpPath))
		if _, err := execGuestScriptViaRPC(ctx, rpc, appendScript, 15); err != nil {
			return err
		}
	}

	commitScript := fmt.Sprintf(`set -eu
as_root() { if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo -n "$@"; fi }
got=$(sha256sum %s | awk '{print $1}')
if [ "$got" != %s ]; then
  as_root rm -f %s
  exit 1
fi
as_root chmod 0755 %s
as_root mv -f %s %s
`, shellescape.Quote(tmpPath), shellescape.Quote(wantSHA256), shellescape.Quote(tmpPath),
		shellescape.Quote(tmpPath), shellescape.Quote(tmpPath), shellescape.Quote(dstPath))
	_, err := execGuestScriptViaRPC(ctx, rpc, commitScript, 10)
	return err
}

func installGuestSessiondViaSSH(ctx context.Context, sshCfg string, bin []byte, unitContent string) error {
	installScript := `set -eu
tmp=$(mktemp /tmp/.ws-sessiond.XXXXXX)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
chmod 0755 "$tmp"
sudo install -D -m 0755 "$tmp" /usr/local/libexec/ws-sessiond
sudo tee /etc/systemd/system/ws-sessiond.service >/dev/null <<'UNIT'
` + unitContent + `UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now ws-sessiond.service
sudo systemctl restart ws-sessiond.service
`
	cmd := exec.CommandContext(ctx, "ssh", "-F", sshCfg, "-o", "LogLevel=ERROR", "127.0.0.1", installScript)
	cmd.Stdin = bytes.NewReader(bin)
	return cmd.Run()
}

// ensureOrRecoverGuestSessiond verifies that guest ws-sessiond is reachable and
// up to date over AF_VSOCK:9001, transparently hot-upgrading or falling back to
// SSH repair if the daemon stalled or died (e.g. after FastSuspend resume or
// upgrading from an older VM disk image).
func ensureOrRecoverGuestSessiond(
	ctx context.Context,
	rpc *persistentVsockRPC,
	sshCfg string,
	logger *slog.Logger,
) error {
	bin, binErr := guestd.Binary("arm64")
	if binErr == nil && len(bin) > 0 && rpc != nil {
		if err := ensureGuestSessiondViaRPC(ctx, rpc, bin, wsSessiondServiceUnit, logger); err == nil {
			return nil
		}
	}
	if !fileExists(sshCfg) {
		if binErr != nil {
			return binErr
		}
		return errors.New("guest ws-sessiond unavailable and ssh.config missing")
	}
	if binErr == nil && len(bin) > 0 {
		if err := installGuestSessiondViaSSH(ctx, sshCfg, bin, wsSessiondServiceUnit); err != nil {
			return err
		}
	} else {
		cmd := exec.CommandContext(ctx, "ssh", "-F", sshCfg, "-o", "LogLevel=ERROR", "127.0.0.1",
			"sudo systemctl restart ws-sessiond.service")
		if err := cmd.Run(); err != nil {
			return err
		}
	}
	if rpc != nil {
		rpc.Reset()
		if !waitVsockRPCReady(ctx, rpc, 8*time.Second) {
			return errors.New("timed out waiting for recovered ws-sessiond on AF_VSOCK:9001")
		}
	}
	if logger != nil {
		logger.Info("recovered guest ws-sessiond over SSH")
	}
	return nil
}

func syncGuestInstanceInitViaRPC(ctx context.Context, rpc *persistentVsockRPC, cfg *InstanceConfig) error {
	script := buildColdBootInstanceInitScript(cfg)
	_, err := execGuestScriptViaRPC(ctx, rpc, script, 25)
	return err
}

// buildColdBootInstanceInitScript generates a fast (<100ms when warm), strictly
// idempotent, brand-neutral guest initialization script covering:
//   - GuestIdentity (/etc/machine-id, /etc/hostname + hostnamectl, /etc/hosts cleanup)
//   - AdditionalDisks auto-mkfs.ext4 (/dev/disk/by-id/virtio-lima-<name>), mount,
//     and persistent userdata home bind-mounts ($WORK_HOME, $BROWSER_HOME)
//   - Static VirtioFS mounts (mounted AFTER userdata home binds so submounts under
//     $WORK_HOME/Projects/* are never shadowed)
//   - Rosetta binfmt_misc registration, fstrim.timer, and cloud-init.disabled
func buildColdBootInstanceInitScript(cfg *InstanceConfig) string {
	var b strings.Builder
	b.WriteString("set -eu\n")
	b.WriteString("as_root() { if [ \"$(id -u)\" -eq 0 ]; then \"$@\"; else sudo -n \"$@\"; fi }\n")

	hostname := ""
	machineID := ""
	if cfg != nil {
		hostname = strings.TrimSpace(cfg.Name)
		if cfg.GuestIdentity != nil {
			if h := strings.TrimSpace(cfg.GuestIdentity.Hostname); h != "" {
				hostname = h
			}
			machineID = strings.TrimSpace(cfg.GuestIdentity.MachineID())
		}
	}

	if machineID != "" {
		qMid := shellescape.Quote(machineID)
		b.WriteString(fmt.Sprintf(`cur_mid=$(tr -d ' \t\r\n' </etc/machine-id 2>/dev/null || true)
if [ "$cur_mid" != %s ]; then
  as_root rm -f /etc/machine-id
  printf '%%s\n' %s | as_root tee /etc/machine-id >/dev/null
  as_root chmod 0444 /etc/machine-id
fi
`, qMid, qMid))
	}
	if hostname != "" {
		qHost := shellescape.Quote(hostname)
		b.WriteString(fmt.Sprintf(`cur_hn=$(tr -d ' \t\r\n' </etc/hostname 2>/dev/null || true)
if [ "$cur_hn" != %s ] || [ "$(hostname 2>/dev/null || true)" != %s ]; then
  printf '%%s\n' %s | as_root tee /etc/hostname >/dev/null
  as_root chmod 0644 /etc/hostname
  as_root hostnamectl set-hostname %s 2>/dev/null || as_root hostname %s 2>/dev/null || true
fi
`, qHost, qHost, qHost, qHost, qHost))
	}
	b.WriteString(`if grep -q 'host\.lima\.internal' /etc/hosts 2>/dev/null; then
  as_root sed -i '/host\.lima\.internal/d' /etc/hosts 2>/dev/null || true
fi
np_has_ns=0
for _np_file in /etc/netplan/*.yaml /etc/netplan/*.yml; do
  if as_root test -f "$_np_file" 2>/dev/null && as_root grep -Eq '^[[:space:]]*nameservers:' "$_np_file" 2>/dev/null; then
    np_has_ns=1
    break
  fi
done
if [ "$np_has_ns" -eq 1 ]; then
  np_rc=0
  as_root /usr/bin/python3 - /etc/netplan <<'PY_NETPLAN_DNS' || np_rc=$?
import ipaddress, os, re, sys
from pathlib import Path

allowed = ipaddress.ip_network("192.168.105.0/24")
netplan_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/etc/netplan")
changed = False

def is_unconfined_token(tok):
    tok = tok.strip().strip(",[]{}'\"")
    if not tok or tok.startswith("#"):
        return False
    ip_part = tok.split("%", 1)[0]
    try:
        addr = ipaddress.ip_address(ip_part)
    except ValueError:
        return False
    return not addr.is_loopback and addr not in allowed

for path in sorted(netplan_dir.glob("*.y*ml")):
    if not path.is_file() or path.is_symlink():
        continue
    raw = path.read_text(encoding="utf-8", errors="replace")
    lines = raw.splitlines(keepends=True)
    out = []
    i = 0
    file_changed = False
    while i < len(lines):
        line = lines[i]
        m = re.match(r'^([ \t]*)nameservers\s*:(.*)$', line.rstrip("\r\n"))
        if not m:
            out.append(line)
            i += 1
            continue
        indent = len(m.group(1).expandtabs(2))
        rest = m.group(2)
        block = [line]
        j = i + 1
        while j < len(lines):
            nxt = lines[j]
            stripped = nxt.strip()
            if stripped == "" or stripped.startswith("#"):
                k = j + 1
                while k < len(lines) and (lines[k].strip() == "" or lines[k].strip().startswith("#")):
                    k += 1
                if k < len(lines) and len((lines[k][:-len(lines[k].lstrip(" \t"))]).expandtabs(2)) > indent:
                    block.append(nxt)
                    j += 1
                    continue
                break
            nxt_indent = len((nxt[:-len(nxt.lstrip(" \t"))]).expandtabs(2))
            if nxt_indent > indent:
                block.append(nxt)
                j += 1
            else:
                break
        tokens = re.findall(r'[^\s,\[\]{}\'"]+', rest + "\n" + "".join(block[1:]))
        if any(is_unconfined_token(tok) for tok in tokens):
            file_changed = True
            i = j
        else:
            out.extend(block)
            i = j
    if file_changed:
        mode = path.stat().st_mode & 0o777
        tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode or 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write("".join(out))
            os.chmod(tmp, mode or 0o600)
            os.replace(tmp, path)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)
        changed = True

sys.exit(0 if changed else 10)
PY_NETPLAN_DNS
  if [ "$np_rc" -eq 0 ]; then
    if command -v netplan >/dev/null 2>&1; then
      as_root netplan apply 2>/dev/null || true
    fi
    as_root networkctl reload 2>/dev/null || true
    if [ -r /run/systemd/resolve/resolv.conf ] && grep -E '^[[:space:]]*nameserver[[:space:]]+' /run/systemd/resolve/resolv.conf 2>/dev/null | grep -Evq '^[[:space:]]*nameserver[[:space:]]+(127\.|::1|192\.168\.105\.)'; then
      for _np_iface in $(networkctl --no-legend --no-pager list 2>/dev/null | awk '$2 != "lo" && $2 != "" {print $2}'); do
        as_root networkctl reconfigure "$_np_iface" 2>/dev/null || true
      done
    fi
    as_root resolvectl flush-caches 2>/dev/null || true
  fi
fi
`)

	workUser := "dev"
	workHome := "/home/dev"
	browserUser := ""
	browserHome := ""
	if cfg != nil {
		if u := strings.TrimSpace(cfg.WorkUser); u != "" {
			workUser = u
		}
		if h := strings.TrimSpace(cfg.WorkHome); h != "" {
			workHome = h
		} else {
			workHome = "/home/" + workUser
		}
		browserUser = strings.TrimSpace(cfg.BrowserUser)
		browserHome = strings.TrimSpace(cfg.BrowserHome)
	}

	if cfg != nil {
		for idx, rawDisk := range cfg.AdditionalDisks {
			diskName := strings.TrimSpace(rawDisk)
			if diskName == "" {
				continue
			}
			label := "lima-" + diskName
			byID := "/dev/disk/by-id/virtio-" + label
			byLabel := "/dev/disk/by-label/" + label
			mnt := "/mnt/" + label

			qLabel := shellescape.Quote(label)
			qByID := shellescape.Quote(byID)
			qByLabel := shellescape.Quote(byLabel)
			qMnt := shellescape.Quote(mnt)
			escapedMnt := escapeFstabField(mnt)
			fstabLine := fmt.Sprintf("LABEL=%s %s ext4 defaults,discard,noatime,nofail 0 2", escapeFstabField(label), escapedMnt)

			b.WriteString(fmt.Sprintf(`as_root udevadm settle --timeout=2 >/dev/null 2>&1 || true
dev_path=""
if mountpoint -q %s 2>/dev/null; then
  :
elif [ -b %s ]; then
  dev_path=%s
elif [ -b %s ]; then
  real_dev=$(readlink -f %s 2>/dev/null || printf '%%s' %s)
  if ls %s-part* >/dev/null 2>&1 || [ -b "${real_dev}1" ] || [ -b "${real_dev}p1" ]; then
    :
  else
    probe_rc=0
    probe_out=$(as_root blkid -p "$real_dev" 2>/dev/null) || probe_rc=$?
    if [ "$probe_rc" -eq 0 ]; then
      fs_type=$(as_root blkid -p -s TYPE -o value "$real_dev" 2>/dev/null || true)
      if [ "$fs_type" = "ext4" ]; then
        cur_lbl=$(as_root blkid -p -s LABEL -o value "$real_dev" 2>/dev/null || true)
        if [ -z "$cur_lbl" ]; then
          as_root e2label "$real_dev" %s >/dev/null 2>&1 || true
        fi
        dev_path="$real_dev"
      fi
    elif [ "$probe_rc" -eq 2 ] && [ -z "$probe_out" ]; then
      if as_root mkfs.ext4 -L %s "$real_dev" >/dev/null 2>&1; then
        dev_path="$real_dev"
      fi
    fi
  fi
fi
if [ -n "$dev_path" ]; then
  as_root mkdir -p -- %s
  if ! grep -qF -- %s /etc/fstab 2>/dev/null; then
    printf '%%s\n' %s | as_root tee -a /etc/fstab >/dev/null
  fi
  mountpoint -q %s || as_root mount -o discard,noatime "$dev_path" %s
fi
`, qMnt, qByLabel, qByLabel, qByID, qByID, qByID, qByID, qLabel, qLabel, qMnt, shellescape.Quote(escapedMnt), shellescape.Quote(fstabLine), qMnt, qMnt))

			// Bind persistent userdata homes (work + browser) before mounting project VirtioFS shares.
			if idx == 0 && strings.HasPrefix(diskName, "userdata") {
				b.WriteString(fmt.Sprintf(`if mountpoint -q %s 2>/dev/null; then
  ud_mnt=%s
  w_user=%s
  w_home=%s
  b_user=%s
  b_home=%s
  if [ -z "$b_user" ] && id webuser >/dev/null 2>&1; then
    b_user="webuser"
  fi
  if [ -n "$b_user" ] && [ -z "$b_home" ]; then
    b_home="/home/$b_user"
  fi
  as_root install -d -m 0755 /etc/workbench
  want_env=$(printf 'USERDATA_MOUNT=%%s\nWORK_USER=%%s\nWORK_HOME=%%s\nBROWSER_USER=%%s\nBROWSER_HOME=%%s\n' "$ud_mnt" "$w_user" "$w_home" "$b_user" "$b_home")
  cur_env=$(cat /etc/workbench/userdata-homes.env 2>/dev/null || true)
  if [ "$cur_env" != "$want_env" ]; then
    printf '%%s\n' "$want_env" | as_root tee /etc/workbench/userdata-homes.env >/dev/null
    as_root chmod 0644 /etc/workbench/userdata-homes.env
  fi
  as_root chmod 0700 "$ud_mnt" 2>/dev/null || true
  as_root mkdir -p "$ud_mnt/work" "$ud_mnt/browser"
  if id "$w_user" >/dev/null 2>&1; then
    w_uid=$(id -u "$w_user")
    w_gid=$(id -g "$w_user")
    if ! mountpoint -q "$w_home" 2>/dev/null; then
      if [ ! -e "$ud_mnt/.ws-userdata-ready" ] && [ -d "$w_home" ]; then
        as_root cp -a "$w_home/." "$ud_mnt/work/"
      fi
      if [ -s "$w_home/.ssh/authorized_keys" ]; then
        as_root install -d -m 0700 -o "$w_uid" -g "$w_gid" "$ud_mnt/work/.ssh"
        as_root install -m 0600 -o "$w_uid" -g "$w_gid" "$w_home/.ssh/authorized_keys" "$ud_mnt/work/.ssh/authorized_keys"
      fi
      as_root chown "$w_uid:$w_gid" "$ud_mnt/work"
      as_root mkdir -p "$w_home"
      as_root mount --bind "$ud_mnt/work" "$w_home"
    fi
  fi
  if [ -n "$b_user" ] && id "$b_user" >/dev/null 2>&1; then
    b_uid=$(id -u "$b_user")
    b_gid=$(id -g "$b_user")
    if ! mountpoint -q "$b_home" 2>/dev/null; then
      if [ ! -e "$ud_mnt/.ws-userdata-ready" ] && [ -d "$b_home" ]; then
        as_root cp -a "$b_home/." "$ud_mnt/browser/"
      fi
      as_root chown "$b_uid:$b_gid" "$ud_mnt/browser"
      as_root mkdir -p "$b_home"
      as_root mount --bind "$ud_mnt/browser" "$b_home"
    fi
  fi
  as_root touch "$ud_mnt/.ws-userdata-ready"
  if [ -x /usr/local/sbin/ws-bind-userdata ]; then
    as_root /usr/local/sbin/ws-bind-userdata 2>/dev/null || true
  fi
fi
`, qMnt, qMnt,
					shellescape.Quote(workUser),
					shellescape.Quote(workHome),
					shellescape.Quote(browserUser),
					shellescape.Quote(browserHome)))
			}
		}

		for _, m := range cfg.Mounts {
			if strings.TrimSpace(m.Location) == "" {
				continue
			}
			mp := m.MountPoint
			if mp == "" {
				mp = m.Location
			}
			tag := MountTag(m.Location, mp)
			opts := "ro,nofail"
			if m.Writable {
				opts = "rw,nofail"
			}
			escapedTag := escapeFstabField(tag)
			escapedMP := escapeFstabField(mp)
			fstabLine := fmt.Sprintf("%s %s virtiofs %s 0 0", escapedTag, escapedMP, opts)
			qMP := shellescape.Quote(mp)
			qTag := shellescape.Quote(tag)
			b.WriteString(fmt.Sprintf(`as_root mkdir -p -- %s
if ! grep -qF -- %s /etc/fstab 2>/dev/null; then
  printf '%%s\n' %s | as_root tee -a /etc/fstab >/dev/null
fi
mountpoint -q %s || as_root mount -t virtiofs -o %s %s %s 2>/dev/null || true
`, qMP, shellescape.Quote(escapedTag), shellescape.Quote(fstabLine), qMP, opts, qTag, qMP))
		}

		if cfg.Rosetta {
			b.WriteString(`as_root mkdir -p /mnt/rosetta
if ! grep -qF 'rosetta /mnt/rosetta' /etc/fstab 2>/dev/null; then
  printf 'rosetta /mnt/rosetta virtiofs ro,nofail 0 0\n' | as_root tee -a /etc/fstab >/dev/null
fi
if ! mountpoint -q /mnt/rosetta 2>/dev/null; then
  as_root mount -t virtiofs -o ro rosetta /mnt/rosetta 2>/dev/null || true
fi
if [ -x /mnt/rosetta/rosetta ]; then
  if [ ! -f /etc/binfmt.d/rosetta.conf ]; then
    as_root mkdir -p /etc/binfmt.d
    as_root tee /etc/binfmt.d/rosetta.conf >/dev/null <<'BINFMT'
:rosetta:M::\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x02\x00\x3e\x00:\xff\xff\xff\xff\xff\xfe\xfe\x00\xff\xff\xff\xff\xff\xff\xff\xff\xfe\xff\xff\xff:/mnt/rosetta/rosetta:OCF
BINFMT
  fi
  if [ -d /proc/sys/fs/binfmt_misc ] && [ ! -e /proc/sys/fs/binfmt_misc/rosetta ]; then
    cat /etc/binfmt.d/rosetta.conf | as_root tee /proc/sys/fs/binfmt_misc/register >/dev/null 2>&1 || true
  fi
fi
`)
		}
	}

	b.WriteString(`if ! systemctl is-enabled fstrim.timer >/dev/null 2>&1; then
  as_root systemctl enable --now fstrim.timer 2>/dev/null || true
fi
if [ -f /etc/systemd/system/ws-bind-userdata.service ] && ! systemctl is-enabled ws-bind-userdata.service >/dev/null 2>&1; then
  as_root systemctl enable ws-bind-userdata.service 2>/dev/null || true
fi
if [ ! -f /etc/cloud/cloud-init.disabled ]; then
  as_root mkdir -p /etc/cloud && as_root touch /etc/cloud/cloud-init.disabled 2>/dev/null || true
fi
`)
	return b.String()
}

func execGuestScriptViaRPC(ctx context.Context, rpc *persistentVsockRPC, script string, timeoutSec int) ([]byte, error) {
	if rpc == nil {
		return nil, errors.New("vsock rpc unavailable")
	}
	if timeoutSec <= 0 {
		timeoutSec = 15
	}
	callCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec+2)*time.Second)
	defer cancel()

	var res guestd.ExecResult
	if err := rpc.Call(callCtx, "exec", guestd.ExecRequest{
		Script:     script,
		TimeoutSec: timeoutSec,
	}, &res); err != nil {
		return nil, err
	}
	if res.Code != 0 {
		return res.Stdout, fmt.Errorf("guest exec exited %d: %s", res.Code, strings.TrimSpace(string(res.Stderr)))
	}
	return res.Stdout, nil
}

// SyncKernelCache synchronously extracts or refreshes /boot/vmlinuz-* +
// /boot/initrd.img-* + kernel/boot.json for a running VZ instance (e.g. right
// before cold-stopping base-building at the end of `setup`). No-ops cleanly
// when instDir is not a live VZ instance (such as in-memory test fakes).
func SyncKernelCache(ctx context.Context, instDir string) error {
	if strings.TrimSpace(instDir) == "" || !hasInstanceConfig(instDir) {
		return nil
	}
	cfg, err := LoadInstanceConfig(instDir)
	if err != nil || !cfg.DirectKernel {
		return nil
	}
	haSock := filepath.Join(instDir, HostAgentSock)
	sshCfg := filepath.Join(instDir, SSHConfig)
	hasSock := isSocketFile(haSock)
	hasSSH := fileExists(sshCfg)
	if !hasSock && !hasSSH {
		return nil
	}

	var rpc *persistentVsockRPC
	if hasSock {
		candidate := newPersistentVsockRPC(func(dialCtx context.Context) (net.Conn, error) {
			return DialVsockViaHASock(dialCtx, haSock, VsockPortRPC)
		})
		pingCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
		if err := candidate.Call(pingCtx, "ping", nil, nil); err == nil {
			rpc = candidate
			defer rpc.Close()
		} else {
			_ = candidate.Close()
		}
		cancel()
	}
	if rpc == nil && !hasSSH {
		return nil
	}

	homeDir := filepath.Dir(instDir)
	extractAndCacheGuestKernel(ctx, homeDir, instDir, cfg, rpc, sshCfg, true, nil)
	return nil
}

func extractAndCacheGuestKernel(
	ctx context.Context,
	homeDir, instDir string,
	cfg *InstanceConfig,
	rpc *persistentVsockRPC,
	sshCfg string,
	forceRefresh bool,
	logger *slog.Logger,
) {
	if cfg == nil || !cfg.DirectKernel {
		return
	}
	kDir := filepath.Join(instDir, KernelDir)
	metaPath := filepath.Join(kDir, KernelMetaFile)
	if !forceRefresh {
		if _, err := loadVerifiedKernelMeta(metaPath, filepath.Join(kDir, KernelVmlinuz), filepath.Join(kDir, KernelInitrd)); err == nil {
			backfillBaseKernelIfMissing(ctx, homeDir, instDir, logger)
			return
		}
	}

	hasSSH := sshCfg != "" && fileExists(sshCfg)
	runScript := func(script string) ([]byte, error) {
		if rpc != nil {
			if out, err := execGuestScriptViaRPC(ctx, rpc, script, 20); err == nil {
				return out, nil
			}
		}
		if !hasSSH {
			return nil, errors.New("guest ssh.config unavailable")
		}
		return exec.CommandContext(ctx, "ssh", "-F", sshCfg, "-o", "LogLevel=ERROR", "127.0.0.1", script).Output()
	}

	probeScript := `set -eu
kver=$(uname -r)
vml="/boot/vmlinuz-${kver}"
[ -r "$vml" ] || exit 1
root_src=$(findmnt -n -o SOURCE / | head -n1)
root_partuuid=$(blkid -s PARTUUID -o value "$root_src" 2>/dev/null || true)
root_uuid=$(blkid -s UUID -o value "$root_src" 2>/dev/null || true)
root_arg=""
if [ -n "$root_partuuid" ]; then root_arg="PARTUUID=${root_partuuid}"; elif [ -n "$root_uuid" ]; then root_arg="UUID=${root_uuid}"; else root_arg="$root_src"; fi
printf '%s\n%s\n' "$kver" "$root_arg"
`
	metaOut, err := runScript(probeScript)
	if err != nil {
		return
	}
	lines := strings.Split(strings.TrimSpace(string(metaOut)), "\n")
	if len(lines) < 2 || lines[0] == "" || lines[1] == "" {
		return
	}
	kver, rootArg := strings.TrimSpace(lines[0]), strings.TrimSpace(lines[1])

	// If forceRefresh was requested (e.g. end of setup) and existing verified cache already
	// matches the running kernel version + on-disk hashes, verify whether re-extraction is needed.
	if err := os.MkdirAll(kDir, 0o700); err != nil {
		return
	}

	readGuestBootFile := func(guestPath string) ([]byte, error) {
		if rpc != nil {
			if data, rpcErr := readGuestFileRawViaRPC(ctx, rpc, guestPath); rpcErr == nil && len(data) > 0 {
				return data, nil
			}
		}
		if !hasSSH {
			return nil, errors.New("guest ssh.config unavailable")
		}
		b64Bytes, sshErr := exec.CommandContext(ctx, "ssh", "-F", sshCfg, "-o", "LogLevel=ERROR", "127.0.0.1",
			fmt.Sprintf("sudo base64 %s", shellescape.Quote(guestPath))).Output()
		if sshErr != nil || len(b64Bytes) == 0 {
			if sshErr != nil {
				return nil, sshErr
			}
			return nil, errors.New("empty ssh base64 output")
		}
		return base64.StdEncoding.DecodeString(strings.ReplaceAll(string(b64Bytes), "\n", ""))
	}

	decodedVml, err := readGuestBootFile("/boot/vmlinuz-" + kver)
	if err != nil || len(decodedVml) < 1<<20 {
		return
	}
	if err := writeFileAtomic(filepath.Join(kDir, KernelVmlinuz), decodedVml, 0o600); err != nil {
		return
	}
	vmlHash := sha256.Sum256(decodedVml)

	var irdHashHex string
	if decodedIrd, irdErr := readGuestBootFile("/boot/initrd.img-" + kver); irdErr == nil && len(decodedIrd) > 100<<10 {
		if err := writeFileAtomic(filepath.Join(kDir, KernelInitrd), decodedIrd, 0o600); err == nil {
			h := sha256.Sum256(decodedIrd)
			irdHashHex = hex.EncodeToString(h[:])
		}
	}

	meta := BootKernelMeta{
		KernelVersion: kver,
		RootDevice:    rootArg,
		Cmdline:       formatDirectKernelCmdline(rootArg),
		VmlinuzSHA256: hex.EncodeToString(vmlHash[:]),
		InitrdSHA256:  irdHashHex,
		ExtractedAt:   time.Now().UTC(),
	}
	raw, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return
	}
	if err := writeFileAtomic(metaPath, raw, 0o600); err != nil {
		return
	}
	if logger != nil {
		logger.Info("cached direct-boot Linux kernel", "kernel_version", kver, "dir", kDir)
	}
	backfillBaseKernelIfMissing(ctx, homeDir, instDir, logger)
}

// backfillBaseKernelIfMissing atomically populates ../base/kernel/ via APFS CoW
// when a sibling base template (e.g. legacy Nov 29 build) has vz.json but lacks
// kernel/boot.json, enabling instant direct-kernel boot on all future clones.
func backfillBaseKernelIfMissing(ctx context.Context, homeDir, srcInstDir string, logger *slog.Logger) {
	if strings.TrimSpace(homeDir) == "" || strings.TrimSpace(srcInstDir) == "" {
		return
	}
	baseDir := filepath.Join(homeDir, vmname.Template)
	if filepath.Clean(srcInstDir) == filepath.Clean(baseDir) {
		return
	}
	// Do not backfill from temporary base-building (swapBase handles base atomically).
	if filepath.Base(srcInstDir) == vmname.Template+"-building" {
		return
	}
	if !fileExists(filepath.Join(baseDir, ConfigFile)) {
		return
	}
	baseKernelDir := filepath.Join(baseDir, KernelDir)
	if fileExists(filepath.Join(baseKernelDir, KernelMetaFile)) {
		return
	}
	if pid, _ := ReadPIDFile(filepath.Join(baseDir, HostAgentPID)); pid != 0 {
		return
	}

	srcKDir := filepath.Join(srcInstDir, KernelDir)
	srcMeta := filepath.Join(srcKDir, KernelMetaFile)
	srcVml := filepath.Join(srcKDir, KernelVmlinuz)
	srcIrd := filepath.Join(srcKDir, KernelInitrd)
	meta, err := loadVerifiedKernelMeta(srcMeta, srcVml, srcIrd)
	if err != nil {
		return
	}

	tmpDir, err := os.MkdirTemp(baseDir, ".kernel-backfill-*")
	if err != nil {
		return
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.RemoveAll(tmpDir)
		}
	}()
	_ = os.Chmod(tmpDir, 0o700)

	pairs := [][2]string{
		{srcVml, filepath.Join(tmpDir, KernelVmlinuz)},
		{srcMeta, filepath.Join(tmpDir, KernelMetaFile)},
	}
	if meta.InitrdSHA256 != "" && fileExists(srcIrd) {
		pairs = append(pairs, [2]string{srcIrd, filepath.Join(tmpDir, KernelInitrd)})
	}
	if err := cowdisk.CloneFilesBatchContext(ctx, pairs); err != nil {
		return
	}
	if _, err := loadVerifiedKernelMeta(
		filepath.Join(tmpDir, KernelMetaFile),
		filepath.Join(tmpDir, KernelVmlinuz),
		filepath.Join(tmpDir, KernelInitrd),
	); err != nil {
		return
	}

	// If an empty kernel/ directory exists without boot.json, remove only if empty;
	// never clobber a concurrently populated kernel/boot.json.
	if fileExists(filepath.Join(baseKernelDir, KernelMetaFile)) {
		return
	}
	_ = os.Remove(baseKernelDir) // removes only if empty directory
	if err := os.Rename(tmpDir, baseKernelDir); err != nil {
		return
	}
	cleanup = false
	_ = cowdisk.SyncDir(baseDir)
	if logger != nil {
		logger.Info("atomically backfilled missing base template kernel cache",
			"base_dir", baseKernelDir,
			"kernel_version", meta.KernelVersion,
		)
	}
}
