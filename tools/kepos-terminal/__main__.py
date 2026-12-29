"""Kepos terminal entry point, also runnable as an uninstalled zipapp."""
import argparse
import curses
import getpass
import locale
import os
import sys
import warnings

from kepos_tui.client import Local, Problem, Remote, call
from kepos_tui.library import model_choices


def main():
    parser = argparse.ArgumentParser(description="Kepos · чат в терминале", allow_abbrev=False)
    parser.add_argument("--server", default=os.environ.get("KEPOS_SERVER") or None,
                        help="личный адрес Tailscale из make kepos-remote")
    parser.add_argument("--rust", action="store_true",
                        help="локальное ядро Rust и просмотр очереди веб-версии (только из репозитория)")
    parser.add_argument("--check", action="store_true", help="проверить связь без генерации")
    args = parser.parse_args()
    if args.rust and args.server is not None:
        parser.error("--rust доступен только локально. Уберите --server и сбросьте KEPOS_SERVER.")
    locale.setlocale(locale.LC_ALL, "")
    if not args.check and not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise Problem("Нужен интерактивный терминал.")
    client = Remote(args.server) if args.server else Local(rust=args.rust)
    try:
        if args.server:
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                client.pair(getpass.getpass("Код Kepos с компьютера-сервера · "))
        if args.check:
            sessions = call(client, "/sessions")
            catalog = call(client, "/catalog")
            models = model_choices(catalog, {"rows": []})
            print(f"Kepos · {client.name} · бесед {len(sessions['chats'])} · моделей {len(models)}")
        else:
            from kepos_tui.app import run
            curses.wrapper(run, client)
    finally:
        client.close()


if __name__ == "__main__":
    try:
        main()
    except (EOFError, KeyboardInterrupt):
        sys.exit(130)
    except (Problem, curses.error, getpass.GetPassWarning, OSError, ValueError) as error:
        sys.exit(f"Kepos · {error}")
