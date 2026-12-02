#!/bin/sh
# LadyBox desktop release entrypoint (https://realchendahuang.github.io/).
# LadyBox is distributed as a signed Apple Silicon macOS desktop installer (.dmg).
#
# Usage:
#   sh install.sh                          # Show download & verification instructions
#   sh install.sh plan [OPTIONS]           # Delegate to agent-bootstrap.mjs (JSON plan, no mutation)
#   sh install.sh download [OPTIONS]       # Delegate to agent-bootstrap.mjs (verified download only)
#
# Everything is inside functions and only the last line invokes main, so a
# truncated download runs nothing.

set -eu

RELEASES_URL="https://github.com/realchendahuang/LadyBox/releases"
SITE_URL="https://realchendahuang.github.io/#download"
AGENT_DOC_URL="https://realchendahuang.github.io/agent.md"
BOOTSTRAP_URL="https://realchendahuang.github.io/agent-bootstrap.mjs"

print_help() {
  cat <<EOF
LadyBox 桌面版通过 Apple Silicon macOS 安装包（.dmg）分发（不再提供 curl | sh 直装脚本）：

  - 项目主页下载区：$SITE_URL
  - GitHub Releases 与 SHA256SUMS 校验文件：$RELEASES_URL
  - 外部 Agent 自动化下载与校验指南：$AGENT_DOC_URL

如需通过命令行获取发行计划或下载并校验安装包（需 Node.js 20+ 与 curl，不自动覆盖本机应用或配置）：
  curl -fsSL $BOOTSTRAP_URL -o agent-bootstrap.mjs
  node agent-bootstrap.mjs plan
  node agent-bootstrap.mjs download --destination /absolute/path/downloads
EOF
}

main() {
  if [ $# -eq 0 ] || [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
    print_help
    exit 0
  fi

  case "${1:-}" in
    plan|download)
      if ! command -v node >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
        printf '%s\n' '{"protocol":1,"status":"error","error":{"code":"dependency_missing","message":"LadyBox bootstrap requires Node.js 20+ and curl. Read https://realchendahuang.github.io/agent.md","next_action":"install_dependencies"}}' >&2
        exit 1
      fi
      tmp_dir=$(mktemp -d)
      trap 'rm -rf "$tmp_dir"' EXIT
      trap 'exit 1' HUP INT TERM
      if ! curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL --connect-timeout 15 --max-time 120 \
        "$BOOTSTRAP_URL" -o "$tmp_dir/bootstrap.mjs"; then
        printf '%s\n' '{"protocol":1,"status":"error","error":{"code":"download_failed","message":"Could not download the public LadyBox bootstrap. Visit https://github.com/realchendahuang/LadyBox/releases","next_action":"check_connectivity"}}' >&2
        exit 1
      fi
      node "$tmp_dir/bootstrap.mjs" "$@"
      ;;
    *)
      printf 'LadyBox: 未知参数 "%s"。请访问 %s 下载安装包，或运行 "sh install.sh --help" 查看帮助。\n' "$1" "$RELEASES_URL" >&2
      exit 2
      ;;
  esac
}

main "$@"
