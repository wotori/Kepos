"""Terminal layout. Use the user's background, strip control bytes, fit by cells."""
from collections import defaultdict
import curses

from . import jobs, library_view, map_view, mathtext
from .highlights import MARKERS, marker_of, message_rows
from .i18n import tr
from .library import LENGTHS
from .library_view import header_row
from .text import cells, clip, safe, size, wrap
from .ui import ACCENT, BASE, GOLD, MUTE, SELECT, TITLE, WARN, bar, fit, hints, palette, window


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
        return prefix + "● " + tr(MARKERS[marker]) + " · " + note["text"]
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
        marked = [n for n in notes[turn["id"]] if n.get("side") == side]
        rows, styles = message_rows(turn[side], width, formulas, marked)
        if highlights is not None:
            for row, runs in styles.items():
                highlights[len(lines) + row] = runs
        lines.extend((style, s) for s in rows)

    for index, turn in enumerate(view["turns"], 1):
        starts.append(len(lines))
        if turn["branch"] != previous:
            previous = turn["branch"]
            lines.append((GOLD, fit("╰─  " + branches.get(previous, tr("Ветка")), width)))
        mark = " ★" if any(n.get("insight") for n in notes[turn["id"]]) else ""
        label = tr("ВЫ  /  {:02}{}  ", index, mark)
        lines.append((ACCENT, label + "─" * max(0, width - cells(label))))
        message(turn, "question", TITLE)
        energy = turn.get("energy")
        duration = energy.get("seconds") if isinstance(energy, dict) else None
        model = (turn.get("model") or tr("Ответ")).split(":", 1)[-1]
        if "replyThinking" in turn:
            model += tr("  ·  Обдумать") if turn["replyThinking"] else tr("  ·  Сразу")
        timing = tr("  ·  {:.1f} с", duration) if isinstance(duration, (float, int)) else ""
        lines.append((MUTE, f"↳ {model}{timing}"))
        message(turn, "answer", BASE)
        if forks[turn["id"]]:
            names = " · ".join(forks[turn["id"]])
            lines.append((GOLD, fit(tr("├─ b Ветки · ") + names, width)))
        for note in notes[turn["id"]]:
            style = GOLD if note.get("insight") else marker_of(note)
            lines.extend((style, s) for s in render(note_label(note), width))
        lines.append((BASE, ""))
    return lines, starts


def help_screen(guide, h, w, put):
    width = min(w - 4, 86)
    x = (w - width) // 2
    title = tr(guide.pages[guide.topic][0])
    put(0, x, tr("СПРАВКА   {}/{}   {}", guide.topic+1, len(guide.pages), title), ACCENT)
    put(1, x, "─" * width, MUTE)
    labels = "   ".join(f"{i} {tr(name)}" for i, (name, _) in enumerate(guide.pages, 1))
    put(2, x, labels if cells(labels) <= width else tr("← → Разделы   1–5 Выбрать раздел"), TITLE)
    for y, (heading, line) in enumerate(guide.lines(width, h - 6), 4):
        put(y, x, line, GOLD if heading else BASE)
    put(h - 2, x, "─" * width, MUTE)
    put(h - 1, x, tr("Esc Назад   ↑↓ Прокрутка   ← → Разделы") if width < 60 else
        tr("← → Разделы    ↑↓ Прокрутка    PgUp / PgDn    Esc Назад"), ACCENT)


def selection_screen(app, x, width, put, first):
    selection = app.selection
    current = tr("Ответ") if selection.side == "answer" else tr("Вопрос")
    other = tr("вопрос") if selection.side == "answer" else tr("ответ")
    put(first - 2, x, tr("{} {:02} · Tab → {} · Исходник", current, app.selected()+1, other), GOLD, width)
    app.selection_width, app.selection_height = width, app.page
    cursor = None
    for y, (line, start, end, col) in enumerate(selection.viewport(width, app.page), first):
        put(y, x, line)
        if end > start:
            put(y, x + start, clip(line, end)[len(clip(line, start)):], SELECT)
        if col is not None:
            cursor = y, x + col
    return cursor


