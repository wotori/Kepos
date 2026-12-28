import copy
from pathlib import Path
import sys
import unittest

SOURCE = Path(__file__).resolve().parents[1] / "tools/kepos-terminal"
sys.path.insert(0, str(SOURCE))
try:
    from kepos_tui import preview, text
finally:
    sys.path.remove(str(SOURCE))


class PreviewTests(unittest.TestCase):
    def setUp(self):
        self.turn = dict(id="q", branch="root", question="Что такое RS-485?", preview="Шина…")
        self.graph = dict(title="Связь", turns=[
            self.turn, dict(id="a", branch="fork", question="Какие провода?", preview="Витая пара.")
        ], branches=[dict(id="fork", at="q", title="Кабель", quote="RS-485", side="question")])

    def test_branch_only_lists_its_own_questions_and_origin(self):
        sub = preview.lines(self.graph, "fork", None, 40)
        self.assertIn(("accent", "Из вопроса"), sub)
        self.assertIn(("title", "│ RS-485"), sub)
        self.assertIn(("base", "01  Какие провода?"), sub)
        self.assertNotIn("Что такое", str(sub))
        main = preview.lines(self.graph, "root", None, 40)
        self.assertNotIn("провода", str(main))
        self.assertNotIn("Связь", str(main))
        self.graph["turns"].pop()
        empty = preview.lines(self.graph, "fork", None, 40)
        self.assertIn("пока нет", str(empty))
        self.assertIn("RS-485", str(empty))

    def test_only_graph_preview_and_ordered_annotations(self):
        self.turn.update(answer="Не часть графа", notes=4, ideas=[
            dict(kind="note", marker="note", text="Проверить"),
            dict(kind="note", marker="mint", text="Шина"),
            dict(kind="note", insight=True, text="Понял"),
            dict(kind="model", text="Передача данных"),
        ])
        before = copy.deepcopy(self.graph)
        rows = preview.lines(self.graph, "root", "q", 40)
        self.assertEqual(self.graph, before)
        self.assertIn(("title", "Что такое RS-485?"), rows)
        self.assertIn(("base", "Шина…"), rows)
        self.assertNotIn("Не часть графа", str(rows))
        self.assertLess(rows.index(("gold", "★ Понял")), rows.index(("base", "✎ Проверить")))
        self.assertIn(("mint", "● Шина"), rows)
        self.assertIn(("muted", "Ещё в чате · 1"), rows)
        self.assertIn(("base", "· Передача данных"), rows)
        self.assertEqual(preview.lines(self.graph, "fork", "q", 40), [])

    def test_width_controls_and_bounded_snippets(self):
        self.turn["question"] = "界\x1b[2J\t\n" + "💡" * 100
        self.turn["preview"] = "Цена $12 и `a ** b`\x07"
        for width in (1, 4, 17, 40):
            for turn_id in ("q", None):
                rows = preview.lines(self.graph, "root", turn_id, width)
                self.assertTrue(all(text.cells(line) <= width and text.safe(line) == line for _, line in rows))
        rows = preview.lines(self.graph, "root", "q", 40)
        self.assertIn("Цена $12 и `a ** b`", str(rows))
        self.assertIn("…", str(preview.lines(self.graph, "root", None, 17)))
