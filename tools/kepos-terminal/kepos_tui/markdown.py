"""Small, read-only Markdown layout for chat, reading mode and map excerpts.

Fragments retain Python offsets into the original message. Only actual source
characters can inherit a saved marker. Borders, chart axes and typeset equations
are synthetic. At the display boundary all positions are terminal cells.
"""
import re
from typing import NamedTuple

from . import mathtext, plot
from .i18n import tr
from .text import breaks, cells, clip, safe, size


class Part(NamedTuple):
    text: str
    start: int = -1
    style: str = ""


# Keep code and TeX opaque. Require matching punctuation around whole words
# so identifiers, products like 2**3 and incomplete emphasis stay literal.
TOKEN = re.compile(
    mathtext.INLINE.pattern + r"|\\[|*_`\[\]#>~]"
    r"|(?<![\w*_\\])(?P<mark>\*{1,3}|_{1,3})(?![\s*_])"
    r"(?P<body>[^\n]{1,512}?)(?<![\s*_\\])(?P=mark)(?![\w*_])"
    r"|\[(?P<title>[^\]\n]{1,256})\]\((?P<url>https?://[^\s()]{1,1024})\)"
)
PREFIX = re.compile(r"^( {0,3})(#{1,6}|>|[-+*]|\d{1,6}[.)])(?:[ \t]+|$)")
RULE = re.compile(r"^ {0,3}(?:-{3,}|_{3,}|\*{3,})\s*$")
SEPARATOR = re.compile(r":?-{3,}:?")


def inline(text, offset, default="", depth=0, ticks=False):
    pos = 0
    while True:
        m = TOKEN.search(text, pos)
        if not m:
            break
        if pos < m.start():
            yield Part(text[pos:m.start()], offset + pos, default)
        pos = m.end()
        if m["mark"] and depth < 2:
            style = "strong" if len(m["mark"]) >= 2 else "em"
            yield from inline(m["body"], offset + m.start("body"), style, depth + 1, ticks)
        elif m["url"]:
            yield Part(m["title"], offset + m.start("title"), "strong")
            yield Part(" ↗ ", style="rule")
            yield Part(m["url"], offset + m.start("url"), "link")
        elif m[0].startswith("\\") and m[0] not in mathtext.CLOSE and m[0] not in (r"\$", "\\\\"):
            yield Part(m[0][1:], offset + pos - 1, default)
        else:
            pos, value = mathtext.inline(text, m)
            if value is not None:
                yield Part(value, style=default)
            elif m[0].startswith("`") and pos > m.end() and not ticks:
                yield Part(text[m.end():pos-len(m[0])], offset + m.end(), "code")
            else:
                yield Part(text[m.start():pos], offset + m.start(), default)
    if pos < len(text):
        yield Part(text[pos:], offset + pos, default)


def styled(text, inks):
    """Collapse adjacent styles into nonoverlapping runs, measured in cells."""
    runs, x = [], 0
    for c, style in zip(text, inks):
        left = x
        x += size(c)
        if style and x != left:
            if runs and runs[-1][1:] == (left, style):
                left = runs.pop()[0]
            runs.append((left, x, style))
    return text, runs


def flow(parts, width, marks):
    parts = list(parts)
    raw = "".join(p.text for p in parts)
    if not marks and not any(p.style for p in parts):
        for _, line in breaks(safe(raw.expandtabs(4)), width):
            yield line, []
        return
    inks = []
    for part in parts:
        if "\t" not in part.text and (not marks or part.start < 0):
            inks.extend([part.style] * len(part.text))
        else:
            for i, char in enumerate(part.text):
                style = marks.get(part.start+i, part.style) if part.start >= 0 else part.style
                inks.extend([style] * (4 - len(inks) % 4 if char == "\t" else 1))
    for start, line in breaks(safe(raw.expandtabs(4)), width):
        yield styled(line, inks[start:start+len(line)])


def label(text, style="rule"):
    width = cells(text)
    return text, [(0, width, style)] if width else []


def join(*rows):
    line, runs, x = [], [], 0
    for s, styles in rows:
        line.append(s)
        runs.extend((x+a, x+b, style) for a, b, style in styles)
        x += cells(s)
    return "".join(line), runs


def prose(line, offset, width, marks, mono):
    if RULE.fullmatch(line):
        yield label("─" * width)
        return
    match = PREFIX.match(line)
    lead, default = "", ""
    if match:
        indent, marker = match.groups()
        if marker.startswith("#"):
            default = "heading"
        elif marker == ">":
            lead = "│ "
        else:
            lead = indent + (marker if marker[0].isdigit() else "•") + " "
        if width >= len(lead) + 2:
            offset += match.end()
            line = line[match.end():]
        else:
            lead = ""
    for row in flow(inline(line, offset, default, ticks=mono), width - len(lead), marks):
        if lead:
            yield join(label(lead, "rule" if lead == "│ " else "bullet"), row)
            if lead != "│ ":
                lead = " " * len(lead)
        else:
            yield row


