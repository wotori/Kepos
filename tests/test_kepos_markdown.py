"""Presentation contracts shared by live output, stored chat and tree previews."""
import copy
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "tools/kepos-terminal"
sys.path.insert(0, str(SOURCE))
try:
    from kepos_tui import app, highlights, preview, text
finally:
    sys.path.remove(str(SOURCE))


FORMULA = "exp(−0.1*x) * cos(x) + 0.5*x/(1+0.01*x^2) − exp(0.1*x)/10"
GRAPH = "```plot\n" + FORMULA + "\n```"
TABLE = ("| Данные | Код | Число |\n| :--- | :---: | ---: |\n"
         "| **Канал** | `a|b` | 10 |\n| 界\\|ток | 0 | $x^2$ |")


def marked(rows, runs, style):
    for y, line in enumerate(rows):
        for a, b, ink in runs.get(y, ()):
            if ink == style:
                yield text.clip(line, b)[len(text.clip(line, a)):]


class TerminalMarkdownTests(unittest.TestCase):
    def render(self, source, width=76, notes=()):
        rows, runs = highlights.message_rows(source, width, True, notes)
        for i, line in enumerate(rows):
            self.assertLessEqual(text.cells(line), width)
            self.assertEqual(text.safe(line), line)
            last = 0
            for a, b, ink in runs.get(i, []):
                self.assertTrue(last <= a < b <= text.cells(line), (line, a, b, ink))
                last = b
        return rows, runs

    def test_mix_prose_inline_code_math_and_links(self):
        message = ("## Основа\n- **Сила** и *работа*\n> `$x^2$` и $x^2$\n"
                   "1. [Детали](https://example.org)\n___\n__Конец__")
        rows, runs = self.render(message, 36)
        self.assertEqual(rows, ["Основа", "• Сила и работа", "│ $x^2$ и x²",
                                "1. Детали ↗ https://example.org", "─" * 36, "Конец"])
        for ink, expected in [("heading", ["Основа"]), ("code", ["$x^2$"]), ("em", ["работа"]),
                              ("strong", ["Сила", "Детали", "Конец"]), ("link", ["https://example.org"])]:
            self.assertEqual(list(marked(rows, runs, ink)), expected)
        for raw in ("**ещё", "**ещё*", "x * y * z", "my_id_1 = 2**3 + 4**5", "Стоимость $10 и $20"):
            self.assertEqual(self.render(raw)[0], [raw])

    def test_code_preserves_indent_literals_and_unfinished_fence_is_inert(self):
        source = "**До**\n~~~~python\n    print('`$x$` **x**')\n~~~\n~~~~\n**После**"
        rows, runs = self.render(source)
        self.assertEqual(rows, ["До", "╭─ python", "│     print('`$x$` **x**')", "│ ~~~", "╰─", "После"])
        self.assertEqual(list(marked(rows, runs, "strong")), ["До", "После"])
        with patch("kepos_tui.plot.chart") as chart:
            self.assertIn("│ " + FORMULA, self.render(GRAPH[:-1])[0])
            self.render(GRAPH.replace("plot", "sh"))
            chart.assert_not_called()
        rows, runs = self.render("```plot\n__import__('os')\n```")
        self.assertIn("│ __import__('os')", rows)
        self.assertFalse(list(marked(rows, runs, "curve")))

    def test_plot_fence_raw_toggle_and_map_read_the_same_message(self):
        rows, runs = self.render(GRAPH)
        self.assertIn("0.01·x²", rows[0])
        self.assertNotIn("```", "".join(rows))
        self.assertTrue(list(marked(rows, runs, "curve")))
        self.assertEqual(rows[-1].split(), ["−5", "0", "5"])
        self.assertEqual(highlights.message_rows(GRAPH, 76, False), (GRAPH.splitlines(), {}))
        turn = dict(branch="root", id="t", question="Построй график", preview=GRAPH)
        details = preview.lines(dict(turns=[turn]), "root", "t", 68)
        self.assertRegex("".join(line for _, line in details), "[\u2801-\u28ff]")
        self.assertNotIn("plot", str(details))

    def test_table_alignment_escapes_and_source_markers_on_repeated_text(self):
        rows, _ = self.render(TABLE)
        self.assertIn("┼", rows[1])
        self.assertIn("a|b", rows[2])
        self.assertIn("界|ток", rows[3])
        self.assertTrue(rows[3].endswith("x²"))
        self.assertEqual(len(set(map(text.cells, rows))), 1)
        message = "💡 ток\n" + GRAPH + "\n" + TABLE + "\n" + r"$$\frac12$$" + "\n> **ток**"
        positions = (message.index("ток"), message.index("ток", 6), message.rindex("ток"))
        for occurrence, pos in enumerate(positions):
            start = len(message[:pos].encode("utf-16-le")) // 2
            note = dict(quote="ток", start=start, marker="green")
            rows, runs = self.render(message, 42, [note])
            self.assertEqual(list(marked(rows, runs, "green")), ["ток"])
            locations = [i for i in runs if any(ink == "green" for _, _, ink in runs[i])]
            candidates = [i for i, s in enumerate(rows) if "ток" in s]
            self.assertEqual(locations, [candidates[occurrence]])

    def test_safe_across_widths_and_streaming_boundaries(self):
        # A leading combining accent has no cell to style, including after a wrap.
        self.assertEqual(self.render("**\u0301e**")[1], {0: [(0, 1, "strong")]})
        message = ("### Заголовок \x1b[2J\n\n" + TABLE + "\n" + GRAPH +
                   "\n> 界\t**Ответ** $x_2$\n- текст " + "字e\u0301" * 15)
        for width in (1, 2, 8, 18, 24, 35, 40, 82, 130):
            self.render(message.replace("\n", "\r\n"), width)
        for end in range(len(GRAPH)+1):
            rows, runs = self.render(GRAPH[:end], 42)
            self.assertEqual(bool(list(marked(rows, runs, "curve"))), end == len(GRAPH))

    def test_saved_and_streaming_modes_never_rewrite_the_source(self):
        ui = app.App(None)
        turn = dict(id="t", branch="root", question="График", answer=GRAPH)
        view = dict(app.EMPTY, id="c", turns=[turn])
        original = copy.deepcopy(view)
        ui.set_view(view)
        ui.layout(55)
        ui.handle("d")
        ui.handle("x")
        ui.layout(55)
        self.assertTrue(ui.reading)
        self.assertIn("```plot", [s for _, s in ui.lines])
        ui.handle("ч")
        ui.layout(55)
        self.assertNotIn("```plot", [s for _, s in ui.lines])
        self.assertEqual(view, original)
        ui.busy = ("", None, None, 0)
        ui.pending = dict(question="Ещё", answer=GRAPH)
        ui.handle("x")
        ui.layout(55)
        self.assertEqual([s for _, s in ui.lines].count("```plot"), 2)
        self.assertEqual(ui.pending["answer"], GRAPH)
