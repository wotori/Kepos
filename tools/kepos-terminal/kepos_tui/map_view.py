"""One map, two panes. Reading previews never changes the open conversation."""
from .highlights import caption
from .i18n import tr
from .text import cells
from .ui import ACCENT, BASE, GOLD, MUTE, SELECT, TITLE, bar, fit, hints, window


INK = {"base": BASE, "muted": MUTE, "title": TITLE, "accent": ACCENT, "gold": GOLD}


def tree_panel(tree, put, width):
    count = f"{tree.index + 1}/{len(tree.rows)}"
    name = tr("Развилки") if tree.overview else tree.graph["title"]
    put(2, 2, fit(name, width - len(count) - 6), TITLE)
    put(2, width - len(count) - 2, count, MUTE)
    start = window(tree.index, tree.page, len(tree.rows))
    path = set(tree.ancestors(tree.node.key))
    for index, node in enumerate(tree.rows[start:start + tree.page], start):
        y = 4 + index - start
        chosen = index == tree.index
        branch = node.key[0]
        if chosen:
            put(y, 1, "›", ACCENT)
        # Keep the immediate parent and the caption visible even in a deep fork.
        indent = 3 * max(1, (width - 25) // 3)
        rail = node.rail if len(node.rail) <= indent else "…  " + node.rail[-indent:]
        put(y, 3, rail, ACCENT if node.key in path else MUTE)
        x = 3 + len(rail)
        right = width - 2
        if node.is_branch:
            icon = "○" if node.number else "◇"
            if node.children:
                icon = "▸" if branch in tree.folded else "▾"
            put(y, x, icon, ACCENT)
            x += 2
            label = tr("Основная линия") if branch == "root" else node.title
            if branch == tree.branch:
                put(y, right - 1, "●", ACCENT)
            total = str(node.number)
            put(y, right - len(total) - 2, total, MUTE)
            right -= len(total) + 3
            style = TITLE
        else:
            number = f"{node.number:02}"
            put(y, x, number, ACCENT if chosen else MUTE)
            x += len(number) + 2
            label, style = caption(node.title), BASE
            if node.mark:
                put(y, right - 1, node.mark, GOLD if node.insights else ACCENT)
                right -= 2
        put(y, x, fit(label, right - x), SELECT if chosen else style)


def detail_panel(tree, put, x, width):
    node = tree.node
    branch = node.key[0]
    name = tr("Основная линия") if branch == "root" else tree.nodes[branch, None].title
    rows = tree.details(width)
    tail = "" if node.is_branch else f"  /  {node.number:02}"
    if tree.detail and tree.limit:
        tail += f"  {tree.offset + 1}/{tree.limit + 1}"
    put(2, x, fit(name, width - len(tail)) + tail, TITLE)
    for i, (style, text) in enumerate(rows):
        put(4 + i, x, text, INK.get(style, style), width)
    if tree.limit and not tree.detail:
        put(4 + tree.page - 1, x, " " * width, BASE, width)
        put(4 + tree.page - 1, x, tr("↓  Tab  Читать дальше"), MUTE, width)


def draw(tree, h, w, put):
    put(0, 2, "K E P O S", ACCENT)
    put(0, 13, "╱", MUTE)
    put(0, 16, tr("Карта беседы"), TITLE)
    stats = tr("Вопросы {}   Ветки {}", len(tree.graph['turns']), len(tree.graph['branches'])+1)
    star = f"★ {sum(n.insights for n in tree.nodes.values())}"
    if w >= 66:
        put(0, w - cells(stats) - len(star) - 5, stats, MUTE)
    if tree.stars:
        put(0, w - len(star) - 2, star, GOLD)
    split = int(w * .54) if w >= 76 and not tree.detail else None
    bar(put, 1, w, split)
    tree.page = h - 7
    if tree.detail:
        width = min(w - 4, 82)
        detail_panel(tree, put, (w - width) // 2, width)
    else:
        tree_panel(tree, put, split or w)
        if split:
            for y in range(2, h - 3):
                put(y, split, "│", MUTE)
            detail_panel(tree, put, split + 3, w - split - 5)
    bar(put, h - 3, w)
    if split:
        put(h - 3, split, "┴", MUTE)
    if tree.detail:
        hints(put, h - 2, w, tr("↑↓ Читать  ←→ Листать  PgUp/PgDn Страница"))
        hints(put, h - 1, w, tr("Tab Карта  Enter Открыть  Esc Назад"))
    else:
        row = tr("↑↓ Выбор  ←→ Ветки")
        if tree.graph["branches"]:
            row += tr("  Пробел ") + (tr("Все вопросы") if tree.overview else tr("Развилки"))
        if tree.stars:
            row += tr("  * Инсайты")
        hints(put, h - 2, w, row + tr("  g К текущему"))
        hints(put, h - 1, w, tr("Enter Открыть  Tab Превью  Esc Назад  ? Справка") if w >= 52 else
              tr("Enter В чат  Tab Превью  Esc Назад  ?"))
