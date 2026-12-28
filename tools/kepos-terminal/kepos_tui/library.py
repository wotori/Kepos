"""Pure projections for the library and question tree. IDs always come from Kepos."""
from collections import Counter, defaultdict
from dataclasses import dataclass
from typing import Optional, Tuple


LENGTHS = {"auto": "Авто", "short": "Кратко", "medium": "Средне", "detailed": "Подробно"}


def model_choices(catalog, snapshot):
    loaded = {row["id"] for row in snapshot["rows"]}
    choices = []
    for model in catalog["models"]:
        if model.get("load"):  # launch-only GGUF entries belong to the desktop UI
            continue
        key = model["id"]
        ready = ("llama" if key.startswith("llama:") else key) in loaded
        choices.append((key, model["name"], ready))
    return sorted(choices, key=lambda row: not row[2])


def filters(chat):
    yield ("Все", "")
    if chat.get("insights"):
        yield ("★ Инсайты", "")
    if chat.get("project"):
        yield ("Проект", chat["project"])
    for kind, field in (("Занятие", "goals"), ("Область", "areas")):
        for name in chat.get("directions", {}).get(field, []):
            yield kind, name
    for kind, field in (("Категория", "categories"), ("Тип", "types"), ("Тег", "tags")):
        for name in chat.get("labels", {}).get(field, []):
            yield kind, name


def filter_list(chats, projects):
    counts = Counter(key for chat in chats for key in set(filters(chat)))
    order = ["Все", "★ Инсайты", "Проект", "Занятие", "Область", "Категория", "Тип", "Тег"]
    names = {p["id"]: p["name"] for p in projects}
    rows = []
    for kind, value in sorted(counts, key=lambda key: (order.index(key[0]), key[1].casefold())):
        label = kind
        if value:
            label += "  /  " + (names.get(value, value) if kind == "Проект" else value)
        rows.append((f"{label}  ·  {counts[kind, value]}", (kind, value)))
    return rows


def directions(chat, value):
    if not value.strip():
        return None  # restore automatic classification
    areas = [part.strip() for part in value.split(",") if part.strip()]
    return {"areas": areas, "goals": chat.get("directions", {}).get("goals", [])}


def anchor(turn):
    # Server lengths count UTF-16 code units. Don't split a surrogate pair.
    quote = turn["question"].encode("utf-16-le")[:4000].decode("utf-16-le", "ignore")
    return {"at": turn["id"], "quote": quote, "side": "question", "start": 0}


@dataclass(frozen=True)
class Node:
    key: Tuple[str, Optional[str]]
    parent: Optional[Tuple[str, Optional[str]]]
    rail: str
    title: str
    number: int  # question number on the chat path, or own turn count on a branch
    children: bool
    insights: int = 0
    notes: int = 0

    @property
    def is_branch(self):
        return self.key[1] is None

    @property
    def mark(self):
        return "★" if self.insights else "✎" if self.notes else ""


def tree_nodes(graph, folded=(), forks_only=False):
    """Derive rails from actual source turns, independent of sidebar folders."""
    by_branch, children = defaultdict(list), defaultdict(list)
    for turn in graph["turns"]:
        by_branch[turn["branch"]].append(turn)
    for branch in graph["branches"]:
        children[branch["at"]].append(branch)
    rows = []

    def edge(last):
        return "╰─ " if last else "├─ "

    def continuation(last):
        return "   " if last else "│  "

    def walk(branch, title, parent=None, offset=0, prefix="", last=True):
        key = branch, None
        own = by_branch[branch]
        turns = [(i, t) for i, t in enumerate(own, offset + 1)
                 if not forks_only or children[t["id"]]]
        rail = prefix + edge(last) if parent else ""
        rows.append(Node(key, parent, rail, title, len(own), bool(turns)))
        if branch in folded:
            return
        indent = prefix + continuation(last) if parent else ""
        for index, (number, turn) in enumerate(turns):
            end = index == len(turns) - 1
            ref = branch, turn["id"]
            forks = children[turn["id"]]
            rows.append(Node(ref, key, indent + edge(end), turn["question"], number,
                             bool(forks), turn.get("insights", 0), turn.get("notes", 0)))
            for i, fork in enumerate(forks):
                walk(fork["id"], fork["title"], ref, number,
                     indent + continuation(end), i == len(forks) - 1)

    walk("root", graph["title"])
    return rows


def tree_rows(graph, current):
    """Plain-text projection for callers without an interactive viewport."""
    rows = []
    for node in tree_nodes(graph):
        marker = "●" if node.key[0] == current else "○"
        head = marker if node.is_branch else f"{node.number:02} {node.mark}".rstrip()
        rows.append((node.rail + head + " " + node.title, node.key))
    return rows


def sidebar_rows(chats, expanded, reveal=None):
    """Project the library by folder. The question tree uses the actual fork instead."""
    rows = []
    for chat in chats:
        cid = chat["id"]
        branches = chat.get("branches") or []
        children = defaultdict(list)
        parent = {}
        for branch in branches:
            bid = branch["id"]
            parent[bid] = branch.get("folder") or branch["parent"]
            children[parent[bid]].append(branch)
        if reveal and cid == reveal[0]:
            bid = reveal[1]
            seen = set()
            while bid in parent and bid not in seen:
                seen.add(bid)
                bid = parent[bid]
                expanded.add((cid, bid))

        def add(branch, depth):
            bid = branch["id"] if branch else "root"
            opened = bool(children[bid]) and (cid, bid) in expanded
            rows.append({"id": cid, "branch": bid, "depth": depth,
                         "parent": parent.get(bid), "expanded": opened,
                         "children": len(children[bid]), "item": branch or chat})
            if opened:
                for child in children[bid]:
                    add(child, depth + 1)

        add(None, 0)
    return rows
