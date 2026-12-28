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


QUICK = re.compile(r"https://(?!login[.])(" + LABEL + r"[.]trycloudflare[.]com)/?")
EKZA = "https://kepos.ekza.io/"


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
    quick = platform == "android-quick"
    ekza = platform == "android-ekza"
    if ekza:
        if address and address != EKZA:
            raise ValueError("The Ekza build uses https://kepos.ekza.io/ only. Unset KEPOS_URL.")
        origin, scheme = EKZA, "https"
    elif quick:
        if address and not QUICK.fullmatch(address):
            raise ValueError("Expected the HTTPS address from make kepos-quick, without path or parameters.")
        origin = address.rstrip("/") + "/" if address else ""
        scheme = "https"
    else:
        match = ADDRESS.fullmatch(address)
        if not match:
            raise ValueError("Expected http(s)://mac.tailnet.ts.net:8787 with no credentials, query or path.")
        scheme, host = match.groups()
        origin = f"{scheme}://{host}:8787/"
    if platform == "android" or quick or ekza:
        res = root / "android/app/src/main/res"
        for directory in ("values", "xml"):
            (res / directory).mkdir(parents=True, exist_ok=True)
        (res / "values/server.xml").write_text(
            f'<resources><string name="kepos_server" translatable="false">{origin}</string>'
            f'<bool name="kepos_quick">{str(quick).lower()}</bool>'
            f'<bool name="kepos_ekza">{str(ekza).lower()}</bool></resources>\n')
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
    parser.add_argument("platform", choices=("ios", "android", "android-quick", "android-ekza"))
    args = parser.parse_args()
    try:
        url = os.environ.get("KEPOS_URL") or (discover() if args.platform in ("ios", "android") else "")
        print("Kepos ·", configure(args.platform, url) or "Enter the temporary address on the phone")
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as exc:
        parser.error(str(exc))
