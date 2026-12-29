import curses
from datetime import datetime
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "tools/kepos-terminal"
sys.path.insert(0, str(SOURCE))
try:
    from kepos_tui import app, client, display, jobs
finally:
    sys.path.remove(str(SOURCE))


def job(state, question, **fields):
    return dict(state=state, question=question, model="ollama:test", mode="agent",
                updatedAt=1700000000000, **fields)


class JobMonitorTests(unittest.TestCase):
    def connect(self, peer, version=1):
        self.ui = app.App(peer)
        self.calls = []
        self.data = {"/sessions": {"chats": [], "projects": []},
                     "/catalog": {"models": [], "jobMonitor": version},
                     "/memory": {"rows": []}, "/jobs": {"jobs": []}}

        def request(route, data, emit, stop):
            self.calls.append((route, data))
            return self.data[route]

        transport = patch.object(peer, "request", side_effect=request)
        transport.start()
        self.addCleanup(transport.stop)
        self.ui.refresh()
        self.drain()
        self.calls.clear()
        return self.ui

    def drain(self):
        until = time.monotonic() + 2
        while self.ui.busy and time.monotonic() < until:
            self.ui.poll()
            time.sleep(0.001)
        self.assertFalse(self.ui.busy)
        self.assertFalse(self.ui.error, self.ui.message)

    def draw(self, h=12, w=40):
        text = []

        def put(y, x, value, *args):
            self.assertTrue(0 <= y < h and 0 <= x and x + display.cells(value) < w)
            text.append(value)

        display.workspace(self.ui, put, h, w)
        return " ".join(text)

    def test_queue_requires_a_distinct_local_capability_and_chat_editor(self):
        for peer, flag in [(client.Remote("https://home.example.ts.net:8787/"), 1),
                           (client.Local(), 1), (client.Local(rust=True), True),
                           (client.Local(rust=True), "1"), (client.Local(rust=True), 2)]:
            with self.subTest(peer=peer.name, flag=flag):
                ui = self.connect(peer)
                self.data["/catalog"]["queueChat"] = flag
                ui.refresh()
                self.drain()
                self.calls.clear()
                ui.compose()
                ui.insert("text")
                ui.handle("\x14")
                self.assertIsNotNone(ui.edit)
                self.assertNotIn("Ctrl+T", ui.status())
                with self.assertRaises(client.Problem):
                    client.call(peer, "/queue-chat", {})
                self.assertEqual(self.calls, [])

    def test_shared_owner_requires_explicit_local_capabilities(self):
        for peer, flag in [(client.Remote("https://home.example.ts.net:8787/"), 1),
                           (client.Local(), 1), (client.Local(rust=True), True),
                           (client.Local(rust=True), "1"), (client.Local(rust=True), 2)]:
            with self.subTest(peer=peer.name, flag=flag):
                ui = self.connect(peer)
                self.data["/catalog"].update(queueChat=1, liveChat=flag)
                ui.refresh()
                self.drain()
                self.assertFalse(client.can_live(peer))
                with self.assertRaises(client.Problem):
                    client.call(peer, "/live-chat", {})
                self.assertNotIn("/live-chat", [r for r, _ in self.calls])

    def test_shared_owner_loss_never_replays_locally_or_clears_the_draft(self):
        peer = client.Local(rust=True)
        ui = self.connect(peer)
        self.data["/catalog"].update(queueChat=1, liveChat=1, replyThinking=True,
                                     models=[{"id": "llama", "name": "Example"}], loaded=["llama"])
        self.calls.clear()
        ui.refresh()
        self.drain()
        self.assertTrue(client.can_live(peer))
        self.assertEqual([r for r, _ in self.calls], ["/sessions", "/catalog"])
        self.assertEqual(ui.models, [("llama", "Example", True)])
        self.assertIn("общий сервер", peer.name)
        ui.thinking, ui.length = True, "medium"
        ui.set_view(dict(app.EMPTY, id="chat", branch="fork", turns=[{"id": "a"}, {"id": "b"}]))
        self.calls.clear()
        self.data["/live-chat"] = {"status": 504}
        ui.compose()
        ui.insert("来自终端")
        ui.handle(curses.KEY_F1)
        self.assertIn("Общий сервер", str(ui.guide.lines(60, 200)))
        ui.handle(app.ESC)
        ui.handle("\r")
        until = time.monotonic() + 2
        while ui.busy and time.monotonic() < until:
            ui.poll()
            time.sleep(0.001)
        self.assertTrue(ui.error)
        self.assertEqual(ui.draft(), "来自终端")
        self.assertIsNone(ui.pending)
        self.assertEqual(len(self.calls), 1)
        route, data = self.calls[0]
        self.assertEqual(route, "/live-chat")
        self.assertEqual(data["path"], ["a", "b"])
        self.assertEqual(data["branch"], "fork")
        self.assertTrue(data["thinking"])
        self.assertEqual(data["replyLength"], "medium")
        peer.close()
        self.assertTrue(client.can_live(peer))
        self.data["/catalog"].pop("liveChat")
        client.call(peer, "/catalog")
        self.assertFalse(client.can_live(peer))

    def test_queue_keeps_an_unconfirmed_draft_and_reuses_its_id_only_on_explicit_retry(self):
        ui = self.connect(client.Local(rust=True))
        self.data["/catalog"].update(queueChat=1, replyThinking=True)
        ui.refresh()
        self.drain()
        ui.model, ui.thinking, ui.length = "llama", True, "medium"
        ui.set_view(dict(app.EMPTY, id="chat", branch="fork", turns=[{"id": "a"}, {"id": "b"}]))
        ui.compose()
        ui.insert("пример 中文")
        self.assertIn("Ctrl+T", ui.status())
        ui.handle(curses.KEY_F1)
        self.assertIn("F6", str(ui.guide.lines(60, 200)))
        ui.handle(app.ESC)
        self.calls.clear()
        self.data["/queue-chat"] = {"state": "queued", "requestId": "wrong"}
        ui.handle("\x14")
        until = time.monotonic() + 2
        while ui.busy and time.monotonic() < until:
            ui.poll()
            time.sleep(0.001)
        self.assertTrue(ui.error)
        self.assertEqual(ui.draft(), "пример 中文")
        self.assertEqual(len(self.calls), 1)
        route, data = self.calls[0]
        self.assertEqual(route, "/queue-chat")
        self.assertEqual(data, dict(id="chat", branch="fork", path=["a", "b"], question=ui.draft(),
                                    thinking=True, model="llama", replyLength="medium",
                                    requestId=data["requestId"]))
        self.data["/queue-chat"]["requestId"] = data["requestId"]
        ui.compose()
        ui.handle(curses.KEY_F6)
        self.drain()
        self.assertEqual(self.calls, [(route, data)] * 2)
        self.assertIn("В очереди", ui.message)
        self.assertFalse(ui.draft())
        self.assertEqual(len(ui.view["turns"]), 2)
        ui.prompt("test", lambda value: self.fail("not a message"))
        ui.insert("unrelated")
        ui.handle("\x14")
        self.assertEqual(len(self.calls), 2)
        ui.client.close()
        self.assertFalse(client.can_queue(ui.client))

    def test_only_local_rust_with_exact_catalog_version_can_request_a_snapshot(self):
        for peer, flag in [(client.Remote("https://home.example.ts.net:8787/"), 1),
                           (client.Local(), 1), (client.Local(rust=True), True),
                           (client.Local(rust=True), "1"), (client.Local(rust=True), 2)]:
            with self.subTest(peer=peer.name, flag=flag):
                ui = self.connect(peer, flag)
                ui.handle("o")
                ui.handle("щ")
                self.assertIsNone(ui.menu)
                ui.handle(":")
                self.assertNotIn("o", dict(ui.menu[1]).values())
                ui.handle(curses.KEY_F1)
                self.assertNotIn("Фоновые задания", str(ui.guide.lines(60, 200)))
                with self.assertRaises(client.Problem):
                    client.call(peer, "/jobs", {"action": "list"})
                self.assertEqual(self.calls, [])

    def test_empty_snapshot_refresh_read_only_and_catalog_downgrade(self):
        ui = self.connect(client.Local(rust=True))
        ui.handle(":")
        self.assertIn("o", dict(ui.menu[1]).values())
        ui.handle(app.ESC)
        ui.handle("o")
        self.drain()
        self.assertIn("пока нет заданий", self.draw())
        ui.handle(curses.KEY_F1)
        self.assertIn("o или щ", str(ui.guide.lines(60, 200)))
        ui.handle(app.ESC)
        ui.handle("\r")
        ui.handle("u")
        self.drain()
        ui.handle(app.ESC)
        for data in ({"action": "submit"}, {"action": "cancel"}, {"action": "list", "id": "c"}):
            with self.assertRaises(client.Problem):
                client.call(ui.client, "/jobs", data)
        self.assertEqual(self.calls, [("/jobs", {"action": "list"})] * 2)
        del self.data["/catalog"]["jobMonitor"]
        ui.handle("u")
        self.drain()
        ui.handle("o")
        self.assertIsNone(ui.menu)
        self.assertFalse(ui.busy)

    def test_active_first_manual_refresh_and_jump_to_saved_turn_by_identity(self):
        ui = self.connect(client.Local(rust=True))
        pending = job("running", "Почему 界?\n\x1b[2J", id="chat", branch="b")
        older = job("completed", "Раньше", turn="other")
        self.data["/jobs"]["jobs"] = [pending, older]
        ui.handle("щ")
        self.drain()
        text = self.draw()
        self.assertIn("веб-хост мог остановиться", text)
        self.assertLess(text.index("В работе"), text.index("Готово"))
        self.assertIn("Почему 界?", text)
        self.assertNotIn("\x1b", text)
        self.assertIn(datetime.fromtimestamp(1700000000).strftime("%d.%m %H:%M"), text)
        self.assertNotIn("Enter", text)
        ui.handle("\r")
        ui.handle(curses.KEY_DOWN)
        ui.handle("\r")
        self.assertEqual(len(self.calls), 1)
        self.data["/jobs"]["jobs"] = [dict(pending, state="needs_input", turn="exact")]
        self.data["/sessions"]["chats"] = [dict(id="chat", branches=[dict(id="b", parent="root")])]
        self.data["/read"] = dict(app.EMPTY, id="chat", branch="b", turns=[
            dict(id=key, question=key, branch="b", answer="Ответ") for key in ("first", "exact", "last")])
        ui.handle("г")
        self.drain()
        self.assertIn("Enter", self.draw(24, 100))
        ui.handle("\r")
        self.drain()
        ui.layout(52)
        self.assertEqual(self.calls, [("/jobs", {"action": "list"})] * 2 +
                         [("/sessions", {}), ("/read", {"id": "chat", "branch": "b"})])
        self.assertEqual(ui.entries[ui.index]["branch"], "b")
        self.assertEqual(ui.selected_id(), "exact")
        self.assertEqual(ui.view["branch"], "b")

    def test_missing_turn_after_snapshot_does_not_open_another_answer(self):
        ui = self.connect(client.Local(rust=True))
        self.data["/jobs"]["jobs"] = [job("completed", "Вопрос", id="c", branch="root", turn="t")]
        self.data["/read"] = dict(app.EMPTY, id="c")
        ui.handle("o")
        self.drain()
        ui.handle("\r")
        self.drain()
        self.assertIn("недоступен", ui.message)
        self.assertIs(ui.view, app.EMPTY)

    def test_snapshot_preserves_core_order_even_when_fifo_differs_from_timestamp_order(self):
        items = [dict(job("running", "Работа"), updatedAt=10),
                 dict(job("queued", "Первый"), updatedAt=2),
                 dict(job("queued", "Второй"), updatedAt=5)]
        items += [dict(job(state, state), updatedAt=99) for state in jobs.STATES
                  if state not in ("queued", "running")]
        ordered = [label for label, _ in jobs.rows({"jobs": items})]
        self.assertEqual(ordered, [item["question"] for item in items])
