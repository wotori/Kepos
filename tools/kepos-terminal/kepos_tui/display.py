"""Terminal layout. Use the user's background, strip control bytes, fit by cells."""
from collections import defaultdict
import curses
from datetime import datetime

from . import mathtext
from .guide import PAGES
from .highlights import MARKERS, marker_of, spans
from .library import LENGTHS
from .text import cells, clip, safe, size, wrap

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
    return colors


def editor_lines(text, cursor, width):
    rows, row, x = [""], 0, 0
    caret = (0, 0)
    for i, char in enumerate(text):
        if char != "\n" and x + size(char) > width:
            rows.append("")
            x = 0
            row += 1
        if i == cursor:
            caret = row, x
        if char == "\n":
            rows.append("")
            x = 0
            row += 1
        else:
            rows[row] += char
            x += size(char)
    return rows, (row, x) if cursor == len(text) else caret


def note_label(note):
    marker = marker_of(note)
    prefix = "↳ " if note.get("parent") else ""
    if note.get("insight"):
        prefix += "★ "
    if marker != "note":
        return prefix + "● " + MARKERS[marker] + " · " + note["text"]
    quote = note.get("quote", "")
    excerpt = clip(safe(quote), 32)
    if excerpt != safe(quote):
        excerpt += "…"
    context = f"«{excerpt}» " if quote and not note.get("parent") else ""
    return prefix + "✎ " + context + note["text"]


def transcript(view, width, formulas=True, highlights=None):
    render = mathtext.lines if formulas else wrap
    notes = defaultdict(list)
    for note in view["notes"]:
        notes[note["at"]].append(note)
    branches = {b["id"]: b["title"] for b in view["branches"]}
    forks = defaultdict(list)
    for branch in view["branches"]:
        forks[branch.get("at")].append(branch["title"])
    previous = "root"
    lines, starts = [], []

    def message(turn, side, style):
        body = turn[side]
        rows = list(render(body, width))
        if highlights is not None:
            marked = [n for n in notes[turn["id"]] if n.get("side") == side]
            for row, runs in spans(body, rows, marked).items():
                highlights[len(lines) + row] = runs
        lines.extend((style, s) for s in rows)

    for index, turn in enumerate(view["turns"], 1):
        starts.append(len(lines))
        if turn["branch"] != previous:
            previous = turn["branch"]
            lines.append((GOLD, "⑂  " + branches.get(previous, "Ветка")))
        mark = " ★" if any(n.get("insight") for n in notes[turn["id"]]) else ""
        lines.append((ACCENT, f"ВЫ  /  {index:02}{mark}  " + "─" * max(0, width - 10 - len(mark))))
        message(turn, "question", TITLE)
        energy = turn.get("energy")
        duration = energy.get("seconds") if isinstance(energy, dict) else None
        model = (turn.get("model") or "Ответ").split(":", 1)[-1]
        if "replyThinking" in turn:
            model += "  ·  Обдумать" if turn["replyThinking"] else "  ·  Сразу"
        timing = f"  ·  {duration:.1f} с" if isinstance(duration, (float, int)) else ""
        lines.append((MUTE, f"↳ {model}{timing}"))
        message(turn, "answer", BASE)
        if forks[turn["id"]]:
            names = " · ".join(forks[turn["id"]])
            lines.append((GOLD, "⑂ b Ветки · " + names))
        for note in notes[turn["id"]]:
            style = GOLD if note.get("insight") else marker_of(note)
            lines.extend((style, s) for s in render(note_label(note), width))
        lines.append((BASE, ""))
    return lines, starts


def header_row(entry):
    row = entry["item"]
    arrow = "▾ " if entry["expanded"] else "▸ " if entry["children"] else "  "
    star = "★ " if row.get("insights") else ""
    if entry["depth"]:
        indent = "  " * min(5, entry["depth"])
        return indent + (arrow if entry["children"] else "↳ ") + star + row["title"]
    date = row.get("createdAt", 0)
    try:
        stamp = datetime.fromtimestamp(date / 1000).strftime("%d.%m") if date else "     "
    except (ValueError, OSError, OverflowError):
        stamp = "     "
    return f"{arrow}{stamp} {star}{row['label']}"


