"""Assemble only the runtime for this platform. Smoke-test before publishing locally."""

import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import re
import selectors
import shutil
import stat
import subprocess
import tarfile
import tempfile
from urllib.parse import urlsplit


CORE = Path(__file__).resolve().parent
TOOLS = CORE.parent
ROOT = TOOLS.parent
WEB = TOOLS / "qwen-runner/web"
TERMINAL = TOOLS / "kepos-terminal"
BIN = CORE / "target/release"


def copy(source, target, executable=False):
    if not stat.S_ISREG(source.lstat().st_mode):
        raise ValueError(f"Expected regular file {source}")
    target.parent.mkdir(parents=True, exist_ok=True)
    with source.open("rb") as src, target.open("xb") as dst:
        shutil.copyfileobj(src, dst)
    target.chmod(0o755 if executable else 0o644)


def notices():
    """Preserve notices for Rust dependencies and the bundled web client."""
    lock = json.loads((WEB / "package-lock.json").read_text())
    for name, info in sorted(lock["packages"].items()):
        if not name or info.get("dev"):
            continue
        yield name, info.get("license", ""), WEB / name
    host = re.search(r"^host: (\S+)", subprocess.check_output(
        ["rustc", "-vV"], text=True), re.MULTILINE).group(1)
    metadata = json.loads(subprocess.check_output([
        "cargo", "metadata", "--frozen", "--format-version", "1",
        "--filter-platform", host, "--features", "web-host"], cwd=CORE))
    for package in metadata["packages"]:
        if package["source"]:
            yield package["name"] + " " + package["version"], package["license"], Path(package["manifest_path"]).parent


def license_text():
    for name, license_id, directory in notices():
        yield f"\n{name} · {license_id or ''}\n"
        for path in sorted(directory.iterdir()):
            if path.name.upper().startswith(("LICENSE", "LICENCE", "NOTICE", "COPYING")) and path.is_file():
                yield path.read_text(errors="replace") + "\n"


def launcher(path, body):
    path.write_text('#!/bin/sh\nset -eu\ncd -P "$(dirname "$0")"\n' + body + "\n")
    path.chmod(0o755)


def assemble(folder):
    lib = folder / "libexec"
    copy(BIN / "kepos-web-host", folder / "kepos", True)
    copy(BIN / "kepos-native", lib / "kepos-native", True)
    for name in ("sensors.py", "linux_power.py"):
        copy(TOOLS / "power" / name, lib / "power" / name)
    copy(TERMINAL / "__main__.py", lib / "terminal/__main__.py")
    for path in sorted((TERMINAL / "kepos_tui").glob("*.py")):
        copy(path, lib / "terminal/kepos_tui" / path.name)
    launcher(folder / "kepos-models",
             'case "${1:-memory}" in models|memory|unload|unload-all) ;; *) exit 2 ;; esac\n'
             '[ "$#" -le 1 ] || exit 2\nexec libexec/kepos-native "${1:-memory}"')
    launcher(folder / "kepos-cli", 'exec python3 -I -B libexec/terminal "$@"')
    if platform.system() == "Linux":
        launcher(folder / "kepos-lite", 'export KEPOS_LITE=1\nexec ./kepos "$@"')
    for name in ("public/kepos.svg", "dist/owner/index.html", "dist/guest/guest.html", "dist/frame/diagram.js"):
        copy(WEB / name, lib / "web" / name)
    for app in ("owner","guest"):
        for path in (WEB / f"dist/{app}/assets").iterdir():
            if re.fullmatch(r"[a-zA-Z0-9_.-]+-[a-zA-Z0-9_-]{8}\.(js|css)", path.name):
                copy(path, lib / f"web/dist/{app}/assets" / path.name)
    copy(CORE / "packs/code.json", folder / "packs/code.json")
    (folder / "NOTICES.txt").write_text("".join(license_text()))
    (folder / "README.txt").write_text(
        "Kepos\n\n./kepos  — локальный сервер, Enter открывает вкладку, Ctrl+C завершает работу.\n"
        "./kepos --home  — локальная вкладка и личный вход через Tailscale Serve.\n"
        "./kepos --remote  — личный вход по коду через Tailscale Serve.\n"
        "./kepos --guest  — пригласить гостя на 30 минут в доверенной локальной сети. HTTP без шифрования.\n"
        "KEPOS_EMAIL=owner@example.com ./kepos --quick  — временный вход на 2 часа через cloudflared.\n"
        "./kepos --public-setup, --public-check, --public  — вход через Cloudflare Access. Cloudflare обрабатывает трафик.\n"
        "./kepos-cli  — терминал. Нужен Python 3.9+ с curses. Для Tailscale добавьте --server АДРЕС.\n"
        "В Linux ./kepos-lite запускает сервер с экономным профилем GGUF.\n"
        "Для ответов установите Ollama с моделью или llama-server. Веса в архив не входят.\n"
        "Используется профиль Kepos текущего пользователя. Закройте запущенный сервер перед переходом.\n"
    )


