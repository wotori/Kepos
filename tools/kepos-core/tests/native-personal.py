"""Run in an offline Linux build container after building the owner UI and web host."""
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch
import uuid

CORE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(CORE.parent / "kepos-terminal"))
from kepos_tui.client import Remote, call

HOST = "home.a.ts.net:8787"
ORIGIN = "https://" + HOST
HEADERS = {"Host": HOST, "Origin": ORIGIN, "X-Forwarded-Host": HOST,
           "X-Forwarded-Proto": "https", "Tailscale-User-Login": "owner"}
HTTP = http.client.HTTPConnection


class Model(BaseHTTPRequestHandler):
    calls = 0

    def do_GET(self):
        self.rfile.read(int(self.headers.get("content-length", 0)))
        self.send_response(200)
        self.end_headers()
        if self.path == "/api/chat":
            Model.calls += 1
            self.wfile.write(b'{"message":{"content":"hello"},"done":false}\n'
                             b'{"done":true,"done_reason":"stop","eval_count":2}\n')
        elif self.path == "/api/show":
            self.wfile.write(b'{"capabilities":["completion"]}')
        else:
            self.wfile.write(b'{"models":[{"name":"fixture","size":55,"digest":"local-1"}]}')

    do_POST = do_GET

    def log_message(self, *_):
        pass


def check(home):
    fake = home / "tailscale"
    fake.write_text("""#!/bin/sh
case "$*" in
"status --json") echo '{"BackendState":"Running","Self":{"UserID":42,"Online":true,"DNSName":"home.a.ts.net."},"User":{"42":{"LoginName":"owner"}},"CurrentTailnet":{"MagicDNSEnabled":true},"CertDomains":["home.a.ts.net"]}' ;;
"serve status --json") echo '{}' ;;
"serve --https=8787 http://127.0.0.1:"*) echo "$3" > "$HOME/target"; exec /bin/sleep 30 ;;
*) exit 42 ;;
esac
""")
    fake.chmod(0o700)
    env = {"HOME": str(home), "PATH": str(home), "KEPOS_SENSORS": "0"}
    proc = subprocess.Popen([CORE / "target/release/kepos-web-host", "--remote"],
                            env=env, stdout=subprocess.PIPE, text=True)
    try:
        for _ in range(150):
            assert proc.poll() is None
            if (home / "target").exists():
                break
            time.sleep(.02)
        port = int((home / "target").read_text().strip().split(":")[-1])
        code = re.search(r"\d{4} \d{4} \d{4}", "".join(proc.stdout.readline() for _ in range(3)))[0]

        def send(path, data=None, expected=200, **extra):
            connection = HTTP("127.0.0.1", port, timeout=4)
            connection.request("GET" if data is None else "POST", path,
                               None if data is None else json.dumps(data), {**HEADERS, **extra})
            reply = connection.getresponse()
            raw = reply.read()
            connection.close()
            assert reply.status == expected, (path, reply.status)
            return raw

        assert b'data-remote="true"' in send("/")
        send("/", expected=403, **{"Tailscale-User-Login": "other"})
        send("/pair", {}, 403, Origin="https://other.invalid")
        send("/pair", {}, 403, **{"Tailscale-Funnel-Request": "1"})
        assert json.loads(send("/pair", {"code": "wrong"}, 403)) == {"error": "invalid_code"}
        send("/sessions", {}, 403)

        class Proxy(HTTP):
            def __init__(self, host, target, timeout):
                assert host + ":" + str(target) == HOST
                super().__init__("127.0.0.1", port, timeout=timeout)

            def request(self, method, url, body, headers):
                return super().request(method, url, body, {**HEADERS, **headers})

        with patch("http.client.HTTPSConnection", Proxy):
            tui = Remote(ORIGIN)
            tui.pair(code)
            assert tui.standalone and len(tui.token) == 64
            auth = {"X-Session": tui.token}
            send("/session", {}, **auth)
            for path in ("/guest", "/turn", "/files", "/file-set", "/voice", "/voice/status", "/jobs"):
                send(path, {}, 403, **auth)
            send("/read", {"fileTurn": "x"}, 403, **auth)
            send("/send", {"file": {}}, 403, **auth)
            catalog = call(tui, "/catalog")
            assert catalog["remoteCore"]["engine"] == "rust"
            assert not {"agentAvailable", "core", "ownerTasks", "turnProtocol"}.intersection(catalog)
            assert not call(tui, "/sessions")["chats"]
            payload = {"question": "hello", "path": [], "requestId": str(uuid.uuid4()),
                       "model": "ollama:fixture"}
            chunks = []
            receipt = call(tui, "/send", payload, chunks.append)
            assert "".join(chunks) == "hello"
            assert call(tui, "/receipt", {"requestId": payload["requestId"]})["state"] == "saved"
            assert call(tui, "/read", {"id": receipt["id"], "branch": "root"})["turns"][0]["answer"] == "hello"
            assert Model.calls == 1
    finally:
        proc.terminate()
        assert proc.wait(timeout=6) == 0


if __name__ == "__main__":
    if (sys.platform != "linux" or any(p.parent.name != "lo" and int(p.read_text(), 16) & 1
                                      for p in Path("/sys/class/net").glob("*/flags"))
            or any(Path(p).exists() for p in ("/Applications/Tailscale.app", "/usr/local/bin/tailscale",
                                               "/opt/homebrew/bin/tailscale"))):
        sys.exit("Requires isolated Linux with --network=none and no installed Serve binary")
    with ThreadingHTTPServer(("127.0.0.1", 11434), Model) as model, tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        threading.Thread(target=model.serve_forever, daemon=True).start()
        check(Path(tmp))
        model.shutdown()
    print("Personal Serve + TUI + Rust receipt verified")
