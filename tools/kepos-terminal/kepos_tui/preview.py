"""Read-only, cell-wrapped previews from the already loaded Kepos question graph."""
from itertools import islice

from . import markdown
from .highlights import marker_of
from .text import cells, clip, safe


def lines(graph, branch_id, turn_id, width, offset=0):
    """Return styled rows for a branch header or a single question on that branch."""
    if width <= 0:
        return []
    rows = []

    def add(style, text):
        rows.append((style, clip(safe(text), width)))

    def heading(text):
        if rows:
            add("base", "")
        add("accent", text)

    def excerpt(style, text, prefix="", limit=3):
        # A wide glyph needs at least two cells to advance the line wrapper.
        space = max(2, width - cells(prefix))
        rendered = markdown.render(text.strip("\r\n"), space, {}, mono=True)
        parts = [line for line, _ in islice(rendered, limit + 1)]
        for index, line in enumerate(parts[:limit]):
            if index == limit - 1 and len(parts) > limit:
                line = clip(line, space - 1).rstrip() + "…"
            add(style, (prefix if not index else " " * cells(prefix)) + line)

    turns = [t for t in graph["turns"] if t["branch"] == branch_id]
    if turn_id is None:
        branch = next((b for b in graph["branches"] if b["id"] == branch_id), None)
        if branch and branch.get("quote"):
            heading("Из вопроса" if branch.get("side") == "question" else "Из ответа")
            excerpt("title", branch["quote"], "│ ", limit=4)
        if not turns:
            add("muted", "В ветке пока нет вопросов")
            return rows
        heading(f"Вопросы в ветке · {len(turns)}")
        for index, turn in enumerate(turns[:5], offset + 1):
            excerpt("base", turn["question"], f"{index:02}  ", limit=2)
        if len(turns) > 5:
            add("muted", f"Ещё · {len(turns) - 5}")
        return rows

    turn = next((t for t in turns if t["id"] == turn_id), None)
    if not turn:
        return []
    excerpt("title", turn["question"], limit=6)
    heading("Ответ")
    if turn.get("preview"):
        excerpt("base", turn["preview"], limit=16)
    else:
        add("muted", "Нет фрагмента ответа")

    ideas = turn.get("ideas", [])
    notes = [item for item in ideas if item["kind"] == "note"]
    # The graph counts replies, but includes their text only for starred replies.
    count = turn.get("notes", len(notes))
    if count:
        heading(f"Пометки · {count}")
        notes.sort(key=lambda item: not item.get("insight"))
        for note in notes[:6]:
            marker = marker_of(note)
            if note.get("insight"):
                excerpt("gold", note["text"], "★ ")
            elif marker == "note":
                excerpt("base", note["text"], "✎ ")
            else:
                excerpt(marker, note["text"], "● ")
        if count > min(6, len(notes)):
            add("muted", f"Ещё в чате · {count - min(6, len(notes))}")
    theses = [item for item in ideas if item["kind"] == "model"]
    if theses:
        heading("Тезисы модели")
        for item in theses:
            excerpt("base", item["text"], "· ")
    return rows
