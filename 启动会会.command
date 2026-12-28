#!/bin/zsh
set -eu
cd -- "${0:A:h}"
if ! command -v python3 >/dev/null; then
  print -u2 '请先安装 Python 3.9 或更新版本，再打开会会。'
  exit 1
fi
exec python3 -B scripts/launch.py local "$@"
