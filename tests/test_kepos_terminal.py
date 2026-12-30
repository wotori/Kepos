import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

SOURCE = Path(__file__).resolve().parents[1] / "tools/kepos-terminal"
sys.path.insert(0, str(SOURCE))
try:
    from kepos_tui import app, battery, client, display, library, mathtext
finally:
    sys.path.remove(str(SOURCE))


class TerminalDataTests(unittest.TestCase):
    def test_area_filters_preserve_automatic_tags_projects_and_goals(self):
        chat = {"project": "p", "directions": {"areas": ["Сети"], "goals": ["Проекты"]},
                "labels": {"tags": ["Modbus", "Modbus"]}, "insights": 1}
        rows = library.filter_list([chat], [{"id": "p", "name": "Дом"}])
        self.assertIn(("Проект  /  Дом  ·  1", ("Проект", "p")), rows)
        self.assertIn(("Тег  /  Modbus  ·  1", ("Тег", "Modbus")), rows)
        self.assertIn(("★ Инсайты", ""), dict(rows).values())
        self.assertEqual(library.directions(chat, "Тест, Измерения "),
                         {"goals": ["Проекты"], "areas": ["Тест", "Измерения"]})
        self.assertIsNone(library.directions(chat, " "))

    def test_tree_keeps_actual_anchor_and_empty_child(self):
        graph = {"title": "Дом", "turns": [
            {"branch": "root", "id": "1", "question": "Один"},
            {"branch": "root", "id": "2", "question": "Два"},
            {"branch": "b", "id": "3", "question": "Три", "insights": 1}],
            "branches": [{"id": "b", "title": "Ветка", "at": "1"},
                         {"id": "c", "title": "Подветка", "at": "3"}]}
        rows = library.tree_rows(graph, "b")
        self.assertEqual([pair for _, pair in rows], [
            ("root", None), ("root", "1"), ("b", None), ("b", "3"), ("c", None), ("root", "2")])
        self.assertIn("★", rows[3][0])
        self.assertIn("●", rows[2][0])
        self.assertEqual(len(library.anchor({"id": "1", "question": "🐍" * 1500})["quote"]), 1000)

    def test_resident_first_no_launch_only_models(self):
        choices = library.model_choices({"models": [
            {"id": "ollama:a", "name": "a"}, {"id": "llama:key:b", "name": "b"},
            {"id": "gguf:c", "name": "c", "load": "c"}]}, {"rows": [{"id": "llama"}]})
        self.assertEqual(choices, [("llama:key:b", "b", True), ("ollama:a", "a", False)])

    def test_terminal_width_paste_safety_and_multiline_cursor(self):
        self.assertNotIn("\x1b", display.safe("\x1b[2J"))
        text = "Проверка 安全" * 200
        self.assertTrue(all(display.cells(line) <= 23 for line in display.wrap(text, 23)))
        self.assertEqual(display.editor_lines("да\n界", 4, 8), (["да", "界"], (1, 2)))

    def test_battery_discharge_is_measured_on_client_and_resets_on_charge(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bat = root / "BAT0"
            bat.mkdir()
            for field, value in [("status", "Discharging"), ("capacity", "70"),
                                 ("energy_now", "36000000"), ("power_now", "6000000")]:
                (bat / field).write_text(value)
            meter = battery.Battery()
            meter.update(0, battery.sample(root))
            (bat / "energy_now").write_text("35950000")
            meter.update(30, battery.sample(root))
            self.assertIn("6.0 W", meter.summary())
            self.assertIn("0.05 Вт·ч", " ".join(meter.report()))
            (bat / "status").write_text("Charging")
            meter.update(60, battery.sample(root))
            self.assertIsNone(meter.start)
            self.assertNotIn(" W", meter.summary())
            self.assertFalse(battery.sample(bat))


class TerminalFormulaTests(unittest.TestCase):
    def render(self, text, width=70):
        return list(mathtext.lines(text, width))

    def test_inline_letters_and_notation(self):
        self.assertEqual(self.render(r"Пусть $x_i^2 + \alpha^{12} \le \pi$ и \(n \in \mathbb{N}\)."),
                         ["Пусть xᵢ² + α¹² ≤ π и n ∈ ℕ."])
        self.assertEqual(self.render(r"$\frac{x+1}{2y} \to \sqrt{2}$"), ["(x+1)/(2y) → √2"])
        self.assertEqual(self.render(r"$-12В$ и $e^{-x}$"), ["-12В и e⁻ˣ"])

    def test_display_fraction_baseline_limits_and_complex_power(self):
        self.assertEqual(self.render(r"\[\int_0^1 x^2\,dx = \frac{1}{3}\]", 18),
                         ["  1          1", "  ∫ x² dx = ───", "  0          3"])
        self.assertEqual(self.render(r"$$e^{i\pi} + 1 = 0$$", 12), [" iπ", "e   + 1 = 0"])
        nested = self.render(r"$$\frac{1}{1+\frac{1}{x}}$$")
        self.assertEqual(len(nested), 5)
        self.assertEqual(nested[1].strip(), "───────")
        self.assertEqual(nested[3].strip(), "1+───")

    def test_fenced_math_and_multiline_display(self):
        for delimiter, end in [("$$", "$$"), (r"\[", r"\]"), ("```math", "```"),
                               ("```latex", "```"), ("~~~tex", "~~~")]:
            text = "До\n" + delimiter + "\n" + r"\frac{a}" + "\n{b}\n" + end + "\nПосле"
            self.assertEqual([s.strip() for s in self.render(text)], ["До", "a", "───", "b", "После"])
        self.assertEqual([s.strip() for s in self.render(r"$$\sum_{k=1}^n k$$")], ["n", "∑  k", "k=1"])

    def test_paths_prices_code_and_incomplete_markup_are_preserved(self):
        for original in (r"От $5 до $10, \$20 и ~/foo_bar", r"`$x^2$` и ``\(\alpha\)``",
                         "```py\nprint('$x^2$')\n```", "```\n$x^2$", r"$$x_1 + \frac{a}{b}",
                         r"\(\unknown{x_i}\)", r"$\frac{a}{b$", r"$a^$", r"$x_{y$", r"$$\int^1_0",
                         "$" + "{" * 50 + "x" + "}" * 50 + "$", "$" + "a" * 2500 + "$"):
            with self.subTest(original=original[:20]):
                self.assertEqual(self.render(original), list(display.wrap(original, 70)))
        self.assertEqual(self.render("`$x^2$` и $x^2$"), ["`$x^2$` и x²"])
        self.assertNotIn("\x1b", "".join(self.render("$$\x1b[2J$$")))

    def test_narrow_output_and_wide_cells(self):
        source = r"$$\frac{界+1}{x} + \frac{1}{1+x}$$"
        wide = self.render(source, 40)
        self.assertEqual(len(wide), 3)
        self.assertEqual(display.cells(wide[0].rsplit("1", 1)[0]),
                         display.cells(wide[2].rsplit("1+x", 1)[0]) + 1)
        narrow = self.render(source, 9)
        self.assertTrue(all(display.cells(row) <= 9 for row in narrow))
        self.assertNotIn("─", "".join(narrow))
        self.assertIn("(界+1)/x", "".join(narrow))

    def test_live_and_saved_transcripts_toggle_without_rewriting_history(self):
        ui = app.App(None)
        turn = dict(branch="root", id="t", question=r"$a^2$", answer=r"$$\frac{1}{2}$$")
        view = dict(app.EMPTY, id="c", turns=[turn], notes=[dict(at="t", text=r"$\pi$")])
        original = json.dumps(view)
        ui.set_view(view)
        ui.layout(44)
        rows = lambda: "\n".join(line for _, line in ui.lines)
        for word in ("a²", "───", "✎ π"):
            self.assertIn(word, rows())
        ui.handle("x")
        ui.layout(44)
        self.assertIn(turn["answer"], rows())
        self.assertIn(turn["question"], rows())
        ui.handle("ч")
        ui.layout(44)
        self.assertIn("───", rows())
        self.assertEqual(json.dumps(view), original)
        ui.pending = {"question": "$x^2$", "answer": r"\[\sqrt{3}"}
        ui.layout(44)
        self.assertIn(r"\[\sqrt{3}", rows())
        ui.pending["answer"] += r"\]"
        ui.layout(44)
        self.assertIn("√3", rows())
        self.assertIn("x²", rows())
        ui.pending = None
        ui.compose()
        ui.handle("x")
        self.assertEqual(ui.text, "x")
        self.assertTrue(ui.formulas)


class TransportTests(unittest.TestCase):
    def test_native_terminal_only_offers_queue_after_host_discovery(self):
        with patch.object(Path, "is_file", return_value=True):
            peer = client.Local()
        task = {"requestId": "test", "question": "Очередь"}
        with patch.object(peer, "request", side_effect=[
            {"jobMonitor": 1, "queueChat": 1},
            {"requestId": "test", "state": "queued"},
            {"jobs": []},
            {"models": []},
        ]) as request:
            with self.assertRaises(client.Problem):
                client.call(peer, "/queue-chat", task)
            client.call(peer, "/catalog")
            self.assertTrue(client.can_queue(peer))
            self.assertFalse(client.can_live(peer))
            self.assertEqual(client.call(peer, "/queue-chat", task)["state"], "queued")
            self.assertEqual(client.call(peer, "/jobs", {"action": "list"}), {"jobs": []})
            with self.assertRaises(client.Problem):
                client.call(peer, "/jobs", {"action": "cancel", "requestId": "test"})
            client.call(peer, "/catalog")
            self.assertFalse(client.can_monitor(peer) or client.can_queue(peer))
            self.assertEqual(request.call_count, 4)

    def test_native_terminal_resolves_a_lost_receipt_without_resending(self):
        with patch.object(Path, "is_file", return_value=True):
            peer = client.Local()
        data = {"requestId": "id", "question": "test", "branch": "fork", "id": "c"}
        saved = {"turn": "t", "branch": "fork", "id": "c"}
        routes, chunks = [], []

        def disconnected(route, body, emit, stop):
            routes.append(route)
            if route == "/send":
                emit({"text": "a"})
                raise OSError()
            if route == "/receipt":
                self.assertEqual(body, {"requestId": "id"})
                return {"state": "saved", "result": saved}
            return {"turns": [{"id": "t", "branch": "fork", "question": "test", "answer": "abc"}]}

        with patch.object(peer, "request", side_effect=disconnected):
            self.assertEqual(client.call(peer, "/send", data, chunks.append), saved)
            self.assertEqual(chunks, ["a", "bc"])
            self.assertEqual(routes, ["/send", "/receipt", "/read"])

    def test_native_terminal_pins_the_visible_path_and_never_spawns_node(self):
        with patch.object(Path, "is_file", return_value=True), patch("kepos_tui.client.subprocess.Popen") as popen:
            peer = client.Local()
            self.addCleanup(peer.close)
            self.assertFalse(client.can_live(peer) or client.can_monitor(peer))
            ui = app.App(peer)
            ui.view = dict(app.EMPTY, id="c", branch="fork", turns=[{"id": "parent"}, {"id": "leaf"}])
            ui.model = "ollama:fixture"
            ui.request = Mock()
            ui.send("follow")
            route, data = ui.request.call_args.args[:2]
            self.assertEqual((route, data["path"]), ("/send", ["parent", "leaf"]))
            popen.return_value.stdout.readline.side_effect = [
                b'{"owner":0,"transport":"native"}\n',
                b'{"event":{"text":"ok"}}\n', b'{"event":{"id":"c","turn":"next"}}\n', b'{"body":{}}\n'
            ]
            chunks = []
            self.assertEqual(client.call(peer, route, data, chunks.append)["turn"], "next")
            self.assertEqual(chunks, ["ok"])
            command = popen.call_args.args[0]
            self.assertEqual([Path(command[0]).name, *command[1:]], ["kepos-native", "bridge"])
            popen.assert_called_once()

    def test_native_rejects_mixed_transports_before_creating_a_profile(self):
        with tempfile.TemporaryDirectory() as home:
            for flags, server in [(["--rust"], ""), (["--reader"], ""), ([], "https://home.example.ts.net")]:
                result = subprocess.run(
                    [sys.executable, "-B", str(SOURCE), "--native", "--check", *flags],
                    env={"HOME": home, "KEPOS_SERVER": server, "PYTHONUTF8": "1"}, capture_output=True, timeout=5,
                )
                self.assertEqual(result.returncode, 2)
                self.assertIn(b"KEPOS_SERVER", result.stderr)
                self.assertEqual(list(Path(home).iterdir()), [])

    def test_reader_only_starts_store_for_an_explicit_read(self):
        with patch.object(Path, "is_file", return_value=True), patch("kepos_tui.client.subprocess.Popen") as popen:
            peer = client.Local(reader=True)
            self.addCleanup(peer.close)
            for route in ["/note", "/catalog", "/send", "/rename", "/memory", "/branch"]:
                with self.assertRaises(client.Problem):
                    client.call(peer, route)
            popen.assert_not_called()
            popen.return_value.stdout.readline.return_value = b'{"body":{"chats":[],"projects":[]}}\n'
            self.assertEqual(client.call(peer, "/sessions")["chats"], [])
            command = popen.call_args.args[0]
            self.assertEqual([Path(command[0]).name, *command[1:]], ["kepos-store", "browse"])
            self.assertFalse(client.can_live(peer) or client.can_monitor(peer))

    def test_reader_never_pairs_or_creates_a_profile(self):
        with tempfile.TemporaryDirectory() as home:
            for flags in [["--rust"], ["--server", "https://home.example.ts.net"]]:
                result = subprocess.run(
                    [sys.executable, "-B", str(SOURCE), "--reader", "--check", *flags],
                    env={"HOME": home, "PYTHONUTF8": "1"}, capture_output=True, timeout=5,
                )
                self.assertEqual(result.returncode, 2)
                self.assertIn(b"KEPOS_SERVER", result.stderr)
                self.assertEqual(list(Path(home).iterdir()), [])

    def test_rust_is_local_only_before_pairing_or_opening_history(self):
        server = "https://home.example.ts.net:8787"
        with tempfile.TemporaryDirectory() as home:
            for args, default in [(["--server", server], ""), ([], server), (["--server", ""], server)]:
                with self.subTest(args=args, default=default):
                    result = subprocess.run(
                        [sys.executable, "-B", str(SOURCE), "--check", "--rust", *args],
                        env={"HOME": home, "KEPOS_SERVER": default, "PYTHONUTF8": "1"},
                        input="", capture_output=True, encoding="utf-8", timeout=5,
                    )
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn("--rust доступен только локально", result.stderr)
                    self.assertEqual(list(Path(home).iterdir()), [])

    def test_rust_terminal_changes_owner_only_after_explicit_refresh(self):
        peer = client.Local()
        peer.path = Path(sys.executable)
        idle, linked, lost, unknown = (Mock() for _ in range(4))
        for child, version in ((idle, 0), (linked, 1), (lost, 0), (unknown, 1)):
            child.poll.return_value = None
            child.stdout.readline.side_effect = [
                json.dumps({"owner": version, "transport": "other" if child is unknown else "native"}).encode(),
                b'{"body":{"chats":[]}}', b'{"body":{"status":423}}',
            ]
        with patch.object(peer, "_spawn", side_effect=[idle, linked, lost, unknown]) as spawn:
            try:
                self.assertEqual(client.call(peer, "/sessions"), {"chats": []})
                self.assertTrue(peer.standalone and not peer.native)
                with self.assertRaisesRegex(client.Problem, "Профиль занят"):
                    client.call(peer, "/sessions")
                peer.rediscover()
                self.assertEqual(client.call(peer, "/sessions"), {"chats": []})
                self.assertTrue(peer.native and peer.standalone)
                peer.close()
                with self.assertRaises(client.Problem):
                    client.call(peer, "/rename", {"title": "Never replay"})
                lost.stdin.write.assert_not_called()
                peer.rediscover()
                with self.assertRaises(client.Problem):
                    client.call(peer, "/sessions")
                unknown.stdin.write.assert_not_called()
                self.assertEqual(spawn.call_count, 4)
            finally:
                peer.close()

    def test_malformed_owner_greeting_never_falls_back_to_another_host(self):
        for value in (False, True, 2, "0", None, 1, 0):
            with self.subTest(value=value):
                peer = client.Local()
                peer.path = Path(sys.executable)
                with patch.object(peer, "_spawn") as spawn:
                    child = spawn.return_value
                    child.stdout.readline.return_value = json.dumps({"owner": value}).encode()
                    with self.assertRaises(client.Problem):
                        client.call(peer, "/sessions")
                    child.stdin.write.assert_not_called()
                    self.assertEqual(spawn.call_count, 1)

    def test_reject_lookalike_origins_and_non_tailnet_peers(self):
        for url in ["http://localhost:8787", "https://x.y.ts.net:8787/?token=foo",
                    "https://x.y.ts.net:8787@foo", "http://x.y.ts.net.example:8787"]:
            with self.assertRaises(client.Problem):
                client.Remote(url)
        status = {"BackendState": "Running", "Peer": {"a": {
            "DNSName": "home.example.ts.net.", "TailscaleIPs": ["192.0.2.1", "100.72.0.1"]}}}
        self.assertEqual(client.peer_ip("home.example.ts.net", status), "100.72.0.1")
        with self.assertRaises(client.Problem):
            client.peer_ip("elsewhere.example.ts.net", status)
        status["BackendState"] = "Stopped"
        with self.assertRaises(client.Problem):
            client.peer_ip("home.example.ts.net", status)

    @patch("kepos_tui.client.http.client.HTTPSConnection")
    def test_personal_pair_and_stream_require_final_receipt(self, connection):
        remote = client.Remote("https://home.example.ts.net:8787/")
        conn = connection.return_value
        response = conn.getresponse.return_value.__enter__.return_value
        response.headers.get_content_type.return_value = "application/json"
        response.status = 200
        response.read.return_value = b'{"token":"session"}'
        remote.pair("0000 0000 0000")
        _, route, body, headers = conn.request.call_args.args
        self.assertEqual(route, "/pair")
        self.assertEqual(headers["Origin"], "https://home.example.ts.net:8787")
        self.assertNotIn("X-Session", headers)
        self.assertEqual(json.loads(body)["code"], "000000000000")
        response.headers.get_content_type.return_value = "application/x-ndjson"
        response.readline.side_effect = [b'{"text":"ok"}\n', b'{"turn":"t","id":"c"}\n', b'']
        output = []
        self.assertEqual(client.call(remote, "/send", {}, output.append)["id"], "c")
        self.assertEqual(output, ["ok"])
        self.assertEqual(conn.request.call_args.args[-1]["X-Session"], "session")
        response.readline.side_effect = [b'{"text":"partial"}\n', b'']
        with self.assertRaises(client.Problem):
            client.call(remote, "/send")
        response.status = 302
        with self.assertRaises(client.Problem):
            client.call(remote, "/sessions")
        self.assertEqual(conn.request.call_count, 4)

    def test_cancel_before_write(self):
        stopped = threading.Event()
        stopped.set()
        with patch("kepos_tui.client.subprocess.Popen") as popen:
            with self.assertRaises(client.Problem):
                client.call(client.Local(), "/send", stop=stopped)
            popen.assert_not_called()


class ChatTests(unittest.TestCase):
    def gallery(self):
        from devos.art import Card, Discussion
        card = Card("Поэзия", "Письмо", "Первая строка\nВторая строка", "Сборник", 3, 20)
        self.ui = app.App(self, Discussion(card, "ollama:sample"))
        return self.ui

    def test_card_creates_no_empty_chat_and_is_quoted_only_once(self):
        ui = self.gallery()
        self.name = "Test"
        drawn = []
        display.workspace(ui, lambda y, x, text, *a: drawn.append(text), 22, 100)
        self.assertIn("Первая строка", "".join(drawn))
        ui.insert("Что это значит?")
        ui.handle(app.ESC)
        self.assertFalse(self.calls)
        self.assertNotIn("id", ui.view)
        ui.handle("\r")
        ui.handle("\r")
        self.drain()
        first = self.calls[0][1]
        self.assertNotIn("id", first)
        self.assertEqual(first["question"], "Что это значит?\n\n> Поэзия · Письмо\n> Первая строка\n> Вторая строка\n> — Сборник")
        self.assertEqual(ui.discussion.chat, "chat")
        self.assertNotIn("card", ui.view)
        ui.set_view(dict(ui.view, branch="fork"))
        ui.send("А ещё?")
        self.drain()
        self.assertEqual(self.calls[2][1]["question"], "А ещё?")
        self.assertEqual(ui.discussion.branch, "fork")
        ui.set_view(dict(app.EMPTY, id="unrelated"))
        self.assertEqual(ui.discussion.branch, "fork")

    def test_card_retry_keeps_question_clean_and_does_not_leak_to_new_chat(self):
        ui = self.gallery()
        self.complete = False
        ui.insert("Почему?")
        ui.handle("\r")
        self.drain()
        self.assertEqual(ui.draft(), "Почему?")
        self.assertFalse(ui.discussion.chat)
        ui.handle("\r")
        ui.handle("\r")
        self.drain()
        self.assertEqual(self.calls[0], self.calls[1])
        ui.handle("n")
        self.assertEqual(ui.text, "")
        ui.insert("Новый вопрос")
        ui.handle("\r")
        self.drain()
        self.assertEqual(self.calls[-1][1]["question"], "Новый вопрос")

    def test_question_budget_includes_card_and_preserves_input(self):
        ui = self.gallery()
        question = "🌱" * 3999
        ui.insert(question)
        ui.handle("\r")
        self.assertFalse(self.calls)
        self.assertEqual(ui.text, question)
        self.assertIsNotNone(ui.edit)

    def test_removed_discussion_does_not_send_an_old_followup_to_a_new_chat(self):
        state = self.gallery().discussion
        state.chat, state.draft = "removed", "Продолжай"
        ui = self.ui = app.App(self, state)
        with patch.object(self, "request", side_effect=[
                {"chats": [], "projects": []}, {"models": []}, {"rows": []}]):
            ui.refresh()
            self.drain()
        self.assertFalse(state.chat)
        self.assertEqual(ui.view["card"], state.card)
        self.assertEqual(ui.draft(), "")
        self.assertIsNone(ui.edit)

    def test_card_queue_uses_same_quote_and_model_as_live_send(self):
        ui = self.gallery()
        ui.request = Mock()
        ui.enqueue("Как?")
        queued = ui.request.call_args.args[1]
        ui.send("Как?")
        direct = ui.request.call_args.args[1]
        self.assertEqual(queued["question"], direct["question"])
        self.assertIn("Письмо", queued["question"])
        self.assertEqual(queued["model"], direct["model"])
        self.assertEqual(ui.draft(), "Как?")

    def test_offline_navigation_has_no_hidden_writes_models_or_composer(self):
        self.read_only = True
        self.name = "Reader"
        ui = self.ui = app.App(self)
        ui.refresh()
        self.drain()
        self.assertEqual(self.calls, [("/sessions", {})])
        self.assertEqual(set(dict(ui.actions)), set("/tbgzvdxuyq"))
        ui.set_view(dict(app.EMPTY, id="chat", turns=[
            dict(id="turn", branch="root", model="m", question="Порт?", answer="RS-485")
        ], notes=[dict(id="note", at="turn", text="Важно", marker="note")]))
        for key in "nmi\rs*fcrhalpe":
            ui.handle(key)
            self.assertIsNone(ui.edit)
            self.assertIsNone(ui.menu)
        ui.handle("z")
        ui.handle(app.curses.KEY_RIGHT)
        self.assertIsNone(ui.edit)
        ui.handle("\r")
        self.assertEqual(ui.target, "turn")
        ui.handle("?")
        self.assertEqual(len(ui.guide.pages), 2)
        for key in ("1", "2"):
            ui.handle(key)
            text = " ".join(line for _, line in ui.guide.lines(60, 200))
            self.assertNotIn("Отправить", text)
        ui.handle(app.ESC)
        for width in (48, 105):
            drawn = []
            display.workspace(ui, lambda y, x, text, *a: drawn.append(text), 22, width)
            self.assertIn("RS-485", "".join(drawn))
            self.assertNotIn("Написать", "".join(drawn))
        ui.handle("/")
        self.assertEqual(ui.edit[1], ui.search)
        self.assertEqual(self.calls, [("/sessions", {})])

    def setUp(self):
        self.ui = app.App(self)
        self.ui.model = "ollama:sample"
        self.calls = []
        self.complete = True

    def request(self, route, data, emit, stop):
        self.calls.append((route, data))
        if route == "/send":
            emit({"text": "Первая "})
            emit({"text": "строка"})
            if self.complete:
                emit({"id": "chat", "turn": "turn"})
            return {}
        if route == "/sessions":
            return {"chats": [{"id": "chat", "label": "Пример"}], "projects": []}
        raise AssertionError(route)

    def drain(self):
        until = time.monotonic() + 2
        while self.ui.busy and time.monotonic() < until:
            self.ui.poll()
            time.sleep(0.001)
        self.assertFalse(self.ui.busy)

    def test_input_is_not_commands_and_draft_survives_escape(self):
        self.ui.handle("n")
        for char in "qвопрос\nдва":
            self.ui.handle(char)
        self.ui.handle(app.ESC)
        self.assertEqual(self.ui.draft(), "qвопрос\nдва")
        self.assertTrue(self.ui.running)
        self.ui.handle("\r")
        self.ui.handle("\r")
        self.drain()
        self.assertEqual(self.calls[0], ("/send", {"model": "ollama:sample",
                         "question": "qвопрос\nдва", "replyLength": "auto"}))
        self.assertEqual(self.ui.view["turns"][0]["answer"], "Первая строка")
        self.assertFalse(self.ui.drafts)

    def test_disconnect_keeps_draft_without_repeat_or_false_success(self):
        self.complete = False
        self.ui.send("тест")
        self.drain()
        self.assertTrue(self.ui.error)
        self.assertEqual(self.ui.draft(), "тест")
        self.assertFalse(self.ui.view["turns"])
        self.assertEqual(len(self.calls), 1)

    def test_short_chat_jump_targets_exact_turn_and_scroll_stays_put(self):
        turns = [{"id": str(i), "branch": "root", "model": "x", "question": "в", "answer": "о"}
                 for i in range(3)]
        self.ui.set_view(dict(app.EMPTY, turns=turns), "1")
        self.ui.page = 40
        self.ui.layout(50)
        self.assertEqual(self.ui.selected_id(), "1")
        self.ui.handle("k")
        self.ui.layout(50)
        self.assertEqual(self.ui.selected_id(), "0")
        self.ui.page = 5
        self.ui.pending = {"question": "Новая", "answer": "long " * 200}
        self.ui.layout(50)
        self.assertEqual(self.ui.top, 0)

    def test_variant_leaves_unsent_parent_draft_and_captures_two_modes(self):
        turn = {"id": "t1", "question": "Старт", "answer": "Ответ", "model": "llama", "branch": "root"}
        root = dict(app.EMPTY, id="chat", turns=[turn])
        branch = {"id": "v", "parent": "root", "variant": True, "at": "t1", "title": "Вариант"}
        child = dict(root, branch="v", branches=[branch])

        def request(route, data, emit, stop):
            if route == "/branch":
                self.assertEqual(data["side"], "answer")
                self.assertTrue(data["variant"])
                self.assertEqual(data["at"], "t1")
                return child
            if route == "/read":
                self.assertEqual(data["branch"], "root")
                return root
            return self.request(route, data, emit, stop)

        ui = self.ui
        ui.can_think = True
        ui.set_view(root)
        with patch.object(ui, "client") as api:
            api.request.side_effect = request
            ui.handle("c")
            ui.insert("Почему?")
            ui.handle("\r")
            self.drain()
            self.assertEqual(ui.view["branch"], "v")
            ui.handle("g")
            self.drain()
            self.assertEqual(ui.draft(), "Почему?")
            self.assertEqual(self.calls[0][1]["branch"], "v")
            self.assertFalse(self.calls[0][1]["replyThinking"])
            self.assertEqual(len([s for s in self.calls if s[0] == "/send"]), 1)
            ui.handle("h")
            ui.handle("\r")
            ui.handle("\r")
            self.drain()
            self.assertEqual(self.calls[2][1]["branch"], "root")
            self.assertTrue(self.calls[2][1]["replyThinking"])
            self.assertEqual(self.calls[0][1]["question"], self.calls[2][1]["question"])
            ui.change_length("short")
            ui.handle("h")
            self.assertFalse(ui.thinking)
