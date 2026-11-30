#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || { echo 'Package on x86_64 Linux.' >&2; exit 1; }
case "${1:-}" in '') bash scripts/build-linux.sh ;; --skip-build) ;; *) echo 'Usage: scripts/package-linux.sh [--skip-build]' >&2; exit 2 ;; esac
version=$(tr -d '\r\n' < VERSION)
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$ ]] || { echo 'Invalid VERSION.' >&2; exit 1; }
[[ "$(cat _output/linux-amd64/app/VERSION)" == "$version" ]] || { echo 'Build version does not match VERSION.' >&2; exit 1; }
deb_version="${version/-/\~}"
output="$PWD/_output/releases/$version/linux"
mkdir -p "$output"
stage=$(mktemp -d "$PWD/_output/linux-amd64/package.XXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage"/{DEBIAN,usr/bin,usr/lib/claude-cage,usr/share/applications,usr/share/icons/hicolor/512x512/apps,usr/share/doc/claude-cage}
cp -a _output/linux-amd64/app/. "$stage/usr/lib/claude-cage/"
# The distro already owns /usr/bin/cage (a Wayland compositor).
# Keep the backend adjacent to Mihomo, with distinct public commands:
# /usr/bin/ladybox for the unified LadyBox CLI and /usr/bin/claude-cage for compatibility.
ln -s ../lib/claude-cage/cage "$stage/usr/bin/claude-cage"
ln -s ../lib/claude-cage/cage "$stage/usr/bin/ladybox"
ln -s ../lib/claude-cage/cage-desktop "$stage/usr/bin/cage-desktop"
install -m 644 packaging/linux/io.github.realchendahuang.ladybox.desktop "$stage/usr/share/applications/"
install -m 644 ui/src/logo.png "$stage/usr/share/icons/hicolor/512x512/apps/io.github.realchendahuang.ladybox.png"
install -m 644 docs/linux.md "$stage/usr/share/doc/claude-cage/README.md"
install -m 755 packaging/linux/preinst "$stage/DEBIAN/preinst"
install -m 755 packaging/linux/preinst "$stage/DEBIAN/prerm"
# dpkg-shlibdeps derives glibc/GTK dependencies from the build distribution.
# Use Ubuntu 22.04 for releases; a newer build must not claim an older ABI.
mkdir -p "$stage/debian"
printf 'Source: claude-cage\nSection: devel\nPriority: optional\nMaintainer: LadyBox contributors <noreply@github.com>\n\nPackage: claude-cage\nArchitecture: amd64\nDescription: LadyBox desktop\n' > "$stage/debian/control"
dependencies=$(cd "$stage" && dpkg-shlibdeps -O usr/lib/claude-cage/cage-desktop | sed -n 's/^shlibs:Depends=//p')
[[ -n "$dependencies" ]] || { echo 'Cannot determine native dependencies.' >&2; exit 1; }
rm -rf "$stage/debian"
cat > "$stage/DEBIAN/control" <<EOF
Package: claude-cage
Version: $deb_version
Section: devel
Priority: optional
Architecture: amd64
Maintainer: LadyBox contributors <noreply@github.com>
Depends: $dependencies, libwebkit2gtk-4.1-0 (>= 2.40), libglib2.0-bin, ca-certificates, systemd
Suggests: qemu-system-x86, qemu-utils, ovmf, openssh-client, iproute2, git
Recommends: virtiofsd | qemu-system-common, dbus-user-session, fonts-noto-cjk, libnotify-bin, zenity | kdialog
Homepage: https://github.com/realchendahuang/LadyBox
Description: Isolated coding workspace with a persistent Linux VM
 LadyBox combines projects, terminals, an isolated browser and an editor in a native
 desktop window backed by a persistent Debian 13 virtual machine.
EOF
deb="$output/LadyBox-$version-linux-amd64.deb"
dpkg-deb --root-owner-group --build "$stage" "$deb"
mihomo_source=$(node -e 'const d=JSON.parse(require("fs").readFileSync("packaging/linux/dependencies.json","utf8")); if(!d.mihomoSource?.file) process.exit(1); console.log(d.mihomoSource.file)')
cp "_output/linux-deps/$mihomo_source" "$output/"
(cd "$output" && sha256sum "$(basename "$deb")" "$mihomo_source" > SHA256SUMS)
printf 'Packaged: %s\n' "$deb"