def reading(app, put, h, w):
    width = min(w - 6, 82)
    x = (w - width) // 2
    app.page = h - 4
    app.layout(width)
    total = len(app.view["turns"])
    counter = f"{app.selected()+1} / {total}" if total else ""
    put(0, x, fit(app.title(), width - len(counter) - 3), TITLE)
    put(0, x + width - len(counter), counter, MUTE)
    messages(app, put, 2, x, width)
    mode = tr("x Исходник") if app.formulas else tr("x Оформить")
    hints(put, h - 1, w, tr("d Интерфейс  {}  b Карта  ↑↓ Читать  ? Справка", mode) if app.read_only else
          tr("d Интерфейс  {}  b Карта  ↑↓ Читать  Enter Написать  ? Справка", mode))


def messages(app, put, y, x, width):
    selected = app.starts[app.selected()] if app.starts else -1
    for i, (style, line) in enumerate(app.lines[app.top:app.top + app.page]):
        if selected == app.top + i:
            put(y + i, x - 1, "›", ACCENT)
        if style == ACCENT and "─" in line:
            label, _, rule = line.partition("─")
            put(y + i, x, label, ACCENT)
            put(y + i, x + cells(label), "─" + rule, MUTE)
        else:
            put(y + i, x, line, style, width)
        for start, end, marker in app.highlights.get(app.top + i, ()):
            put(y + i, x + start, clip(line, end)[len(clip(line, start)):], marker, width - start)


