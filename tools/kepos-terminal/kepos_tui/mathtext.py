"""Small, bounded TeX reader for the terminal. Never evaluate model output.

A box has a compact spelling for prose and a rectangular form for equations.
Rows meet on their baseline, so a fraction bar lines up with an equals sign.
Unknown notation keeps the original markup instead of guessing its meaning.
"""
import re
from typing import NamedTuple

from .text import cells, wrap

SYMBOLS = dict(zip(
    "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma "
    "tau upsilon phi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega".split(),
    "αβγδεζηθικλμνξοπρστυφχψωΓΔΘΛΞΠΣΥΦΨΩ"))
SYMBOLS.update({
    "varepsilon": "ϵ", "varphi": "ϕ", "vartheta": "ϑ", "varrho": "ϱ", "ell": "ℓ",
    "infty": "∞", "partial": "∂", "nabla": "∇", "sum": "∑", "prod": "∏",
    "int": "∫", "iint": "∬", "iiint": "∭", "oint": "∮", "pm": "±", "mp": "∓",
    "cdot": "·", "times": "×", "div": "÷", "circ": "∘", "approx": "≈", "equiv": "≡",
    "neq": "≠", "ne": "≠", "le": "≤", "leq": "≤", "ge": "≥", "geq": "≥", "sim": "∼",
    "propto": "∝", "to": "→", "rightarrow": "→", "leftarrow": "←", "Rightarrow": "⇒",
    "implies": "⇒", "iff": "⇔", "Leftrightarrow": "⇔", "mapsto": "↦",
    "in": "∈", "notin": "∉", "cup": "∪", "cap": "∩", "subset": "⊂", "subseteq": "⊆",
    "exists": "∃", "forall": "∀", "emptyset": "∅", "land": "∧", "lor": "∨", "neg": "¬",
    "dots": "…", "ldots": "…", "cdots": "⋯", "langle": "⟨", "rangle": "⟩",
    "vert": "|", "mid": "∣", "Vert": "‖", "degree": "°", "{": "{", "}": "}", "%": "%",
})
FUNCTIONS = set("sin cos tan cot arcsin arccos arctan sinh cosh tanh log ln exp lim min max det".split())
SCRIPTS = {
    "^": dict(zip("0123456789+-=()abcdefghijklmnoprstuvwxyz", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻ")),
    "_": dict(zip("0123456789+-=()aehijklmnoprstuvx", "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ")),
}
LIMITS = {"∑", "∏", "∫", "∬", "∭", "∮", "lim"}
TOKEN = re.compile(r"\\(?:[a-zA-Z]+|.)|.", re.S)
MAX_SOURCE = 2048


class Box(NamedTuple):
    linear: str
    rows: tuple
    baseline: int = 0


def plain(value):
    return Box(value, (value,))


def centered(rows, width):
    for line in rows:
        pad = width - cells(line)
        yield " " * (pad // 2) + line + " " * (pad - pad // 2)


def beside(parts):
    linear = "".join(p.linear for p in parts)
    if all(len(p.rows) == 1 for p in parts):
        return plain(linear)
    top = max(p.baseline for p in parts)
    height = top + max(len(p.rows) - p.baseline for p in parts)
    out = [[] for _ in range(height)]
    for p in parts:
        blank = " " * cells(p.rows[0])
        for i, row in enumerate(out):
            y = i - top + p.baseline
            row.append(p.rows[y] if 0 <= y < len(p.rows) else blank)
    return Box(linear, tuple("".join(row) for row in out), top)


def grouped(value):
    return value if len(value) == 1 or value.isdecimal() else "(" + value + ")"


def fraction(a, b):
    width = max(cells(a.rows[0]), cells(b.rows[0])) + 2
    rows = (*centered(a.rows, width), "─" * width, *centered(b.rows, width))
    return Box(grouped(a.linear) + "/" + grouped(b.linear), rows, len(a.rows))


def script(mark, value):
    table = SCRIPTS[mark]
    compact = value.replace(" ", "")
    if compact and all(c in table for c in compact):
        return "".join(table[c] for c in compact)
    return mark + grouped(value)


def scripted(base, bounds, grouped_base):
    compound = grouped_base or len(base.rows) > 1 or base.linear.startswith("√")
    name = grouped(base.linear) if compound else base.linear
    labels = [script(k, v) for k, v in bounds.items()]
    linear = name + "".join(labels)
    if base.linear not in LIMITS and all(label[0] not in SCRIPTS for label in labels):
        return plain(linear)
    above, below = bounds.get("^", ""), bounds.get("_", "")
    # Limits sit over and under the operator. Other non-Unicode scripts
    # (e.g. iπ) use a separate column to the right.
    operator = base.linear in LIMITS
    middle = name if operator else " "
    width = max(map(cells, (above, middle, below)))
    rows = tuple(centered(filter(None, (above, middle, below)), width))
    if not operator:
        rows = beside([plain(name), Box("", rows, int(bool(above)))]).rows
    return Box(linear, rows, int(bool(above)))


class Reader:
    def __init__(self, source):
        if len(source) > MAX_SOURCE or any(not c.isprintable() and not c.isspace() for c in source):
            raise ValueError
        self.tokens = TOKEN.findall(source)
        self.pos = 0

    def peek(self):
        return self.tokens[self.pos] if self.pos < len(self.tokens) else ""

    def take(self):
        token = self.peek()
        if not token:
            raise ValueError
        self.pos += 1
        return token

    def argument(self, depth):
        while self.peek().isspace():
            self.take()
        return self.atom(depth + 1)

    def atom(self, depth):
        if depth > 16:
            raise ValueError
        token = self.take()
        if token == "{":
            inner = self.expression(depth + 1)
            if self.take() != "}" or not inner.linear:
                raise ValueError
            return inner
        if token in ("}", "^", "_", "$", "\\"):
            raise ValueError
        if not token.startswith("\\"):
            return plain(token)
        name = token[1:]
        if name in SYMBOLS:
            return plain(SYMBOLS[name])
        if name in FUNCTIONS:
            return plain(name)
        if name in ("left", "right", "displaystyle", "!"):
            if name in ("left", "right") and self.peek() == ".":
                self.take()
            return plain("")
        if name in (",", ";", ":", " ", "quad", "qquad"):
            return plain(" ")
        if name in ("frac", "dfrac", "tfrac"):
            return fraction(self.argument(depth), self.argument(depth))
        if name == "sqrt":
            if self.peek() == "[":
                raise ValueError
            return plain("√" + grouped(self.argument(depth).linear))
        if name in ("text", "mathrm", "operatorname", "boxed"):
            return self.argument(depth)
        if name == "mathbb":
            letter = self.argument(depth).linear
            return plain(dict(zip("RCNZQ", "ℝℂℕℤℚ"))[letter])
        raise ValueError

    def expression(self, depth=0):
        parts = []
        while self.peek() and self.peek() != "}":
            if self.peek().isspace():
                self.take()
                if parts and parts[-1].linear != " ":
                    parts.append(plain(" "))
                continue
            grouped_base = self.peek() == "{"
            base = self.atom(depth)
            if not base.linear:
                continue
            if base.linear in LIMITS and self.peek() == r"\limits":
                self.take()
            bounds = {}
            while self.peek() in SCRIPTS:
                mark = self.take()
                if mark in bounds:
                    raise ValueError
                bounds[mark] = self.argument(depth).linear
            if bounds:
                base = scripted(base, bounds, grouped_base)
            parts.append(base)
        if parts and parts[-1].linear == " ":
            parts.pop()
        return beside(parts)


def parse(source):
    try:
        reader = Reader(source)
        result = reader.expression()
        if reader.peek() or not result.linear:
            return None
        return result
    except (ValueError, KeyError):
        return None


# Keep positions in the original message. Markdown and the plain TeX viewer
# share delimiter rules, including unfinished fences in streaming replies.
class Fence(NamedTuple):
    language: str
    start: int
    end: int
    closed: bool


BLOCK = re.compile(r"^ {0,3}(`{3,}|~{3,})([^\n]*)|`+|\\[\\$\[]|\$\$", re.M)
INLINE = re.compile(r"`+|\\[\\$(]|\$\$?")
CLOSE = {r"\(": r"\)", r"\[": r"\]", "$": "$", "$$": "$$"}


def inline(text, match):
    """Return end position and replacement, or None for literal delimiters."""
    mark, start = match.group(), match.end()
    if mark.startswith("`"):
        end = text.find(mark, start)
        if end >= 0:
            return end + len(mark), None
    elif mark in ("$", r"\("):
        if mark == "$" and (start == len(text) or text[start].isspace()):
            return start, None
        end = text.find(CLOSE[mark], start, start + MAX_SOURCE + len(CLOSE[mark]))
        if end >= 0 and "\n" not in text[start:end]:
            if mark == "$" and (text[end-1].isspace() or text[end+1:end+2].isdigit()):
                return start, None
            box = parse(text[start:end])
            return end + len(CLOSE[mark]), box.linear if box else None
    return start, None


def sections(text):
    """Yield (start, end, box or fence) for blocks, None for ordinary prose."""
    pos = first = 0
    while True:
        match = BLOCK.search(text, pos)
        if not match:
            break
        mark, pos = match.group(), match.end()
        if match[1]:
            fence = match[1]
            close = re.compile(r"^ {0,3}" + fence[0] + "{" + str(len(fence)) + r",}[ \t]*\r?$", re.M)
            endmark = close.search(text, pos)
            start = min(pos + 1, len(text))
            end = endmark.start() if endmark else len(text)
            pos = endmark.end() if endmark else end
            language = match[2].strip().lower()
            block = None
            if endmark and language in ("math", "tex", "latex"):
                block = parse(text[start:end].strip())
            if block is None:
                block = Fence(language, start, end, bool(endmark))
        elif mark in CLOSE:
            end = text.find(CLOSE[mark], pos, pos + MAX_SOURCE + len(CLOSE[mark]))
            if end < 0:
                continue
            block = parse(text[pos:end].strip())
            pos = end + len(CLOSE[mark])
            if block is None:
                continue
        else:
            if mark.startswith("`"):
                # A stray backtick in prose must not swallow a later fence.
                stop = text.find("\n", pos)
                end = text.find(mark, pos, len(text) if stop < 0 else stop)
                if end >= 0:
                    pos = end + len(mark)
            continue
        if first < match.start():
            yield first, match.start() - int(text[match.start()-1] == "\n"), None
        yield match.start(), pos, block
        if text[pos:pos+1] == "\n":
            pos += 1
        first = pos
    if first < len(text) or not first:
        yield first, len(text), None


def equation(box, width):
    if cells(box.rows[0]) > width or len(box.rows) > 9:
        yield from wrap(box.linear, width)
    else:
        yield from (row.rstrip() for row in centered(box.rows, width))


def lines(text, width):
    for start, end, block in sections(text):
        if isinstance(block, Box):
            yield from equation(block, width)
        elif isinstance(block, Fence):
            yield from wrap(text[start:end], width)
        else:
            s = text[start:end]
            pos, result = 0, []
            while True:
                match = INLINE.search(s, pos)
                if not match:
                    break
                result.append(s[pos:match.start()])
                pos, replacement = inline(s, match)
                result.append(replacement or s[match.start():pos])
            yield from wrap("".join(result) + s[pos:], width)
