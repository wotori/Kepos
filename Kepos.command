#!/bin/bash
set -eu
cd "$(dirname "$0")"
exec bash tools/qwen-runner/start-local.sh web "$@"
