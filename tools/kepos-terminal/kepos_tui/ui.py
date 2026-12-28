"""Shared terminal ink, quiet separators and keyboard hints on a native background."""
import curses

from .highlights import MARKERS
from .text import cells, clip, safe

BASE, MUTE, ACCENT, GOLD, TITLE, SELECT, WARN = range(7)


def palette():
    colors = dict(enumerate((0, curses.A_DIM, curses.A_BOLD, curses.A_BOLD, curses.A_BOLD,
                             curses.A_REVERSE | curses.A_BOLD, curses.A_BOLD)))
    colors.update({key: curses.A_UNDERLINE for key in MARKERS})
    if curses.has_colors():
        try:
            curses.use_default_colors()
            for index, color in [(ACCENT, curses.COLOR_CYAN), (GOLD, curses.COLOR_YELLOW),
                                 (WARN, curses.COLOR_RED)]:
                curses.init_pair(index, color, -1)
                colors[index] = curses.color_pair(index) | curses.A_BOLD
            colors[SELECT] = colors[ACCENT] | curses.A_REVERSE
            # The name remains visible on terminals with a reduced palette.
            shades = [(203, 1), (208, 3), (227, 3), (78, 2), (121, 6), (81, 6),
                      (69, 4), (141, 5), (211, 5)]
            for index, (name, pair) in enumerate(zip(list(MARKERS)[1:], shades), 7):
                if index >= curses.COLOR_PAIRS:
                    break
                curses.init_pair(index, pair[0] if curses.COLORS >= 256 else pair[1], -1)
                colors[name] = curses.color_pair(index) | curses.A_BOLD
        except curses.error:
            pass
    colors["note"] = colors[ACCENT]
    colors["insight"] = colors[GOLD]
    colors["strong"] = colors[TITLE]
    colors["em"] = getattr(curses, "A_ITALIC", curses.A_UNDERLINE)
    colors["code"] = colors[GOLD]
    colors["link"] = curses.A_UNDERLINE
    colors["rule"] = colors[MUTE]
    colors["heading"] = colors["bullet"] = colors["curve"] = colors[ACCENT]
    return colors


def window(index, height, length):
    return min(max(0, index - height // 2), max(0, length - height))


def fit(text, width):
    """Single-line label with a visible truncation point, respecting double cells."""
    if width <= 0:
        return ""
    text = safe(text[:width * 3 + 1]).strip()
    if cells(text) <= width:
        return text
    return clip(text, width - 1).rstrip() + "…"


def bar(put, y, w, split=None):
    put(y, 0, "─" * (w - 1), MUTE)
    if split is not None:
        put(y, split, "┬", MUTE)


def hints(put, y, w, labels):
    """Keep complete shortcuts on screen, with keys in a separate ink."""
    x = 2
    for label in labels.split("  "):
        key, _, meaning = label.strip().partition(" ")
        if not key or x + cells(label.strip()) > w - 2:
            continue
        put(y, x, key, ACCENT)
        x += cells(key) + 1
        put(y, x, meaning, BASE)
        x += cells(meaning) + (3 if w >= 100 else 2)
