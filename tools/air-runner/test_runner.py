"""Offline launcher checks. No uv, torch or model download required."""

import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import engine
import web


def message(role, text):
    return {"role": role, "content": text}


class CheckpointTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)
        for file in engine.FILES:
            (self.path / file).write_text("{}")
        (self.path / "config.json").write_text(
            json.dumps(
                {
                    "model_type": "gemma4",
                    "text_config": {
                        "enable_moe_block": True,
                        "tie_word_embeddings": True,
                    },
                }
            )
        )
        self.name = "model-00001-of-00001.safetensors"
        (self.path / self.name).write_bytes(b"fixture")
        self.index(self.name)

    def index(self, name):
        (self.path / "model.safetensors.index.json").write_text(
            json.dumps({"weight_map": {"a": name}})
        )

    def test_reads_only_local_files(self):
        self.assertEqual(engine.checkpoint(self.path), ({"a": self.name}, 7))
        self.index("../" + self.name)
        with self.assertRaises(ValueError):
            engine.checkpoint(self.path)
        self.index("model-00002-of-00002.safetensors")
        with self.assertRaises(ValueError):
            engine.checkpoint(self.path)

    def test_refuses_custom_code_and_pickle(self):
        for name in ("config.json", "tokenizer_config.json"):
            file = self.path / name
            original = file.read_bytes()
            file.write_text('{"auto_map":{}}')
            with self.assertRaisesRegex(ValueError, "custom"):
                engine.checkpoint(self.path)
            file.write_bytes(original)
        (self.path / "pytorch_model.bin.index.json").touch()
        with self.assertRaisesRegex(ValueError, "pickle"):
            engine.checkpoint(self.path)

    def test_disk_reserve_credits_only_complete_files(self):
        with (
            patch.object(engine, "MODEL", self.path),
            patch.object(engine, "SHARDS", {self.name: 7, "b": 5}),
        ):
            (self.path / "b").write_bytes(b"half")
            self.assertEqual(engine.required(), 3 * 2**30 + 5)

    def test_context_retains_system_and_current_question(self):
        turns = [
            message("system", "s"),
            message("user", "old"),
            message("assistant", "a"),
            message("user", "q"),
        ]
        with patch.object(engine, "CONTEXT", 3):
            self.assertEqual(engine.fit(list, turns, 1), [turns[0], turns[-1]])
            with self.assertRaisesRegex(ValueError, "Shorten"):
                engine.fit(list, turns, 2)
        self.assertEqual(len(turns), 4)


class WebTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        site = Path(folder.name)
        (site / "index.html").write_bytes(b'<html lang="ru">')
        self.called = []
        self.entered = threading.Event()
        self.release = threading.Event()

        def generate(messages, limit, emit):
            self.called.append((messages, limit))
            self.entered.set()
            self.release.wait(timeout=3)
            emit("hello")
            return 1, True

        server = web.ThreadingHTTPServer(
            ("127.0.0.1", 0), web.handler(generate, "test", 32, site)
        )
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(self.release.set)
        threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True).start()
        self.port = server.server_port
        self.request = {
            "model": "test",
            "messages": [message("user", "hey")],
            "stream": True,
            "max_tokens": 400,
        }

    def call(self, endpoint="/v1/chat/completions", body=None, **headers):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            if body is not None:
                headers.setdefault("Origin", f"http://127.0.0.1:{self.port}")
                headers["Content-Type"] = "application/json"
            conn.request(
                "GET" if body is None else "POST",
                endpoint,
                None if body is None else json.dumps(body),
                headers,
            )
            response = conn.getresponse()
            return response.status, response.read()
        finally:
            conn.close()

    def test_loopback_and_allowlist(self):
        self.assertIn(b'data-airllm="true"', self.call("/")[1])
        self.assertEqual(
            json.loads(self.call("/v1/models")[1])["data"][0]["id"], "test"
        )
        self.assertEqual(self.call("/", Host="other.invalid")[0], 403)
        self.assertEqual(self.call("/../config.json")[0], 404)
        self.assertEqual(
            self.call(body=self.request, Origin="https://other.invalid")[0], 403
        )
        for bad in [
            {"model": "elsewhere"},
            {"max_tokens": -1},
            {"messages": [message("assistant", "x")]},
        ]:
            self.assertEqual(self.call(body={**self.request, **bad})[0], 400)
        self.assertFalse(self.called)

    def test_serializes_generation_caps_output_and_finishes_stream(self):
        result = []
        first = threading.Thread(
            target=lambda: result.append(self.call(body=self.request))
        )
        first.start()
        self.assertTrue(self.entered.wait(2))
        self.assertEqual(self.call(body=self.request)[0], 409)
        self.release.set()
        first.join(3)
        status, body = result[0]
        self.assertEqual(status, 200)
        self.assertIn(b"hello", body)
        self.assertTrue(body.endswith(b"data: [DONE]\n\n"))
        self.assertEqual(self.called, [(self.request["messages"], 32)])
