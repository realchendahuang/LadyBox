package vm

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"

	"github.com/docker/go-units"
	"github.com/lima-vm/lima/v2/pkg/imgutil/proxyimgutil"
	"github.com/lima-vm/lima/v2/pkg/limatype"
	"github.com/lima-vm/lima/v2/pkg/limatype/dirnames"
	"github.com/lima-vm/lima/v2/pkg/limatype/filenames"
	"github.com/lima-vm/lima/v2/pkg/store"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"github.com/sylvinus/agent-vm/internal/paths"
)

const userDataProvisionMarker = "# LIMA_USERDATA_HOME"

func currentGuestProfile() *guestprofile.Profile {
	path := os.Getenv(cage.ConfigEnv)
	if path == "" {
		return nil
	}
	cfg, err := cage.Load(path)
	if err != nil {
		return nil
	}
	return cfg.GuestProfile
}

// userDataProvisionScript generates a per-boot system provision script that
// binds the separate persistent data disk (/mnt/lima-<disk>) onto both the
// work home (~/.claude, caches, zsh history) and browser home (cookies/profile)
// while preserving cloud-init SSH authorized_keys and initial dotfiles on A/B
// OS resets.
func userDataProvisionScript(diskName string, p *guestprofile.Profile) string {
	workUser := p.WorkUser()
	workHome := p.WorkHomePath()
	browserUser := p.BrowserUser()
	browserHome := p.BrowserHomePath()
	mountPoint := "/mnt/lima-" + diskName
	return userDataProvisionMarker + "\nset -eu\n" +
		"USERDATA_MOUNT=" + strconv.Quote(mountPoint) + "\n" +
		"WORK_USER=" + strconv.Quote(workUser) + "\n" +
		"WORK_HOME=" + strconv.Quote(workHome) + "\n" +
		"BROWSER_USER=" + strconv.Quote(browserUser) + "\n" +
		"BROWSER_HOME=" + strconv.Quote(browserHome) + "\n" +
		`mountpoint -q "$USERDATA_MOUNT" || { echo "Persistent user data disk $USERDATA_MOUNT is not mounted" >&2; exit 1; }
install -d -m 0755 /etc/workbench /usr/local/sbin
cat > /etc/workbench/userdata-homes.env <<EOF
USERDATA_MOUNT=${USERDATA_MOUNT}
WORK_USER=${WORK_USER}
WORK_HOME=${WORK_HOME}
BROWSER_USER=${BROWSER_USER}
BROWSER_HOME=${BROWSER_HOME}
EOF
chmod 0644 /etc/workbench/userdata-homes.env

cat > /usr/local/sbin/ws-bind-userdata <<'BIND_SCRIPT'
#!/bin/sh
set -eu
[ -f /etc/workbench/userdata-homes.env ] || exit 0
. /etc/workbench/userdata-homes.env
mountpoint -q "$USERDATA_MOUNT" || exit 1

first_seed=0
if [ ! -e "$USERDATA_MOUNT/.ws-userdata-ready" ]; then
  first_seed=1
fi
mkdir -p "$USERDATA_MOUNT/work" "$USERDATA_MOUNT/browser"

if id "$WORK_USER" >/dev/null 2>&1; then
  work_uid="$(id -u "$WORK_USER")"
  work_gid="$(id -g "$WORK_USER")"
  vfs_list="$(mktemp)"
  trap 'rm -f "${vfs_list:-}"' EXIT

  if ! mountpoint -q "$WORK_HOME" 2>/dev/null; then
    if command -v findmnt >/dev/null 2>&1; then
      findmnt -rn -t virtiofs -o SOURCE,TARGET 2>/dev/null | while IFS=' ' read -r vfs_src vfs_tgt; do
        case "$vfs_tgt" in
          "$WORK_HOME"/*)
            printf '%s\t%s\n' "$vfs_src" "$vfs_tgt" >> "$vfs_list"
            umount "$vfs_tgt" 2>/dev/null || umount -l "$vfs_tgt" 2>/dev/null || true
            ;;
        esac
      done
    fi
    if [ "$first_seed" = 1 ] && [ -d "$WORK_HOME" ]; then
      cp -a "$WORK_HOME/." "$USERDATA_MOUNT/work/"
    else
      for dotfile in .zshenv .zshrc .bashrc .profile; do
        if [ -f "$WORK_HOME/$dotfile" ] && [ ! -e "$USERDATA_MOUNT/work/$dotfile" ]; then
          cp -a "$WORK_HOME/$dotfile" "$USERDATA_MOUNT/work/$dotfile"
        fi
      done
    fi
    if [ -s "$WORK_HOME/.ssh/authorized_keys" ]; then
      install -d -m 0700 -o "$work_uid" -g "$work_gid" "$USERDATA_MOUNT/work/.ssh"
      install -m 0600 -o "$work_uid" -g "$work_gid" "$WORK_HOME/.ssh/authorized_keys" "$USERDATA_MOUNT/work/.ssh/authorized_keys"
    fi
    chown "$work_uid:$work_gid" "$USERDATA_MOUNT/work"
    mkdir -p "$WORK_HOME"
    mount --bind "$USERDATA_MOUNT/work" "$WORK_HOME"
  fi

  if mountpoint -q "$WORK_HOME" 2>/dev/null; then
    if [ -r /etc/fstab ]; then
      while read -r fstab_src fstab_tgt fstab_type _fstab_rest; do
        case "$fstab_src" in
          ''|\#*) continue ;;
        esac
        [ "$fstab_type" = virtiofs ] || continue
        case "$fstab_tgt" in
          *'\040'*) fstab_tgt="$(printf '%b' "$fstab_tgt")" ;;
        esac
        case "$fstab_tgt" in
          "$WORK_HOME"/*)
            printf '%s\t%s\n' "$fstab_src" "$fstab_tgt" >> "$vfs_list"
            ;;
        esac
      done < /etc/fstab
    fi
    work_dev="$(stat -c %d "$WORK_HOME" 2>/dev/null || true)"
    while IFS="$(printf '\t')" read -r vfs_src vfs_tgt; do
      [ -n "$vfs_src" ] && [ -n "$vfs_tgt" ] || continue
      tgt_dev="$(stat -c %d "$vfs_tgt" 2>/dev/null || true)"
      if [ -n "$work_dev" ] && { [ -z "$tgt_dev" ] || [ "$tgt_dev" = "$work_dev" ]; }; then
        mkdir -p "$vfs_tgt"
        if [ "$(dirname "$vfs_tgt")" = "$WORK_HOME/Projects" ]; then
          chown "$work_uid:$work_gid" "$WORK_HOME/Projects" 2>/dev/null || true
        fi
        chown "$work_uid:$work_gid" "$vfs_tgt" 2>/dev/null || true
        mount -t virtiofs -o rw,relatime "$vfs_src" "$vfs_tgt" 2>/dev/null || true
      fi
    done < "$vfs_list"
  fi
  rm -f "$vfs_list"
  trap - EXIT
fi

if [ -n "${BROWSER_USER:-}" ] && [ -n "${BROWSER_HOME:-}" ] && id "$BROWSER_USER" >/dev/null 2>&1 && ! mountpoint -q "$BROWSER_HOME" 2>/dev/null; then
  browser_uid="$(id -u "$BROWSER_USER")"
  browser_gid="$(id -g "$BROWSER_USER")"
  if [ -d "$BROWSER_HOME" ] && [ -z "$(ls -A "$USERDATA_MOUNT/browser" 2>/dev/null || true)" ]; then
    cp -a "$BROWSER_HOME/." "$USERDATA_MOUNT/browser/"
  fi
  chown "$browser_uid:$browser_gid" "$USERDATA_MOUNT/browser"
  mkdir -p "$BROWSER_HOME"
  mount --bind "$USERDATA_MOUNT/browser" "$BROWSER_HOME"
fi

if [ "$first_seed" = 1 ]; then
  : > "$USERDATA_MOUNT/.ws-userdata-ready"
fi
BIND_SCRIPT
chmod 0755 /usr/local/sbin/ws-bind-userdata
/usr/local/sbin/ws-bind-userdata
`
}