def window(index, height, length):
    return min(max(0, index - height // 2), max(0, length - height))


def help_screen(guide, h, w, put):
    width = min(w - 4, 86)
    x = (w - width) // 2
    title = PAGES[guide.topic][0]
    put(0, x, f"СПРАВКА   {guide.topic+1}/{len(PAGES)}   {title}", ACCENT)
    put(1, x, "─" * width, MUTE)
    labels = "   ".join(f"{i} {name}" for i, (name, _) in enumerate(PAGES, 1))
    put(2, x, labels if cells(labels) <= width else "← → Разделы   1–5 Выбрать раздел", TITLE)
    for y, (heading, line) in enumerate(guide.lines(width, h - 6), 4):
        put(y, x, line, GOLD if heading else BASE)
    put(h - 2, x, "─" * width, MUTE)
    put(h - 1, x, "Esc Назад   ↑↓ Прокрутка   ← → Разделы" if width < 60 else
        "← → Разделы    ↑↓ Прокрутка    PgUp / PgDn    Esc Назад", ACCENT)


def selection_screen(app, x, width, put):
    selection = app.selection
    current = "Ответ" if selection.side == "answer" else "Вопрос"
    other = "вопрос" if selection.side == "answer" else "ответ"
    put(3, x, f"{current} {app.selected()+1:02} · Tab → {other} · Исходник", GOLD, width)
    app.selection_width, app.selection_height = width, app.page
    cursor = None
    for y, (line, start, end, col) in enumerate(selection.viewport(width, app.page), 5):
        put(y, x, line)
        if end > start:
            put(y, x + start, clip(line, end)[len(clip(line, start)):], SELECT)
        if col is not None:
            cursor = y, x + col
    return cursor


def draw(app, screen, colors):
    h, w = screen.getmaxyx()
    screen.erase()

    def put(y, x, text, style=BASE, width=None):
        n = w - x - 1
        if width is not None:
            n = min(n, width)
        if 0 <= y < h and n > 0:
            try:
                screen.addstr(y, x, clip(safe(text[:n * 3]), n), colors[style])
            except curses.error:
                pass

    if w < 40 or h < 12:
        put(0, 0, "Kepos · нужно окно от 40 × 12", WARN)
        screen.refresh()
        return
    if app.guide:
        help_screen(app.guide, h, w, put)
        try:
            curses.curs_set(0)
        except curses.error:
            pass
        screen.refresh()
        return
    sidebar = app.focus == "list"
    wide = w >= 88
    show_list = sidebar or wide
    left = min(38, w // 3) if wide else w
    x = left + 2 if wide else 2
    width = w - x - 2
    battery = app.battery.summary()
    put(0, 2, "K E P O S", ACCENT)
    put(0, 14, app.client.name, MUTE, w - len(battery) - 18)
    put(0, w - len(battery) - 2, battery, GOLD)
    put(1, 0, "─" * w, MUTE)
    if show_list and not app.menu:
        put(2, 2, f"{app.filter_title()}  ·  {len(app.rows)}", ACCENT if sidebar else TITLE, left - 3)
        count = h - 8
        start = window(app.index, count, len(app.entries))
        for i, row in enumerate(app.entries[start:start + count], start):
            current = row["id"] == app.view.get("id") and row["branch"] == app.view["branch"]
            style = SELECT if sidebar and i == app.index else ACCENT if current else BASE
            put(4 + i - start, 1, header_row(row), style, left - 2)
        if not app.rows:
            put(4, 2, "Нет бесед", MUTE, left - 3)
        put(h - 4, 2, "→ Ветки  ← Свернуть  b Дерево", MUTE, left - 3)
    if wide and not app.menu:
        for i in range(2, h - 2):
            put(i, left - 1, "│", MUTE)

    cursor = None
    if (not sidebar or wide) and not app.menu:
        put(2, x, app.title(), TITLE, width)
        editor = app.edit is not None
        bottom = h - 5
        if editor:
            rows, (cy, cx) = editor_lines(app.text, app.cursor, width - 3)
            visible = min(len(rows), max(1, min(6, h // 4)))
            first = window(cy, visible, len(rows))
            bottom -= visible
            for i, line in enumerate(rows[first:first + visible]):
                put(bottom + 2 + i, x + 2, line, TITLE)
            put(bottom + 2, x, "›", ACCENT)
            cursor = (bottom + 2 + cy - first, x + 2 + cx)
        app.page = max(1, bottom - 4)
        if app.selection:
            position = selection_screen(app, x, width, put)
            if not editor:
                cursor = position
        else:
            app.layout(width)
            put(3, x, app.subtitle(), GOLD, width)
            for i, (style, line) in enumerate(app.lines[app.top:app.top + app.page]):
                if app.starts and app.starts[app.selected()] == app.top + i:
                    put(5 + i, x - 1, "›", ACCENT)
                put(5 + i, x, line, style, width)
                for start, end, marker in app.highlights.get(app.top + i, ()):
                    put(5 + i, x + start, clip(line, end)[len(clip(line, start)):], marker)
        if not app.selection and not app.lines:
            for i, (line, style) in enumerate([
                ("Начните с вопроса", TITLE), ("Enter  Написать     m  Модель", ACCENT),
                ("?  Справка    Tab  История    /  Поиск", MUTE)
            ]):
                if i < app.page:
                    put(5 + i, x, line, style, width)
        label = app.edit[0] if editor else app.model_label() + "  ·  " + LENGTHS[app.length]
        put(bottom + 1, x, "─ " + label + " " + "─" * width, ACCENT if editor else MUTE, width)
        if not editor:
            if app.selection:
                marked = app.selection.selecting
                put(h - 3, x, "Пробел · сбросить начало" if marked else "Пробел · начало   Enter · слово", TITLE, width)
            elif app.pending:
                put(h - 3, x, "↑↓ Читать    End Вернуться к ответу", MUTE, width)
            else:
                put(h - 3, x, "›  " + (app.draft() or "Enter  Написать сообщение"), TITLE, width)

    if app.menu:
        title, items, selected, _, kind = app.menu
        cursor = None
        mw = min(w - 2, 92)
        mx = (w - mw) // 2
        count = min(h - 7, len(items))
        my = max(2, (h - count - 4) // 2)
        start = window(selected, count, len(items))
        for y in range(my + 1, my + count + 3):
            put(y, mx, "│", MUTE)
            put(y, mx + mw - 1, "│", MUTE)
        put(my, mx, "┌" + "─" * (mw - 2) + "┐", MUTE)
        put(my + 1, mx + 2, f"{title}   {selected + 1}/{len(items)}", ACCENT, mw - 4)
        for i, (line, value) in enumerate(items[start:start + count], start):
            y = my + 2 + i - start
            prefix = "› " if i == selected else "  "
            if kind == "color":
                put(y, mx + 2, prefix + str(i + 1) + " ●", value)
                put(y, mx + 8, line, SELECT if i == selected else BASE, mw - 10)
            else:
                put(y, mx + 2, prefix + line, SELECT if i == selected else BASE, mw - 4)
        footer = {"notes": "Enter К тексту  → Ответить  Esc Назад",
                  "color": "1–9 или Enter · выбрать  Esc Назад"}.get(kind, "↑↓ Выбор  Enter Открыть  Esc Назад")
        put(my + count + 2, mx + 2, footer, MUTE, mw - 4)
        put(my + count + 3, mx, "└" + "─" * (mw - 2) + "┘", MUTE)
    else:
        put(h - 2, 2, app.status(), WARN if app.error else ACCENT)
        put(h - 1, 2, app.hint(), MUTE)
    try:
        curses.curs_set(int(bool(cursor)))
    except curses.error:
        pass
    if cursor:
        screen.move(*cursor)
    screen.refresh()
