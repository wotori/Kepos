"""Kepos gallery. Core chooses the card, curses stages it. Live is opt-in."""

from dataclasses import dataclass
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import textwrap
import time

from .math_scope import SCOPE_BY_ID, render_scope
from .session import PALETTES
from .terminal import Canvas, curses
from .visuals import render_animation


TOOLS = Path(__file__).resolve().parents[1] / "tools"
CORE = (TOOLS / "kepos-core" / "target" /
        "release" / ("kepos-core.exe" if os.name == "nt" else "kepos-core"))
ART_THEMES = ("auto", "oled", *PALETTES)
SAVE_KEYS = (ord("s"), ord("S"), ord("*"))
# The Core accent identifies the subject, independently of the card's text.
STYLES = (
    ("packet-garden", "matrix"),  # philosophy
    ("lissajous", "ice"),         # music
    ("sphere", "amber"),          # history
    ("rose", "ember"),            # poetry
    ("torus-knot", "neon"),       # culture
    ("tesseract", "ice"),         # mathematics
)


@dataclass(frozen=True)
class Card:
    topic: str
    title: str
    body: str
    source: str
    accent: int
    durationSecs: int


@dataclass
class Discussion:
    """Session bookmark. Only the ordinary terminal chat can persist a turn."""
    card: Card
    model: str = ""
    chat: str = ""
    branch: str = "root"
    draft: str = ""


def discuss(screen, discussion):
    """Hand the current curses window to the local TUI, without a nested wrapper."""
    sys.path.insert(0, str(TOOLS / "kepos-terminal"))
    try:
        from kepos_tui import app, i18n
        from kepos_tui.client import Local
    finally:
        sys.path.pop(0)
    language = os.environ.get("KEPOS_LANG", "")
    if language in (*i18n.LANGUAGES, "zh"):
        i18n.select(language)
    client = Local()
    try:
        screen.attrset(0)
        screen.bkgd(" ", 0)
        screen.clear()
        app.run(screen, client, discussion)
    finally:
        client.close()
        curses.nl()
        screen.clear()


def load_card(seed, index):
    """Fetch one immutable scene. No command, text or path comes from a preset."""
    try:
        response = subprocess.run(
            [str(CORE), "art", str(seed), str(index)], check=True, timeout=3,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env={"SystemRoot": os.environ.get("SystemRoot", "")} if os.name == "nt" else {})
    except (OSError, subprocess.SubprocessError) as exc:
        raise RuntimeError("Не удалось запустить Kepos Core. Выполните make kepos-art в корне проекта.") from exc
    return decode_card(response.stdout)


def decode_card(raw, live=False):
    try:
        if len(raw) > (8192 if live else 4096):
            raise ValueError()
        data = json.loads(raw.decode("utf-8"))
        if live:
            data = data["body"]["card"]
        card = Card(**data)
        body_limit = 560 if card.source in ("Диалог · локальная модель", "Локальная модель · без проверки") else 175
        for field, limit in ((card.topic, 175), (card.title, 175), (card.body, body_limit), (card.source, 175)):
            if not isinstance(field, str) or not field.strip() or len(field) > limit:
                raise ValueError()
        if not (card.topic + card.title + card.source + card.body.replace("\n", "")).isprintable():
            raise ValueError()
        if type(card.accent) is not int or not 0 <= card.accent < len(STYLES):
            raise ValueError()
        if type(card.durationSecs) is not int or card.durationSecs != 20:
            raise ValueError()
        return card
    except (ValueError, TypeError, KeyError) as exc:
        raise RuntimeError("Неверная карточка Kepos Core. Обновите сборку через make kepos-art.") from exc


def _native(route, data):
    frame = json.dumps(dict(route=route, data=data), ensure_ascii=False)
    result = subprocess.run(
        [str(CORE.with_name("kepos-native")), "stdio"], check=True, timeout=4,
        input=frame.encode() + b"\n", stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    receipt = json.loads(result.stdout)["body"]
    if not isinstance(receipt, dict):
        raise ValueError()
    return receipt


def _archive(action, **data):
    try:
        result = _native("/art/history", dict(action=action, **data))
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError) as exc:
        raise RuntimeError("Архив тем недоступен. Проверьте запуск Kepos.") from exc
    status = result.get("status")
    if status:
        if status == 400:
            raise RuntimeError("Обновите и перезапустите сервер Kepos для работы с темами.")
        if status == 409 and action == "read":
            raise RuntimeError("В архиве нет такой темы. Откройте список через make kepos-art-replay.")
        raise RuntimeError("Не удалось открыть архив тем. Попробуйте ещё раз.")
    return result


