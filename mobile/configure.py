"""Write local build settings for the personal Kepos listener. No credentials."""
import argparse
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess

HERE = Path(__file__).resolve().parent
LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
ADDRESS = re.compile(rf"(http|https)://({LABEL}\.{LABEL}\.ts\.net):8787/?")


def discover():
    cli = shutil.which("tailscale") or "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    status = json.loads(subprocess.check_output([cli, "status", "--json"], timeout=10))
    if status.get("BackendState") != "Running" or not status.get("Self", {}).get("Online"):
        raise ValueError("Connect Tailscale or provide KEPOS_URL.")
    if not status.get("CurrentTailnet", {}).get("MagicDNSEnabled"):
        raise ValueError("MagicDNS is required by make kepos-remote.")
    host = status["Self"]["DNSName"].rstrip(".").lower()
    scheme = "https" if host in (status.get("CertDomains") or []) else "http"
    return f"{scheme}://{host}:8787"


def configure(platform, address, root=HERE):
    match = ADDRESS.fullmatch(address)
    if not match:
        raise ValueError("Expected http(s)://mac.tailnet.ts.net:8787 with no credentials, query or path.")
    scheme, host = match.groups()
    origin = f"{scheme}://{host}:8787/"
    if platform == "android":
        res = root / "android/app/src/main/res"
        for directory in ("values", "xml"):
            (res / directory).mkdir(parents=True, exist_ok=True)
        (res / "values/server.xml").write_text(
            f'<resources><string name="kepos_server" translatable="false">{origin}</string></resources>\n')
        exception = ""
        if scheme == "http":
            exception = (f'<domain-config cleartextTrafficPermitted="true">'
                         f'<domain includeSubdomains="false">{host}</domain></domain-config>')
        (res / "xml/transport.xml").write_text(
            '<network-security-config><base-config cleartextTrafficPermitted="false"/>'
            + exception + '</network-security-config>\n')
    elif platform == "ios":
        src = root / "ios/Kepos"
        info = plistlib.loads((src / "Info.template.plist").read_bytes())
        info["KeposServer"] = origin
        if scheme == "http":
            info["NSAppTransportSecurity"] = {
                "NSExceptionDomains": {host: {"NSExceptionAllowsInsecureHTTPLoads": True}}
            }
        (src / "Info.plist").write_bytes(plistlib.dumps(info))
    else:
        raise ValueError(platform)
    return origin


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("platform", choices=("ios", "android"))
    args = parser.parse_args()
    try:
        print("Kepos ·", configure(args.platform, os.environ.get("KEPOS_URL") or discover()))
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as exc:
        parser.error(str(exc))
