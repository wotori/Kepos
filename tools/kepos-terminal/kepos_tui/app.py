"""Keyboard-owned terminal chat. Only the main thread touches curses or UI state."""
import bisect
import curses
import queue
import sys
import threading
import time
import uuid

from . import battery, display, i18n, jobs
from .client import Local, Problem, call, can_live, can_monitor, can_queue
from .guide import Guide
from .highlights import MARKERS, marker_of, message_rows
from .i18n import tr
from .library import LENGTHS, anchor, directions, filter_list, filters, model_choices, sidebar_rows
from .navigation import TreeMap, move
from .selection import Selection

EMPTY = {"turns": [], "branches": [], "notes": [], "branch": "root"}
ACTIONS = [
    ("n", "Новая беседа"), ("/", "Найти сообщение или беседу"),
    ("t", "Фильтр по проектам, областям и тегам"), ("e", "Изменить области беседы"),
    ("p", "Назначить или создать проект"), ("r", "Переименовать беседу или ветку"),
    ("b", "Карта беседы · ветки и вопросы"), ("f", "Ответвить от выбранного вопроса"),
    ("s", "Выделить текст · цвет, комментарий, инсайт, ветка"),
    ("c", "Вариант от последнего ответа"), ("g", "Вернуться в исходную ветку"),
    ("h", "Сразу / Обдумать"), ("a", "Оставить заметку"), ("*", "Записать инсайт"), ("z", "Все заметки ветки"),
    ("m", "Выбрать модель"), ("l", "Длина ответа"), ("v", "Батарея этого ноутбука"),
    ("d", "Режим чтения"), ("x", "Markdown и графики / исходный текст"),
    ("u", "Обновить историю и модели"), ("y", "Язык интерфейса"), ("q", "Выйти"),
]
ENTER = ("\r", "\n", curses.KEY_ENTER)
ESC = "\x1b"
RUSSIAN = str.maketrans("йцукенгшщзфывапролдячсмить", "qwertyuiopasdfghjklzxcvbnm")


def command(key):
    return key.lower().translate(RUSSIAN) if isinstance(key, str) else key


