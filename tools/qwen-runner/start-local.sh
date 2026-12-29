#!/usr/bin/env bash
# Entry point for the two local defaults only. Keep explicit modes separate.
set -eu
cd "$(dirname "$0")/../.."

case "${1:-}" in
  web) command_line=(./tools/qwen-runner/Start.command --talk) ;;
  terminal)
    command_line=(python3 -B tools/kepos-terminal)
    if [[ -n ${KEPOS_SERVER:-} ]]; then exec "${command_line[@]}"; fi
    ;;
  *) exit 2 ;;
esac

# A SQLite build distinguishes the full host from standalone art builds.
# Never fetch crates on ordinary launch or start a second host after a failure.
core=tools/kepos-core
if [[ -x "$core/target/release/kepos-writer" && ${KEPOS_LITE:-} != 1 ]] && command -v cargo >/dev/null; then
  if ! (cd "$core" && cargo build --frozen --release --features sqlite,local-http --target-dir target); then
    echo 'Kepos · Не удалось обновить Rust офлайн. Выполните make kepos-core или выберите make kepos-legacy / make kepos-cli-legacy.' >&2
    exit 1
  fi
  exec "${command_line[@]}" --rust
fi
exec "${command_line[@]}"