func userDataExprs(diskName string, p *guestprofile.Profile) []string {
	removeProvision := `.provision = [(.provision // [])[] | select((.script // "") | contains(` + strconv.Quote(userDataProvisionMarker) + `) | not)]`
	if diskName == "" {
		return []string{"del(.additionalDisks)", removeProvision}
	}
	script := userDataProvisionScript(diskName, p)
	return []string{
		fmt.Sprintf(`.additionalDisks = [{"name": %s, "format": true, "fsType": "ext4"}]`, strconv.Quote(diskName)),
		removeProvision + ` | .provision = [{"mode": "system", "script": ` + strconv.Quote(script) + `}] + (.provision // [])`,
	}
}

func additionalDiskBytes(inst *limatype.Instance) int64 {
	size := int64(DefaultUserDataDiskGiB) << 30
	if inst != nil && inst.Config != nil && inst.Config.Disk != nil {
		if n, err := units.RAMInBytes(*inst.Config.Disk); err == nil && n > size {
			size = n
		}
	}
	return size
}

// ensureAdditionalDisk ensures the backing datadisk exists for d and unlocks any
// stale in_use_by symlink left after storage migration, VM reset, or crash.
func (l *Lima) ensureAdditionalDisk(ctx context.Context, inst *limatype.Instance, d limatype.Disk) error {
	diskDir, err := dirnames.LimaDisksDir()
	if err != nil {
		return err
	}
	dir := filepath.Join(diskDir, d.Name)
	dataDisk := filepath.Join(dir, filenames.DataDisk)
	if _, err := os.Stat(dataDisk); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
		if err := proxyimgutil.NewDiskUtil(ctx).CreateDisk(ctx, dataDisk, additionalDiskBytes(inst)); err != nil {
			return fmt.Errorf("create persistent user data disk %s: %w", d.Name, err)
		}
	} else if err != nil {
		return err
	}

	disk, err := store.InspectDisk(d.Name, d.FSType)
	if err != nil {
		return err
	}
	if disk.InstanceDir != "" && !paths.Equal(paths.Host(disk.InstanceDir), paths.Host(inst.Dir)) {
		if paths.Equal(paths.Host(filepath.Dir(disk.InstanceDir)), paths.Host(filepath.Dir(inst.Dir))) {
			if owner, err := l.Get(ctx, filepath.Base(disk.InstanceDir)); err == nil && owner.Status == Running {
				return fmt.Errorf("persistent data disk %s is in use by running VM %s", d.Name, owner.Name)
			}
		}
		if err := disk.Unlock(); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}
