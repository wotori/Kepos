"""Keyboard selection in the original message, independent of formula rendering.

Cursor and mark use Python source indices. Only display rows use terminal cells,
and only the outgoing quote anchor uses JavaScript UTF-16 code units.
"""
from bisect import bisect_right
import curses
import re
from typing import NamedTuple

from .i18n import tr
from .text import safe, size

# Keep terms such as RS-485 and TCP/IP together, without trailing punctuation.
WORD = re.compile(r"\w[\w\u0300-\u036f]*(?:[-‑./]\w[\w\u0300-\u036f]*)*")


class _Row(NamedTuple):
    start: int
    text: str
    columns: list

    def cell(self, index):
        return self.columns[max(0, min(len(self.text), index - self.start))]

    def position(self, column):
        # A wide glyph occupies two columns. Combining marks stay with their base.
        if not self.columns[-1]:
            return self.start
        column = max(0, min(column, self.columns[-1] - 1))
        return self.start + max(0, bisect_right(self.columns, column) - 1)


def _rows(source, width):
    start = 0
    for raw in source.split("\n"):
        text = safe(raw)
        if width == 1:
            text = "".join(c if size(c) <= 1 else "?" for c in text)
        first, columns = 0, [0]
        for i, char in enumerate(text):
            cells = size(char)
            if columns[-1] + cells > width:
                yield _Row(start + first, text[first:i], columns)
                first, columns = i, [0]
            columns.append(columns[-1] + cells)
        yield _Row(start + first, text[first:], columns)
        start += len(raw) + 1


class Selection:
    def __init__(self, turn, side="answer"):
        self.turn = turn
        self._open(side)

    def _open(self, side):
        self.side = side
        self._source = self.turn[side]
        self._words = [m.span() for m in WORD.finditer(self._source)]
        self._starts = [start for start, _ in self._words]
        self._cursor = self._top = self._width = 0
        self._mark = self._goal = None

    def switch(self):
        self._open("question" if self.side == "answer" else "answer")

    @property
    def selecting(self):
        return self._mark is not None

    def mark(self):
        self._mark = None if self.selecting else self._cursor

    def _layout(self, width):
        width = max(1, width)
        if self._width != width:
            self._rows = list(_rows(self._source, width))
            self._offsets = [row.start for row in self._rows]
            self._width, self._goal = width, None
        return bisect_right(self._offsets, self._cursor) - 1

    def move(self, key, width, page):
        index = self._layout(width)
        row = self._rows[index]
        column = row.cell(self._cursor)
        steps = {curses.KEY_UP: -1, curses.KEY_DOWN: 1,
                 curses.KEY_PPAGE: -max(1, page), curses.KEY_NPAGE: max(1, page)}
        if key in steps:
            if self._goal is None:
                self._goal = column
            dest = max(0, min(len(self._rows) - 1, index + steps[key]))
            self._cursor = self._rows[dest].position(self._goal)
            return

        self._goal = None
        if key == curses.KEY_LEFT:
            if column:
                self._cursor = row.position(column - 1)
            elif index:
                self._cursor = self._rows[index - 1].position(width)
        elif key == curses.KEY_RIGHT:
            next_index = bisect_right(row.columns, column)
            if next_index < len(row.text) and row.columns[next_index] < row.columns[-1]:
                self._cursor = row.position(row.columns[next_index])
            elif index + 1 < len(self._rows):
                self._cursor = self._rows[index + 1].start
        elif key == curses.KEY_HOME:
            self._cursor = row.start
        elif key == curses.KEY_END:
            self._cursor = row.position(width)
        elif key == "w":
            word = bisect_right(self._starts, self._cursor)
            if word < len(self._words):
                self._cursor = self._starts[word]

    def _span(self):
        if not self.selecting:
            i = bisect_right(self._starts, self._cursor) - 1
            if i >= 0 and self._cursor < self._words[i][1]:
                return self._words[i]
        start, end = sorted((self._cursor, self._mark if self.selecting else self._cursor))
        end += 1
        while end < len(self._source) and size(self._source[end]) == 0:
            end += 1
        return start, end

    def anchor(self):
        start, end = self._span()
        raw = self._source[start:end]
        quote = raw.strip()
        if not quote:
            raise ValueError(tr("Выберите слово или фрагмент текста."))
        if len(quote.encode("utf-16-le", "surrogatepass")) > 4000:
            raise ValueError(tr("Сократите выделение до 2 000 символов."))
        # The host trims the quote. Its start must still identify this occurrence.
        start += len(raw) - len(raw.lstrip())
        offset = len(self._source[:start].encode("utf-16-le", "surrogatepass")) // 2
        return dict(at=self.turn["id"], side=self.side, start=offset, quote=quote)

    def viewport(self, width, height):
        index = self._layout(width)
        height = max(1, height)
        self._top = min(index, max(self._top, index - height + 1), max(0, len(self._rows) - height))
        start, end = self._span() if self.selecting else (0, 0)
        visible = []
        for i, row in enumerate(self._rows[self._top:self._top + height], self._top):
            left, right = row.cell(start), row.cell(end)
            if left == right:
                left = right = 0
            cursor = row.cell(self._cursor) if i == index else None
            visible.append((row.text, left, right, cursor))
        return visible
