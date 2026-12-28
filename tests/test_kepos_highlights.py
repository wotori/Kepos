from pathlib import Path
import sys
import unittest

SOURCE = Path(__file__).resolve().parents[1] / "tools/kepos-terminal"
sys.path.insert(0, str(SOURCE))
try:
    from kepos_tui import highlights, mathtext, text
finally:
    sys.path.remove(str(SOURCE))


class TerminalHighlightTests(unittest.TestCase):
    def test_strong_prose_preserves_raw_offsets_and_code(self):
        source = "💡 **ток** и **ток**"
        start = len(source[:source.rindex("ток")].encode("utf-16-le")) // 2
        note = dict(start=start, quote="ток", marker="mint")
        rows, runs = highlights.message_rows(source, 40, True, [note])
        self.assertEqual(rows, ["💡 ток и ток"])
        self.assertEqual(runs, {0: [(3, 6, "strong"), (9, 12, "mint")]})
        self.assertEqual(highlights.message_rows(source, 40, False)[0], [source])
        for raw in ("2**3 + 4**5", "**начало", "`**код**`", "~~~\n**код**\n~~~"):
            self.assertEqual(highlights.caption(raw), raw)

    def test_exact_utf16_anchor_not_first_occurrence(self):
        source = "ток 😀界 ток"
        note = {"start": 8, "quote": "ток", "marker": "mint"}
        self.assertEqual(highlights.spans(source, [source], [note]), {0: [(9, 12, "mint")]})
        for start in [-1, 4, 5, 7, 9, None]:
            self.assertEqual(highlights.spans(source, [source], [dict(note, start=start)]), {})

    def test_multiline_wrapping_combining_and_wide_cells(self):
        source = "Размер 界  abc def\n  текст"
        note = dict(start=7, quote="界  abc def\n  текст", marker="green")
        self.assertEqual(highlights.spans(source, list(text.wrap(source, 9)), [note]),
                         {1: [(0, 7, "green")], 2: [(0, 3, "green")], 3: [(2, 7, "green")]})
        source = "й e\u0301 界!"
        note = dict(start=2, quote="e\u0301 界", text="Знак")
        self.assertEqual(highlights.spans(source, [source], [note]), {0: [(2, 6, "note")]})

    def test_expanded_tabs_and_removed_controls(self):
        source = "ж\tмир\x1b!\nдва"
        note = dict(start=2, quote="мир\x1b!\nдва", marker="blue", underline=False)
        self.assertEqual(highlights.spans(source, list(text.wrap(source, 8)), [note]),
                         {0: [(4, 7, "blue")], 1: [(0, 1, "blue")], 2: [(0, 3, "blue")]})

    def test_overlapping_markers_and_comment_do_not_hide_insight(self):
        source = "ab cd ef"
        first = dict(start=0, quote=source, marker="orange")
        second = dict(start=3, quote="cd", marker="green")
        comment = dict(second, marker="note", text="Пояснение")
        star = dict(comment, parent="id", insight=True)
        notes = [first, second, comment]
        self.assertEqual(highlights.spans(source, [source], notes),
                         {0: [(0, 2, "orange"), (3, 5, "green"), (6, 8, "orange")]})
        self.assertEqual(highlights.spans(source, [source], notes + [star])[0][1], (3, 5, "insight"))
        self.assertEqual(highlights.spans(source, [source], [star]), {})

    def test_legacy_marker_and_explicit_note_are_distinct(self):
        old = dict(start=0, quote="x", text="x")
        self.assertEqual(highlights.marker_of(old), "blue")
        self.assertEqual(highlights.marker_of(dict(old, marker="note")), "note")
        self.assertEqual(highlights.marker_of(dict(old, text="Моя заметка")), "note")

    def test_transformed_math_cannot_shift_a_marker_to_the_wrong_word(self):
        source = r"$x^2$ x"
        note = dict(start=6, quote="x", marker="violet")
        self.assertEqual(highlights.spans(source, list(mathtext.lines(source, 50)), [note]), {})
        self.assertEqual(highlights.spans(source, [source], [note]), {0: [(6, 7, "violet")]})

    def test_exact_prose_on_both_sides_of_math_even_across_wraps(self):
        source = "😀 Это $x^2$.\n$$\\frac{a}{b}$$\nТочная цитата"
        def note(quote):
            return dict(start=len(source[:source.index(quote)].encode("utf-16-le")) // 2,
                        quote=quote, marker="green")
        notes = [note("Это"), note("Точная цитата"), note("x"), note("a")]
        rows = list(mathtext.lines(source, 10))
        self.assertEqual(highlights.spans(source, rows, notes),
                         {0: [(3, 6, "green")], 4: [(0, 6, "green")], 5: [(0, 6, "green")]})
        self.assertEqual(highlights.spans(source, rows, [dict(notes[1], start=1)]), {})

    def test_unique_raw_quote_may_be_duplicated_by_formula_rendering(self):
        source = r"π и $\pi$"
        note = dict(start=0, quote="π", marker="rose")
        self.assertEqual(highlights.spans(source, mathtext.lines(source, 25), [note]), {})
