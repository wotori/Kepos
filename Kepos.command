#!/bin/zsh
cd "${0:A:h}" || exit 1
if (( $# == 0 )); then
  exec bash tools/qwen-runner/start-local.sh web
fi
exec ./tools/qwen-runner/Start.command --talk "$@"
