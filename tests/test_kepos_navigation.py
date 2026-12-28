"""Public navigation and input contracts of the Kepos terminal."""
import curses
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "tools/kepos-terminal"
sys.path.insert(0, str(SOURCE))
try:
    from kepos_tui import app, display, guide
finally:
    sys.path.remove(str(SOURCE))

ENTER, TAB, ESC = "\r", "\t", app.ESC
LEFT, RIGHT, DOWN = curses.KEY_LEFT, curses.KEY_RIGHT, curses.KEY_DOWN


class NavigationTests(unittest.TestCase):
    def setUp(self):
        self.ui = app.App(self)
        self.ui.model = "demo"
        self.turn = dict(id="t", branch="root", question="Что такое RS-485?", answer="RS-485\n💡 RS-485")
        self.branch = dict(id="b", title="Передача", parent="root", at="t")
        nested = dict(id="child", parent="root", title="Кабель", at="t", folder="b")
        self.chat = dict(id="chat", label="Modbus", branches=[self.branch, nested])
        self.ui.update_list({"projects": [], "chats": [self.chat, dict(id="next", label="Следующий", branches=[])]})
        self.view = dict(app.EMPTY, id="chat", turns=[self.turn], branches=[self.branch], notes=[])

    def keys(self, *keys):
        for key in keys:
            self.ui.handle(key)

    def test_sidebar_disclosure_and_opening_nested_inherited_fork(self):
        ui = self.ui
        self.assertIn("▸", display.header_row(ui.entries[0]))
        self.keys(RIGHT, DOWN, RIGHT, DOWN)
        self.assertEqual([r["branch"] for r in ui.entries], ["root", "b", "child", "root"])
        self.assertEqual(ui.entries[ui.index]["depth"], 2)
        with patch.object(ui, "open") as opened:
            self.keys(ENTER)
            opened.assert_called_once_with("chat", "child")
        self.keys(LEFT)
        self.assertEqual(ui.entries[ui.index]["branch"], "b")
        self.keys(LEFT, LEFT, LEFT)
        self.assertEqual(ui.index, 0)
        self.assertEqual(len(ui.entries), 2)
        ui.set_view(dict(self.view, branch="child"))
        self.assertEqual(ui.entries[ui.index]["branch"], "child")

    def test_tree_from_list_opens_a_question_in_the_requested_branch(self):
        ui = self.ui
        data = {"title": "Modbus", "branches": [self.branch], "turns": [
            self.turn, dict(id="t2", branch="b", question="Кабель?")]}
        with patch.object(ui, "request") as request, patch.object(ui, "open") as opened:
            self.keys("b")
            route, query, callback = request.call_args.args
            self.assertEqual((route, query["id"]), ("/graph", "chat"))
            callback(data)
            self.keys(curses.KEY_END, ENTER)
            opened.assert_called_once_with("chat", "b", "t2")

    def test_selection_recolor_comment_and_fork_share_exact_source(self):
        ui = self.ui
        ui.set_view(self.view)
        expected = dict(at="t", side="answer", start=10, quote="RS-485")
        with patch.object(ui, "edit_chat") as edit:
            self.keys("ы", "w", ENTER, ENTER, "5")
            edit.assert_called_once_with("/note", **expected, marker="mint", text="RS-485", insight=False)
        self.view["notes"] = [dict(expected, text="Проверить", id="comment", marker="note"),
                              dict(expected, text="RS-485", id="highlight", marker="mint", insight=True)]
        ui.set_view(self.view)
        with patch.object(ui, "edit_chat") as edit:
            self.keys("s", "w", "c", DOWN, ENTER)
            edit.assert_called_once_with("/note", note="highlight", text="RS-485", marker="orange")
        ui.set_view(self.view)
        with patch.object(ui, "edit_chat") as edit:
            self.keys("s", "w", "*")
            edit.assert_called_once_with("/note", note="highlight", insight=False)
        ui.set_view(self.view)
        with patch.object(ui, "request") as request, patch.object(ui, "send") as send:
            self.keys("s", "w", "f", "З", "?", ENTER)
            route, payload, callback, _ = request.call_args.args
            self.assertEqual(route, "/branch")
            self.assertEqual(payload, dict(expected, question="З?", id="chat", branch="root"))
            callback(dict(self.view, branch="b"))
            send.assert_called_once_with("З?")
            self.assertIsNone(ui.selection)

    def test_question_range_comment_and_reply(self):
        ui = self.ui
        ui.set_view(self.view)
        with patch.object(ui, "edit_chat") as edit:
            self.keys("s", TAB, " ", RIGHT, RIGHT, "a", *"Что?", ENTER)
            args = dict(at="t", side="question", quote="Что", start=0, marker="note", insight=False)
            edit.assert_called_once_with("/note", **args, text="Что?", parent="")
        ui.set_view(dict(self.view, notes=[dict(args, text="Что?", id="n1")]))
        with patch.object(ui, "edit_chat") as edit:
            self.keys("z", RIGHT, *"Ответ", ENTER)
            edit.assert_called_once_with("/note", **args, text="Ответ", parent="n1")

    def test_help_navigation_does_not_consume_drafts_or_move_selection(self):
        ui = self.ui
        self.keys("?", "2", DOWN)
        self.assertEqual(ui.guide.topic, 1)
        self.assertTrue(any("форк" in s for _, s in ui.guide.lines(36, 8)))
        self.keys(RIGHT)
        self.assertEqual(ui.guide.topic, 2)
        ui.guide.lines(36, 5)
        self.keys(curses.KEY_NPAGE)
        self.assertEqual(ui.guide.top, 5)
        self.keys(ESC, "n", *"тест?", curses.KEY_F1)
        self.assertEqual(ui.guide.topic, 3)
        self.keys(ESC)
        self.assertEqual(ui.text, "тест?")
        self.keys(ESC)
        ui.set_view(self.view)
        self.keys("s", " ", RIGHT, "?")
        self.assertEqual(ui.guide.topic, 2)
        self.keys(ESC, "a", ESC)
        self.assertEqual(ui.selection.anchor()["quote"], "RS")
        self.keys(ESC, ":")
        self.assertTrue(ui.menu)

    def test_highlights_reach_transcript_and_fork_has_a_hint(self):
        self.view["notes"] = [dict(at="t", side="answer", start=10, quote="RS-485",
                                   text="RS-485", id="n", marker="green")]
        ui = self.ui
        ui.set_view(self.view)
        ui.layout(60)
        self.assertEqual(list(ui.highlights.values()), [[(3, 9, "green")]])
        self.assertTrue(any("b Ветки" in text for _, text in ui.lines))
        self.assertTrue(any("Зелёный" in text for _, text in ui.lines))
        ui.layout(40)
        self.assertTrue(ui.highlights)
        ui.set_view(app.EMPTY)
        ui.layout(40)
        self.assertEqual(ui.highlights, {})

    def test_every_help_page_scrolls_to_end_in_small_windows(self):
        for i in range(len(guide.PAGES)):
            page = guide.Guide(i)
            first = page.lines(36, 6)
            self.assertTrue(all(display.cells(line) <= 36 for _, line in first))
            page.handle(curses.KEY_END)
            self.assertEqual(page.top, page.limit)
            self.assertNotEqual(first, page.lines(36, 6))