def plot_label(formula, offset):
    if not re.match(r"^(?:f\(x\)|y)\s*=", formula, re.I):
        yield Part("f(x) = ", style="heading")
    formula = formula.replace("*", "·").replace("-", "−")
    pos = 0
    for match in re.finditer(r"\^([0-9]+)(?=\s*(?:$|[−+·/)]))", formula):
        yield Part(formula[pos:match.start()], offset + pos, "strong")
        yield Part(mathtext.script("^", match[1]), offset + match.start(1), "strong")
        pos = match.end()
    yield Part(formula[pos:], offset + pos, "strong")


def code(text, fence, width, marks):
    content = text[fence.start:fence.end].removesuffix("\n")
    lang = fence.language
    if lang == "plot" and fence.closed:
        formula = content.strip()
        chart = plot.chart(formula, width) if "\n" not in formula else ()
        if chart:
            yield from flow(plot_label(formula, fence.start + content.index(formula)), width, marks)
            for row in chart:
                yield styled(row, ("curve" if "\u2801" <= c <= "\u28ff" else "rule" for c in row))
            return
        lang = tr("plot · только текст")
    pad = "│ " if width >= 4 else ""
    if pad:
        yield label(clip("╭─ " + (safe(lang) or tr("код")), width))
    offset = fence.start
    for line in content.split("\n"):
        for row in flow([Part(line.removesuffix("\r"), offset)], width - len(pad), marks):
            yield join(label(pad), row) if pad else row
        offset += len(line) + 1
    if pad and fence.closed:
        yield label("╰─")


def columns(line, start):
    """Return trimmed cells and their offsets, ignoring escaped and code pipes."""
    if "|" not in line:
        return []
    cuts = [-1]
    for m in re.finditer(r"`+[^`]*`+|\\.|\|", line):
        if m[0] == "|":
            cuts.append(m.start())
    if len(cuts) < 2:
        return []
    cuts.append(len(line))
    result = []
    for a, b in zip(cuts, cuts[1:]):
        cell = line[a+1:b]
        if (a == -1 or b == len(line)) and not cell.strip():
            continue
        result.append((cell.strip(), start + a + 1 + len(cell) - len(cell.lstrip())))
    return result


def table(rows, widths, align, marks):
    for i, data in enumerate(rows):
        cols = [list(flow(parts, w, marks)) for parts, w in zip(data, widths)]
        for y in range(max(map(len, cols))):
            line = []
            for j, (col, width, mode) in enumerate(zip(cols, widths, align)):
                if j:
                    line.append(label(" │ "))
                row = col[y] if y < len(col) else ("", [])
                extra = width - cells(row[0])
                left = extra // 2 if mode.startswith(":") else extra
                left = left if mode.endswith(":") else 0
                line.extend([(" " * left, []), row, (" " * (extra-left), [])])
            yield join(*line)
        if i == 0:
            yield label("─┼─".join("─" * w for w in widths))


def paragraph(text, offset, width, marks, mono):
    lines = text.split("\n")
    i = 0
    while i < len(lines):
        line = lines[i].removesuffix("\r")
        start, offset = offset, offset + len(lines[i]) + 1
        i += 1
        head = columns(line, start) if "|" in line and i < len(lines) and "|" in lines[i] else []
        align = [s for s, _ in columns(lines[i], offset)] if head else []
        n = len(head)
        room = width - 3 * (n - 1)
        if not n or n != len(align) or room < 3*n or not all(SEPARATOR.fullmatch(s) for s in align):
            yield from prose(line, start, width, marks, mono)
            continue
        offset += len(lines[i]) + 1
        i += 1
        rows, widths = [], [4] * n
        cells_in_row = head
        while True:
            data = [list(inline(s, pos, "" if rows else "strong", ticks=mono)) for s, pos in cells_in_row]
            data.extend([[]] * (n - len(data)))
            for j, parts in enumerate(data):
                widths[j] = max(widths[j], sum(cells(p.text) for p in parts))
            rows.append(data)
            if i == len(lines):
                break
            cells_in_row = columns(lines[i], offset)
            if not cells_in_row or len(cells_in_row) > n:
                break
            offset += len(lines[i]) + 1
            i += 1
        # Water-fill narrow columns before sharing spare cells with wider ones.
        for j in sorted(range(n), key=widths.__getitem__):
            widths[j] = min(widths[j], room // n)
            room -= widths[j]
            n -= 1
        yield from table(rows, widths, align, marks)


def render(text, width, marks, mono=False):
    """Map excerpts have a single ink per row, so keep their inline code delimiters."""
    for start, end, block in mathtext.sections(text):
        if isinstance(block, mathtext.Box):
            for row in mathtext.equation(block, width):
                yield row, []
        elif isinstance(block, mathtext.Fence):
            yield from code(text, block, width, marks)
        else:
            yield from paragraph(text[start:end], start, width, marks, mono)
