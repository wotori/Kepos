"""Integration contracts for the terminal-only map and reading layouts."""
import curses
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "tools/kepos-terminal"
sys.path.insert(0, str(SOURCE))
try:
    from kepos_tui import app, display, library, map_view, navigation, text
finally:
    sys.path.remove(str(SOURCE))


def graph():
    return dict(title="Датчики 界", branches=[
        dict(id="wire", at="t2", title="Соединения", quote="Кабель"),
        dict(id="test", at="w1", title="Проверка"),
        dict(id="empty", at="t2", title="Шина"),
    ], turns=[
        dict(id="t1", branch="root", question="Начало", preview="Что такое Modbus?"),
        dict(id="t2", branch="root", question="Подключение", preview="**Кабель**", insights=1),
        dict(id="t3", branch="root", question="Продолжение"),
        dict(id="w1", branch="wire", question="Схема", preview="Линия"),
        dict(id="test1", branch="test", question="Замер", insights=1,
             preview="Длинное описание " * 18, notes=1,
             ideas=[dict(kind="note", marker="note", text="Важно", insight=True)])
    ])


LEFT, RIGHT = curses.KEY_LEFT, curses.KEY_RIGHT
ESC, TAB, ENTER = app.ESC, "\t", "\r"


class MapTests(unittest.TestCase):
    def setUp(self):
        self.data = graph()
        self.map = navigation.TreeMap("demo", self.data, "root", "t2", set())

    def keys(self, *keys):
        for key in keys:
            self.assertTrue(self.map.handle(key))

    def test_map_path_and_branch_local_counts(self):
        rows = self.map.rows
        self.assertEqual([r.key[1] or r.key[0] for r in rows],
                         ["root", "t1", "t2", "wire", "w1", "test", "test1", "empty", "t3"])
        self.assertEqual([r.number for r in rows], [3, 1, 2, 1, 3, 1, 4, 0, 3])
        self.assertEqual(rows[7].rail, "│  ╰─ ")
        self.assertEqual(rows[8].rail, "╰─ ")
        self.keys(RIGHT)
        self.map.page = 15
        self.assertIn(("base", "03  Схема"), self.map.details(40))
        self.keys(RIGHT, RIGHT, RIGHT)
        self.assertEqual(self.map.node.number, 4)
        self.keys(LEFT, LEFT)
        self.assertEqual(self.map.folded, {"test"})
        self.keys(LEFT)
        self.assertEqual(self.map.node.key, ("wire", "w1"))
        self.keys("g")
        self.assertEqual(self.map.node.key, ("root", "t2"))

    def test_native_shape_keeps_registry_order_and_nested_empty_folds(self):
        branches, turns = self.data["branches"], self.data["turns"]
        branches.insert(0, branches.pop())  # empty sibling comes first in the map
        turns.append(turns.pop(2))  # parent continues after both forks
        native = dict(self.data, branches=[dict(id=b["id"], title=b["title"]) for b in branches],
                      treeShape=dict(version=1, nodes=[
                          [0, None, 0, 0], [0, 0, 1, 0], [2, 1, 2, 1],
                          [3, 2, 3, 2], [0, 1, 2, 0], [1, 1, 2, 3],
                      ]))
        for folded, overview in [((), False), ({"wire"}, False), ((), True), ({"wire"}, True)]:
            with self.subTest(folded=folded, overview=overview):
                self.assertEqual(library.tree_nodes(native, folded, overview),
                                 library.tree_nodes(self.data, folded, overview))
        self.assertEqual(library.tree_rows(native, "test"), library.tree_rows(self.data, "test"))

    def test_stale_or_malformed_shape_falls_back_to_whole_graph(self):
        nodes = [[0, None, 0, 0], [0, 0, 1, 0], [0, 1, 2, 0],
                 [1, 1, 2, 1], [2, 3, 3, 2], [3, 1, 2, 3]]
        for shape in [None, [], {"version": 2, "nodes": nodes}, {"version": 1, "nodes": nodes[:-1]}]:
            self.assertEqual(library.tree_nodes(dict(self.data, treeShape=shape)), self.map.rows)
        for bad in [None, {}, [1], [1, 0, 1, 1], [1, 3, 1, 1], [1, -1, 2, 1],
                    [1, True, 2, 1], [1, 1, 99, 1], [7, 1, 2, 1], [1, 1, 2, -1]]:
            with self.subTest(row=bad):
                shape = dict(version=1, nodes=nodes[:3] + [bad] + nodes[4:])
                self.assertEqual(library.tree_nodes(dict(self.data, treeShape=shape)), self.map.rows)

    def test_forks_only_and_cross_fold_insight_jump(self):
        self.keys(RIGHT, LEFT, " ")
        self.assertTrue(self.map.overview)
        self.assertEqual([r.key for r in self.map.rows],
                         [("root", None), ("root", "t2"), ("wire", None), ("empty", None)])
        self.keys("*")
        self.assertEqual(self.map.node.key, ("test", "test1"))
        self.assertFalse(self.map.folded)
        self.assertFalse(self.map.overview)
        self.keys("*")
        self.assertEqual(self.map.node.key, ("root", "t2"))
        self.keys(curses.KEY_END, " ")
        self.assertEqual(self.map.node.key, ("root", None))
        self.assertTrue(all(n.is_branch or n.children for n in self.map.rows))
        self.keys(" ")
        self.assertEqual(self.map.node.key, ("root", "t3"))

    def test_inherited_turn_and_session_folds(self):
        folded = {"root", "wire", "test"}
        tree = navigation.TreeMap("demo", self.data, "test", "w1", folded)
        self.assertEqual(tree.node.key, ("wire", "w1"))
        self.assertEqual(folded, {"test"})
        self.assertEqual(tree.branch, "test")
        tree.handle(RIGHT)
        self.assertEqual(tree.node.key, ("test", None))
        tree.handle(RIGHT)
        self.assertFalse(folded)

    def test_completed_emphasis_while_streaming_and_clean_cancel(self):
        ui = app.App(self)
        ui.pending = dict(question="Тест", answer="**Ответ")
        ui.layout(40)
        self.assertEqual(ui.lines[-1][1], "**Ответ")
        ui.pending["answer"] += "**"
        ui.layout(40)
        self.assertEqual(ui.lines[-1][1], "Ответ")
        self.assertEqual(ui.highlights[len(ui.lines) - 1], [(0, 5, "strong")])
        ui.pending = None
        ui.layout(40)
        self.assertEqual(ui.highlights, {})

    def test_zoom_scroll_switch_resize_and_escape(self):
        self.map.page = 5
        self.assertIn(("base", "Кабель"), self.map.details(35))
        self.keys("*", TAB)
        self.map.details(35)
        self.keys(curses.KEY_END)
        self.assertGreater(self.map.offset, 0)
        self.assertIn(("gold", "★ Важно"), self.map.details(35))
        self.keys(RIGHT)
        self.assertEqual(self.map.offset, 0)
        self.assertIn("пока нет", str(self.map.details(45)))
        self.keys(LEFT, ESC)
        self.assertFalse(self.map.detail)
        self.assertEqual(self.map.node.key, ("test", "test1"))
        self.assertFalse(self.map.handle(ESC))

    def test_single_path_never_splits_without_a_fork(self):
        self.data["turns"] = self.data["turns"][:3]
        self.data["branches"] = []
        tree = navigation.TreeMap("demo", self.data, "root", "t3", set())
        tree.handle(" ")
        self.assertFalse(tree.overview)
        self.assertEqual(len(tree.rows), 4)
        self.assertEqual(tree.node.key, ("root", "t3"))

    def test_map_does_not_open_other_chats_or_lose_the_draft(self):
        ui = app.App(self)
        turn = dict(self.data["turns"][1], answer="Кабель")
        ui.set_view(dict(app.EMPTY, id="demo", turns=[turn]))
        ui.drafts[ui.draft_key()] = "Мой текст"
        with patch.object(ui, "request") as fetch, patch.object(ui, "open") as opened:
            ui.handle("и")  # b in the Russian layout
            fetch.call_args.args[2](self.data)
            for key in ("*", TAB, "?", ESC, ESC, "b"):
                ui.handle(key)
            self.assertIsNone(ui.map)
            fetch.assert_called_once()
            opened.assert_not_called()
            self.assertEqual(ui.draft(), "Мой текст")
            self.assertEqual(ui.selected_id(), "t2")
            ui.handle("b")
            fetch.call_args.args[2](self.data)
            ui.handle("*")
            ui.handle(ENTER)
            opened.assert_called_once_with("demo", "test", "test1")

    def test_map_and_reading_fit_terminal_cells(self):
        ui = app.App(self)
        self.name = "Демо"
        turns = [dict(t, answer="Ответ 界. " * 90) for t in self.data["turns"][:3]]
        ui.set_view(dict(app.EMPTY, id="demo", turns=turns))
        ui.layout(44)
        ui.jump("t2")
        ui.layout(44)
        ui.scroll(curses.KEY_DOWN)
        ui.handle("d")
        self.assertTrue(ui.reading)
        self.data["turns"][0]["question"] = "界" * 100
        self.map = navigation.TreeMap("demo", self.data, "root", "t1", set())
        for h, w in [(12, 40), (18, 45), (24, 76), (24, 80), (32, 115)]:
            def put(y, x, line, style=0, width=None):
                self.assertTrue(0 <= y < h and 0 <= x < w, (y, x))
                self.assertLessEqual(x + text.cells(line), w - 1, (x, line, w))

            map_view.draw(self.map, h, w, put)
            self.keys(TAB)
            map_view.draw(self.map, h, w, put)
            self.keys(TAB)
            display.workspace(ui, put, h, w)
            self.assertEqual(ui.selected_id(), "t2")
        ui.handle("d")
        self.assertFalse(ui.reading)
        ui.handle(ENTER)
        ui.handle("d")
        self.assertEqual(ui.text, "d")
        self.assertFalse(ui.reading)


if __name__ == "__main__":
    unittest.main()
