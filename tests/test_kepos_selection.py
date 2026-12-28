import curses
from pathlib import Path
import sys
import unittest

SOURCE = Path(__file__).resolve().parents[1] / "tools/kepos-terminal"
sys.path.insert(0, str(SOURCE))
try:
    from kepos_tui.selection import Selection
finally:
    sys.path.remove(str(SOURCE))


def selection(answer, question="Что такое RS-485?"):
    return Selection(dict(id="t7", question=question, answer=answer))


class SelectionTests(unittest.TestCase):
    def test_exact_occurrence_and_utf16_offset_in_raw_markup(self):
        sel = selection("🔥 **RS-485** и RS-485.")
        for _ in range(3):
            sel.move("w", 6, 2)
        self.assertEqual(sel.anchor(), dict(at="t7", side="answer", start=16, quote="RS-485"))
        sel.mark()
        sel.switch()
        self.assertFalse(sel.selecting)
        self.assertEqual(sel.anchor(), dict(at="t7", side="question", start=0, quote="Что"))
        sel.switch()
        self.assertEqual(sel.anchor()["quote"], "🔥")

    def test_mark_across_wrapped_lines_is_inclusive_in_both_directions(self):
        sel = selection("a界bc\nd")
        self.assertEqual(sel.viewport(3, 3), [
            ("a界", 0, 0, 0), ("bc", 0, 0, None), ("d", 0, 0, None)])
        sel.move(curses.KEY_RIGHT, 3, 3)
        sel.mark()
        self.assertTrue(sel.selecting)
        self.assertEqual(sel.anchor()["quote"], "界")
        for _ in range(3):
            sel.move(curses.KEY_RIGHT, 3, 3)
        self.assertEqual(sel.viewport(3, 3), [
            ("a界", 1, 3, None), ("bc", 0, 2, None), ("d", 0, 1, 0)])
        self.assertEqual(sel.anchor()["quote"], "界bc\nd")
        sel.mark()
        self.assertFalse(sel.selecting)
        sel.mark()
        for _ in range(3):
            sel.move(curses.KEY_LEFT, 3, 3)
        self.assertEqual(sel.anchor()["quote"], "界bc\nd")
        self.assertEqual(sel.viewport(10, 3), [("a界bc", 1, 5, 1), ("d", 0, 1, None)])

    def test_pages_keep_desired_column_and_scroll_automatically(self):
        sel = selection("abcd\nx\n\n界yz\nlast")
        sel.move(curses.KEY_END, 4, 2)
        sel.move(curses.KEY_DOWN, 4, 2)
        self.assertEqual(sel.viewport(4, 2)[1], ("x", 0, 0, 0))
        sel.move(curses.KEY_NPAGE, 4, 2)
        self.assertEqual(sel.viewport(4, 2), [("", 0, 0, None), ("界yz", 0, 0, 3)])
        sel.move(curses.KEY_PPAGE, 4, 2)
        sel.move(curses.KEY_UP, 4, 2)
        self.assertEqual(sel.viewport(4, 2)[0][-1], 3)
        sel.move(curses.KEY_HOME, 4, 2)
        self.assertEqual(sel.viewport(4, 2)[0][-1], 0)

    def test_controls_safe_on_screen_and_unchanged_in_source(self):
        sel = selection("  α\t\x1bβ \n")
        sel.mark()
        sel.move(curses.KEY_END, 16, 2)
        self.assertEqual(sel.viewport(16, 2)[0], ("  α  β ", 0, 7, 6))
        self.assertEqual(sel.anchor(), dict(at="t7", side="answer", start=2, quote="α\t\x1bβ"))
        sel.move(curses.KEY_DOWN, 16, 2)
        sel.mark()
        self.assertEqual(sel.viewport(16, 2)[1], ("", 0, 0, 0))
        with self.assertRaises(ValueError):
            sel.anchor()

    def test_combining_accent_stays_with_its_base(self):
        sel = selection("a\u0301b")
        sel.mark()
        self.assertEqual(sel.anchor()["quote"], "a\u0301")
        sel.move(curses.KEY_RIGHT, 4, 1)
        self.assertEqual(sel.anchor()["quote"], "a\u0301b")
        sel.move(curses.KEY_LEFT, 4, 1)
        self.assertEqual(sel.anchor()["quote"], "a\u0301")

    def test_word_jump_does_not_stop_on_an_accent_in_the_previous_cell(self):
        sel = selection("🐍\u0301аб")
        sel.move("w", 2, 1)
        self.assertEqual(sel.viewport(2, 1), [("аб", 0, 0, 0)])
        self.assertEqual(sel.anchor()["quote"], "аб")

    def test_empty_and_oversized_quotes_require_reselection(self):
        for text in ("", " ", "\n\n"):
            with self.assertRaises(ValueError):
                selection(text).anchor()
        sel = selection("🙂" * 1001)
        sel.mark()
        sel.move(curses.KEY_END, 2048, 2)
        with self.assertRaisesRegex(ValueError, "2 000"):
            sel.anchor()
        sel.move(curses.KEY_LEFT, 2048, 2)
        self.assertEqual(sel.anchor()["quote"], "🙂" * 1000)