def verify(folder):
    """No personal profile, compiler, Node, real generation or desktop session."""
    with tempfile.TemporaryDirectory(prefix="kp-", dir="/tmp") as name:
        home = Path(name)
        commands = home / "bin"
        commands.mkdir()
        (commands / "python3").symlink_to(shutil.which("python3"))
        (commands / "dirname").symlink_to(shutil.which("dirname"))
        env = dict(PATH=str(commands), HOME=name, LANG="en_US.UTF-8" if platform.system() == "Darwin" else "C.UTF-8")
        def terminal():
            subprocess.run([folder / "kepos-cli", "--check"], cwd=home, env=env, check=True, timeout=30)
        terminal()
        exe = folder / ("kepos-lite" if platform.system() == "Linux" else "kepos")
        child = subprocess.Popen([exe, "--pipe"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 env=env, cwd=home)
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                if not selector.select(15):
                    raise TimeoutError("Kepos did not open the isolated profile")
                url = urlsplit(json.loads(child.stdout.readline())["url"])
            def fetch(path, method="GET"):
                conn = http.client.HTTPConnection(url.netloc, timeout=8)
                try:
                    conn.request(method, path, body=b"{}" if method == "POST" else None,
                                 headers={"Origin": "http://" + url.netloc, "X-Session": url.fragment})
                    response = conn.getresponse()
                    if response.status != 200:
                        raise ValueError(f"{path} returned {response.status}")
                    return response.read()
                finally:
                    conn.close()
            page = fetch("/").decode()
            if 'data-native="true"' not in page or json.loads(fetch("/sessions", "POST"))["chats"]:
                raise ValueError("Unexpected owner profile")
            for path in re.findall(r'(?:src|href)="(/[^"]+)"', page):
                fetch(path)
            terminal()
        finally:
            child.stdin.close()
            try:
                code = child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
                raise
            if code:
                raise RuntimeError(f"Owner exited with status {code}")


def anonymous(entry):
    entry.uid = entry.gid = 0
    entry.uname = entry.gname = ""
    return entry


def main():
    version = re.search(r'__version__ = "([^"]+)"', (ROOT / "devos/__init__.py").read_text()).group(1)
    build = ROOT / "build"
    build.mkdir(exist_ok=True)
    filename = f"kepos-{version}-{platform.system().lower()}-{platform.machine()}.tar.gz"
    with tempfile.TemporaryDirectory(prefix="kp-pack-", dir=build) as name:
        folder = Path(name) / "Kepos"
        assemble(folder)
        verify(folder)
        archive = Path(name) / filename
        with tarfile.open(archive, "w:gz") as tar:
            tar.add(folder, arcname="Kepos", filter=anonymous)
        print(filename, hashlib.sha256(archive.read_bytes()).hexdigest())
        archive.replace(build / filename)


if __name__ == "__main__":
    main()
