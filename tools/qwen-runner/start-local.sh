#!/bin/bash
# Source checkout launcher. The portable archive starts the same binaries
# directly, without invoking npm, Cargo or this script.
set -eu
cd "$(dirname "$0")/../.."
fail() { printf 'Kepos · %s\n' "$*" >&2; exit 1; }
client=${1:-}
shift || exit 2
core=tools/kepos-core
unset NODE_DEBUG DEBUG PWDEBUG NODE_OPTIONS NODE_USE_ENV_PROXY
if [[ "$(uname -s)" == Darwin ]]; then
  export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.cargo/bin"
fi
case "$client" in
  web)
    binary=kepos-web-host
    features=web-host
    if [[ ${1:-} == --rust ]]; then shift; fi
    case "${1:-}" in
      ''|--math|--guest|--remote|--quick|--public|--public-check|--public-setup) ;;
      *) fail 'Неизвестный режим. Выполните make help.' ;;
    esac
    [[ $# -le 1 ]] || fail 'Выберите один режим запуска.'
    if [[ ${1:-} != --public-check && ${1:-} != --public-setup ]]; then
      if ! command -v node >/dev/null && [[ -s "$HOME/.nvm/nvm.sh" ]]; then
        set +u
        source "$HOME/.nvm/nvm.sh" --silent
        set -u
      fi
      web=tools/qwen-runner/web
      if command -v node >/dev/null; then
        node "$web/build.mjs" --ensure
      elif [[ ! -s "$web/dist/owner/index.html" || ! -s "$web/dist/frame/diagram.js" || ! -s "$web/dist/guest/guest.html" ]]; then
        fail 'Соберите интерфейс через make kepos-build или используйте готовый архив Kepos.'
      fi
    fi
    ;;
  terminal)
    if [[ -n ${KEPOS_SERVER:-} ]]; then exec python3 -B tools/kepos-terminal "$@"; fi
    binary=kepos-native
    features=web-host
    ;;
  memory|models|models-json|unload|unload-all)
    [[ $# == 0 ]] || exit 2
    binary=kepos-native
    features=web-host
    ;;
  *) exit 2 ;;
esac
exe="$core/target/release/$binary"
if command -v cargo >/dev/null; then
  # The initial build may populate the crate cache. Later launches stay offline.
  lock=--locked
  if [[ -x "$exe" ]]; then lock=--frozen; fi
  (cd "$core" && cargo build "$lock" --release --features "$features" --bin "$binary" --target-dir target) ||
    fail 'Сборка остановлена. После обновления зависимостей выполните make kepos-core.'
elif [[ ! -x "$exe" ]]; then
  fail 'Нужен Rust 1.88+ с Cargo или готовая сборка Kepos.'
fi
if [[ $client == terminal ]]; then exec python3 -B tools/kepos-terminal --native "$@"; fi
if [[ $client != web ]]; then exec "$exe" "$client"; fi
case "${1:-}" in
  --remote|--public|--quick)
    if [[ -x /usr/bin/caffeinate ]]; then exec /usr/bin/caffeinate -i "$exe" "$@"; fi ;;
esac
exec "$exe" "$@"
