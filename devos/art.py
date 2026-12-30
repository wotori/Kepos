"""Kepos gallery. Core chooses the card, curses stages it. Live is opt-in."""

from dataclasses import dataclass
import json
import os
from pathlib import Path
import secrets
import subprocess
import textwrap
import time

from .math_scope import SCOPE_BY_ID, render_scope
from .session import PALETTES
from .terminal import Canvas, curses
from .visuals import render_animation


CORE = (Path(__file__).resolve().parents[1] / "tools" / "kepos-core" / "target" /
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
        if len(raw) > 4096:
            raise ValueError()
        data = json.loads(raw.decode("utf-8"))
        if live:
            data = data["body"]["card"]
        card = Card(**data)
        for field in (card.topic, card.title, card.body, card.source):
            if not isinstance(field, str) or not field.strip() or len(field) > 175:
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


def save_favorite(card, live=None):
    """Only an explicit star may send the displayed card to the local library."""
    frame = json.dumps(dict(route="/art/save", data=vars(card)), ensure_ascii=False)
    try:
        result = subprocess.run(
            [str(CORE.with_name("kepos-native")), "stdio"], check=True, timeout=4,
            input=frame.encode() + b"\n", stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        receipt = json.loads(result.stdout)["body"]
        if not isinstance(receipt, dict):
            raise ValueError()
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

    def __init__(self, seed, model):
        self.seed, self.model = seed, model
        self.index = 0
        self.attempt = 0
        self.job = self.ready = None
        self.retry = 0
        self.recent = []
        self.label = "LIVE"

    def poll(self, now):
        if self.ready or now < self.retry:
            return
        if self.job is None:
            data = dict(seed=self.seed, index=self.index, attempt=self.attempt,
                        model=self.model, recent=self.recent)
            frame = json.dumps(dict(route="/art", data=data), ensure_ascii=False).encode()
            try:
                if len(frame) > 4095:
                    raise ValueError()
                self.job = subprocess.Popen(
                    [str(CORE.with_name("kepos-native")), "stdio"],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                self.started = now
                self.job.stdin.write(frame + b"\n")
                self.job.stdin.close()
                self.label = "LIVE · генерация"
                return
            except (OSError, ValueError):
                self.close()
        elif self.job.poll() is None:
            if now - self.started < 55:
                return
            self.close()
        else:
            with self.job as job:
                raw = job.stdout.read(4097)
            self.job = None
            try:
                self.ready = decode_card(raw, live=True)
            except RuntimeError:
                try:
                    status = json.loads(raw)["body"]["status"]
                    if type(status) is not int:
                        status = None
                except (KeyError, ValueError, TypeError):
                    status = None
                self.label = {409: "LIVE · модель занята", 412: "LIVE · другая модель",
                              424: "LIVE · нет модели", 400: "LIVE · обновите сервер"}.get(
                                  status, "LIVE · новая попытка")
                self.attempt = (self.attempt + 1) & 0xffffffff
                self.retry = now + (5 if status == 502 and self.attempt % 3 else 20)
                return
            else:
                self.label = "LIVE · готово"
                self.attempt = 0
                self.recent = (self.recent + [self.ready.title])[-16:]
                self.index = (self.index + 1) & 0xffffffff
                return
        self.label = "LIVE · пауза модели"
        self.retry = now + 20

    def take(self):
        card, self.ready = self.ready, None
        return card

    def close(self):
        if self.job is not None:
            with self.job as job:
                if job.poll() is None:
                    job.kill()
            self.job = None


class Gallery:
    """One active clock for the artwork, typewriter and automatic transitions."""

    def __init__(self, seed=None, model=None):
        self.seed = secrets.randbits(32) if seed is None else seed
        self.index = 0
        self.card = load_card(self.seed, self.index)
        self.live = LiveDeck(self.seed, model) if model is not None else None
        self.history = {0: self.card} if self.live else {}
        self.latest = 0
        self.elapsed = 0.0
        self.paused = self.revealed = False
        self.theme = "auto"
        self.background = "terminal"
        self.saved = {}
        self.save_error = None

    def move(self, step):
        index = max(0, self.index + step) & 0xffffffff
        if index != self.index:
            card = self.history.get(index)
            if self.live and index > self.latest:
                card = self.live.take()
                self.latest = index
            self.card = card or load_card(self.seed, index)
            if self.live and index not in self.history:
                self.history[index] = self.card
                if len(self.history) > 128:
                    del self.history[next(iter(self.history))]
            self.index = index
            self.save_error = None
            self.elapsed = 0.0
            # Browsing during a pause should immediately reveal the whole poem.
            self.revealed = self.paused

    def advance(self, seconds):
        if self.paused:
            return
        steps, rest = divmod(self.elapsed + seconds, self.card.durationSecs)
        if steps:
            self.move(int(steps))
        self.elapsed = rest

    def key(self, code):
        if code in (27, ord("q"), ord("Q")):
            return False
        if code == ord(" "):
            self.paused = not self.paused
        elif code in (ord("["), ord("]")):
            step = 1 if code == ord("]") else -1
            self.theme = ART_THEMES[(ART_THEMES.index(self.theme) + step) % len(ART_THEMES)]
        elif code in SAVE_KEYS:
            self.save_error = save_favorite(self.card, self.live)
            if not self.save_error:
                self.saved[self.card] = True
                if len(self.saved) > 128:
                    del self.saved[next(iter(self.saved))]
        elif code in (curses.KEY_LEFT, curses.KEY_RIGHT):
            self.move(-1 if code == curses.KEY_LEFT else 1)
        return True


def _lines(text, width):
    """Wrap the final copy once, preserving verse breaks as the letters appear."""
    return [line for part in text.split("\n")
            for line in (textwrap.wrap(part, width, break_on_hyphens=False) or [""])]


def _copy(gallery, width, height):
    card = gallery.card
    topic = "{:03d}   /   {}".format(gallery.index + 1, card.topic.upper())
    header = [(line, "main", False) for line in _lines(topic, width)]
    header += [(line, "text", True) for line in _lines(card.title, width)]
    source = _lines("— " + card.source, width)
    body = _lines(card.body, width)
    gap = [("", "text", False)] if len(header) + len(body) + len(source) + 2 <= height else []
    lines = header + gap
    remaining = len(card.body) + len(body) if gallery.revealed else int(max(0, gallery.elapsed - .3) * 24)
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
    visual, palette = STYLES[gallery.card.accent]
    theme = theme or gallery.theme
    canvas.configure(palette if theme == "auto" else theme,
                     "black" if theme == "oled" else gallery.background)
    screen.erase()
    footer = rows - (2 if rows >= 16 else 1)
    height = max(0, footer - 1)
    width = max(1, min(144, cols - 1 - 2 * max(1, cols // 24)))
    left = (cols - width) // 2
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

    label = "KEPOS  /  " + ("ПАУЗА" if gallery.paused else "ART")
    if gallery.live and not gallery.paused:
        label = "KEPOS  /  " + gallery.live.label
    saved = gallery.card in gallery.saved
    star = gallery.save_error or ("★ В коробке" if saved else "S ☆ Сохранить")
    theme_label = "[] " + theme.upper()
    keys = f"{theme_label}    ← →  листать    Space  пауза    Esc  выход"
    if width < len(label) + len(star) + len(keys) + 8:
        keys = f"{theme_label}   ← →  Space  Esc"
    if width < len(star) + len(keys) + 3:
        keys = theme_label
    if width < len(label) + len(star) + len(keys) + 6:
        label = ""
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


def _read_key(screen):
    key = screen.getch()
    if key != 27:
        return key
    # Some terminals keep sending normal-mode cursor keys after keypad(True).
    # Consume an already buffered CSI arrow before treating Escape as exit.
    screen.timeout(0)
    if screen.getch() not in (ord("["), ord("O")):
        return key
    return {ord("D"): curses.KEY_LEFT, ord("C"): curses.KEY_RIGHT}.get(screen.getch(), -1)


def run(screen, args):
    """Own only the gallery keys. No dashboard runtime or config is opened."""
    gallery = Gallery(args.art_seed, os.environ.get("ART_MODEL", "") if args.art_live else None)
    try:
        _play(screen, args, gallery)
    finally:
        if gallery.live:
            gallery.live.close()


def _play(screen, args, gallery):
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
        if gallery.live and not gallery.paused:
            gallery.live.poll(previous)
        draw(canvas, gallery)
        # A paused gallery blocks on keyboard/resize instead of polling.
        delay = None if gallery.paused else 1 / fps
        if args.duration is not None:
            left = args.duration - (previous - start)
            delay = min(left, delay if delay is not None else 3600)
        screen.timeout(-1 if delay is None else max(1, round(1000 * (delay - (time.monotonic() - previous)))))
        key = _read_key(screen)
        now = time.monotonic()
        if args.duration is not None and now - start >= args.duration:
            return
        # A star belongs to the last painted frame, even at a rotation boundary.
        if key in SAVE_KEYS:
            gallery.key(key)
            previous = time.monotonic()
            continue
        gallery.advance(now - previous)
        if not gallery.key(key):
            return
        previous = now
