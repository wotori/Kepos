"""One request at a time. Never replay mutations after losing a connection."""
import http.client
import ipaddress
import json
from pathlib import Path
import re
import socket
import subprocess
import threading
import zipimport

from .i18n import tr

MAX_BODY = 24 * 1024 * 1024
ERRORS = {
    400: "Проверьте данные или обновите историю.",
    403: "Нет доступа. Проверьте код и адрес Kepos.",
    409: "Модель занята или ветка изменилась. Обновите историю.",
    412: "В памяти другая модель. Выберите её или выгрузите на сервере.",
    413: "Слишком большой запрос.",
    422: "Контекст заполнен. Сократите запрос или начните новую беседу.",
    423: "Профиль занят. Нажмите u для подключения к серверу или запустите make kepos-cli.",
    429: "Много попыток. Повторите вход через минуту.",
    504: "Связь с Kepos прервана. Проверьте подключение и обновите историю.",
}


class Problem(Exception):
    pass


def checked(body, status=200):
    if not isinstance(body, dict):
        raise Problem(tr("Неизвестный ответ Kepos."))
    status = body.get("status", status)
    if body.get("error") or status != 200:
        message = ERRORS.get(status) or body.get("error")
        raise Problem(tr(message if isinstance(message, str) and message else "Нет ответа от Kepos."))
    return body


def decode(raw):
    if len(raw) > MAX_BODY:
        raise Problem(tr("Слишком большой ответ сервера."))
    if not raw:
        raise Problem(tr("Связь прервана. Обновите историю перед повтором."))
    return json.loads(raw)


class Local:
    def __init__(self, *, rust=False, reader=False, standalone=False):
        tools = Path(__file__).resolve().parents[2]
        self.standalone = standalone
        if standalone and (rust or reader):
            raise Problem(tr("Для --native уберите --rust, --reader, --server и сбросьте KEPOS_SERVER."))
        self.read_only = reader
        self.path = tools / ("kepos-core/target/release/kepos-store" if reader else "qwen-runner/kepos/terminal.mjs")
        if standalone:
            self.path = (tools / "kepos-native" if tools.name == "libexec"
                         else tools / "kepos-core/target/release/kepos-native")
        if isinstance(__loader__, zipimport.zipimporter) or not self.path.is_file():
            if standalone:
                raise Problem(tr("Для автономного чата запустите make kepos-native из репозитория."))
            if reader:
                raise Problem(tr("Для чтения истории запустите make kepos-reader из репозитория."))
            if rust:
                raise Problem(tr("Для локального режима Rust запустите make kepos-cli-rust из репозитория."))
            raise Problem(tr("Укажите --server с адресом из make kepos-remote."))
        self.rust = rust
        self.job_monitor = False
        self.queue_chat = False
        self.live_chat = False
        self.native = False
        self.binary = tools / "kepos-core/target/release/kepos-core"
        self.command = ([str(self.path), "browse"] if reader else
                        [str(self.path), "stdio"] if standalone else
                        ["node", str(self.path)] + (["--rust"] if rust else []))
        self.child = None
        self.lock = threading.Lock()

    @property
    def name(self):
        if self.native:
            return tr("общий сервер · Rust")
        if self.standalone:
            return tr("автономно · Rust")
        if self.read_only:
            return tr("только чтение · Rust")
        if can_live(self):
            return tr("общий сервер · Rust")
        return tr("локально · Rust" if self.rust else "локально")

    def rediscover(self):
        """Only explicit refresh may detach a client from its current owner."""
        if self.rust or self.standalone:
            self.close()
            self.native = self.live_chat = False

    @staticmethod
    def _spawn(command):
        return subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL)

    def _start(self):
        if self.read_only:
            return self._spawn(self.command)
        # Discovery comes before opening a database or sending even one
        # request. An ambiguous greeting is never a reason to run a second host.
        if self.rust and (self.native or self.binary.is_file()):
            peer = self._spawn([str(self.binary), "terminal"])
            keep = False
            try:
                greeting = decode(peer.stdout.readline(128))
                version = greeting.get("owner") if isinstance(greeting, dict) else None
                if isinstance(greeting, dict) and "transport" in greeting and greeting["transport"] != "native":
                    raise Problem(tr("Общий сервер недоступен. Нажмите u, чтобы обновить подключение."))
                if type(version) is int and version == 1:
                    self.standalone = greeting.get("transport") == "native"
                    self.native = keep = True
                    return peer
                if self.native or type(version) is not int or version != 0:
                    raise Problem(tr("Общий сервер недоступен. Нажмите u, чтобы обновить подключение."))
                if greeting.get("transport") == "native":
                    self.standalone = keep = True
                    return peer
                self.standalone = False
            finally:
                if not keep:
                    self._stop(peer)
        return self._spawn(self.command)

    def request(self, route, data, emit, stop):
        if self.read_only and route not in ("/sessions", "/read", "/search", "/graph"):
            raise Problem(tr("В этом режиме доступно только чтение."))
        with self.lock:
            if stop.is_set():
                raise Problem(tr("Остановлено."))
            if self.child and self.child.poll() is not None:
                self._stop(self.child)
                self.child = None
            if not self.child:
                self.child = self._start()
            child = self.child
        child.stdin.write(json.dumps(dict(route=route, data=data)).encode() + b"\n")
        child.stdin.flush()
        while True:
            result = decode(child.stdout.readline(MAX_BODY + 1))
            if "body" in result:
                if self.standalone and isinstance(result["body"], dict):
                    if result["body"].get("status") == 424:
                        raise Problem(tr("Модель недоступна. Обновите список (u) и выберите модель (m)."))
                    if result["body"].get("status") == 502:
                        raise Problem(tr("Модель не завершила ответ. Проверьте локальный сервер."))
                    if result["body"].get("status") == 503:
                        raise Problem(tr("Не удалось открыть хранилище Kepos. Проверьте профиль и права доступа."))
                if (self.read_only or self.standalone) and isinstance(result["body"], dict):
                    if result["body"].get("status") == 503:
                        raise Problem(tr("Не удалось открыть локальную базу. Проверьте профиль и перезапустите чтение."))
                    if result["body"].get("status") == 415:
                        raise Problem(tr("Старая запись не читается. Откройте её через make kepos-cli-legacy."))
                if route in ("/queue-chat", "/live-chat") and isinstance(result["body"], dict):
                    return result["body"]
                return checked(result["body"])
            emit(checked(result["event"]))

    def close(self):
        with self.lock:
            child, self.child = self.child, None
            self.job_monitor = False
            self.queue_chat = False
        if child:
            self._stop(child)

    @staticmethod
    def _stop(child):
        if child.poll() is None:
            child.terminate()
        try:
            child.wait(timeout=1)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
        child.stdin.close()
        child.stdout.close()


