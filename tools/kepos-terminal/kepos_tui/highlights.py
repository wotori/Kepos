"""Map verified UTF-16 anchors onto terminal cells in a reflowed conversation."""
from heapq import heappop, heappush
import re

from . import markdown
from .mathtext import CLOSE
from .text import size, wrap

# Keep keys and picker order in sync with qwen-runner/client/markers.mjs.
MARKERS = {
    "note": "Заметка", "red": "Красный", "orange": "Оранжевый", "yellow": "Жёлтый",
    "green": "Зелёный", "mint": "Мятный", "blue": "Голубой", "indigo": "Синий",
    "violet": "Фиолетовый", "rose": "Розовый",
}


def caption(text):
    """Single-ink, single-line question labels in the navigation tree."""
    if "\n" in text:
        return text
    return "".join(p.text for p in markdown.inline(text, 0, ticks=True))


def marker_of(note):
    marker = note.get("marker")
    if marker in MARKERS:
        return marker
    return "blue" if note.get("text") == note.get("quote") else "note"


def _ranges(text, notes):
    source = text.encode("utf-16-le", "surrogatepass")
    stars = {(n.get("start"), n.get("quote")) for n in notes if n.get("insight")}
    for order, note in enumerate(notes):
        start, quote = note.get("start"), note.get("quote")
        if note.get("parent") or type(start) is not int or start < 0 or not quote:
            continue
        raw = quote.encode("utf-16-le", "surrogatepass")
        if not source.startswith(raw, 2 * start):
            continue
        marker = "insight" if (start, quote) in stars else marker_of(note)
        # A comment on a highlighted quote must not hide its colour.
        priority = 2 if marker == "insight" else 1 if marker != "note" else 0
        yield start, (-priority, -order, start + len(raw) // 2, marker)


def _glyphs(text):
    offset = 0
    for char in text:
        if char.isprintable() and char != " ":
            yield char, offset
        offset += 2 if ord(char) > 0xffff else 1


def _sweep(anchors):
    """Resolve overlapping markers in one forward pass over source positions."""
    pending = sorted(anchors, reverse=True)
    active = []

    def at(pos):
        while pending and pending[-1][0] <= pos:
            heappush(active, pending.pop()[1])
        while active and active[0][2] <= pos:
            heappop(active)
        return active[0] if active else None
    return at


def _paint(source, rows, anchors):
    at, result = _sweep(anchors), {}
    for y, row in enumerate(rows):
        runs = []
        x, last = 0, None
        for char in row:
            left = x
            x += size(char)
            if char.isspace():
                continue
            glyph, pos = next(source, (None, None))
            if char != glyph:
                return None
            active = at(pos)
            if not active or left == x:
                continue
            _, order, _, marker = active
            if last == order:
                left = runs.pop()[0]
            runs.append((left, x, marker))
            last = order
        if runs:
            result[y] = runs
    return result if next(source, None) is None else None


def _prose(text):
    """For recovery only, exclude math and code including unfinished blocks."""
    start, closing = 0, None
    for match in re.finditer(r"\$\$?|`+|~{3,}|\\.", text):
        token = match.group()
        if closing:
            if token == closing:
                start, closing = match.end(), None
        elif token in CLOSE or token[0] in "~`":
            yield text[start:match.start()]
            closing = CLOSE.get(token, token)
    if not closing:
        yield text[start:]


def _compact(text):
    return "".join(c for c in text if c.isprintable() and c != " ")


def _markers(text, notes):
    """Resolve annotations before inserting borders, wrapping or reordering table cells."""
    at, marks = _sweep(_ranges(text, notes)), {}
    offset = 0
    for i, char in enumerate(text):
        active = at(offset)
        if active:
            marks[i] = active[3]
        offset += 2 if ord(char) > 0xffff else 1
    return marks


def message_rows(text, width, formatted, notes=()):
    if not formatted:
        rows = list(wrap(text, width))
        return rows, spans(text, rows, notes)
    marks = _markers(text, notes) if notes else {}
    rows, styles = [], {}
    for line, runs in markdown.render(text, width, marks):
        if runs:
            styles[len(rows)] = runs
        rows.append(line)
    return rows, styles


def spans(text, rows, notes):
    """Return disjoint (start, end, marker) runs by row, in terminal cells.

    Walk source and screen together, ignoring spaces changed by tabs, wrapping
    or sanitisation. A rendered formula can shift the remaining glyphs. In that
    case only restore exact quotes unique in both source and output.
    """
    notes = list(notes)
    if not notes:
        return {}
    anchors = list(_ranges(text, notes))
    if not anchors:
        return {}
    rows = list(rows)
    result = _paint(_glyphs(text), rows, anchors)
    if result is not None:
        return result
    # Avoid repeated searches in very long, heavily annotated turns. Source
    # mode still draws every valid anchor using the exact linear pass above.
    if (len(text) + sum(map(len, rows))) * len(anchors) > 4_000_000:
        return {}
    raw = _compact(text)
    prose = "\n".join(_compact(part) for part in _prose(text))
    screen = "".join(_compact(row) for row in rows)
    mapped = []
    for _, (rank, order, _, marker) in anchors:
        quote = _compact(notes[-order]["quote"])
        if not quote or quote not in prose or raw.find(quote) != raw.rfind(quote):
            continue
        start = screen.find(quote)
        if start >= 0 and screen.rfind(quote) == start:
            mapped.append((start, (rank, order, start + len(quote), marker)))
    if not mapped:
        return {}
    return _paint(((c, i) for i, c in enumerate(screen)), rows, mapped) or {}
