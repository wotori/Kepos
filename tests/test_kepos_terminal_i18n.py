"""Offline language switching, content boundaries and CJK terminal layout."""
import ast
import curses
import os
from pathlib import Path
import re
from string import Formatter
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipapp

SOURCE = Path(__file__).resolve().parents[1] / "tools/kepos-terminal"
sys.path.insert(0, str(SOURCE))
try:
    from kepos_tui import app, client, display, guide, i18n, library, map_view, navigation
finally:
    sys.path.remove(str(SOURCE))


class TerminalLanguages(unittest.TestCase):
    def setUp(self):
        self.addCleanup(i18n.select, i18n.language())
        i18n.select("ru")

    def test_all_russian_ui_messages_have_matching_chinese_templates(self):
        formatter = Formatter()

        def fields(message):
            return [(name, spec) for _, name, spec, _ in formatter.parse(message) if name is not None]

        for path in [SOURCE / "__main__.py", *(SOURCE / "kepos_tui").glob("*.py")]:
            if path.name == "i18n.py":
                continue
            for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
                if not isinstance(node, ast.Constant) or not isinstance(node.value, str):
                    continue
                source = node.value
                if not re.search("[а-яА-ЯёЁ]", source) or source.startswith("йцукенг"):
                    continue
                self.assertIn(source, i18n.ZH, f"{path.name}:{node.lineno}")
                self.assertTrue(i18n.ZH[source].strip())
                self.assertEqual(fields(i18n.ZH[source]), fields(source), source)

    def test_cli_and_standalone_zipapp_localize_help_before_connecting(self):
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / "kepos.pyz"
            zipapp.create_archive(SOURCE, archive, filter=lambda p: p.suffix == ".py")
            for root in (SOURCE, archive):
                for lang, args, expected in (("", [], "чат в терминале"),
                                             ("zh", [], "终端对话"),
                                             ("zh-CN", ["--lang", "ru"], "чат в терминале"),
                                             ("ru", ["--lang=zh-CN"], "终端对话")):
                    page = subprocess.check_output(
                        [sys.executable, "-B", str(root), "--help", *args],
                        env=dict(os.environ, KEPOS_LANG=lang), encoding="utf-8")
                    self.assertIn(expected, page)
                    self.assertIn("KEPOS_LANG", page)

    def test_switch_preserves_content_filters_drafts_and_protocol(self):
        ui = app.App(client.Local())
        ui.model, ui.models = "model-key", [("model-key", "Сразу", True)]
        turn = dict(branch="root", id="first", question="Беседы", answer="Ответ", model="Модель")
        ui.set_view(dict(app.EMPTY, id="c", title="Новая беседа", turns=[turn]))
        ui.layout(52)
        self.assertIn("ВЫ", ui.lines[0][1])
        ui.handle("\r")
        for char in "yн中文草稿":
            ui.handle(char)
        ui.handle(app.ESC)
        ui.handle("н")
        self.assertEqual(ui.menu[0], "Язык интерфейса")
        ui.handle(curses.KEY_DOWN)
        ui.handle("\r")
        self.assertEqual(ui.client.name, "独立运行 · Rust")
        self.assertEqual(ui.title(), "Новая беседа")
        self.assertEqual(ui.model_label(), "Сразу")
        self.assertEqual(ui.draft(), "yн中文草稿")
        ui.layout(52)
        self.assertIn("你", ui.lines[0][1])
        self.assertIn("Беседы", [line for _, line in ui.lines])
        self.assertIn("Ответ", [line for _, line in ui.lines])
        ui.handle("l")
        self.assertEqual(ui.menu[1][1], ("简短", "short"))
        ui.handle(curses.KEY_DOWN)
        ui.handle("\r")
        with patch.object(ui, "request") as send:
            ui.send("Сразу")
            self.assertEqual(send.call_args.args[1], {
                "id": "c", "branch": "root", "question": "Сразу", "model": "model-key",
                "replyLength": "short", "path": ["first"], "requestId": send.call_args.args[1]["requestId"],
            })
        chat = {"project": "p", "directions": {"areas": ["Проект"]}}
        rows = library.filter_list([chat], [{"id": "p", "name": "Ответ"}])
        self.assertIn(("项目  /  Ответ  ·  1", ("Проект", "p")), rows)
        self.assertIn(("领域  /  Проект  ·  1", ("Область", "Проект")), rows)
        self.assertEqual(library.directions({}, "电子，物理,数学")["areas"], ["电子", "物理", "数学"])
        ui.pending = None
        ui.handle("Y")
        ui.handle(curses.KEY_UP)
        ui.handle("\r")
        ui.layout(52)
        self.assertIn("ВЫ", ui.lines[0][1])
        self.assertEqual(ui.client.name, "автономно · Rust")

    def test_chinese_help_map_and_battery_fit_narrow_and_wide_screens(self):
        i18n.select("zh-CN")
        ui = app.App(client.Local())
        ui.battery.update(0, {"battery": False, "percent": 93})
        graph = dict(title="电路", branches=[], turns=[
            dict(id="t", branch="root", question="测试问题", preview="回答正文", insights=1)])
        for width in (40, 66, 78, 120):
            drawn = []

            def put(y, x, text, *args):
                self.assertTrue(0 <= y < 16 and 0 <= x and x + display.cells(text) < width,
                                (width, y, x, text))
                drawn.append(text)

            display.workspace(ui, put, 16, width)
            self.assertIn("93%  外接电源", drawn)
            self.assertIn("暂无对话", drawn)
            tree = navigation.TreeMap("c", graph, "root", "t", set())
            map_view.draw(tree, 16, width, put)
            self.assertIn("对话地图", drawn)
            self.assertIn("主线", drawn)
            for i in range(len(guide.PAGES)):
                page = guide.Guide(i, jobs=True)
                display.help_screen(page, 16, width, put)
                for _, line in page.lines(width - 4, 500):
                    self.assertLessEqual(display.cells(line), width - 4)
                    self.assertNotRegex(line, "[а-яА-ЯёЁ]")
            self.assertNotRegex("".join(drawn), "[а-яА-ЯёЁ]")

    def test_known_host_errors_only(self):
        i18n.select("zh")
        with self.assertRaisesRegex(client.Problem, "请先查看历史记录"):
            client.checked({"error": "Сохранение не подтверждено. Проверьте историю перед повтором."})
        with self.assertRaisesRegex(client.Problem, "custom"):
            client.checked({"error": "custom {message}"})
        self.assertEqual(client.checked({"text": "Проект"})["text"], "Проект")
