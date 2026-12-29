"""Kepos terminal entry point, also runnable as an uninstalled zipapp."""
import argparse
import curses
import getpass
import locale
import os
import sys
import warnings

from kepos_tui import i18n
from kepos_tui.client import Local, Problem, Remote, call
from kepos_tui.i18n import tr
from kepos_tui.library import model_choices


class HelpFormatter(argparse.HelpFormatter):
    def add_usage(self, usage, actions, groups, prefix=None):
        super().add_usage(usage, actions, groups, prefix or tr("Запуск") + " · ")


def main():
    # Resolve language before constructing the real parser, including --help.
    flags = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    lang = flags.add_argument("--lang", choices=(*i18n.LANGUAGES, "zh"),
                              default=os.environ.get("KEPOS_LANG") or "ru")
    i18n.select(flags.parse_known_args()[0].lang)
    parser = argparse.ArgumentParser(description=tr("Kepos · чат в терминале"), allow_abbrev=False,
                                     add_help=False, formatter_class=HelpFormatter)
    options = parser.add_argument_group(tr("Параметры"))
    options.add_argument("-h", "--help", action="help", help=tr("показать справку и выйти"))
    options.add_argument("--lang", choices=lang.choices, default=i18n.language(),
                         help=tr("язык интерфейса (KEPOS_LANG)"))
    options.add_argument("--server", default=os.environ.get("KEPOS_SERVER") or None,
                         help=tr("личный адрес Tailscale из make kepos-remote"))
    options.add_argument("--rust", action="store_true",
                         help=tr("локальное ядро Rust и просмотр очереди веб-версии (только из репозитория)"))
    options.add_argument("--reader", action="store_true",
                         help=tr("только чтение локальной истории без сети и модели"))
    options.add_argument("--native", action="store_true",
                         help=tr("автономный чат на Rust без Node.js"))
    options.add_argument("--legacy", action="store_true", help=argparse.SUPPRESS)
    options.add_argument("--check", action="store_true", help=tr("проверить связь без генерации"))
    args = parser.parse_args()
    if args.legacy and (args.native or args.rust or args.reader or args.server is not None):
        parser.error("--legacy")
    if args.native and (args.rust or args.reader or args.server is not None):
        parser.error(tr("Для --native уберите --rust, --reader, --server и сбросьте KEPOS_SERVER."))
    if args.reader and (args.rust or args.server is not None):
        parser.error(tr("Для чтения уберите --rust, --server и сбросьте KEPOS_SERVER."))
    if args.rust and args.server is not None:
        parser.error(tr("--rust доступен только локально. Уберите --server и сбросьте KEPOS_SERVER."))
    locale.setlocale(locale.LC_ALL, "")
    if not args.check and not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise Problem(tr("Нужен интерактивный терминал."))
    client = Remote(args.server) if args.server else Local(
        rust=args.rust, reader=args.reader, standalone=not (args.legacy or args.rust or args.reader))
    try:
        if args.server:
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                client.pair(getpass.getpass(tr("Код Kepos с компьютера-сервера · ")))
        if args.check:
            sessions = call(client, "/sessions")
            if args.reader:
                print(tr("Kepos · только чтение · бесед {}", len(sessions["chats"])))
                return
            catalog = call(client, "/catalog")
            models = model_choices(catalog, {"rows": []})
            print(tr("Kepos · {} · бесед {} · моделей {}", client.name, len(sessions['chats']), len(models)))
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
