from pathlib import Path
import sys
import unittest

SOURCE = Path(__file__).resolve().parents[1] / "tools/kepos-terminal"
sys.path.insert(0, str(SOURCE))
try:
    from kepos_tui import plot, text
finally:
    sys.path.remove(str(SOURCE))


class TerminalPlotTests(unittest.TestCase):
    def test_web_expression_precedence_and_constants(self):
        for expression, x, result in [
            ("y = x² + 2*x", 3, 15), ("f(x) = −x^2", 2, -4),
            ("2^3^2", 0, 512), ("2^-3", 0, 0.125), ("sin(π/2)", 0, 1),
            ("sqrt(abs(x)) + ln(e)", -4, 3), ("exp(-.1*x) + log(1)", 0, 1),
        ]:
            with self.subTest(expression=expression):
                self.assertAlmostEqual(plot._curve(expression)(x), result)

    def test_completed_plot_fits_terminal_cells(self):
        source = "exp(−0.1*x) * cos(x) + 0.5*x/(1+0.01*x^2) − exp(0.1*x)/10"
        self.assertAlmostEqual(plot._curve(source)(0), .9)
        for width in (24, 31, 40, 72, 81, 1000):
            for formula in (source, "x²", "0", "cos(x)*10^(-100)"):
                with self.subTest(width=width, formula=formula):
                    rows = plot.chart(formula, width)
                    self.assertLessEqual(len(rows), 12)
                    self.assertLessEqual(max(map(text.cells, rows)), min(width, 124))
                    self.assertEqual(rows[-1].split(), ["−5", "0", "5"])
                    self.assertRegex("".join(rows), "[\u2801-\u28ff]")

    def test_poles_and_undefined_regions_are_gaps(self):
        rows = plot.chart("1 / x", 72)
        zero = rows[-1].index("0")
        self.assertEqual(rows[len(rows) // 2 - 1][zero], "┼")
        rows = plot.chart("sqrt(x)", 72)
        zero = rows[-1].index("0")
        self.assertNotRegex("".join(line[:zero] for line in rows), "[\u2801-\u28ff]")

    def test_unsupported_unsafe_and_unplottable_text_falls_back(self):
        self.assertEqual(plot.chart("x", 23), ())
        for source in ["", "sin(", "2x", "x)", "(x", "x+", "nan", "∞", "x.__class__",
                       "__import__('os')", "exit()", "x; print(x)", "x\nx", "x\x1b[2J",
                       "1/0", "log(0)", "sqrt(-1)", "exp(1000)", "9^9^9",
                       "1+" * 50 + "1", "(" * 10000 + "1"]:
            with self.subTest(source=source[:60]):
                self.assertEqual(plot.chart(source, 72), ())
