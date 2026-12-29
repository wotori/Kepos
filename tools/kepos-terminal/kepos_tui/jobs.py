"""Read-only projection of the web host's last saved queue snapshot."""
from datetime import datetime
from itertools import islice

from .client import Problem
from .i18n import tr
from .text import safe, wrap
from .ui import ACCENT, BASE, GOLD, MUTE, SELECT, TITLE, WARN, fit, hints, window

STATES = {
    "running": ("В работе", ACCENT), "queued": ("В очереди", ACCENT),
    "unknown": ("Неясно", GOLD), "paused": ("Пауза", GOLD),
    "completed": ("Готово", BASE), "needs_input": ("Нужен ввод", GOLD),
    "failed": ("Ошибка", WARN), "cancelled": ("Отменено", MUTE),
}


def rows(data):
    items = data.get("jobs")
    if not isinstance(items, list):
        raise Problem(tr("Не удалось прочитать журнал заданий."))
    result = []
    for job in items:
        if (not isinstance(job, dict) or job.get("state") not in STATES
                or not isinstance(job.get("question"), str) or type(job.get("updatedAt")) is not int):
            raise Problem(tr("Неверный формат задания. Обновите журнал."))
        result.append((" ".join(safe(job["question"]).split()), job))
    # Keep the host's queue order. A later update need not change FIFO priority.
    return result or [(tr("В журнале пока нет заданий."), None)]


def target(job):
    if job:
        keys = job.get("id"), job.get("branch"), job.get("turn")
        if all(isinstance(value, str) and value.strip() for value in keys):
            return keys


def timestamp(job):
    try:
        return datetime.fromtimestamp(job["updatedAt"] / 1000).strftime("%d.%m %H:%M")
    except (ValueError, OverflowError, OSError):
        return "—"


def draw(app, put, h, w):
    title, items, selected, _, _ = app.menu
    question, current = items[selected]
    width = min(w - 4, 86)
    x = (w - width) // 2
    put(2, x, title, ACCENT)
    put(3, x, tr("Снимок · веб-хост мог остановиться"), GOLD)
    open_hint = tr("Enter Ответ  ") if target(current) else ""
    hints(put, h - 1, w, tr("u Обновить  ") + open_hint + tr("Esc Назад"))
    if not current:
        put(5, x, question, BASE)
        return

    counter = f"{selected + 1}/{len(items)}"
    put(2, x + width - len(counter), counter, MUTE)
    preview = min(5, h // 6)
    app.page = h - preview - 7
    start = window(selected, app.page, len(items))
    show_time = width >= 62
    for i, (text, job) in enumerate(items[start:start + app.page], start):
        y = 4 + i - start
        label, style = STATES[job["state"]]
        put(y, x, "› " if i == selected else "  ", ACCENT)
        put(y, x + 2, tr(label), style)
        put(y, x + 14, fit(text, width - (27 if show_time else 14)), SELECT if i == selected else BASE)
        if show_time:
            put(y, x + width - 11, timestamp(job), MUTE)

    y = 4 + app.page
    put(y, x, "─" * width, MUTE)
    mode = tr("Агент") if current.get("mode") == "agent" else tr("Чат")
    detail = f"{timestamp(current)}  ·  {mode}  ·  {current.get('model', '')}"
    put(y + 1, x, fit(detail, width), MUTE)
    lines = list(islice(wrap(question, width), preview + 1))
    for i, line in enumerate(lines[:preview]):
        if i == preview - 1 and len(lines) > preview:
            line = fit(line, width - 1).rstrip("…") + "…"
        put(y + 2 + i, x, line, TITLE)