def load_scene(filename):
    """Read an explicit UTF-8 scene once. Core validates the cast and setting."""
    if not filename:
        return None
    try:
        path = Path(filename).expanduser()
        if not path.is_file():
            raise OSError()
        with path.open("rb") as stream:
            raw = stream.read(16 * 1024 + 1)
    except (OSError, RuntimeError, ValueError) as exc:
        raise ValueError("ART_SCENE должен указывать на доступный файл JSON.") from exc
    if len(raw) > 16 * 1024:
        raise ValueError("Размер файла ART_SCENE не должен превышать 16 КиБ.")
    try:
        scene = json.loads(raw.decode("utf-8-sig"))
        if (not isinstance(scene, dict) or scene.keys() - {"participants", "setting"}
                or not isinstance(scene.get("setting", ""), str)
                or not isinstance(scene.get("participants"), list)):
            raise ValueError()
        for person in scene["participants"]:
            if (not isinstance(person, dict) or person.keys() - {"name", "role", "goal", "style", "behavior"}
                    or person.get("style", "concise") not in ("expressive", "concise", "reflective", "storyteller")
                    or not all(isinstance(v, str) for k, v in person.items() if k != "behavior")):
                raise ValueError()
            if "behavior" not in person:
                continue
            profile = person["behavior"]
            if (not isinstance(profile, dict)
                    or profile.keys() != {"drive", "empathy", "resolve", "curiosity"}
                    or profile["drive"] not in ("lead", "learn", "bond")
                    or any(type(v) is not int or not 0 <= v <= 100
                           for k, v in profile.items() if k != "drive")):
                raise ValueError()
        # Reject lone surrogate escapes before starting curses.
        json.dumps(scene, ensure_ascii=False).encode()
    except (ValueError, RecursionError) as exc:
        raise ValueError("В ART_SCENE нужен JSON в UTF-8 с массивом participants (name, role, goal). "
                         "Обстановку укажите в setting.") from exc
    return scene


def choose_subject(replay):
    """Use normal terminal input before curses takes over, including IME and paste."""
    topic = os.environ.get("ART_SUBJECT", "").strip()
    try:
        if not topic and not replay:
            topic = input("KEPOS  /  Тема исследования › ").strip()
        if not topic and replay:
            offset = 0
            while True:
                page = _archive("topics", offset=offset)
                topics = page["topics"]
                if not topics:
                    print("Архив пока пуст. Начните тему через make kepos-art-topic.")
                    return None
                print("KEPOS  /  Архив тем")
                for n, row in enumerate(topics, 1):
                    name = row["topic"]
                    if not name.isprintable():
                        raise RuntimeError("Недопустимое название в архиве.")
                    print(f"{n:>3}   {name}  ·  {row['count']}")
                choice = input("Номер темы" + (" · + дальше" if page["more"] else "") +
                               (" · - назад" if offset else "") + " · Enter выход › ").strip()
                if not choice:
                    return None
                if choice == "+" and page["more"]:
                    offset += len(topics)
                elif choice == "-" and offset:
                    offset = max(0, offset - 30)
                elif choice.isdecimal() and len(choice) <= 2 and 1 <= int(choice) <= len(topics):
                    topic = topics[int(choice) - 1]["topic"]
                    break
    except EOFError:
        return None
    if len(topic) > 80 or not topic.isprintable():
        raise ValueError("Укажите тему длиной до 80 символов в одну строку.")
    return " ".join(topic.split())


def save_favorite(card, live=None):
    """Only an explicit star may send the displayed card to the local library."""
    try:
        receipt = _native("/art/save", vars(card))
        if receipt.get("saved") is True:
            return None
        # Without a running web owner the prefetch process holds the profile
        # lease. Yield that speculative job only after an explicit rejection.
        if receipt.get("status") == 423 and live and live.job is not None:
            live.close()
            return save_favorite(card)
        if receipt.get("status") == 400:
            return "Обновите сервер"
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError):
        pass
    return "Нет подтверждения · S повторить"


