#!/bin/bash
# Prepare project-local dependencies only when required, then launch.
set -eu
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
cd "$PROJECT_DIR"
[ "$(uname -s)" = Darwin ] || { echo '此脚本仅支持 macOS。' >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo '请安装 Python 3.10 或更新版本。' >&2; exit 1; }
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' || { echo '需要 Python 3.10 或更新版本。' >&2; exit 1; }
exec python3 "$PROJECT_DIR/tools/bootstrap.py" "$@"
