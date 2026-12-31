"""Bundle the core with its unpublished path dependency and check the result."""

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
    packages = json.loads(cargo("metadata", "--locked", "--no-deps", "--format-version=1"))["packages"]
    version = next(p["version"] for p in packages if p["name"] == "kepos-core")
    output = TARGET / "package"
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output) as tmp:
        bundle = Path(tmp) / ("kepos-core-" + version)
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
        archive = Path(tmp) / (bundle.name + ".tar.gz")
        with tarfile.open(archive, "w:gz") as tar:
            tar.add(bundle, arcname=bundle.name)
        subprocess.run(["cargo", "check", "--locked", "--workspace", "--target-dir", TARGET],
                       check=True, cwd=bundle)
        print(archive.replace(output / archive.name))


if __name__ == "__main__":
    main()
