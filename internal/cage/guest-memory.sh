# shellcheck shell=bash
# Legacy ws-memory.service (hot_add /dev/zram1 with default lzo-rle) has been
# unified into ws-zram.service (zstd on /dev/zram0). Containers share the host
# kernel; their memory and swap limits belong to the container cgroup, so never
# touch host modules or swap devices inside containers.
if ! systemd-detect-virt --container --quiet; then
  if [ -e /etc/systemd/system/ws-memory.service ] || [ -L /etc/systemd/system/ws-memory.service ] || [ -e /usr/local/bin/ws-memory-start ]; then
    sudo systemctl disable --now ws-memory.service 2>/dev/null || true
    sudo rm -f /etc/systemd/system/ws-memory.service /etc/systemd/system/multi-user.target.wants/ws-memory.service /usr/local/bin/ws-memory-start
  fi
fi
