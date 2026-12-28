"""Terminal layout. Use the user's background, strip control bytes, fit by cells."""
from collections import defaultdict
import curses
from datetime import datetime
import unicodedata

from .library import LENGTHS

BASE, MUTE, ACCENT, GOLD, TITLE, SELECT, WARN = range(7)


def palette():
    colors = [0, curses.A_DIM, curses.A_BOLD, curses.A_BOLD, curses.A_BOLD,
              curses.A_REVERSE | curses.A_BOLD, curses.A_BOLD]
    if curses.has_colors():
        try:
            curses.use_default_colors()
            for index, color in [(ACCENT, curses.COLOR_CYAN), (GOLD, curses.COLOR_YELLOW),
                                 (WARN, curses.COLOR_RED)]:
                curses.init_pair(index, color, -1)
                colors[index] = curses.color_pair(index) | curses.A_BOLD
        except curses.error:
            pass
    return colors


def safe(text):
    return "".join(c if c.isprintable() else " " for c in text)


def size(c):
    if ord(c) < 0x300:
        return 1
    if unicodedata.combining(c):
        return 0
    return 2 if unicodedata.east_asian_width(c) in "WF" else 1


def cells(text):
    return sum(map(size, text))


def clip(text, width):
    used = 0
    for i, char in enumerate(text):
        used += size(char)
        if used > width:
            return text[:i]
    return text


def wrap(text, width):
    """Wrap Latin/Cyrillic at spaces and long unbroken words at cell boundaries."""
    for raw in text.split("\n"):
        line = safe(raw.expandtabs(4))
        start = 0
        while len(line) - start > width // 2:
            chunk = clip(line[start:start + width + 1], width)
            if start + len(chunk) == len(line):
                break
            space = chunk.rfind(" ")
            cut = space + 1 if space > width // 2 else len(chunk)
            yield chunk[:cut].rstrip()
            start += cut
        yield line[start:]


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


def transcript(view, width):
    notes = defaultdict(list)
    for note in view["notes"]:
        notes[note["at"]].append(note)
    branches = {b["id"]: b["title"] for b in view["branches"]}
    previous = "root"
    lines, starts = [], []
    for index, turn in enumerate(view["turns"], 1):
        starts.append(len(lines))
        if turn["branch"] != previous:
            previous = turn["branch"]
            lines.append((GOLD, "⑂  " + branches.get(previous, "Ветка")))
        mark = " ★" if any(n.get("insight") for n in notes[turn["id"]]) else ""
        lines.append((ACCENT, f"ВЫ  /  {index:02}{mark}  " + "─" * max(0, width - 10 - len(mark))))
        lines.extend((TITLE, s) for s in wrap(turn["question"], width))
        energy = turn.get("energy")
        duration = energy.get("seconds") if isinstance(energy, dict) else None
        model = (turn.get("model") or "Ответ").split(":", 1)[-1]
        if "replyThinking" in turn:
            model += "  ·  Обдумать" if turn["replyThinking"] else "  ·  Сразу"
        timing = f"  ·  {duration:.1f} с" if isinstance(duration, (float, int)) else ""
        lines.append((MUTE, f"↳ {model}{timing}"))
        lines.extend((BASE, s) for s in wrap(turn["answer"], width))
        for note in notes[turn["id"]]:
            marker = "★ " if note.get("insight") else "✎ "
            lines.extend((GOLD, s) for s in wrap(marker + note["text"], width))
        lines.append((BASE, ""))
    return lines, starts


def header_row(row):
    date = row.get("createdAt", 0)
    try:
        stamp = datetime.fromtimestamp(date / 1000).strftime("%d.%m") if date else "     "
    except (ValueError, OSError, OverflowError):
        stamp = "     "
    star = "★" if row.get("insights") else " "
    branch = "⑂ " if row.get("branches") else ""
    return f"{stamp} {star} {branch}{row['label']}"


def window(index, height, length):
    return min(max(0, index - height // 2), max(0, length - height))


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
        start = window(app.index, count, len(app.rows))
        for i, row in enumerate(app.rows[start:start + count], start):
            current = row["id"] == app.view.get("id")
            style = SELECT if sidebar and i == app.index else ACCENT if current else BASE
            put(4 + i - start, 1, header_row(row), style, left - 2)
        if not app.rows:
            put(4, 2, "Нет бесед", MUTE, left - 3)
        put(h - 4, 2, "n Новая   / Найти   t Фильтр", MUTE, left - 3)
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
        app.layout(width)
        put(3, x, app.subtitle(), GOLD, width)
        for i, (style, line) in enumerate(app.lines[app.top:app.top + app.page]):
            if app.starts and app.starts[app.selected()] == app.top + i:
                put(5 + i, x - 1, "›", ACCENT)
            put(5 + i, x, line, style, width)
        if not app.lines:
            for i, (line, style) in enumerate([
                ("Начните с вопроса", TITLE), ("Enter  Написать     m  Модель", ACCENT),
                ("Tab  История     /  Поиск     ?  Действия", MUTE)
            ]):
                if i < app.page:
                    put(5 + i, x, line, style, width)
        label = app.edit[0] if editor else app.model_label() + "  ·  " + LENGTHS[app.length]
        put(bottom + 1, x, "─ " + label + " " + "─" * width, ACCENT if editor else MUTE, width)
        if not editor:
            if app.pending:
                put(h - 3, x, "↑↓ Читать    End Вернуться к ответу", MUTE, width)
            else:
                put(h - 3, x, "›  " + (app.draft() or "Enter  Написать сообщение"), TITLE, width)

    if app.menu:
        title, items, selected, _ = app.menu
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
        for i, (line, _) in enumerate(items[start:start + count], start):
            put(my + 2 + i - start, mx + 2, ("› " if i == selected else "  ") + line,
                SELECT if i == selected else BASE, mw - 4)
        put(my + count + 2, mx + 2, "↑↓ Выбор    Enter Открыть    Esc Назад", MUTE, mw - 4)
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
