#!/bin/zsh
cd "${0:A:h}" || exit 1
case "$1" in
  --models) exec /bin/bash ./start-local.sh models-json ;;
  --memory|--unload|--unload-all) exec /bin/bash ./start-local.sh "${1#--}" ;;
esac
if [[ "$1" == "--talk" ]]; then
  shift
  exec ../../Kepos.command "$@"
fi
if ! command -v node >/dev/null; then
  export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
  if ! command -v node >/dev/null && [[ -s "$HOME/.nvm/nvm.sh" ]]; then
    source "$HOME/.nvm/nvm.sh" --silent
  fi
fi
unset NODE_DEBUG DEBUG PWDEBUG NODE_OPTIONS NODE_USE_ENV_PROXY
if ! command -v node >/dev/null; then
  echo "Требуется Node.js 22 или новее."
  exit 1
fi
if [[ "$1" == "--legacy-talk" ]]; then
  shift
  node web/build.mjs --ensure || exit 1
  # Node 22.12 still gates its built-in SQLite module behind this flag.
  sqlite_flags=()
  if [[ "$(node -v)" == v22.12.* ]]; then
    sqlite_flags=(--experimental-sqlite)
  fi
  if [[ "$1" == "--remote" || "$1" == "--public" || "$1" == "--quick" ]]; then
    exec /usr/bin/caffeinate -i node "${sqlite_flags[@]}" talk.mjs "$@"
  fi
  exec node "${sqlite_flags[@]}" talk.mjs "$@"
fi
exec node run.mjs --start "$@"
