#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=v1.19.33
# shellcheck disable=SC2034 # Read by scripts/package-macos.sh.
source_checksum=e7c596b37ff27ec487d19b1920f73e0c97a78067ea35766530ee9659ade72711
license_checksum=3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986
case "${CAGE_CORE_ARCH:-$(uname -m)}" in
  arm64) asset="mihomo-darwin-arm64-$version.gz"; checksum=060b64b0f2c9a310831db0fe4adb2878de67bfa606c311813c1f13966aa504b6 ;;
  *) echo 'Unsupported Cage proxy-core architecture (Apple Silicon arm64 required)' >&2; exit 1 ;;
esac
directory=_output/proxy-core
mkdir -p "$directory"
archive="$directory/$asset"
if [[ ! -f "$archive" ]]; then
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 --fail --location --retry 2 --connect-timeout 15 --max-time 180 "https://github.com/MetaCubeX/mihomo/releases/download/$version/$asset" -o "$archive.part"
  mv "$archive.part" "$archive"
fi
actual="$(shasum -a 256 "$archive" | cut -d ' ' -f 1)"
if [[ "$actual" != "$checksum" ]]; then
  rm -f "$archive"
  echo 'Cage proxy-core archive checksum mismatch (removed corrupted cache)' >&2
  exit 1
fi
gzip -dc "$archive" > "$directory/mihomo.part"
chmod 755 "$directory/mihomo.part"
mv "$directory/mihomo.part" "$directory/mihomo"
if [[ ! -f "$directory/LICENSE" ]]; then
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 --fail --location --retry 2 --connect-timeout 15 --max-time 60 "https://raw.githubusercontent.com/MetaCubeX/mihomo/$version/LICENSE" -o "$directory/LICENSE.part"
  mv "$directory/LICENSE.part" "$directory/LICENSE"
fi
actual_license="$(shasum -a 256 "$directory/LICENSE" | cut -d ' ' -f 1)"
if [[ "$actual_license" != "$license_checksum" ]]; then
  rm -f "$directory/LICENSE"
  echo 'Cage proxy-core LICENSE checksum mismatch (removed corrupted cache)' >&2
  exit 1
fi
cat > "$directory/NOTICE" <<EOF
Mihomo $version, distributed as a separate executable by LadyBox.
Upstream: https://github.com/MetaCubeX/mihomo
Source for this unmodified binary: https://github.com/MetaCubeX/mihomo/archive/refs/tags/$version.tar.gz
License: GPL-3.0. See LICENSE.
Archive: $asset
SHA-256: $checksum
Release digest: https://api.github.com/repos/MetaCubeX/mihomo/releases/tags/$version
EOF
"$directory/mihomo" -v