class LiveDeck:
    """Keep a single future card ready without waiting on the rendering thread."""

    def __init__(self, seed, model, topic=None, dialogue=False, scene=None):
        self.seed, self.model = seed, model
        self.dialogue = dialogue
        self.scene = scene
        self.sending = b""
        self.lines = []
        self.cue = None
        self.thinking = False
        self.preview = self.pending_preview = None
        self.topic = topic
        self.index = 0
        self.attempt = 0
        self.job = self.ready = None
        self.retry = 0
        self.recent = []
        self.trail = self.pending_trail = None
        self.label = "LIVE"

    def invalidate(self):
        """Only committed lines advance the speaker. Drop stale look-ahead."""
        self.close()
        self.ready = self.pending_preview = self.pending_trail = None
        self.attempt = self.retry = 0

    def _write_scene(self):
        """A four-person scene plus four lines may exceed a single pipe write."""
        try:
            count = os.write(self.job.stdin.fileno(), self.sending)
        except BlockingIOError:
            return
        self.sending = self.sending[count:]
        if not self.sending:
            self.job.stdin.close()

    def poll(self, now):
        if self.ready or now < self.retry:
            return
        if self.job is None:
            data = dict(seed=self.seed, index=self.index, attempt=self.attempt,
                        model=self.model, recent=self.recent)
            if self.topic:
                data.update(topic=self.topic, recent=[])
            if self.trail:
                data["trail"] = self.trail
            if self.thinking:
                data["thinking"] = True
            if self.dialogue:
                data["dialogue"] = dict(lines=self.lines, cue=self.cue)
                if self.scene is not None:
                    data["dialogue"]["scene"] = self.scene
            # Keep the single pipe write bounded, even with long UTF-8 titles.
            # The compact fingerprint window is independent of the prompt.
            while True:
                frame = json.dumps(dict(route="/art", data=data), ensure_ascii=False,
                                   separators=(",", ":")).encode()
                if len(frame) <= 4095 or not data["recent"]:
                    break
                data["recent"] = data["recent"][1:]
            try:
                if self.dialogue and len(frame) > 24 * 1024:
                    raise RuntimeError("Слишком большой запрос диалога. Проверьте ART_SCENE и MODEL.")
                if not self.dialogue and len(frame) > 4095:
                    raise ValueError()
                self.job = subprocess.Popen(
                    [str(CORE.with_name("kepos-native")), "stdio"],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                self.started = now
                if len(frame) > 4095:
                    os.set_blocking(self.job.stdin.fileno(), False)
                    self.sending = frame + b"\n"
                    self._write_scene()
                else:
                    self.job.stdin.write(frame + b"\n")
                    self.job.stdin.close()
                self.label = "LIVE · генерация"
                return
            except (OSError, ValueError):
                self.close()
        elif self.job.poll() is None:
            elapsed = now - self.started
            if elapsed < 130:
                if self.sending:
                    try:
                        self._write_scene()
                    except OSError:
                        self.close()
                        raise RuntimeError("Не удалось передать сцену в Kepos. Проверьте запуск сервера.")
                self.label = f"LIVE · генерация · {int(elapsed)} с"
                return
            self.close()
        else:
            with self.job as job:
                raw = job.stdout.read(8193)
            self.job = None
            self.sending = b""
            try:
                self.ready = decode_card(raw, live=True)
                result = json.loads(raw)["body"]
                self.pending_trail = result.get("trail")
                preview = result.get("preview")
                if self.thinking and isinstance(preview, str):
                    self.pending_preview = "".join(c for c in preview if c.isprintable())
                    if result.get("fallback"):
                        self.pending_preview = "Первая попытка. Ответ получен при повторе. " + self.pending_preview
                    if result.get("truncated"):
                        self.pending_preview += "…"
            except RuntimeError:
                try:
                    status = json.loads(raw)["body"]["status"]
                    if type(status) is not int:
                        status = None
                except (KeyError, ValueError, TypeError):
                    status = None
                if status in (400, 413) and self.scene is not None:
                    raise RuntimeError("Kepos отклонил ART_SCENE. Проверьте формат сцены, "
                                       "имена и роли 2–4 собеседников и версию сервера.") from None
                self.label = {409: "LIVE · модель занята", 412: "LIVE · другая модель",
                              424: "LIVE · нет модели", 400: "LIVE · обновите сервер"}.get(
                                  status, "LIVE · новая попытка")
                # Waiting for the chat to release the model does not use up
                # a perspective. Only retry a rejected answer at a new angle.
                if status == 502:
                    self.attempt = (self.attempt + 1) & 0xffffffff
                self.retry = now + (5 if status == 502 and self.attempt % 3 else
                                    4 if self.topic and status == 409 else 20)
                return
            else:
                self.label = "LIVE · готово"
                return
        self.label = "LIVE · пауза модели"
        self.retry = now + 20

    def take(self):
        card, self.ready = self.ready, None
        if card is not None:
            self.trail, self.pending_trail = self.pending_trail, None
            self.preview, self.pending_preview = self.pending_preview, None
            if self.dialogue:
                self.lines = (self.lines + [card.body])[-4:]
                self.cue = None
                self.index += 1
            if not self.topic:
                self.attempt = 0
                self.recent = (self.recent + [card.title])[-16:]
                self.index = (self.index + 1) & 0xffffffff
        return card

    def close(self):
        self.sending = b""
        if self.job is not None:
            with self.job as job:
                if job.poll() is None:
                    job.kill()
            self.job = None


class Gallery:
    """One active clock for the artwork, typewriter and automatic transitions."""

    def __init__(self, seed=None, model=None, topic=None, replay=False, dialogue=False, scene=None):
        self.seed = secrets.randbits(32) if seed is None else seed
        self.dialogue = dialogue
        self.show_preview = False
        self.topic = topic
        self.replay_count = 0
        self.vertical = bool(topic)
        self.waiting = not replay and (bool(topic) or model is not None)
        self.index = 0
        self.live = None
        if replay:
            first = _archive("read", topic=topic, index=0)
            self.replay_count = first["count"]
            self.card = decode_card(json.dumps(first["card"], ensure_ascii=False).encode())
        elif topic:
            self.card = None
            self.live = LiveDeck(self.seed, model or "", topic, dialogue=dialogue, scene=scene)
        else:
            self.card = load_card(self.seed, self.index)
            self.live = LiveDeck(self.seed, model) if model is not None else None
        self.history = {0: self.card} if self.live and self.card else {}
        self.latest = 0
        self.elapsed = 0.0
        self.paused = self.revealed = False
        self.theme = "auto"
        self.background = "terminal"
        self.saved = {}
        self.save_error = None
        self.discussions = {}

    def effective_background(self, theme=None):
        return "black" if (theme or self.theme) == "oled" else self.background

    @property
    def stepping(self):
        """A manual Down on pause may request one card, never prefetch."""
        return self.paused and self.waiting and self.card is not None

    def poll(self, now):
        if not self.live or (self.paused and not self.stepping):
            return
        self.live.poll(now)
        if self.waiting and self.live.ready:
            self.move(1)

    def intervene(self, text):
        if not self.dialogue or not text.strip() or len(text) > 240 or not text.isprintable():
            return
        self.live.invalidate()
        self.live.cue = text.strip()
        if self.history:
            self.index = self.latest
            self.card = self.history[self.latest]
        self.paused = self.show_preview = False
        self.revealed = self.waiting = True

    def _topic_step(self, step):
        if self.replay_count:
            index = (self.index + step) % self.replay_count
            if index != self.index:
                row = _archive("read", topic=self.topic, index=index)
                self.card = decode_card(json.dumps(row["card"], ensure_ascii=False).encode())
                self.index = index
        elif step < 0 or self.index < self.latest:
            order = list(self.history)
            if self.index not in self.history:
                return
            pos = order.index(self.index) + step
            if not 0 <= pos < len(order):
                return
            index = order[pos]
            self.index, self.card = index, self.history[index]
        else:
            self.waiting = True
            card = self.live.take()
            if not card:
                return
            result = (dict(added=True, index=self.live.index-1) if self.dialogue
                      else _archive("show", card=vars(card)))
            if not result["added"]:
                self.live.attempt = (self.live.attempt + 1) & 0xffffffff
                self.live.label = "LIVE · пропускаю повтор"
                self.live.retry = time.monotonic() + min(self.live.attempt, 20)
                return
            self.live.attempt = 0
            self.index = self.latest = result["index"]
            self.card = self.history[self.index] = card
            if len(self.history) > 128:
                del self.history[next(iter(self.history))]
        self.waiting = False
        self.save_error = None
        self.elapsed = 0.0
        self.revealed = self.paused

    def move(self, step):
        self.show_preview = False
        if self.topic:
            self._topic_step(step)
            return
        index = max(0, self.index + step) & 0xffffffff
        if self.live:
            # Hold the last card during slow inference, retries or chat
            # preemption. Never fill gaps by cycling the offline collection.
            self.waiting = False
            if index > self.latest:
                card = self.live.take()
                if not card:
                    self.waiting = True
                    return
                index = self.latest = self.latest + 1
                self.history[index] = card
                if len(self.history) > 128:
                    del self.history[next(iter(self.history))]
            if index not in self.history:
                return
            self.card = self.history[index]
        elif index != self.index:
            self.card = load_card(self.seed, index)
        if index != self.index:
            self.index = index
            self.save_error = None
            self.elapsed = 0.0
            self.revealed = self.paused

    def advance(self, seconds, navigate=None):
        if self.paused or self.waiting:
            return
        steps, rest = divmod(self.elapsed + seconds, self.card.durationSecs)
        if steps:
            if navigate:
                navigate()
            else:
                self.move(1 if self.live and self.topic else int(steps))
            if self.waiting:
                return
        self.elapsed = rest

    def key(self, code):
        if code in (27, ord("q"), ord("Q")):
            return False
        if code in (ord("t"), ord("T")) and self.live:
            self.live.invalidate()
            self.live.thinking = not self.live.thinking
            self.live.preview = None
            self.show_preview = False
            self.live.label = "LIVE · T " + ("вкл" if self.live.thinking else "выкл")
            return True
        if code in (ord("r"), ord("R")) and self.live and self.live.preview is not None and self.index == self.latest:
            self.show_preview = not self.show_preview
            if self.show_preview:
                self.paused = self.revealed = True
                self.waiting = False
            return True
        if code == ord(" "):
            self.show_preview = False
            self.paused = not self.paused
            if self.paused and self.card:
                self.revealed = True
                self.waiting = False
        elif code in (ord("["), ord("]")):
            step = 1 if code == ord("]") else -1
            self.theme = ART_THEMES[(ART_THEMES.index(self.theme) + step) % len(ART_THEMES)]
        elif code in SAVE_KEYS and self.card:
            self.save_error = save_favorite(self.card, self.live)
            if not self.save_error:
                self.saved[self.card] = True
                if len(self.saved) > 128:
                    del self.saved[next(iter(self.saved))]
        elif code in (curses.KEY_LEFT, curses.KEY_RIGHT):
            self.move(-1 if code == curses.KEY_LEFT else 1)
        return True


class ArtNavigator:
    """Horizontal visits and their vertical reading positions share one active clock.

    Only the visible gallery may prefetch. Offline navigation uses the Core
    rotation stride. Replay never starts a model, even when changing topics.
    """

    def __init__(self, gallery):
        self.active = gallery
        self.main = None if gallery.topic else gallery
        self.column = -1 if gallery.topic else 0
        self.columns = {-1: gallery} if gallery.topic else {}
        self.archive = None

    def _select(self, target):
        old = self.active
        if target is old:
            return
        if old.live:
            old.live.close()
        target.theme, target.background = old.theme, old.background
        target.vertical, target.paused, target.saved = old.vertical, old.paused, old.saved
        target.discussions = old.discussions
        if target.card:
            target.waiting = False
        target.elapsed = 0.0
        target.revealed = True
        self.active = target

    def _replay_topic(self, step):
        if self.archive is None:
            self.archive = [self.active.topic]
            offset = 0
            while True:
                page = _archive("topics", offset=offset)
                self.archive.extend(row["topic"] for row in page["topics"]
                                    if row["topic"].lower() != self.active.topic.lower())
                if not page["more"]:
                    break
                offset += len(page["topics"])
        if len(self.archive) == 1:
            self.active.move(step)
            return
        self.column = (self.column + 1 + step) % len(self.archive) - 1
        if self.column not in self.columns:
            self.columns[self.column] = Gallery(self.active.seed, topic=self.archive[self.column + 1], replay=True)
        self._select(self.columns[self.column])

    def horizontal(self, step):
        if self.active.replay_count:
            self._replay_topic(step)
            return
        column = self.column + step
        if column < 0:
            if column in self.columns:
                self.column = column
                self._select(self.columns[column])
            return
        if self.main is None:
            self.main = Gallery(self.active.seed, self.active.live.model)
            if self.active.topic == self.main.card.topic:
                self.main.card = self.main.history[0] = load_card(self.active.seed, 1)
        if column not in self.columns:
            self.main.move(column - self.main.index)
            if self.main.waiting:
                self._select(self.main)
                self.main.waiting = True
                self.column = self.main.index
                return
            if self.main.index != column:
                return
        self.column = column
        self._select(self.columns.get(column, self.main))
        if self.active.vertical:
            self._focus()
        # Retain paused reading positions only near the current visit.
        for key in list(self.columns):
            if key >= 0 and abs(key - column) > 128:
                del self.columns[key]

    def _focus(self, previous=False):
        if self.active is not self.main or not self.main.live:
            return
        origin = self.main
        # Discovery shelves name a route, not a subject. Follow the actual
        # discovery rather than asking the model to explain "За горизонтом".
        topic = origin.card.topic
        if topic in ("Открытие", "За горизонтом"):
            topic = origin.card.title
            earlier = []
        else:
            earlier = [card for i, card in sorted(origin.history.items())
                       if i < origin.index and card.topic == topic]
        if previous and not earlier:
            return
        lane = Gallery(origin.seed, origin.live.model, topic)
        lane.waiting = False
        lane.history.update(enumerate(earlier, -len(earlier) - 1))
        lane.card = lane.history[-1] = origin.card
        lane.index = lane.latest = -1
        self.columns[self.column] = lane
        self._select(lane)

    def vertical(self, step):
        if self.main and not self.main.live:
            # Keep each visit's depth without advancing another topic.
            if self.active.index + step * len(STYLES) < 0:
                return
            if self.active is self.main:
                lane = Gallery(self.main.seed)
                lane.index, lane.card = self.main.index, self.main.card
                self.columns[self.column] = lane
                self._select(lane)
            self.active.move(step * len(STYLES))
            return
        self._focus(previous=step < 0)
        if self.active is self.main:
            return
        self.active.move(step)

    def tick(self, seconds):
        self.active.advance(seconds, lambda: self.vertical(1) if self.active.vertical else self.horizontal(1))

    def ask(self, screen):
        view = self.active
        if not view.card:
            return
        view.paused = view.revealed = True
        view.waiting = False
        if view.live:
            # A standalone prefetch owns the profile until its process exits.
            view.live.close()
        bookmark = view.discussions.pop(view.card, None)
        if bookmark is None:
            bookmark = Discussion(view.card, view.live.model if view.live else "")
        try:
            discuss(screen, bookmark)
        except ImportError:
            view.save_error = "Чат недоступен · нужен kepos-terminal"
        if bookmark.chat or bookmark.draft:
            view.discussions[view.card] = bookmark
            if len(view.discussions) > 128:
                del view.discussions[next(iter(view.discussions))]

    def poll(self, now):
        # A manually opened topic need not prefetch another fact when
        # the timer will take the user to another subject.
        view = self.active
        if not view.topic or view.vertical or view.waiting or (view.live and view.live.job):
            view.poll(now)
            if view is self.main:
                self.column = view.index

    def key(self, code):
        if self.active.dialogue:
            if code in (curses.KEY_UP, curses.KEY_DOWN):
                self.active.move(-1 if code == curses.KEY_UP else 1)
                return True
            return self.active.key(code)
        if (code in (ord("l"), ord("L"), ord("д"), ord("Д"))
                and not self.active.live and not self.active.replay_count):
            # Explicitly switch from the offline loop. Keep the current card,
            # palette, stars and discussion bookmarks as the starting point.
            view = self.main = self.active
            view.live = LiveDeck(view.seed, os.environ.get("ART_MODEL", ""))
            view.history = {0: view.card}
            view.index = view.latest = self.column = 0
            view.paused = view.vertical = False
            view.waiting = True
            self.columns.clear()
        elif code == 9:
            self.active.vertical = not self.active.vertical
            if self.active.vertical:
                self._focus()
            elif self.active.card:
                self.active.waiting = False
        elif code in (curses.KEY_UP, curses.KEY_DOWN):
            self.vertical(-1 if code == curses.KEY_UP else 1)
        elif code in (curses.KEY_LEFT, curses.KEY_RIGHT):
            self.horizontal(-1 if code == curses.KEY_LEFT else 1)
        else:
            return self.active.key(code)
        return True


def _lines(text, width):
    """Wrap the final copy once, preserving verse breaks as the letters appear."""
    return [line for part in text.split("\n")
            for line in (textwrap.wrap(part, width, break_on_hyphens=False) or [""])]


def _copy(gallery, width, height):
    card = gallery.card
    number = f"{gallery.index + 1:03d}" if gallery.index >= 0 else "↳"
    topic = f"{number}   /   {card.topic.upper()}"
    header = [(line, "main", False) for line in _lines(topic, width)]
    if gallery.dialogue:
        previous = gallery.history.get(gallery.index - 1)
        if previous:
            excerpt = _lines(previous.title + " · " + previous.body, width)
            if len(header) + len(excerpt) + 10 <= height:
                header += [(line, "muted", False) for line in excerpt] + [("", "text", False)]
    header += [(line, "text", True) for line in _lines(card.title, width)]
    source = _lines("— " + card.source, width)
    body = _lines(card.body, width)
    gap = [("", "text", False)] if len(header) + len(body) + len(source) + 2 <= height else []
    lines = header + gap
    length = len(card.body) + len(body)
    rate = max(24, length / (card.durationSecs - 5))
    remaining = length if gallery.revealed else int(max(0, gallery.elapsed - .3) * rate)
    for line in body:
        visible = line[:max(0, remaining)]
        if 0 <= remaining < len(line):
            visible += "_"
        lines.append((visible, "text", False))
        remaining -= len(line) + 1
    return lines + gap + [(line, "muted", False) for line in source]


def draw(canvas, gallery, theme=None):
    """Compose side by side or stack the figure above narrow columns of text."""
    screen = canvas.screen
    rows, cols = screen.getmaxyx()
    visual, palette = STYLES[gallery.card.accent if gallery.card else 0]
    theme = theme or gallery.theme
    canvas.configure(palette if theme == "auto" else theme, gallery.effective_background(theme))
    screen.erase()
    footer = rows - (2 if rows >= 16 else 1)
    height = max(0, footer - 1)
    width = max(1, min(144, cols - 1 - 2 * max(1, cols // 24)))
    left = (cols - width) // 2
    if gallery.show_preview:
        lines = _lines(gallery.live.preview or "Модель не передала размышления.", width)
        canvas.put(1, left, "МОДЕЛЬ  /  РАЗМЫШЛЕНИЯ", "main", limit=width)
        for row, line in enumerate(lines[:max(0, footer - 3)]):
            canvas.put(row + 3, left, line, "text", limit=width)
        canvas.put(footer, left, "R назад   Space продолжить", "muted", limit=width)
        screen.refresh()
        return
    if not gallery.card:
        label = "ПАУЗА" if gallery.paused else gallery.live.label
        canvas.put(rows // 2 - 1, left, gallery.topic, "main", True, width)
        canvas.put(rows // 2 + 1, left, label, "text", limit=width)
        axis = "↕" if gallery.vertical else "↔"
        mode = "Диалог · I вмешаться" if gallery.dialogue else f"Tab {axis}   → темы"
        canvas.put(footer, left, f"{mode}   T размышления   [] {theme.upper()}   Space пауза   Esc выход", "muted", limit=width)
        screen.refresh()
        return
    wide = width >= 72
    measure = min(52, max(40, width // 2) if wide else width)
    lines = _copy(gallery, measure, height)
    if wide and len(lines) > height:
        wide = False
        measure = min(60, width)
        lines = _copy(gallery, measure, height)
    if len(lines) > height or width < 18:
        canvas.put(max(0, height // 2), left, "KEPOS  /  Разверните окно", "main", limit=width)
    else:
        if wide:
            art_width = width - measure - max(4, width // 15)
            art_height = min(height, art_width // 2 + 2)
            x, y = left + width - measure, (height - len(lines)) // 2
            ax, ay = left, (height - art_height) // 2
        else:
            art_width = width
            art_height = min(height - len(lines) - 1, width // 2)
            if art_height < 4:
                art_height = 0
            ax, ay = left, (height - art_height - len(lines)) // 2
            x, y = left + (width - measure) // 2, ay + art_height + (1 if art_height else 0)
        if art_height:
            elapsed = gallery.elapsed * .38
            if visual in SCOPE_BY_ID:
                pixels = render_scope(visual, elapsed, art_width, art_height)
            else:
                params = {"energy": .22, "particle_count": 80, "event_sequence": 40,
                          "seed": gallery.seed & 0x7fffffff}
                pixels = render_animation(visual, elapsed, art_width, art_height, None, params)
            for (px, py), pixel in pixels.items():
                canvas.put(ay + py, ax + px, pixel.char, pixel.tone, pixel.bold)
        for row, (line, tone, bold) in enumerate(lines):
            canvas.put(y + row, x, line, tone, bold, measure)

    label = "KEPOS  /  " + ("ПАУЗА" if gallery.paused else "ЦИКЛ · L модель")
    if gallery.live and (not gallery.paused or gallery.stepping):
        label = "KEPOS  /  " + gallery.live.label
    if gallery.replay_count:
        label = ("ПАУЗА" if gallery.paused else "ПОВТОР") + f"  {gallery.index + 1}/{gallery.replay_count}"
    saved = gallery.card in gallery.saved
    star = gallery.save_error or ("★ В коробке" if saved else "S ☆ Сохранить")
    theme_label = "[] " + theme.upper()
    axis = "↕" if gallery.vertical else "↔"
    bookmark = gallery.discussions.get(gallery.card)
    ask = "Enter спросить"
    if bookmark:
        ask = "Enter к беседе" if bookmark.chat else "Enter черновик"
    keys = f"{ask}   {theme_label}   ←→ темы   ↑↓ карточки   Tab авто {axis}   Space пауза   Esc выход"
    if width < len(label) + len(star) + len(keys) + 8:
        keys = f"{ask}  {theme_label}  Tab {axis}  ←→ ↑↓  Space Esc"
    if width < len(label) + len(star) + len(keys) + 6:
        keys = f"{ask}  Tab {axis}  {theme_label}"
    if gallery.live:
        thinking = "T вкл · R читать" if gallery.live.thinking else "T размышления"
        if gallery.dialogue:
            keys = f"I вмешаться  {thinking}  ←→  {ask}  Space  Esc"
            if width < len(star) + len(keys) + 4:
                keys = f"I вопрос  {thinking}  Space"
            if gallery.live.cue:
                canvas.put(0, left, "Вы › " + gallery.live.cue, "warn", limit=width)
        else:
            keys = thinking + "  " + keys if width >= len(keys) + len(thinking) + len(star) + 6 else f"{thinking}  {ask}"
    if width < len(label) + len(star) + len(keys) + 6:
        label = label.removeprefix("KEPOS  /  ")
    if width < len(label) + len(star) + len(keys) + 6:
        label = ""
    if width < len(star) + len(keys) + 3:
        keys = ask
    if label:
        canvas.put(footer, left, label, "main" if gallery.paused else "muted")
    if width >= len(star) + len(keys) + 3:
        canvas.put(footer, left + width - len(keys), keys, "muted")
        keys = star + "   " + keys
    else:
        keys = star
    tone = "error" if gallery.save_error else "warn" if saved else "muted"
    canvas.put(footer, max(left, left + width - len(keys)), star, tone, limit=width)
    if width >= max(80, len(keys) + len(label) + 20):
        track = left + len(label) + (width - len(label) - len(keys) - 16) // 2
        canvas.put(footer, track, "·" * 16, "muted")
        canvas.put(footer, track + int(16 * gallery.elapsed / gallery.card.durationSecs), "●", "main")
    screen.refresh()


def _listener(screen, canvas):
    """Keep printable wide keys, including spaces, inside the listener field."""
    screen.timeout(-1)
    text = ""
    while True:
        rows, cols = screen.getmaxyx()
        width = max(1, cols - 2)
        canvas.put(rows - 1, 0, ("Вы › " + text + "_")[-width:].ljust(width), "main", limit=width)
        screen.refresh()
        key = screen.get_wch()
        if key == "\x1b":
            return ""
        if key in ("\r", "\n", curses.KEY_ENTER):
            return text
        if key in ("\x7f", "\b", curses.KEY_BACKSPACE):
            text = text[:-1]
        elif isinstance(key, str) and key.isprintable() and len(text) < 240:
            text += key


def _read_key(screen):
    key = screen.getch()
    if key != 27:
        return key
    # Some terminals keep sending normal-mode cursor keys after keypad(True).
    # Consume an already buffered CSI arrow before treating Escape as exit.
    screen.timeout(0)
    if screen.getch() not in (ord("["), ord("O")):
        return key
    return {ord("D"): curses.KEY_LEFT, ord("C"): curses.KEY_RIGHT,
            ord("A"): curses.KEY_UP, ord("B"): curses.KEY_DOWN}.get(screen.getch(), -1)


class _TerminalMargins:
    """Apple Terminal paints the area outside the cell grid with its tab background."""

    def __init__(self):
        self.enabled = (os.environ.get("TERM_PROGRAM") == "Apple_Terminal"
                        and sys.stdout.isatty()
                        and not any(os.environ.get(k) for k in ("TMUX", "STY", "SSH_TTY")))
        self.black = False

    def set_black(self, black):
        if not self.enabled or self.black == black:
            return
        # OSC 11 sets the tab override. OSC 111 returns to the profile,
        # including its opacity. Never query the colour via keyboard input.
        self.black = black
        sys.stdout.write("\x1b]11;#000000\x07" if black else "\x1b]111\x07")
        sys.stdout.flush()


def run(screen, args):
    """Own only the gallery keys. No dashboard runtime or config is opened."""
    dialogue = getattr(args, "art_dialogue", False)
    model = os.environ.get("ART_MODEL", "") if args.art_live or args.art_topic or dialogue else None
    gallery = Gallery(args.art_seed, model, getattr(args, "subject", None), args.art_replay, dialogue,
                      scene=getattr(args, "scene", None))
    navigator = ArtNavigator(gallery)
    margins = _TerminalMargins()
    try:
        _play(screen, args, navigator, margins)
    finally:
        try:
            margins.set_black(False)
        finally:
            if navigator.active.live:
                navigator.active.live.close()


def _play(screen, args, navigator, margins):
    gallery = navigator.active
    gallery.theme = args.theme or "auto"
    gallery.background = args.background
    canvas = Canvas(screen, background=args.background)
    canvas.cursor()
    screen.keypad(True)
    if hasattr(curses, "set_escdelay"):
        curses.set_escdelay(40)
    fps = args.fps if "fps" in args._explicit else 18
    start = previous = time.monotonic()
    while True:
        gallery = navigator.active
        margins.set_black(gallery.effective_background() == "black")
        navigator.poll(previous)
        draw(canvas, gallery)
        # Only a one-card step needs polling during a pause.
        delay = None if gallery.paused and not gallery.stepping else .2 if gallery.waiting else 1 / fps
        if args.duration is not None:
            left = args.duration - (previous - start)
            delay = min(left, delay if delay is not None else 3600)
        screen.timeout(-1 if delay is None else max(1, round(1000 * (delay - (time.monotonic() - previous)))))
        key = _read_key(screen)
        now = time.monotonic()
        if args.duration is not None and now - start >= args.duration:
            return
        if gallery.dialogue and key in (ord("i"), ord("I")):
            gallery.intervene(_listener(screen, canvas))
            previous = time.monotonic()
            continue
        if key in (10, 13, curses.KEY_ENTER) and gallery.card:
            navigator.ask(screen)
            # The chat reuses curses colour pairs and controls the cursor.
            canvas = Canvas(screen, background=args.background)
            canvas.cursor()
            previous = time.monotonic()
            continue
        # A star belongs to the last painted frame, even at a rotation boundary.
        if key in SAVE_KEYS:
            gallery.key(key)
            previous = time.monotonic()
            continue
        if key == -1:
            navigator.tick(now - previous)
        if not navigator.key(key):
            return
        previous = now
