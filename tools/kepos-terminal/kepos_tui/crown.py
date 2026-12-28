"""Small left-to-right conversation trees from /sessions, without loading messages."""
from collections import defaultdict


def _ordinal(value):
    return value if type(value) is int and value > 0 else 0


def _rail(count, forks, room, step, compact):
    """Keep actual fork points even when runs of ordinary questions are elided."""
    if compact and not forks and count > 2 and room >= 2 * step + 1:
        # Keep visible endpoints on long, unbranched conversations.
        side = min((count - 1) // 2, (room - 1) // (2 * step))
        marks = ["○"] * side + ["…"] + ["○"] * side
        return ("─" * (step - 1)).join(marks), {}
    anchors = {}
    marks = []
    last = 0
    for at in sorted(forks) + [count + 1]:
        gap = at - last - 1
        if compact and gap > 1:
            marks.append("…")
        elif gap > room:
            return None
        else:
            marks.extend("○" * gap)
        if at <= count:
            anchors[at] = len(marks) * step
            marks.append("●")
        last = at
    line = ("─" * (step - 1)).join(marks) or "◇"
    return (line, anchors) if len(line) <= room else None


def _draw(counts, children, width, step, compact):
    rows = []

    def walk(bid, prefix, guides):
        forks = children[bid]
        rail = _rail(counts[bid], forks, width - len(prefix), step, compact)
        if rail is None:
            return False
        line, anchors = rail
        rows.append((bid, prefix + line))
        # Rightmost first: a continuing vertical never crosses a sibling's rail.
        pending = guides.union(len(prefix) + pos for pos in anchors.values())
        for at in sorted(forks, reverse=True):
            col = len(prefix) + anchors[at]
            pending.remove(col)
            base = "".join("│" if i in pending else " " for i in range(col))
            for i, child in enumerate(forks[at]):
                last = i == len(forks[at]) - 1
                edge = ("╰" if last else "├") + "─" * (step - 1)
                if not walk(child, base + edge, pending if last else pending | {col}):
                    return False
        return True

    if walk("root", "", set()) and len(rows) == len(counts):
        return rows


def _outline(children, counts, width):
    """Basic branch guides for older servers or trees too deep to fit."""
    rows, seen = [], set()
    stack = [("root", "", "")]
    while stack:
        bid, prefix, edge = stack.pop()
        if bid in seen:
            continue
        seen.add(bid)
        line = prefix + edge or "…"
        rows.append((bid, line if len(line) <= width else "…" + line[len(line) - width + 1:]))
        indent = prefix + ("│ " if edge == "├─" else "  " if edge else "")
        descendants = [child for at in sorted(children[bid]) for child in reversed(children[bid][at])]
        for i, child in enumerate(descendants):
            stack.append((child, indent[-width:], "├─" if i else "╰─"))
    rows.extend((bid, "…") for bid in counts if bid not in seen)
    return rows


def lines(chat, width):
    """Return one (branch ID, rail) per branch. Folders never change the graph."""
    branches = chat.get("branches") or []
    counts = {b["id"]: b.get("questions") for b in branches}
    total = chat.get("questions")
    exact = type(total) is int and all(type(n) is int and n >= 0 for n in counts.values())
    counts["root"] = total - sum(counts.values()) if exact else None
    if width <= 0:
        return [("root", "")] + [(b["id"], "") for b in branches]

    children = defaultdict(lambda: defaultdict(list))
    for b in branches:
        parent, at = b.get("parent"), _ordinal(b.get("forkAt"))
        children[parent][at].append(b["id"])
        exact = exact and 0 < at <= (counts.get(parent) or 0)
    if exact and counts["root"] >= 0:
        for compact in (False, True):
            for step in (3, 2, 1):
                rows = _draw(counts, children, width, step, compact)
                if rows:
                    return rows
    return _outline(children, counts, width)
