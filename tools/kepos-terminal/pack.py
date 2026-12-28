"""Bundle only the client source. Exclude local files, bytecode and server code."""
import pathlib
import zipapp


def build():
    root = pathlib.Path(__file__).resolve().parent
    target = root.parents[1] / "build" / "kepos.pyz"
    target.parent.mkdir(exist_ok=True)
    zipapp.create_archive(root, target, interpreter="/usr/bin/env python3", compressed=True,
                          filter=lambda p: p.name == "__main__.py" or
                          (p.parent == pathlib.Path("kepos_tui") and p.suffix == ".py"))
    print(target)


if __name__ == "__main__":
    build()
