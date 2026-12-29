"""Package the checkout's owner UI and the pinned Ekza account picker.

Only the build machine fetches missing picker/KaTeX files. Neither the APK
nor the public bundle includes a session, a device key or a personal host.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
from urllib.request import urlopen


MOBILE = Path(__file__).resolve().parent
WEB = MOBILE.parent / "tools/qwen-runner/web"
BUILD = MOBILE.parent / "build/ekza"
# Public integration files published by Ekza, outside the DEV/OS repository.
# Review new versions explicitly. Never substitute arbitrary live scripts.
PINS = {
    "picker.js": "7f21ab7828dca70bacc3e091dc2e83276a7557c8d72a8a46416054ded8ee9fde",
    "picker.css": "49a9ff432afdd6042e8d571d9aa7f8a97c292293288f4c1fbdf912551fb83686",
    "katex.js": "a29d2961d3146de5949d78ac7c1a9d93ae54955bad22a6db4fbe836e88e8bf48",
}


def pinned_file(name, digest, cache):
    path = cache / digest
    if path.exists():
        data = path.read_bytes()
    else:
        with urlopen("https://kepos.ekza.io/" + name, timeout=30) as response:
            data = response.read(1024 * 1024)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Unexpected Ekza build input: {name}. Check the release and local cache.")
    if not path.exists():
        path.write_bytes(data)
    return data


def chinese_relay(source):
    """Localize exact UI literals in the verified, escaped Ekza module.

    No replacement touches device names, guest messages, endpoints or keys.
    The Russian module and the pinned download stay byte-for-byte intact.
    """
    translations = json.loads((MOBILE / "ekza-zh-CN.json").read_text(encoding="utf-8"))
    for label, translated in translations.items():
        # Match the pin's JS escapes, including \xB7 and uppercase hex digits.
        literal = "".join(
            c if ord(c) < 128 else f"\\x{ord(c):02X}" if ord(c) < 256 else f"\\u{ord(c):04X}"
            for c in label
        )
        source = source.replace(f'"{literal}"'.encode("ascii"), json.dumps(translated).encode("ascii"))
    if re.search(rb"\\u04[0-9A-Fa-f]{2}", source):
        raise ValueError("Untranslated label in pinned Ekza relay")
    return source


def package(web, cache, output, site=False):
    owner = web / "dist/owner"
    page = (owner / "index.html").read_text(encoding="utf-8")
    template = (MOBILE / "ekza.html").read_text(encoding="utf-8")
    files = {"kepos.svg": (web / "public/kepos.svg").read_bytes()}
    for asset in (owner / "assets").iterdir():
        if not asset.is_file() or asset.is_symlink() or not re.fullmatch(r"[a-zA-Z0-9_.-]+\.(js|css)", asset.name):
            raise ValueError(f"Unexpected Kepos asset: {asset.name}")
        files["assets/" + asset.name] = asset.read_bytes()
    for token, ext in (("@ENTRY@", "js"), ("@STYLE@", "css")):
        paths = re.findall(r'"/(assets/index-[\w-]+\.' + ext + r')"', page)
        if len(paths) != 1 or paths[0] not in files:
            raise ValueError(f"Missing or ambiguous Kepos entry: {ext}")
        template = template.replace(token, "/" + paths[0])
    cache.mkdir(parents=True, exist_ok=True)
    for name, digest in PINS.items():
        files[name] = pinned_file(name, digest, cache)

    # Expose only the pinned relay library. The final picker entry is owned
    # here, so both WebView and the website get the same resume behavior.
    def module(name, source):
        digest = hashlib.sha256(source).hexdigest()[:16]
        path = f"assets/{name}-{digest}.js"
        files[path] = source
        return "/" + path

    parts = files["picker.js"].split(b"// picker.mjs\n")
    if len(parts) != 2:
        raise ValueError("Unexpected Ekza picker entry")
    relay = parts[0] + b"\nexport { manager, guestChat, account, session };\n"
    runtime = module("relay", relay)
    zh_runtime = module("zh-relay", chinese_relay(relay))
    session = module("session", (MOBILE / "ekza-session.mjs").read_bytes())
    picker = (MOBILE / "ekza-picker.js").read_text(encoding="utf-8")
    picker = picker.replace("@RUNTIME@", runtime).replace("@ZH_RUNTIME@", zh_runtime).replace("@SESSION@", session)
    entry = module("picker", picker.encode("utf-8"))
    files["index.html"] = template.replace("@PICKER@", entry).encode("utf-8")

    if site:
        # Keep the existing public host download on the website, outside Android.
        files["kepos-gpu.mjs"] = pinned_file(
            "kepos-gpu.mjs", "75c3743a5b4f0314baf0decd1b4a55273238c72b38c59ddf6d83d707bdc21c4e", cache)

    # This dedicated output directory must never retain a previous build's chunks.
    (output / "assets").mkdir(parents=True, exist_ok=True)
    for path in output.rglob("*"):
        if path.is_file() and path.relative_to(output).as_posix() not in files:
            path.unlink()
    for name, data in files.items():
        (output / name).write_bytes(data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--site", action="store_true", help="prepare a static deployment directory")
    args = parser.parse_args()
    subprocess.run(["node", str(WEB / "build.mjs"), "--ensure"], check=True)
    target = BUILD / "site" if args.site else BUILD
    package(WEB, BUILD / "cache", target / "public", args.site)
    if args.site:
        (target / "vercel.json").write_bytes((MOBILE / "ekza-vercel.json").read_bytes())
