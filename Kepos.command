#!/bin/zsh
cd "${0:A:h}" || exit 1
exec ./tools/qwen-runner/Start.command --talk "$@"
