"""One loopback origin for the compiled Kepos Web client and the text model."""

import json
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from energy import Meter, settings

SITE = Path(__file__).resolve().parents[1] / "qwen-runner/web/dist/site"
PORT = 8181
TYPES = {
    ".css": "text/css",
    ".js": "text/javascript",
    ".svg": "image/svg+xml",
    ".html": "text/html",
}


def parse(body, model, cap, threads=None, default="standard"):
    data = json.loads(body)
    if (
        not isinstance(data, dict)
        or data.get("model") != model
        or data.get("stream") is not True
    ):
        raise ValueError("Invalid model or stream setting.")
    messages = data.get("messages")
    mode = data.get("power", default)
    count, cap = settings(mode, threads, cap)
    limit = data.get("max_tokens", cap)
    if (
        type(limit) is not int
        or limit <= 0
        or not isinstance(messages, list)
        or not 1 <= len(messages) <= 402
    ):
        raise ValueError("Invalid token limit or message count.")
    expected = "user"
    turns = []
    for i, item in enumerate(messages):
        if not isinstance(item, dict) or not isinstance(item.get("content"), str):
            raise TypeError("Invalid content.")
        role = item.get("role")
        if role == expected:
            expected = "assistant" if role == "user" else "user"
        elif not (i == 0 and role == "system"):
            raise ValueError("Invalid role order.")
        turns.append({"role": role, "content": item["content"]})
    if expected != "assistant" or not turns[-1]["content"].strip():
        raise ValueError("Expected a user question.")
    return turns, min(limit, cap), mode, count


def handler(generate, model, cap, site=SITE, threads=None, default="standard"):
    busy = threading.Lock()

    class Client(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def setup(self):
            super().setup()
            self.connection.settimeout(30)

        def trusted(self, post=False):
            host = f"127.0.0.1:{self.server.server_port}"
            origin = self.headers.get("Origin")
            return self.headers.get("Host") == host and (
                origin == "http://" + host or (not post and origin is None)
            )

        def respond(self, mime, body=None):
            self.send_response(200)
            self.send_header("Content-Type", mime + "; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Cross-Origin-Resource-Policy", "same-origin")
            self.end_headers()
            if body is not None:
                self.wfile.write(body)

        def do_GET(self):
            if not self.trusted():
                return self.send_error(403)
            if self.path == "/v1/models":
                return self.respond(
                    "application/json", json.dumps({"data": [{"id": model}]}).encode()
                )
            if self.path == "/":
                path = site / "index.html"
            elif re.fullmatch(r"/(assets/[\w.-]+\.(?:js|css)|kepos\.svg)", self.path):
                path = site / self.path[1:]
            else:
                return self.send_error(404)
            if not path.is_file() or path.is_symlink():
                return self.send_error(404)
            body = path.read_bytes()
            if path.suffix == ".html":
                tag = f'<html data-airllm="true" data-mode="{default}" data-cap="{cap or 0}" '
                body = body.replace(b"<html ", tag.encode(), 1)
            self.respond(TYPES[path.suffix], body)

        def event(self, data):
            with self.output:
                self.wfile.write(b"data: " + json.dumps(data).encode() + b"\n\n")
                self.wfile.flush()

        def do_POST(self):
            if not self.trusted(post=True):
                return self.send_error(403)
            if self.path != "/v1/chat/completions":
                return self.send_error(404)
            if (
                self.headers.get_content_type() != "application/json"
                or "Transfer-Encoding" in self.headers
            ):
                return self.send_error(415)
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 2**20:
                    return self.send_error(413)
                messages, limit, mode, count = parse(
                    self.rfile.read(length), model, cap, threads, default
                )
            except (ValueError, TypeError, RecursionError):
                return self.send_error(400)
            if not busy.acquire(blocking=False):
                return self.send_error(409)
            try:
                self.output = threading.Lock()
                self.respond("text/event-stream")

                def emit(text):
                    self.event({"choices": [{"delta": {"content": text}}]})

                def report(point):
                    self.event({"meter": {**point, "mode": mode, "threads": count}})

                with Meter(report) as meter:
                    tokens, capped = generate(messages, limit, emit, count)
                self.event(
                    {
                        "energy": {
                            **meter.result,
                            "tokens": tokens,
                            "mode": mode,
                            "threads": count,
                        }
                    }
                )
                if capped:
                    emit("\n\n[Достигнут лимит ответа]")
                self.wfile.write(b"data: [DONE]\n\n")
            except ConnectionError:
                pass
            except (OSError, RuntimeError, ValueError, TypeError, MemoryError) as exc:
                print(f"AirLLM: {type(exc).__name__}: {exc}", file=sys.stderr)
                self.event({"error": "generation"})
            finally:
                busy.release()

    return Client


def serve(generate, model, cap, threads, default):
    with ThreadingHTTPServer(
        ("127.0.0.1", PORT),
        handler(generate, model, cap, threads=threads, default=default),
    ) as server:
        print(f"Kepos Web · http://127.0.0.1:{PORT}/ · Ctrl+C to stop", flush=True)
        server.serve_forever()
