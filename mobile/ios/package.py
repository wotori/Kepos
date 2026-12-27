"""Locally package an already signed development app for registered devices."""
from pathlib import Path
import subprocess
import tempfile

app = Path("Build/Products/Release-iphoneos/Kepos.app")
if not (app / "embedded.mobileprovision").is_file():
    raise SystemExit("No embedded profile. Sign the iPhone build in Xcode first.")
subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
with tempfile.TemporaryDirectory(dir=".") as staging:
    payload = Path(staging) / "Payload"
    payload.mkdir()
    subprocess.run(["ditto", app, payload / app.name], check=True)
    output = Path("Kepos.ipa").absolute()
    subprocess.run(["ditto", "-c", "-k", "--keepParent", "--norsrc", payload, output], check=True)
    print(output)