class App:
    def __init__(self, client, discussion=None):
        self.client = client
        self.read_only = getattr(client, "read_only", False) is True
        self.battery = battery.Battery()
        self.events = queue.Queue()
        self.busy = self.menu = self.edit = self.pending = None
        self.guide = self.selection = None
        self.map = None
        self.folds = {}
        self.selection_width, self.selection_height = 40, 6
        self.entries, self.expanded = [], set()
        self.running = True
        self.formulas = True
        self._layout_formatted = None
        self.reading = False
        self.error = False
        self.message = ""
        self.focus = "list"
        self.view = EMPTY
        self.chats, self.projects, self.rows = [], [], []
        self.filter = ("Все", "")
        self.models, self.model, self.length = [], "", "auto"
        self.can_think = self.thinking = False
        self.index = self.cursor = self.top = self.width = 0
        self.page, self.target, self.follow = 10, None, True
        self.pinned = None
        self.text, self.drafts = "", {}
        self.unconfirmed = {}
        self.base, self.starts, self.lines = [], [], []
        self.base_highlights = self.highlights = {}
        self.discussion = discussion
        if discussion:
            self.model = discussion.model
            self.focus = "chat"
            if discussion.chat:
                self.view = dict(EMPTY, id=discussion.chat, branch=discussion.branch)
            else:
                self.view = dict(EMPTY, title=discussion.card.title, card=discussion.card)
            self.drafts[self.draft_key()] = discussion.draft
            if not discussion.chat:
                self.compose()

    def work(self, title, action, done):
        """Serialise writes. On interruption the draft survives, never auto-retry."""
        assert not self.busy
        stop = threading.Event()
        self.busy = title, stop, done, time.monotonic()
        self.message, self.error = "", False

        def request(route, data=None):
            if stop.is_set():
                raise Problem(tr("Остановлено."))
            return call(self.client, route, data, lambda text: self.events.put(("delta", text)), stop)

        def worker():
            try:
                self.events.put(("done", action(request)))
            except Problem as exc:
                self.events.put(("error", str(exc)))
            except Exception:
                self.events.put(("error", tr("Не удалось выполнить операцию. Обновите историю.")))

        threading.Thread(target=worker, daemon=True).start()

    def poll(self):
        changed = False
        while not self.events.empty():
            kind, value = self.events.get_nowait()
            changed = True
            if kind == "delta":
                self.pending["answer"] += value
                continue
            _, stop, done, _ = self.busy
            self.busy = None
            if kind == "done":
                done(value)
            else:
                self.pending = None
                self.message = tr("Остановлено · u Проверить историю") if stop.is_set() else value
                self.error = not stop.is_set()
        return changed

    def request(self, route, data, done, title=None):
        self.work(title or tr("Обновление"), lambda req: req(route, data), done)

    def update_list(self, data):
        self.chats, self.projects = data["chats"], data["projects"]
        self.folds = {row["id"]: self.folds[row["id"]] for row in self.chats if row["id"] in self.folds}
        self.apply_filter(self.filter)
        if data.get("projectError"):
            self.message = tr("Не удалось загрузить список проектов.")

    def apply_filter(self, key):
        self.filter = key
        self.rows = [row for row in self.chats if key in filters(row)]
        self.rebuild_sidebar()

    def rebuild_sidebar(self, target=None):
        current = (self.view.get("id"), self.view["branch"])
        self.entries = sidebar_rows(self.rows, self.expanded, None if target else current)
        self.index = next((i for i, row in enumerate(self.entries)
                           if (row["id"], row["branch"]) == (target or current)), 0)

    def expand(self, right):
        if not self.entries:
            return
        row = self.entries[self.index]
        ref = (row["id"], row["branch"])
        if right:
            if row["expanded"]:
                self.index += 1
                return
            if not row["children"]:
                self.open(*ref)
                return
            self.expanded.add(ref)
        elif row["expanded"]:
            self.expanded.discard(ref)
        elif row["parent"]:
            ref = row["id"], row["parent"]
        self.rebuild_sidebar(ref)

    def refresh(self):
        def received(result):
            sessions, catalog, snapshot = result
            self.update_list(sessions)
            self.models = model_choices(catalog, snapshot)
            self.can_think = catalog.get("replyThinking") is True
            if not self.can_think:
                self.thinking = False
            if self.model not in [key for key, _, _ in self.models]:
                self.model = self.models[0][0] if self.models else ""
            if self.discussion and self.view.get("id") == self.discussion.chat and not self.row():
                # The conversation may have been removed from another client.
                # Never attach its pending follow-up to a fresh root.
                self.discussion.chat, self.discussion.branch = "", "root"
                card = self.discussion.card
                self.set_view(dict(EMPTY, title=card.title, card=card))
                self.message = tr("Беседа удалена. Enter откроет новый вопрос по карточке.")
            elif self.view.get("card"):
                if self.edit:
                    self.edit = self.composer_label(), self.send
            elif self.view.get("id") and self.row():
                self.open(self.view["id"], self.view["branch"], self.selected_id())
            elif not self.chats:
                self.set_view(EMPTY)
            elif not self.row():
                self.set_view(EMPTY)
                self.focus = "list"

        def load(req):
            if isinstance(self.client, Local):
                self.client.rediscover()
            sessions = req("/sessions")
            if self.read_only:
                return sessions, {"models": []}, {"rows": []}
            try:
                catalog = req("/catalog")
                if can_live(self.client) and isinstance(catalog.get("loaded"), list):
                    return sessions, catalog, {"rows": [{"id": key} for key in catalog["loaded"]]}
                return sessions, catalog, req("/memory")
            except Problem:
                # Model discovery is optional for navigating an existing library.
                return sessions, {"models": []}, {"rows": []}

        self.work(tr("Подключаюсь"), load, received)

    @property
    def actions(self):
        if self.read_only:
            return [(k, "Обновить историю" if k == "u" else label)
                    for k, label in ACTIONS if k in "/tbgzvdxuyq"]
        if can_monitor(self.client):
            return ACTIONS[:1] + [("o", "Фоновые задания веб-хоста · просмотр")] + ACTIONS[1:]
        return ACTIONS

    def show_jobs(self):
        # A manual read never starts, resumes or polls the web host's queue.
        self.menu = None
        self.work(tr("Читаю журнал заданий"),
                  lambda req: jobs.rows(req("/jobs", {"action": "list"})),
                  lambda rows: self.choose(tr("Фоновые задания"), rows, self.open_job, kind="jobs"))

    def open_job(self, job):
        chat, branch, turn = jobs.target(job)

        def load(req):
            # The web host may have created this conversation or fork since
            # the terminal loaded its sidebar. Keep the current filter.
            return req("/sessions"), req("/read", {"id": chat, "branch": branch})

        def received(result):
            sessions, view = result
            self.update_list(sessions)
            # A turn can disappear between the snapshot and the read. Never
            # fall back to another answer or a turn inherited from an ancestor.
            if (view.get("id") != chat or view.get("branch") != branch or
                    not any(t["id"] == turn and t["branch"] == branch for t in view["turns"])):
                self.message = tr("Ответ больше недоступен. Обновите журнал заданий.")
                return
            self.set_view(view, turn)

        self.work(tr("Открываю ответ"), load, received)

    def row(self):
        return next((row for row in self.chats if row["id"] == self.view.get("id")), {})

    def ref(self):
        return {"id": self.view["id"], "branch": self.view["branch"]} if self.view.get("id") else {}

    def draft_key(self):
        if self.view.get("card"):
            return None, "card"
        return self.view.get("id"), self.view["branch"]

    def draft(self):
        return self.drafts.get(self.draft_key(), "")

    def set_view(self, view, turn=None):
        self.view, self.focus = view, "chat"
        if self.discussion and self.discussion.chat == view.get("id"):
            self.discussion.branch = view["branch"]
        self.selection = None
        self.width, self.target, self.follow = 0, turn, not turn
        self.pinned = turn
        self.rebuild_sidebar()

    def open(self, chat, branch="root", turn=None):
        self.request("/read", {"id": chat, "branch": branch}, lambda view: self.set_view(view, turn),
                     tr("Открываю переписку"))

    def layout(self, width):
        if self.width != width or self._layout_formatted != self.formulas:
            # Keep the location within a long answer across resizes and reading mode.
            reflow = self.width and not self.follow and not self.target and self.starts
            if reflow:
                index = max(0, bisect.bisect_right(self.starts, self.top) - 1)
                end = self.starts[index+1] if index+1 < len(self.starts) else len(self.base)
                offset = (self.top - self.starts[index]) / max(1, end - self.starts[index])
            self.base_highlights = {}
            self.base, self.starts = display.transcript(self.view, width, self.formulas, self.base_highlights)
            self._layout_formatted = self.formulas
            self.width = width
            if reflow and index < len(self.starts):
                end = self.starts[index+1] if index+1 < len(self.starts) else len(self.base)
                self.top = self.starts[index] + int(offset * (end - self.starts[index]))
        self.lines = self.base
        self.highlights = self.base_highlights
        if self.pending:
            self.highlights = self.base_highlights.copy()
            extra = []
            for side, label, style in (
                ("question", (display.ACCENT, tr("ВЫ  /  {:02}", len(self.starts)+1)), display.TITLE),
                ("answer", (display.MUTE, "↳ " + self.model_label()), display.BASE),
            ):
                extra.append(label)
                rows, runs = message_rows(self.pending[side], width, self.formulas)
                for row, spans in runs.items():
                    self.highlights[len(self.base) + len(extra) + row] = spans
                extra.extend((style, s) for s in rows)
            self.lines = self.base + extra
        if self.target:
            index = next((i for i, t in enumerate(self.view["turns"]) if t["id"] == self.target), None)
            if index is not None:
                self.top = self.starts[index]
            self.target = None
        limit = max(0, len(self.lines) - self.page)
        self.top = limit if self.follow else min(self.top, limit)

    def selected(self):
        if self.pinned:
            return next((i for i, t in enumerate(self.view['turns']) if t['id'] == self.pinned), 0)
        if self.follow:
            return len(self.view["turns"]) - 1
        return max(0, bisect.bisect_right(self.starts, self.top) - 1)

    def selected_id(self):
        if self.view["turns"]:
            return self.view["turns"][self.selected()]["id"]

    def filter_title(self):
        kind, value = self.filter
        if kind == "Проект":
            return next((p["name"] for p in self.projects if p["id"] == value), tr("Проект"))
        return value or tr("Беседы" if kind == "Все" else kind)

    def title(self):
        root = self.row().get("label", self.view.get("title") or tr("Новая беседа"))
        branch = next((b["title"] for b in self.view["branches"] if b["id"] == self.view["branch"]), "")
        return "⑂  " + branch + "  /  " + root if branch else root

    def subtitle(self):
        row = self.row()
        items = [p["name"] for p in self.projects if p["id"] == row.get("project")]
        items.extend("#" + a for a in row.get("directions", {}).get("areas", []))
        if self.view["turns"]:
            items.insert(0, tr("Вопрос {}/{}", self.selected()+1, len(self.view['turns'])))
        return "  ·  ".join(items)

    def model_label(self):
        name = next((name for key, name, _ in self.models if key == self.model), tr("Нет модели · u Обновить"))
        if not self.can_think or not self.model:
            return name
        return name + (tr("  ·  Обдумать") if self.thinking else tr("  ·  Сразу"))

    def change_length(self, mode):
        self.length = mode
        if mode == "short" and self.thinking:
            self.thinking = False
            self.message = tr("Краткий ответ · включён режим «Сразу»")

    def status(self):
        if self.busy:
            title, _, _, start = self.busy
            return tr("{}  ·  {:.1f} с    Esc Стоп", title, time.monotonic()-start)
        if self.message:
            return self.message
        if self.edit:
            if self.edit[1] == self.send:
                if can_queue(self.client):
                    return tr("Ctrl+T/F6 В очередь    Enter Отправить    Ctrl+J Перенос    Esc Черновик")
                return tr("Enter Отправить    Ctrl+J Перенос    Esc В черновик")
            if self.edit[1] in (self.fork, self.variant):
                return tr("Enter Создать и отправить   Esc Назад")
            return tr("Enter Применить    Esc Отмена")
        if self.selection:
            return tr("Enter Действия  c Цвет  a Комментарий  * Инсайт  f Ветка")
        if self.read_only:
            if self.focus == "list":
                return tr("↑↓ Выбор  → Ветки  Enter Открыть  / Поиск  t Фильтр")
            return tr("j/k Вопросы  b Карта  g Назад по ветке  z Заметки")
        if self.focus == "list":
            return tr("↑↓ Выбор  → Ветки  b Карта  Enter Открыть  n Новая  / Поиск  t Фильтр")
        if any(b.get("variant") and b["id"] == self.view["branch"] for b in self.view["branches"]):
            return tr("g К исходной ветке    h Режим    b Карта    Enter Написать")
        return tr("j/k Вопросы  b Карта  s Выделить  a Заметка  f Форк  Enter Написать")

    def hint(self):
        if self.discussion and not self.selection:
            if self.edit and self.edit[1] == self.send:
                return tr("Esc затем q К карточке   Esc затем m Модель   Ctrl+J Перенос")
            if not self.edit:
                return tr("q К карточке  Enter Написать  b Карта  f Ветка  m Модель  ? Справка")
        if self.edit:
            return tr("F1 Справка  ←→ Курсор  Home/End  Ctrl+U Очистить")
        if self.read_only:
            return tr("? Справка  Tab Панели  : Действия  u Обновить  q Выход")
        if self.selection:
            return tr("? Справка  Esc Назад  ↑↓←→ Курсор  w Слово  Tab Ответ / вопрос")
        if self.focus == "list":
            return tr("? Справка  Tab Панели  : Действия  m Модель  u Обновить  q Выход")
        mode = tr("x Исходник") if self.formulas else tr("x Оформить")
        return tr("? Справка  Tab Панели  d Чтение  {}  m Модель  : Действия  z Заметки  q Выход", mode)

    def choose(self, title, rows, done, selected=0, kind=""):
        if not rows:
            self.message = tr("Ничего не найдено.")
            return
        self.menu = [title, rows, selected, done, kind]

    def prompt(self, label, done, default="", allow_empty=False):
        self.focus, self.edit = "chat", (label, done)
        self.allow_empty = allow_empty
        self.text, self.cursor = default, len(default)

    def composer_label(self):
        return self.model_label() + "  ·  " + tr(LENGTHS[self.length])

    def compose(self):
        self.prompt(self.composer_label(), self.send, self.draft())

    def owner_message(self, question):
        return dict(id=self.view.get("id") or "", branch=self.view["branch"], question=question,
                    model=self.model, replyLength=self.length, thinking=self.can_think and self.thinking,
                    path=[turn["id"] for turn in self.view["turns"]])

    def prepare_question(self, text):
        """Keep drafts editable. Quote the visible source only on the first turn."""
        self.drafts[self.draft_key()] = text
        card = self.view.get("card")
        if card:
            quote = "\n".join("> " + line for line in card.body.splitlines())
            text = f"{text}\n\n> {card.topic} · {card.title}\n{quote}\n> — {card.source}"
        if len(text.encode("utf-16-le")) > 16000:
            self.compose()
            self.message = tr("Лимит вопроса вместе с цитатой · 8 000 символов")
            return None
        return text

    def enqueue(self, question):
        key = self.draft_key()
        question = self.prepare_question(question)
        if question is None:
            return
        if not self.model:
            self.message = tr("На сервере нет доступных моделей. Проверьте Ollama или llama.cpp и нажмите u.")
            return
        data = self.owner_message(question)
        # A lost acknowledgement must not cause another inference on a
        # manual retry of the identical draft in this session.
        prior = self.unconfirmed.get(key)
        if not prior or prior[0] != data:
            self.unconfirmed[key] = (data, str(uuid.uuid4()))
        request_id = self.unconfirmed[key][1]

        def accepted(reply):
            self.unconfirmed.pop(key, None)
            self.drafts.pop(key, None)
            state = tr(jobs.STATES[reply["state"]][0])
            self.message = tr("{} · o Задания · терминал можно закрыть", state)

        self.request("/queue-chat", dict(data, requestId=request_id), accepted, tr("Передаю вопрос в очередь"))

    def send(self, question):
        question = self.prepare_question(question)
        if question is None:
            return
        if not self.model:
            self.message = tr("На сервере нет доступных моделей. Проверьте Ollama или llama.cpp и нажмите u.")
            return
        data = dict(self.ref(), question=question, model=self.model, replyLength=self.length)
        if getattr(self.client, "standalone", False) is True:
            data["path"] = [turn["id"] for turn in self.view["turns"]]
            data["requestId"] = str(uuid.uuid4())
        if self.can_think:
            data["replyThinking"] = self.thinking
        self.pending = dict(data, branch=self.view["branch"], answer="")
        self.follow = True

        def saved(receipt):
            self.drafts.pop(self.draft_key(), None)
            turn = {key: self.pending[key] for key in ("question", "answer", "branch", "model")}
            turn["id"] = receipt["turn"]
            if "replyThinking" in self.pending:
                turn["replyThinking"] = self.pending["replyThinking"]
            if receipt.get("energy"):
                turn["energy"] = receipt["energy"]
            self.pending = None
            origin = self.view
            if origin.get("card"):
                self.discussion.chat = receipt["id"]
                origin = EMPTY
            self.set_view(dict(origin, id=receipt["id"], turns=origin["turns"] + [turn]))
            self.request("/sessions", {}, self.update_list)

        status = tr("Отвечает общий сервер") if can_live(self.client) else tr("Модель отвечает")
        self.request("/send", data, saved, status)

    def search(self, query):
        def results(data):
            rows = [(row["label"], (row["id"], "root", None)) for row in self.chats
                    if query.casefold() in row["label"].casefold()]
            rows.extend((hit["snippet"], (hit["id"], hit["branch"], hit["turn"])) for hit in data["hits"])
            self.choose(tr("Поиск  /  ") + query, rows, lambda item: self.open(*item))
        self.request("/search", {"query": query}, results, tr("Ищу сообщения"))

    def changed(self, view):
        if view.get("id"):
            self.set_view(view, self.selected_id())
        self.request("/sessions", {}, self.update_list)

    def edit_chat(self, route, **fields):
        self.request(route, dict(self.ref(), **fields), self.changed, tr("Сохраняю"))

    def project(self, value):
        if value is None:
            def create(name):
                self.request("/projects", {"action": "create", "name": name},
                             lambda data: self.project(data["project"]["id"]))
            self.prompt(tr("Новый проект"), create)
        else:
            self.request("/projects", {"action": "move", "chat": self.view["id"], "id": value}, self.changed)

    def comment(self, source, star=False, parent=None):
        label = tr("Ответ на заметку") if parent else tr("★ Инсайт") if star else tr("Комментарий")
        def save(text):
            if len(text.encode("utf-16-le")) > 8000:
                self.prompt(label, save, text)
                self.message = tr("Сократите комментарий до 4 000 символов.")
                return
            self.edit_chat("/note", **source, text=text, insight=star, marker="note", parent=parent or "")
        self.prompt(label + " · " + source["quote"][:60], save)

    def reply(self, index):
        note = self.view["notes"][index]
        source = {k: note[k] for k in ("at", "side", "start", "quote")}
        self.comment(source, parent=note["id"])

    def thought(self, source, color=None):
        # A comment on the same passage is independent of the highlight.
        prior = next((n for n in self.view["notes"] if not n.get("parent")
                      and marker_of(n) != "note" and all(n.get(k) == v for k, v in source.items())), None)
        if not prior:
            self.edit_chat("/note", **source, marker=color or "yellow",
                           text=source["quote"], insight=color is None)
        elif color:
            self.edit_chat("/note", note=prior["id"], text=prior["text"], marker=color)
        else:
            self.edit_chat("/note", note=prior["id"], insight=not prior.get("insight"))

    def passage_action(self, key):
        try:
            source = self.selection.anchor()
        except ValueError as exc:
            self.message = str(exc)
            return
        if key == "c":
            colors = [(tr(name), code) for code, name in MARKERS.items() if code != "note"]
            self.choose(tr("Цвет выделения"), colors, lambda color: self.thought(source, color), kind="color")
        elif key == "a":
            self.comment(source)
        elif key == "*":
            self.thought(source)
        elif key == "f":
            self.prompt(tr("Первый вопрос ветки · ") + source["quote"][:60], self.fork)
        else:
            self.choose("«" + source["quote"][:50] + "»", [
                (tr("c   Выделить цветом"), "c"), (tr("a   Написать комментарий"), "a"),
                (tr("*   Поставить или снять ★"), "*"), (tr("f   Ветка от цитаты"), "f"),
            ], self.passage_action, kind="passage")

    def select_key(self, key):
        if key == ESC:
            self.selection = None
        elif key == "\t":
            self.selection.switch()
        elif key == " ":
            self.selection.mark()
        elif key in ENTER or key in ("c", "a", "*", "f"):
            self.passage_action(key)
        else:
            self.selection.move(key, self.selection_width, self.selection_height)

    def fork(self, question):
        def created(view):
            self.set_view(view)
            self.send(question)
        source = self.selection.anchor() if self.selection else anchor(self.view["turns"][self.selected()])
        if not self.model:
            self.message = tr("Сначала выберите модель · m")
            self.prompt(tr("Первый вопрос ветки"), self.fork, question)
            return
        self.request("/branch", dict(self.ref(), **source, question=question), created, tr("Создаю ветку"))

    def variant(self, question):
        source = self.view["turns"][-1]
        if self.draft().strip() and self.draft().strip() != question:
            self.message = tr("В исходной ветке есть другой черновик. Сначала сохраните его.")
            return

        def created(view):
            if not any(b.get("variant") and b["id"] == view["branch"] for b in view["branches"]):
                self.message = tr("Обновите сервер Kepos. Вопрос не отправлен.")
                return
            self.drafts[self.draft_key()] = question
            self.set_view(view)
            self.send(question)

        self.request("/branch", dict(self.ref(), at=source["id"], side="answer", start=0,
                                     quote=source["answer"][:500], question=question, variant=True),
                     created, tr("Создаю вариант"))

    def parent(self):
        branch = next((b for b in self.view["branches"] if b["id"] == self.view["branch"]), None)
        if branch:
            self.open(self.view["id"], branch["parent"])

    def tree(self):
        if self.focus == "list" and self.entries:
            entry = self.entries[self.index]
            cid, branch, at = entry["id"], entry["branch"], None
        elif self.view.get("id") and self.focus == "chat":
            cid, branch, at = self.view["id"], self.view["branch"], self.selected_id()
        else:
            self.message = tr("Выберите беседу.")
            return

        def show(data):
            self.map = TreeMap(cid, data, branch, at, self.folds.setdefault(cid, set()))
        self.request("/graph", {"id": cid, "withThoughts": True}, show)

    def action(self, key):
        if key == "q":
            self.running = False
        elif key == ":":
            self.choose(tr("Действия"), [(f"{k}    {tr(label)}", k) for k, label in self.actions], self.action)
        elif key == "y":
            choices = [(name, code) for code, name in i18n.LANGUAGES.items()]
            self.choose(tr("Язык интерфейса"), choices, self.change_language,
                        list(i18n.LANGUAGES).index(i18n.language()))
        elif key == "o":
            self.show_jobs()
        elif key == "n":
            self.set_view(EMPTY)
            self.compose()
        elif key == "/":
            self.prompt(tr("Поиск во всех сообщениях"), self.search)
        elif key == "u":
            self.refresh()
        elif key == "t":
            self.choose(tr("Библиотека"), filter_list(self.chats, self.projects), self.show_filter)
        elif key == "m":
            rows = [(("● " if ready else "  ") + name, model) for model, name, ready in self.models]
            self.choose(tr("Модель  /  ● в памяти при обновлении"), rows, lambda m: setattr(self, "model", m),
                        next((i for i, (_, key) in enumerate(rows) if key == self.model), 0))
        elif key == "l":
            self.choose(tr("Длина ответа"), [(tr(label), key) for key, label in LENGTHS.items()],
                        self.change_length, list(LENGTHS).index(self.length))
        elif key == "h":
            if not self.can_think:
                self.message = tr("Для переключения режима обновите сервер Kepos.")
            elif self.length == "short":
                self.message = tr("Обдумать · выберите длину от 1 024 токенов через l.")
            else:
                self.thinking = not self.thinking
                self.message = tr("Обдумать · для совместимых моделей") if self.thinking else tr("Сразу")
        elif key == "x":
            self.formulas = not self.formulas
            if not self.reading and not self.busy:
                self.message = tr("Markdown · x для исходника") if self.formulas else tr("Исходник · x для оформления")
        elif key == "v":
            self.show_battery()
        elif key == "b":
            self.tree()
        elif self.focus == "list" or not self.view.get("id"):
            self.message = tr("Сначала откройте беседу клавишей Enter.")
        elif key == "d":
            self.reading = not self.reading
        elif key == "p":
            self.choose(tr("Проект"), [(tr("+ Новый проект"), None), (tr("Без проекта"), "")] +
                        [(p["name"], p["id"]) for p in self.projects], self.project)
        elif key == "r":
            self.prompt(tr("Новое название"), lambda title: self.edit_chat("/rename", title=title))
        elif key == "e":
            self.prompt(tr("Области через запятую  /  пусто = авто"),
                        lambda text: self.edit_chat("/directions", value=directions(self.row(), text)),
                        ", ".join(self.row().get("directions", {}).get("areas", [])), allow_empty=True)
        elif key == "z":
            rows = [(display.note_label(n), n["at"]) for n in self.view["notes"]]
            self.choose(tr("Заметки и выделения"), rows, self.jump, kind="" if self.read_only else "notes")
        elif key == "g":
            self.parent()
        elif key == "c":
            last = self.view["turns"][-1] if self.view["turns"] else None
            if not self.can_think or not self.model:
                self.message = tr("Для сравнения нужны обновлённый сервер и выбранная модель.")
            elif not last or last["branch"] != self.view["branch"] or not last["answer"].strip():
                self.message = tr("В этой ветке пока нет своего ответа.")
            else:
                self.prompt(tr("Вариант от последнего ответа · копия в черновик"), self.variant, self.draft())
        elif not self.view["turns"]:
            self.message = tr("В этой ветке нет сообщений.")
        elif key == "s":
            turn = self.view["turns"][self.selected()]
            self.selection = Selection(turn, "answer" if turn["answer"] else "question")
        elif key == "f":
            self.prompt(tr("Новая ветка от №{}  /  первый вопрос", self.selected()+1), self.fork)
        elif key in ("a", "*"):
            self.comment(anchor(self.view["turns"][self.selected()]), key == "*")

    def change_language(self, code):
        i18n.select(code)
        # Rebuild the transcript with the same scroll anchor, drafts and filters.
        self._layout_formatted = None

    def show_battery(self):
        self.choose(tr("Батарея клиента"), [(s, None) for s in self.battery.report()], self.dismiss_battery)

    def dismiss_battery(self, _):
        self.menu = None

    def jump(self, turn):
        self.pinned = self.target = turn
        self.follow = False

    def show_filter(self, key):
        self.apply_filter(key)
        self.focus = "list"

    def insert(self, value):
        if len(self.text) + len(value) > 8000:
            self.message = tr("Лимит ввода · 8 000 символов")
            return
        self.text = self.text[:self.cursor] + value + self.text[self.cursor:]
        self.cursor += len(value)

    def edit_key(self, key):
        _, done = self.edit
        if key in ("\x14", curses.KEY_F6) and done == self.send and can_queue(self.client):
            if self.text.strip():
                self.edit = None
                self.enqueue(self.text.strip())
        elif key == ESC:
            if done == self.send:
                self.drafts[self.draft_key()] = self.text
            self.edit = None
        elif key == "\n" and done in (self.send, self.fork, self.variant):
            self.insert("\n")
        elif key in ENTER:
            if self.text.strip() or self.allow_empty:
                self.edit = None
                done(self.text.strip())
        elif key in (curses.KEY_BACKSPACE, "\x7f", "\b") and self.cursor:
            self.cursor -= 1
            self.text = self.text[:self.cursor] + self.text[self.cursor+1:]
        elif key == curses.KEY_DC:
            self.text = self.text[:self.cursor] + self.text[self.cursor+1:]
        elif key in (curses.KEY_HOME, "\x01"):
            self.cursor = 0
        elif key in (curses.KEY_END, "\x05"):
            self.cursor = len(self.text)
        elif key == curses.KEY_LEFT:
            self.cursor = max(0, self.cursor - 1)
        elif key == curses.KEY_RIGHT:
            self.cursor = min(len(self.text), self.cursor + 1)
        elif key == "\x15":
            self.text, self.cursor = "", 0
        elif isinstance(key, str) and key.isprintable():
            self.insert(key)

    def handle(self, key):
        if key == curses.KEY_RESIZE:
            return
        if self.guide:
            if not self.guide.handle(command(key)):
                self.guide = None
            return
        if key == curses.KEY_F1 or (not self.edit and key == "?"):
            kind = self.menu[4] if self.menu else ""
            if self.edit:
                topic = 3
            elif self.selection or kind == "notes":
                topic = 2
            else:
                topic = 1 if self.map else 0
            self.guide = Guide(topic, jobs=can_monitor(self.client), queue=can_queue(self.client),
                               live=can_live(self.client), reader=self.read_only)
            return
        if self.busy:
            if self.edit and self.view.get("card"):
                # The question is editable while the catalog loads. Never
                # queue a send before we can show the selected model.
                if key not in ("\r", curses.KEY_ENTER, "\x14", curses.KEY_F6):
                    self.edit_key(key)
            elif key == ESC:
                self.busy[1].set()
                self.client.close()
            elif self.pending and command(key) == "x":
                self.action("x")
            elif self.pending:
                self.scroll(key)
            return
        self.message, self.error = "", False
        if self.edit:
            self.edit_key(key)
            return
        key = command(key)
        if self.map:
            if key in ENTER:
                target = self.map
                self.map = None
                self.open(target.chat, *target.node.key)
            elif not self.map.handle(key):
                self.map = None
        elif self.menu:
            _, rows, index, done, kind = self.menu
            if kind == "jobs" and key == "u":
                self.show_jobs()
            elif kind == "jobs" and key in ENTER and not jobs.target(rows[index][1]):
                return
            elif kind == "color" and isinstance(key, str) and key in "123456789":
                self.menu = None
                done(rows[int(key) - 1][1])
            elif kind == "passage" and key in ("c", "a", "*", "f"):
                self.menu = None
                done(key)
            elif kind == "notes" and key == curses.KEY_RIGHT:
                self.menu = None
                self.reply(index)
            elif key in ENTER:
                self.menu = None
                done(rows[index][1])
            elif key in (ESC, "q"):
                self.menu = None
            else:
                self.menu[2] = move(key, index, len(rows), self.page)
        elif self.selection:
            self.select_key(key)
        elif key == "\t":
            self.focus = "list" if self.focus == "chat" else "chat"
        elif key in ENTER or key == "i":
            if self.focus == "list" and self.entries and key != "i":
                row = self.entries[self.index]
                self.open(row["id"], row["branch"])
            elif self.read_only:
                self.message = tr("В этом режиме доступно только чтение.")
            else:
                self.compose()
        elif key == ESC:
            self.focus = "list"
        elif key == ":" or any(k == key for k, _ in self.actions):
            self.action(key)
        elif self.focus == "list":
            if key in (curses.KEY_LEFT, curses.KEY_RIGHT):
                self.expand(key == curses.KEY_RIGHT)
            else:
                self.index = move(key, self.index, len(self.entries), self.page)
        elif key in ("j", "k") and self.view["turns"]:
            idx = move(key, self.selected(), len(self.view["turns"]), self.page)
            self.jump(self.view["turns"][idx]["id"])
        else:
            self.scroll(key)

    def scroll(self, key):
        self.pinned = None
        limit = max(0, len(self.lines) - self.page)
        self.top = move(key, self.top, limit + 1, self.page)
        self.follow = self.top == limit