def conversation(app, put, h, x, width, compact):
    first_line = 2 if compact else 5
    if not (compact and app.selection):
        put(0 if compact else 2, x, fit(app.title(), width), TITLE)
    bottom = h - 4 if app.read_only and not app.edit else h - 6
    cursor = None
    if app.edit:
        rows, (cy, cx) = editor_lines(app.text, app.cursor, width - 3)
        visible = min(len(rows), 6, h // 4, bottom - first_line + 1)
        first = window(cy, visible, len(rows))
        bottom -= visible - 1
        for i, line in enumerate(rows[first:first + visible]):
            put(bottom + 2 + i, x + 2, line, TITLE)
        put(bottom + 2, x, "›", ACCENT)
        cursor = bottom + 2 + cy - first, x + 2 + cx
    app.page = bottom - first_line + 1
    if app.selection:
        position = selection_screen(app, x, width, put, first_line)
        if not app.edit:
            cursor = position
    else:
        app.layout(width)
        if not compact:
            put(3, x, fit(app.subtitle(), width), MUTE)
        messages(app, put, first_line, x, width)
        if app.read_only and not app.edit:
            if not app.lines:
                put(first_line, x, tr("В этой ветке пока нет сообщений."), MUTE, width)
            return None
        if not app.lines and app.view.get("card"):
            card = app.view["card"]
            lines = list(wrap(card.body, width - 2))
            put(first_line, x, fit(tr("Из галереи  /  {}", card.topic), width), ACCENT)
            for i, line in enumerate(lines[:max(0, app.page - 2)]):
                put(first_line + 1 + i, x, "│", MUTE)
                put(first_line + 1 + i, x + 2, line, BASE, width - 2)
            if app.page > 1:
                put(first_line + min(len(lines)+1, app.page-1), x, fit("— " + card.source, width), MUTE)
        elif not app.lines:
            for i, (line, style) in enumerate([
                (tr("Начните с вопроса"), TITLE), (tr("Enter  Написать     m  Модель"), ACCENT),
                (tr("?  Справка    Tab  История    /  Поиск"), MUTE)
            ][:app.page]):
                put(first_line + i, x, line, style, width)
    label = app.edit[0] if app.edit else app.model_label() + "  ·  " + tr(LENGTHS[app.length])
    put(bottom + 1, x, "─" * width, MUTE)
    put(bottom + 1, x + 2, " " + fit(label, width - 5) + " ", ACCENT if app.edit else MUTE)
    if not app.edit:
        if app.selection:
            marked = app.selection.selecting
            prompt = tr("Пробел · сбросить начало") if marked else tr("Пробел · начало   Enter · слово")
        elif app.pending:
            prompt = tr("↑↓ Читать    End Вернуться к ответу")
        else:
            prompt = app.draft() or tr("Enter  Написать сообщение")
        put(h - 4, x, "›", ACCENT)
        put(h - 4, x + 2, fit(prompt, width - 2), TITLE if app.draft() else BASE)
    return cursor


def workspace(app, put, h, w):
    sidebar = app.focus == "list"
    if app.reading and not (sidebar or app.menu or app.edit or app.selection or app.busy or app.message):
        reading(app, put, h, w)
        return
    compact = h < 17 and not sidebar and not app.menu
    split = None
    if not compact:
        if not app.menu and w >= (78 if sidebar else 96):
            split = min(39, max(33, w // 3))
        battery = app.battery.summary()
        put(0, 2, "K E P O S", ACCENT)
        put(0, 13, "╱", MUTE)
        right = w - cells(battery) - 2
        if right >= 45 and not (app.edit or app.menu or app.selection or app.busy):
            right -= 10
            put(0, right, "y RU/ZH", MUTE)
        put(0, 16, fit(app.client.name, right - 18), BASE)
        put(0, w - cells(battery) - 2, battery, GOLD)
    bar(put, 1, w, split)
    if app.menu:
        if app.menu[4] == "jobs":
            jobs.draw(app, put, h, w)
        else:
            menu(app.menu, put, h, w)
        return

    if sidebar or split:
        library_view.sidebar(app, put, h, split or w)
    if split:
        for i in range(2, h - 3):
            put(i, split, "│", MUTE)
    x = split + 3 if split else 2
    width = w - x - 2
    cursor = None
    if sidebar:
        if split and app.entries:
            library_view.overview(app, put, h, x, width)
    else:
        cursor = conversation(app, put, h, x, width, compact)

    bar(put, h - 3, w)
    if split:
        put(h - 3, split, "┴", MUTE)
    if app.busy or app.message:
        put(h - 2, 2, fit(app.status(), w - 4), WARN if app.error else ACCENT)
    elif sidebar and w < 50:
        hints(put, h - 2, w, tr("↑↓ Выбор  Enter Открыть  b Карта"))
    else:
        hints(put, h - 2, w, app.status())
    hints(put, h - 1, w, app.hint())
    return cursor


def menu(state, put, h, w):
    title, items, selected, _, kind = state
    mw = min(w - 2, 46 if kind == "color" else 86)
    mx = (w - mw) // 2
    count = min(h - 7, len(items))
    my = max(2, (h - count - 4) // 2)
    start = window(selected, count, len(items))
    for y in range(my + 1, my + count + 3):
        put(y, mx, "│", MUTE)
        put(y, mx + mw - 1, "│", MUTE)
    put(my, mx, "╭" + "─" * (mw - 2) + "╮", MUTE)
    count_label = f"{selected + 1}/{len(items)}"
    put(my + 1, mx + 2, fit(title, mw - len(count_label) - 6), ACCENT)
    put(my + 1, mx + mw - 2 - len(count_label), count_label, MUTE)
    for i, (line, value) in enumerate(items[start:start + count], start):
        y = my + 2 + i - start
        prefix = "› " if i == selected else "  "
        if kind == "color":
            put(y, mx + 2, prefix + str(i + 1) + " ●", value)
            put(y, mx + 8, line, SELECT if i == selected else BASE, mw - 10)
        else:
            put(y, mx + 2, prefix + fit(line, mw - 6), SELECT if i == selected else BASE)
    footer = {"notes": tr("Enter К тексту  → Ответить  Esc Назад"),
              "color": tr("1–9 или Enter · выбрать  Esc Назад")}.get(kind, tr("↑↓ Выбор  Enter Открыть  Esc Назад"))
    put(my + count + 2, mx + 2, footer, MUTE, mw - 4)
    put(my + count + 3, mx, "╰" + "─" * (mw - 2) + "╯", MUTE)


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
        put(0, 0, tr("Kepos · нужно окно от 40 × 12"), WARN)
        screen.refresh()
        return
    cursor = None
    if app.guide:
        help_screen(app.guide, h, w, put)
    elif app.map:
        map_view.draw(app.map, h, w, put)
    else:
        cursor = workspace(app, put, h, w)
    try:
        curses.curs_set(int(bool(cursor)))
    except curses.error:
        pass
    if cursor:
        screen.move(*cursor)
    screen.refresh()
