# LadyBox Pre-Baked Debian 13 Golden Images

This directory contains the reproducible CI image baking pipeline for LadyBox's single Linux guest image (`Debian 13 / trixie` for `amd64` and `arm64`).

## Design

- **Pinned Base**: Builds directly on Debian's pinned `debian-13-genericcloud` qcow2 release (`SHA-512` verified before mounting).
- **Zero Nested KVM Required**: Uses `qemu-nbd` + `chroot` on native `amd64` (`ubuntu-24.04`) and `arm64` (`ubuntu-24.04-arm`) GitHub Actions runners.
- **Preinstalled Stack**: OS packages, Python 3, Node.js 24 LTS, Docker CE, Chromium (+ `chromium-l10n` and CJK fonts), `gh`, `mise`, `@anthropic-ai/claude-code`, `tmux`, `/usr/local/bin/sshfs` symlink wrapper, `/etc/claude-code/managed-settings.json`, VM-local cache env defaults (`/etc/profile.d/agent-vm-cache.sh`), and `/etc/ladybox-image.json`.
- **Clean Per-VM Identity**: `/etc/machine-id` is truncated, SSH host keys are removed and regenerated via `ssh.service.d/10-hostkeys.conf`, and `cloud-init clean --logs` is run before compression.

## Local Build

```bash
sudo bash deploy/image/bake-debian13.sh amd64 ./dist/guest-image
sudo bash deploy/image/bake-debian13.sh arm64 ./dist/guest-image
```

## Testing Locally Without Publishing

Set both environment variables before launching `cage`:

```bash
export LADYBOX_DEBIAN_IMAGE_URL="file:///path/to/ladybox-debian-13-arm64.qcow2"
export LADYBOX_DEBIAN_IMAGE_SHA512="sha512:$(cut -d' ' -f1 ladybox-debian-13-arm64.qcow2.sha512)"
```