def peer_ip(host, status):
    """Pin plaintext Serve traffic to the exact device reported by Tailscale."""
    if status.get("BackendState") == "Running":
        for peer in (status.get("Peer") or {}).values():
            if peer.get("DNSName", "").rstrip(".").lower() != host:
                continue
            for value in peer.get("TailscaleIPs", []):
                if ipaddress.ip_address(value) in ipaddress.ip_network("100.64.0.0/10"):
                    return value
    raise Problem(tr("Сервер не найден среди устройств Tailscale."))


class Remote:
    standalone = False

    def __init__(self, address):
        match = re.fullmatch(r"(https?)://([a-z0-9-]+\.[a-z0-9-]+\.ts\.net):8787/?", address)
        if not match:
            raise Problem(tr("Нужен адрес из make kepos-remote, например https://mac.example.ts.net:8787/"))
        scheme, host = match.groups()
        self.name = host.split(".")[0]
        self.origin = address.rstrip("/")
        self.authority = host + ":8787"
        self.tls = scheme == "https"
        self.host = host
        if not self.tls:
            try:
                raw = subprocess.check_output(["tailscale", "status", "--json"], timeout=8,
                                              stderr=subprocess.DEVNULL)
                self.host = peer_ip(host, json.loads(raw))
            except (OSError, ValueError, subprocess.SubprocessError) as exc:
                raise Problem(tr("Включите Tailscale и проверьте tailscale status.")) from exc
        self.token = None
        self.lock = threading.Lock()
        self.active = None

    def pair(self, code):
        code = code.replace(" ", "").replace("-", "")
        if not re.fullmatch(r"[0-9]{12}", code):
            raise Problem(tr("Код входа состоит из 12 цифр."))
        session = self.request("/pair", {"code": code}, None, threading.Event())
        self.token = session.get("token")
        self.standalone = session.get("native") is True
        if not self.token:
            raise Problem(tr("Не удалось войти."))

    def request(self, route, data, emit, stop):
        kind = http.client.HTTPSConnection if self.tls else http.client.HTTPConnection
        conn = kind(self.host, 8787, timeout=10)
        headers = {"Host": self.authority, "Origin": self.origin, "Content-Type": "application/json"}
        if self.token:
            headers["X-Session"] = self.token
        try:
            conn.connect()
            with self.lock:
                if stop.is_set():
                    raise Problem(tr("Остановлено."))
                self.active = conn.sock
                conn.sock.settimeout(315 if route == "/send" else 25)
            conn.request("POST", route, json.dumps(data, ensure_ascii=False).encode(), headers)
            with conn.getresponse() as response:
                if response.status != 200:
                    if response.status in ERRORS:
                        raise Problem(tr(ERRORS[response.status]))
                    raise Problem(tr("Ошибка подключения · HTTP {}", response.status))
                if response.headers.get_content_type() == "application/x-ndjson":
                    for line in iter(lambda: response.readline(MAX_BODY + 1), b""):
                        emit(checked(decode(line)))
                    return {}
                return checked(decode(response.read(MAX_BODY + 1)))
        finally:
            with self.lock:
                self.active = None
            conn.close()

    def close(self):
        with self.lock:
            if self.active:
                try:
                    self.active.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass


