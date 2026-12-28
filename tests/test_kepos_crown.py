import copy
from pathlib import Path
import sys
import unittest

SOURCE = Path(__file__).resolve().parents[1] / "tools/kepos-terminal"
sys.path.insert(0, str(SOURCE))
try:
    from kepos_tui import crown, text
finally:
    sys.path.remove(str(SOURCE))


class CrownTests(unittest.TestCase):
    def setUp(self):
        self.chat = dict(questions=8, branches=[
            dict(id="wire", parent="root", forkAt=2, questions=2),
            dict(id="meter", parent="wire", forkAt=2, questions=1),
            dict(id="crc", parent="root", forkAt=2, questions=1, folder="wire"),
            dict(id="empty", parent="root", forkAt=3, questions=0),
        ])

    def test_rightmost_first_real_parent_local_ordinals_and_coincident_forks(self):
        original = copy.deepcopy(self.chat)
        self.assertEqual(crown.lines(self.chat, 24), [
            ("root",  "○──●──●──○"),
            ("empty", "   │  ╰──◇"),
            ("wire",  "   ├──○──●"),
            ("meter", "   │     ╰──○"),
            ("crc",   "   ╰──○"),
        ])
        self.assertEqual(self.chat, original)

    def test_small_viewports_keep_every_branch_and_fit_by_cell(self):
        for width in range(39):
            rows = crown.lines(self.chat, width)
            self.assertCountEqual([bid for bid, _ in rows], ["root", "empty", "wire", "meter", "crc"])
            self.assertTrue(all(text.cells(rail) <= width for _, rail in rows))
        self.assertEqual(crown.lines(self.chat, 12)[0][1], "○─●─●─○")
        self.assertEqual(crown.lines(self.chat, 5)[0][1], "○●●○")

    def test_long_rail_elides_ordinary_runs_but_keeps_fork_anchor(self):
        huge = dict(questions=10**9, branches=[
            dict(id="b", parent="root", forkAt=7777, questions=1)
        ])
        self.assertEqual(crown.lines(huge, 12), [("root", "…──●──…"), ("b", "   ╰──○")])
        self.assertEqual(crown.lines(dict(questions=3), 9), [("root", "○──○──○")])
        self.assertEqual(crown.lines(dict(questions=100), 13), [("root", "○──○──…──○──○")])

    def test_missing_or_invalid_position_never_invents_anchors(self):
        for bad in (None, 0, 5, True, "2"):
            self.chat["branches"][0]["forkAt"] = bad
            rows = crown.lines(self.chat, 16)
            self.assertEqual(len(rows), 5)
            self.assertNotIn("●", str(rows))
            self.assertTrue(dict(rows)["meter"].endswith("╰─"))
        self.assertEqual(crown.lines({}, 15), [("root", "…")])
