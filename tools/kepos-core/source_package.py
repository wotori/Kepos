"""Bundle the core or just the portable companion with its local dependencies."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile


CORE = Path(__file__).resolve().parent
TARGET = CORE / "target"


def cargo(*args):
    return subprocess.check_output(["cargo", *args], cwd=CORE, text=True)


def main():
    # Normalized registry manifests discard local paths. Keep the originals
    # and Cargo's file allowlists, including the workspace lockfile.
    parser = argparse.ArgumentParser()
    parser.add_argument("--companion", action="store_true")
    companion = parser.parse_args().companion
    root = "kepos-companion" if companion else "kepos-core"
    packages = json.loads(cargo("metadata", "--locked", "--no-deps", "--format-version=1"))["packages"]
    if companion:
        packages = [p for p in packages if p["name"] in ("kepos-companion", "kepos-npc")]
    version = next(p["version"] for p in packages if p["name"] == root)
    output = TARGET / "package"
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output) as tmp:
        bundle = Path(tmp) / (root + "-" + version)
        for package in packages:
            base = Path(package["manifest_path"]).parent
            files = cargo("package", "--locked", "--allow-dirty", "--list", "-p", package["name"])
            for name in files.splitlines():
                if name in (".cargo_vcs_info.json", "Cargo.toml.orig"):
                    continue
                if name == "Cargo.lock" and base != CORE:
                    continue
                source = base / name
                dest = bundle / source.relative_to(CORE)
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, dest)
        if companion:
            (bundle / "Cargo.toml").write_text(
                '[workspace]\nmembers = ["companion", "npc"]\nresolver = "3"\n'
                '[profile.dev]\ndebug = 0\nincremental = false\n', encoding="utf-8"
            )
            shutil.copyfile(CORE / "Cargo.lock", bundle / "Cargo.lock")
            # Prune unrelated packages using the pinned workspace versions.
            subprocess.run(["cargo", "metadata", "--format-version=1"],
                           check=True, stdout=subprocess.DEVNULL, cwd=bundle)
            for doc in ("README.md", "GRAPHIFY.md", "MIND.md", "PROTOCOL.md"):
                shutil.copyfile(bundle / "companion" / doc, bundle / doc)
        archive = Path(tmp) / (bundle.name + ".tar.gz")
        with tarfile.open(archive, "w:gz") as tar:
            tar.add(bundle, arcname=bundle.name)
        checks = ["--all-targets"] if companion else []
        subprocess.run(["cargo", "check", "--locked", "--workspace", *checks, "--target-dir", TARGET],
                       check=True, cwd=bundle)
        print(archive.replace(output / archive.name))


if __name__ == "__main__":
    main()
