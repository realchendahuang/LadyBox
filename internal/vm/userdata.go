package vm

import (
	"os"
	"strconv"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestprofile"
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

// userDataProvisionScript binds /mnt/lima-<disk> onto both the work home and
// browser home so OS disk resets preserve ~/.claude, shell history, caches, and logins.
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

mkdir -p "$USERDATA_MOUNT/work" "$USERDATA_MOUNT/browser"
if id "$WORK_USER" >/dev/null 2>&1; then
  work_uid="$(id -u "$WORK_USER")"
  work_gid="$(id -g "$WORK_USER")"
  if ! mountpoint -q "$WORK_HOME" 2>/dev/null; then
    if [ ! -e "$USERDATA_MOUNT/.ws-userdata-ready" ] && [ -d "$WORK_HOME" ]; then
      cp -a "$WORK_HOME/." "$USERDATA_MOUNT/work/"
    fi
    if [ -s "$WORK_HOME/.ssh/authorized_keys" ]; then
      install -d -m 0700 -o "$work_uid" -g "$work_gid" "$USERDATA_MOUNT/work/.ssh"
      install -m 0600 -o "$work_uid" -g "$work_gid" "$WORK_HOME/.ssh/authorized_keys" "$USERDATA_MOUNT/work/.ssh/authorized_keys"
    fi
    chown "$work_uid:$work_gid" "$USERDATA_MOUNT/work"
    mkdir -p "$WORK_HOME"
    mount --bind "$USERDATA_MOUNT/work" "$WORK_HOME"
  fi
fi
if id "$BROWSER_USER" >/dev/null 2>&1; then
  b_uid="$(id -u "$BROWSER_USER")"
  b_gid="$(id -g "$BROWSER_USER")"
  if ! mountpoint -q "$BROWSER_HOME" 2>/dev/null; then
    if [ ! -e "$USERDATA_MOUNT/.ws-userdata-ready" ] && [ -d "$BROWSER_HOME" ]; then
      cp -a "$BROWSER_HOME/." "$USERDATA_MOUNT/browser/"
    fi
    chown "$b_uid:$b_gid" "$USERDATA_MOUNT/browser"
    mkdir -p "$BROWSER_HOME"
    mount --bind "$USERDATA_MOUNT/browser" "$BROWSER_HOME"
  fi
fi
touch "$USERDATA_MOUNT/.ws-userdata-ready"
`
}
