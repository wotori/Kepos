#!/usr/bin/env bash
# Local Linux desktop only. Setup is explicit. Run never fetches weights or a server.
set -euo pipefail
umask 077
fail() { printf 'Kepos · %s\n' "$*" >&2; exit 1; }
[[ $(uname -s) == Linux ]] || fail 'Для Linux. На Mac запустите make kepos.'
root="$HOME/.local/share/kepos"
models="$root/models"
build=b13735
engine="$root/llama-$build"
cd "$(dirname "$0")/../.."

case ${1:-} in
  run)
    [[ -x /usr/bin/xdg-open ]] || fail 'Нужен /usr/bin/xdg-open из пакета xdg-utils.'
    [[ -x /bin/zsh ]] || fail 'Установите zsh, нужен /bin/zsh.'
    for tool in node npm; do
      command -v "$tool" >/dev/null || fail "Нет $tool. Проверьте пакеты по инструкции в README.ru.md."
    done
    node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||a===22&&b>=13?0:1)' ||
      fail 'Обновите Node.js до 22.13+ или 24 LTS.'
    if [[ ! -x $engine/llama-server && ! -x $HOME/.local/bin/llama-server &&
          ! -x /usr/local/bin/llama-server && ! -x /usr/bin/llama-server ]]; then
      echo 'Для GGUF выполните make kepos-lite-setup. Для Ollama можно продолжить.'
    fi
    echo 'Kepos · GGUF на CPU · 2 потока · контекст 2048. Выберите модель вверху чата.'
    export KEPOS_LITE=1
    exec ./Kepos.command
    ;;
  setup) ;;
  *) fail 'Используйте make kepos-lite или make kepos-lite-setup.' ;;
esac

case ${MODEL:-} in
  '') ;;
  1b)
    repo=gemma-3-1b-it-GGUF
    revision=f0b45be0aac41bd6a100a4b5734cad5f67255bfb
    file=gemma-3-1b-it-Q4_K_M.gguf
    bytes=806058272
    digest=8270790f3ab69fdfe860b7b64008d9a19986d8df7e407bb018184caa08798ebd
    ;;
  26b)
    repo=gemma-4-26B-A4B-it-GGUF
    revision=c099eb48e663fd284577b04978a94ffccb261841
    file=gemma-4-26B-A4B-it-UD-IQ2_M.gguf
    bytes=10014755296
    digest=3fe245f4436ab44c103291222e81c514e53ca382871b555df24fea11e36b3c3a
    ;;
  *) fail 'Выберите MODEL=1b или MODEL=26b. Без MODEL ставится только llama-server.' ;;
esac
case $(uname -m) in
  x86_64) arch=x64; checksum=225f8bc8050b5a897390e2d686dff5c61603c1f830351d2c2563855ad09f9dd5 ;;
  aarch64) arch=arm64; checksum=1dc76c337e1f57d57fcd62eb429d339a52b83dc3e7acdbc32569e47b4e468261 ;;
  *) fail 'Готовая сборка есть для Linux x86_64 и aarch64.' ;;
esac
for tool in curl tar gzip sha256sum; do
  command -v "$tool" >/dev/null || fail "Установите $tool и повторите команду."
done
mkdir -p "$models"
verify() {
  local actual
  actual=$(sha256sum < "$1")
  [[ ${actual%% *} == "$2" ]] || fail "Не совпал SHA-256 файла $1. Переместите его в другое место и повторите установку."
}
fetch() {
  curl --fail --location --proto '=https' --retry 3 --continue-at - --output "$2" "$1"
}
if [[ ! -e $engine ]]; then
  stage=$(mktemp -d "$root/.setup.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  archive="llama-$build-bin-ubuntu-$arch.tar.gz"
  fetch "https://github.com/ggml-org/llama.cpp/releases/download/$build/$archive" "$stage/server.tar.gz"
  verify "$stage/server.tar.gz" "$checksum"
  tar -xzf "$stage/server.tar.gz" -C "$stage" --no-same-owner
  mv -nT "$stage/llama-$build" "$engine"
fi
"$engine/llama-server" --version || fail 'Проверьте библиотеки OpenSSL 3 и libgomp.'
if [[ -n ${MODEL:-} ]]; then
  dest="$models/$file"
  part="$dest.part"
  [[ ! -L $dest && ! -L $part ]] || fail 'Вместо файла найдена символическая ссылка.'
  if [[ -e $dest && ! -f $dest ]]; then fail "Проверьте файл $dest."; fi
  if [[ -e $dest ]]; then
    echo "Уже есть $file. Проверяю SHA-256."
    verify "$dest" "$digest"
  else
    have=0
    if [[ -e $part && ! -f $part ]]; then fail "Необычный тип файла $part."; fi
    if [[ -f $part ]]; then have=$(stat -c %s "$part"); fi
    free=$(df -B1 --output=avail "$models" | tail -1)
    ((free >= bytes - have + 1073741824)) || fail "Мало места. Проверьте df -h $models и оставьте 1 ГиБ запаса."
    if ((have < bytes)); then
      echo "Загружаю $file. При обрыве повторите ту же команду."
      fetch "https://huggingface.co/unsloth/$repo/resolve/$revision/$file" "$part"
    fi
    verify "$part" "$digest"
    mv -nT "$part" "$dest"
    [[ ! -e $part ]] || fail "Файл $dest уже появился. Проверьте его отдельно."
  fi
fi
echo "Папка GGUF · $models"
echo 'Готово. Запустите make kepos-lite.'