def paste(screen, app):
    """Consume bracketed paste as one edit. Never interpret pasted text as commands."""
    screen.timeout(40)
    consumed = []
    try:
        for expected in "[200~":
            key = screen.get_wch()
            consumed.append(key)
            if key != expected:
                break
        else:
            consumed.clear()
    except curses.error:
        if not consumed:
            return False
    if consumed:
        for key in reversed(consumed):
            if isinstance(key, int):
                curses.ungetch(key)
            else:
                curses.unget_wch(key)
        return False
    screen.timeout(1500)
    buf, tail = [], ""
    try:
        while not tail.endswith("\x1b[201~"):
            key = screen.get_wch()
            if isinstance(key, str):
                tail = (tail + key)[-6:]
                if len(buf) <= 8010:
                    buf.append(key)
    except curses.error:
        app.message = tr("Вставка прервана.")
        return True
    if not app.edit or app.guide:
        app.message = tr("Для вставки откройте поле ввода.")
    else:
        text = "".join(buf)[:-6].replace("\r\n", "\n").replace("\r", "\n")
        app.insert("".join(c if c.isprintable() or c == "\n" else " " for c in text))
    return True


def run(screen, client, discussion=None):
    curses.nonl()
    curses.set_escdelay(40)
    colors = display.palette()
    app = App(client, discussion)
    app.refresh()
    sys.stdout.write("\x1b[?2004h")
    sys.stdout.flush()
    try:
        dirty = True
        while app.running:
            now = time.monotonic()
            if now >= app.battery.due:
                app.battery.update(now, battery.sample())
                if app.menu and app.menu[3] == app.dismiss_battery:
                    app.show_battery()
                dirty = True
            if app.poll() or dirty or app.busy:
                display.draw(app, screen, colors)
            dirty = False
            # A quiet session blocks in the terminal until input or the next
            # battery sample. Streaming redraws are capped at about 8 Hz.
            screen.timeout(125 if app.busy else max(1, int((app.battery.due - now) * 1000)))
            try:
                key = screen.get_wch()
            except curses.error:
                continue
            dirty = True
            if key != ESC or not paste(screen, app):
                app.handle(key)
    finally:
        if app.busy:
            app.busy[1].set()
        if discussion:
            discussion.model = app.model
            key = (discussion.chat, discussion.branch) if discussion.chat else (None, "card")
            discussion.draft = app.drafts.get(key, "")
        sys.stdout.write("\x1b[?2004l")
        sys.stdout.flush()
