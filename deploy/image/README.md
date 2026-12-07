# LadyBox Pre-Baked Debian 13 ARM64 Golden Image

This directory contains the reproducible CI image baking pipeline for LadyBox's built-in Linux ARM64 guest image (`Debian 13 / trixie` for `arm64`, run via Apple `Virtualization.framework` on Apple Silicon macOS).

## Design

- **Pinned Base**: Builds directly on Debian's pinned `debian-13-genericcloud-arm64` qcow2 release (`SHA-512` verified before mounting).
- **Zero Nested KVM Required**: Uses `qemu-nbd` + `chroot` on native `arm64` (`ubuntu-24.04-arm`) GitHub Actions runners.
- **Preinstalled Stack**: OS packages, `ws-sessiond` (`linux/arm64` AF_VSOCK RPC/dial/hostbridge/PTY daemon, pre-enabled via `/etc/systemd/system/ws-sessiond.service` with `--vsock-rpc 9001 --vsock-dial 9002 --vsock-hostbridge 18970 --vsock-pty 9003`), `ws-account-ns`, Python 3, Node.js 24 LTS, Docker CE (socket-activated), Chromium (+ `chromium-l10n` and CJK fonts), `code-server` + official Anthropic Claude Code VSIX cache, `gh`, `mise`, `@anthropic-ai/claude-code`, `tmux`, VM-local cache env defaults (`/etc/profile.d/agent-vm-cache.sh`), and root-private `/root/.ws-image.json`.
- **Guest Performance & Stability Tuning**:
  - `fstrim.timer` is pre-enabled for periodic sparse-disk block reclamation.
  - Lightweight native kernel `zram` compressed swap (`/etc/systemd/system/ws-zram.service` + `/usr/local/sbin/ws-zram-setup`, `zstd`/`lz4`, 25% RAM capped at 2 GiB, low swap priority, `vm.swappiness=60`, `vm.page-cluster=0`) cushions memory balloon tightening without installing extra packages.
  - Root ext4 filesystem mount options in `/etc/fstab` include `noatime,commit=30` (persistent userdata disks keep default safe journaling).
- **Direct-Kernel Boot Artifacts**: Before unmounting the image, the script exports `${OUT_DIR}/kernel/vmlinuz`, `${OUT_DIR}/kernel/initrd.img`, and `${OUT_DIR}/kernel/boot.json` (`kernel_version`, `root_device`, `cmdline`, `vmlinuz_sha256`, `initrd_sha256`, `extracted_at`) alongside the standard `ladybox-debian-13-arm64.qcow2` and `.sha256`/`.sha512` checksums.
- **Clean Per-VM Identity**: `/etc/machine-id` is truncated, SSH host keys are removed and regenerated via `ssh.service.d/10-hostkeys.conf`, and `cloud-init clean --logs` is run before compression.

## Local Build

```bash
sudo bash deploy/image/bake-debian13.sh arm64 ./dist/guest-image
```

## Testing Locally Without Publishing

Set both environment variables before launching `cage`:

```bash
export LADYBOX_DEBIAN_IMAGE_URL="file:///path/to/ladybox-debian-13-arm64.qcow2"
export LADYBOX_DEBIAN_IMAGE_SHA512="sha512:$(cut -d' ' -f1 ladybox-debian-13-arm64.qcow2.sha512)"
```
