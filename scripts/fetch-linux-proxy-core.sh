#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
directory="$PWD/_output/linux-deps"
mkdir -p "$directory"
for component in mihomo mihomoSource; do
  metadata=$(node -e 'const d=JSON.parse(require("fs").readFileSync("packaging/linux/dependencies.json"))[process.argv[1]]; console.log([d.file,d.url,d.sha256].join("\t"))' "$component")
  IFS=$'\t' read -r file url checksum <<< "$metadata"
  archive="$directory/$file"
  if [[ ! -f "$archive" ]]; then
    curl --fail --location --retry 2 --connect-timeout 15 --max-time 300 "$url" -o "$archive.part"
    mv "$archive.part" "$archive"
  fi
  actual=$(shasum -a 256 "$archive" | cut -d ' ' -f 1)
  [[ "$actual" == "$checksum" ]] || { echo "Checksum mismatch: $file" >&2; exit 1; }
done
IFS=$'\t' read -r mihomo_version mihomo_file mihomo_source_file < <(
  node -e 'const d=JSON.parse(require("fs").readFileSync("packaging/linux/dependencies.json","utf8")); console.log([d.mihomo.version,d.mihomo.file,d.mihomoSource.file].join("\t"))'
)
mihomo_version_bare="${mihomo_version#v}"
gzip -dc "$directory/$mihomo_file" > "$directory/mihomo.part"
chmod 755 "$directory/mihomo.part"
mv "$directory/mihomo.part" "$directory/mihomo"
tar -xOf "$directory/$mihomo_source_file" "mihomo-$mihomo_version_bare/LICENSE" > "$directory/LICENSE"
cat > "$directory/NOTICE" <<EOF
Mihomo $mihomo_version, unmodified executable distributed under GPL-3.0.
Source: https://github.com/MetaCubeX/mihomo/tree/$mihomo_version
Corresponding source accompanies the LadyBox Linux release as $mihomo_source_file.
Binary checksum and download URL: packaging/linux/dependencies.json in LadyBox sources.
EOF