def can_monitor(client):
    return supports_jobs(client) and client.job_monitor is True


def supports_jobs(client):
    return isinstance(client, Local) and (client.rust is True or getattr(client, "standalone", False) is True)


def can_queue(client):
    return can_monitor(client) and client.queue_chat is True


def can_live(client):
    return isinstance(client, Local) and client.rust is True and client.live_chat is True


def call(client, route, data=None, emit=None, stop=None):
    """Only a persisted turn receipt means success, even after streamed text."""
    if not (route == "/send" and isinstance(client, (Local, Remote)) and client.standalone
            and data and data.get("requestId")):
        return _call(client, route, data, emit, stop)
    chunks = []

    def remember(text):
        chunks.append(text)
        if emit:
            emit(text)

    try:
        return _call(client, route, data, remember, stop)
    except Problem:
        # A dropped final frame can follow a successful commit. Read only,
        # never append an answer twice or retry the model after disconnect.
        if stop and stop.is_set():
            raise
        try:
            status = _call(client, "/receipt", {"requestId": data["requestId"]}, stop=stop)
            saved = status.get("result")
            branch = data.get("branch", "root")
            if (status.get("state") == "saved" and isinstance(saved, dict)
                    and saved.get("branch") == branch and saved.get("id") and saved.get("turn")
                    and (not data.get("id") or data["id"] == saved["id"])):
                view = _call(client, "/read", {"id": saved["id"], "branch": branch}, stop=stop)
                prefix = "".join(chunks)
                for turn in view.get("turns", []):
                    if (turn.get("id") == saved["turn"] and turn.get("branch") == branch
                            and turn.get("question") == data["question"]
                            and isinstance(turn.get("answer"), str) and turn["answer"].startswith(prefix)):
                        if emit and turn["answer"] != prefix:
                            emit(turn["answer"][len(prefix):])
                        return saved
        except Problem:
            pass
        raise


def _call(client, route, data=None, emit=None, stop=None):
    if route == "/jobs" and not (can_monitor(client) and data == {"action": "list"}):
        raise Problem(tr("Просмотр заданий недоступен."))
    if route == "/queue-chat" and not can_queue(client):
        raise Problem(tr("Очередь недоступна. Запустите make kepos-rust и нажмите u."))
    if route == "/live-chat" and not can_live(client):
        raise Problem(tr("Общий сервер недоступен. Нажмите u, чтобы обновить подключение."))
    discover_jobs = route == "/catalog" and supports_jobs(client)
    if discover_jobs:
        client.job_monitor = False
        client.queue_chat = False
    receipt = {}

    def event(item):
        if item.get("turn") and item.get("id"):
            receipt.update(item)
        elif emit and item.get("text"):
            emit(item["text"])

    try:
        body = client.request(route, data or {}, event, stop or threading.Event())
    except Problem as exc:
        if route == "/queue-chat":
            raise Problem(tr("Проверьте журнал (o) перед повторной отправкой. Черновик сохранён.")) from exc
        raise
    except (ValueError, OSError, http.client.HTTPException) as exc:
        if route == "/queue-chat":
            raise Problem(tr("Проверьте журнал (o) перед повторной отправкой. Черновик сохранён.")) from exc
        raise Problem(tr("Связь с Kepos прервана. Проверьте подключение и обновите историю.")) from exc
    if discover_jobs:
        version = body.get("jobMonitor")
        client.job_monitor = type(version) is int and version == 1
        version = body.get("queueChat")
        client.queue_chat = type(version) is int and version == 1
        # Keep the chosen transport across Esc and failed requests. Only
        # successful explicit discovery may switch back to standalone mode.
        version = body.get("liveChat")
        client.live_chat = can_queue(client) and type(version) is int and version == 1
    if route == "/live-chat":
        if body.get("status") == 503:
            raise Problem(tr("Общий сервер недоступен. Нажмите u, чтобы обновить подключение."))
        if body.get("status") == 504:
            raise Problem(tr("Нет подтверждения записи. Проверьте историю перед повтором."))
        checked(body)
    if route == "/queue-chat":
        if body.get("status") == 503:
            client.queue_chat = False
            raise Problem(tr("Очередь недоступна. Запустите make kepos-rust и нажмите u."))
        if body.get("status") == 409:
            raise Problem(tr("Ветка изменилась или номер занят. Обновите историю (u). Черновик сохранён."))
        if body.get("status") == 429:
            raise Problem(tr("Очередь заполнена. Удалите завершённые задания в веб-интерфейсе."))
        if (not data or not data.get("requestId") or body.get("requestId") != data["requestId"]
                or body.get("state") not in ("queued", "running", "completed", "paused", "unknown",
                                             "cancelled", "failed")):
            raise Problem(tr("Проверьте журнал (o) перед повторной отправкой. Черновик сохранён."))
    if route not in ("/send", "/live-chat"):
        return body
    if not receipt:
        raise Problem(tr("Нет подтверждения записи. Проверьте историю перед повтором."))
    return receipt
