"""Browse the existing library snapshot. Cursor movement never fetches a chat."""
from datetime import datetime

from . import crown
from .i18n import tr
from .text import cells
from .ui import ACCENT, BASE, GOLD, MUTE, SELECT, TITLE, fit, window


def stamp(chat):
    date = chat.get("createdAt")
    if not date:
        return ""
    try:
        label = datetime.fromtimestamp(date / 1000).strftime("%d.%m")
    except (ValueError, TypeError, OSError, OverflowError):
        return ""
    return ("≈" if chat.get("estimatedDate") else "") + label


def disclosure(entry):
    if entry["children"]:
        return "▾" if entry["expanded"] else "▸"
    return "↳" if entry["depth"] else " "


def header_row(entry):
    return disclosure(entry) + " " + entry["item"]["title" if entry["depth"] else "label"]


def sidebar(app, put, h, width):
    active = app.focus == "list"
    count = str(len(app.rows))
    put(2, 2, fit(app.filter_title(), width - len(count) - 6), ACCENT if active else TITLE)
    put(2, width - len(count) - 2, count, MUTE)
    height = h - 7
    first = window(app.index, height, len(app.entries))
    for offset, entry in enumerate(app.entries[first:first + height]):
        y = 4 + offset
        item = entry["item"]
        selected = active and first + offset == app.index
        current = (entry["id"], entry["branch"]) == app.draft_key()
        if selected and not entry["children"]:
            put(y, 1, "›", ACCENT)
        x = 2 + min(entry["depth"], 4) * 2
        heading = header_row(entry)
        put(y, x, heading[0], ACCENT if selected or current else MUTE)
        x += 2
        right = width - 2
        if not entry["depth"]:
            date = stamp(item)
            if date:
                right -= len(date)
                put(y, right, date, MUTE)
                right -= 1
        if item.get("insights"):
            put(y, right - 1, "★", GOLD)
            right -= 2
        ink = SELECT if selected else ACCENT if current else BASE
        put(y, x, fit(heading[2:], right - x), ink)
    if not app.entries:
        put(4, 2, tr("Нет бесед") if not app.chats else tr("Нет совпадений"), MUTE, width - 3)
        empty = tr("u  Обновить историю") if app.read_only else tr("n  Начать беседу")
        put(5, 2, empty if not app.chats else tr("t  Сменить фильтр"), ACCENT, width - 3)


def overview(app, put, h, x, width):
    entry = app.entries[app.index]
    chat = next(c for c in app.rows if c["id"] == entry["id"])
    branches = chat.get("branches") or []
    put(2, x, fit(chat["label"], width), TITLE)
    tags = [p["name"] for p in app.projects if p["id"] == chat.get("project")]
    tags.extend("#" + a for a in chat.get("directions", {}).get("areas", []))
    put(3, x, fit("  ·  ".join(tags), width), MUTE)
    summary = tr("Вопросы {}   Ветки {}", chat.get('questions', '—'), len(branches)+1)
    put(5, x, summary, BASE)
    if chat.get("insights"):
        put(5, x + cells(summary) + 3, f"★ {chat['insights']}", GOLD)
    height = h - 12
    if height > 0:
        names = {b["id"]: b["title"] for b in branches}
        names["root"] = tr("Основная линия")
        rows = crown.lines(chat, min(38, width // 2))
        selected = next((i for i, (bid, _) in enumerate(rows) if bid == entry["branch"]), 0)
        first = window(selected, height, len(rows))
        inset = max((cells(rail) for _, rail in rows), default=0) + 3
        for offset, (bid, rail) in enumerate(rows[first:first + height]):
            y = 7 + offset
            chosen = bid == entry["branch"]
            put(y, x, rail, ACCENT if chosen else BASE, inset - 2)
            put(y, x + inset, fit(names[bid], width - inset), TITLE if chosen else MUTE)
        if len(rows) > height:
            put(h - 5, x, tr("Ещё веток · {}", len(rows) - height), MUTE)
    if height > 0 and branches:
        put(h - 4, x, tr("○ Вопрос   ● Развилка   ◇ Пустая ветка"), MUTE, width)
