"""Offline card protocol, rendering and input ownership, without a Rust build."""

import contextlib
from io import BytesIO, StringIO
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from devos import art, cli
from devos.terminal import Canvas
from tests.test_rendering import Screen


CARD = art.Card("Поэзия", "Письмо", "Первая строка…\nВторая строка.", "Поэт · 1900", 3, 20)
KEYS = SimpleNamespace(KEY_LEFT=260, KEY_RIGHT=261, KEY_UP=259, KEY_DOWN=258, KEY_ENTER=343)


class ArtTests(unittest.TestCase):
    def test_long_live_card_finishes_typing_before_rotation(self):
        data = dict(topic="Природа", title="Кольца", source="Локальная модель · без проверки",
                    body="Слой " * 111 + "Итог.", accent=3, durationSecs=20)
        raw = json.dumps({"body": {"card": data}}).encode()
        card = art.decode_card(raw, live=True)
        gallery = SimpleNamespace(card=card, index=0, dialogue=False, elapsed=16, revealed=False)
        lines = art._copy(gallery, 50, 24)
        self.assertIn("Итог.", " ".join(line for line, _, _ in lines))

    @patch("devos.art.subprocess.Popen")
    def test_explicit_dialogue_scene_loaded_once_and_retained_on_intervention(self, spawn):
        scene = {"setting": "Площадь у озера", "participants": [
            {"name": "Ким", "role": "биолог", "goal": "Сохранить камыш"},
            {"name": "杜", "role": "житель"},
            {"name": "Яна", "role": "урбанист"},
        ]}
        job = spawn.return_value
        job.poll.return_value = None
        job.__enter__.return_value = job

        def play(screen, args, nav, margins):
            nav.poll(0)
            data = json.loads(job.stdin.write.call_args.args[0])["data"]
            self.assertEqual(data["dialogue"], {"scene": scene, "cue": None, "lines": []})
            path.write_text("changed", encoding="utf-8")
            nav.active.intervene("Кто решает?")
            nav.poll(1)
            again = json.loads(job.stdin.write.call_args.args[0])["data"]
            self.assertEqual(again["dialogue"], {**data["dialogue"], "cue": "Кто решает?"})
            self.assertEqual(again["topic"], "Берег")
            self.assertEqual(again["index"], data["index"])

        with TemporaryDirectory() as root:
            path = Path(root) / "Роли собеседников.json"
            path.write_text(json.dumps(scene, ensure_ascii=False), encoding="utf-8")
            with patch.dict("os.environ", {"ART_SCENE": str(path), "ART_SUBJECT": "Берег"}), \
                    patch("sys.stdin.isatty", return_value=True), patch("sys.stdout.isatty", return_value=True), \
                    patch("devos.cli.curses.wrapper", side_effect=lambda run: run(None)), \
                    patch("devos.art._play", side_effect=play):
                cli.main(["--art", "--art-dialogue"])
            self.assertEqual(spawn.call_count, 2)

    def test_character_scene_round_trip(self):
        behavior = {"drive": "learn", "resolve": 3, "empathy": 44, "curiosity": 100}
        scene = {"participants": [{"name": "A", "role": "Navigator", "behavior": behavior},
                                  {"name": "B", "role": "Pilot", "behavior": behavior}]}
        with TemporaryDirectory() as root:
            path = Path(root) / "scene.json"
            path.write_text(json.dumps(scene))
            self.assertEqual(art.load_scene(path), scene)
            behavior["empathy"] = True
            path.write_text(json.dumps(scene))
            with self.assertRaises(ValueError):
                art.load_scene(path)

    def test_dialogue_scene_requires_bounded_utf8_data(self):
        self.assertIsNone(art.load_scene(""))
        with TemporaryDirectory() as root:
            path = Path(root) / "scene.json"
            with self.assertRaisesRegex(ValueError, "ART_SCENE"):
                art.load_scene(path)
            for content in [b"{}", b"[]", b"null", b"{", b"\xff", b'{"participants":[NaN]}',
                            b'{"participants":[],"model":"other"}', b'{"participants":[{"url":"x"}]}',
                            b'{"participants":[{"name":"\\ud800"}]}', b'{"participants":[]}' + b' ' * 16384]:
                path.write_bytes(content)
                with self.assertRaisesRegex(ValueError, "ART_SCENE"):
                    art.load_scene(path)

    @patch("devos.art.subprocess.Popen")
    def test_rejected_dialogue_scene_stops_without_retrying(self, spawn):
        deck = art.LiveDeck(42, "", "Кафе", dialogue=True, scene={"participants": []})
        job = spawn.return_value
        job.poll.return_value = 0
        job.__enter__.return_value = job
        job.stdout = BytesIO(b'{"body":{"status":400}}')
        deck.poll(1)
        with self.assertRaisesRegex(RuntimeError, "ART_SCENE"):
            deck.poll(2)
        spawn.assert_called_once()

    @patch("devos.art.subprocess.Popen")
    def test_dialogue_scene_larger_than_one_pipe_write_keeps_the_entire_history(self, spawn):
        scene = {"setting": "Ж" * 240, "participants": [
            {"name": name, "role": "а" * 120, "goal": "б" * 120}
            for name in ("Ян", "Нина", "Вера", "Карл")
        ]}
        deck = art.LiveDeck(42, "", "Жизнь", dialogue=True, scene=scene)
        deck.lines = ["Р" * 174 + str(i) for i in range(4)]
        deck.index = 4
        deck.cue = "И" * 240
        job = spawn.return_value
        job.poll.return_value = None
        job.__enter__.return_value = job
        chunks = []

        def write(_, data):
            chunks.append(data[:4096])
            return len(chunks[-1])

        with patch("devos.art.os.set_blocking"), patch("devos.art.os.write", side_effect=BlockingIOError):
            deck.poll(1)
        with patch("devos.art.os.write", side_effect=write):
            deck.poll(2)
            job.stdin.close.assert_not_called()
            deck.poll(3)
            job.stdin.close.assert_called_once()
        frame = b"".join(chunks)
        self.assertTrue(frame.endswith(b"\n"))
        self.assertEqual(json.loads(frame)["data"]["dialogue"],
                         {"scene": scene, "lines": deck.lines, "cue": deck.cue})
        deck.close()

    @patch("devos.art.curses", KEYS)
    @patch("devos.art._archive", side_effect=AssertionError("dialogue is ephemeral"))
    @patch("devos.art.subprocess.Popen")
    def test_dialogue_only_advances_on_display_and_replaces_prefetch(self, spawn, _archive):
        opts = cli.parser().parse_args(["--art", "--art-dialogue"])
        view = art.Gallery(42, "", "Лес", dialogue=opts.art_dialogue)
        nav = art.ArtNavigator(view)
        job = spawn.return_value
        job.poll.return_value = 0
        job.__enter__.return_value = job
        def generate(i):
            card = art.Card("Лес", "Ада" if i%2==0 else "Лев", f"Реплика {i}", "Диалог", i%2, 20)
            job.stdout = BytesIO(json.dumps({"body":{"card":vars(card),"preview":"aux"}}).encode())
            nav.poll(i*2)
            nav.poll(i*2+1)
            return json.loads(job.stdin.write.call_args.args[0])["data"]
        self.assertEqual(generate(0)["dialogue"]["lines"], [])
        generate(1)
        self.assertIsNotNone(view.live.ready)
        nav.key(ord("t"))
        view.intervene("Теперь про корни")
        query = generate(1)
        self.assertTrue(query["thinking"])
        self.assertEqual(query["dialogue"], {"lines":["Реплика 0"], "cue":"Теперь про корни"})
        self.assertEqual(view.card.title, "Лев")
        nav.key(ord("r"))
        self.assertTrue(view.paused and view.show_preview)
        nav.key(ord(" "))
        for i in range(2,7):
            nav.key(KEYS.KEY_RIGHT)
            query = generate(i)
            self.assertNotIn("aux", str(query))
            self.assertIsNone(query["dialogue"]["cue"])
            self.assertEqual(len(query["dialogue"]["lines"]), min(i,4))
        nav.key(KEYS.KEY_LEFT)
        self.assertEqual(view.card.body, "Реплика 5")
        nav.key(KEYS.KEY_RIGHT)
        self.assertEqual(view.card.body, "Реплика 6")

    @patch("devos.art.curses", KEYS)
    @patch("devos.art.load_card", return_value=CARD)
    def test_terminal_margins_follow_oled_once_per_change_and_reset_on_exit(self, _load):
        screen = Screen(24, 80)
        screen.keypad = screen.timeout = lambda _: None
        screen.getch = iter([ord("]"), -1, ord("["), ord("]"), ord("q")]).__next__
        output = StringIO()
        output.isatty = lambda: True
        args = cli.parser().parse_args(["--art"])
        with patch.dict("os.environ", {"TERM_PROGRAM": "Apple_Terminal"}, clear=True), \
                patch("sys.stdout", output), patch("devos.art.draw"):
            art.run(screen, args)
        self.assertEqual(output.getvalue(), "\x1b]11;#000000\x07\x1b]111\x07" * 2)

    @patch("devos.art.curses", KEYS)
    @patch("devos.art.load_card", return_value=CARD)
    def test_oled_interruption_restores_only_direct_apple_terminal(self, _load):
        screen = Screen(24, 80)
        screen.keypad = lambda _: None
        args = cli.parser().parse_args(["--art", "--theme", "oled"])
        for env, tty, expected in [
                ({}, True, True), ({"TERM_PROGRAM": "unknown"}, True, False),
                ({"TMUX": "1"}, True, False), ({"STY": "1"}, True, False),
                ({"SSH_TTY": "/dev/pts/1"}, True, False), ({}, False, False)]:
            output = StringIO()
            output.isatty = lambda: tty
            with self.subTest(env=env, tty=tty), \
                    patch.dict("os.environ", {"TERM_PROGRAM": "Apple_Terminal", **env}, clear=True), \
                    patch("sys.stdout", output), patch("devos.art.draw", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    art.run(screen, args)
                self.assertEqual(output.getvalue(), "\x1b]11;#000000\x07\x1b]111\x07" if expected else "")

    @patch("devos.art.curses", KEYS)
    @patch("devos.art.discuss")
    def test_enter_opens_visible_card_paused_and_returns_to_its_branch(self, discuss):
        other = art.Card(**dict(vars(CARD), title="Сонет", topic="Культура"))
        with patch("devos.art.load_card", side_effect=[CARD, other, other]):
            nav = art.ArtNavigator(art.Gallery(42, "ollama:sample"))
            gallery = nav.active
            gallery.elapsed = 19.9
            gallery.live.ready = other
            with patch.object(gallery.live, "close") as close:
                nav.ask(None)
                close.assert_called_once()
            bookmark = discuss.call_args.args[1]
            self.assertEqual((bookmark.card, bookmark.model), (CARD, "ollama:sample"))
            self.assertFalse(gallery.discussions)
            self.assertTrue(gallery.paused and gallery.revealed)
            nav.tick(500)
            self.assertEqual((gallery.card, gallery.elapsed), (CARD, 19.9))
            self.assertIs(gallery.live.ready, other)
            discuss.side_effect = lambda _, state: setattr(state, "chat", "saved")
            nav.ask(None)
            nav.key(KEYS.KEY_RIGHT)
            self.assertNotIn(nav.active.card, gallery.discussions)
            nav.key(KEYS.KEY_LEFT)
            self.assertEqual(nav.active.discussions[CARD].chat, "saved")
            canvas = Canvas(Screen(24, 80), color=False)
            art.draw(canvas, gallery)
            self.assertIn("Enter к беседе", canvas.screen.text())

    @patch("devos.art.discuss")
    def test_question_does_not_consume_a_waiting_topic_card(self, discuss):
        nav = art.ArtNavigator(art.Gallery(42, "", "Тема"))
        nav.ask(None)
        discuss.assert_not_called()
        nav.active.card = CARD
        nav.ask(None)
        self.assertFalse(nav.active.waiting)
        self.assertFalse(nav.active.stepping)
        self.assertEqual(discuss.call_args.args[1].card, CARD)

    @patch("devos.art.curses", KEYS)
    def test_arrow_axes_restore_depth_and_tab_only_switches_autoplay(self):
        def sample(seed, index):
            return art.Card(**dict(vars(CARD), topic=str(index % 6), title=str(index)))
        with patch("devos.art.load_card", side_effect=sample), patch("devos.art.LiveDeck") as live:
            nav = art.ArtNavigator(art.Gallery(42))
            nav.key(KEYS.KEY_DOWN)
            self.assertEqual((nav.active.card.topic, nav.active.card.title), ("0", "6"))
            nav.key(KEYS.KEY_RIGHT)
            self.assertEqual(nav.active.card.topic, "1")
            nav.key(KEYS.KEY_LEFT)
            self.assertEqual(nav.active.card.title, "6")
            nav.key(KEYS.KEY_UP)
            self.assertEqual(nav.active.card.title, "0")
            nav.key(9)
            self.assertEqual(nav.active.card.title, "0")
            nav.tick(20)
            self.assertEqual(nav.active.card.title, "6")
            nav.key(9)
            nav.tick(20)
            self.assertEqual(nav.active.card.topic, "1")
            live.assert_not_called()

    @patch("devos.art.curses", KEYS)
    @patch("devos.art.load_card", return_value=CARD)
    def test_live_depth_stays_in_subject_and_returns_to_original_card(self, _load):
        nav = art.ArtNavigator(art.Gallery(42, "model"))
        nav.key(9)
        self.assertEqual(nav.active.live.topic, CARD.topic)
        self.assertEqual(nav.active.card, CARD)
        fact = art.Card(**dict(vars(CARD), title="Стихотворный размер"))
        nav.active.live.ready = fact
        with patch("devos.art._archive", return_value={"added": True, "index": 41}) as archive:
            nav.key(KEYS.KEY_DOWN)
            self.assertEqual(nav.active.card, fact)
            nav.key(KEYS.KEY_UP)
            self.assertEqual(nav.active.card, CARD)
            nav.key(KEYS.KEY_DOWN)
            nav.main.live.ready = art.Card(**dict(vars(CARD), topic="Культура"))
            nav.key(KEYS.KEY_RIGHT)
            self.assertEqual(nav.active.card.topic, "Культура")
            nav.key(KEYS.KEY_LEFT)
            self.assertEqual(nav.active.card, fact)
            archive.assert_called_once()

    @patch("devos.art.curses", KEYS)
    @patch("devos.art.load_card", return_value=CARD)
    def test_down_on_pause_requests_one_card_without_resuming(self, _load):
        nav = art.ArtNavigator(art.Gallery(42, "model"))
        nav.key(ord(" "))
        nav.key(KEYS.KEY_DOWN)
        view = nav.active
        self.assertTrue(view.stepping)
        with patch.object(view.live, "poll") as poll, \
                patch("devos.art._archive", return_value={"added": True, "index": 0}):
            view.live.ready = art.Card(**dict(vars(CARD), title="Сонет"))
            nav.poll(1)
            nav.tick(60)
            nav.poll(62)
            poll.assert_called_once()
            self.assertTrue(view.paused and view.revealed)
            self.assertEqual(view.card.title, "Сонет")
            self.assertFalse(view.stepping)

    @patch("devos.art.curses", KEYS)
    @patch("devos.art.load_card", return_value=CARD)
    def test_up_recalls_prior_round_and_discoveries_follow_the_title(self, _load):
        nav = art.ArtNavigator(art.Gallery(42, "model"))
        nav.key(KEYS.KEY_UP)
        self.assertIs(nav.active, nav.main)
        for topic in ["Музыка", CARD.topic]:
            nav.main.live.ready = art.Card(**dict(vars(CARD), topic=topic, title=topic))
            nav.key(KEYS.KEY_RIGHT)
        nav.key(KEYS.KEY_UP)
        self.assertEqual(nav.active.card, CARD)
        nav.key(KEYS.KEY_DOWN)
        self.assertEqual(nav.active.card.title, CARD.topic)
        nav.main.live.ready = art.Card(**dict(vars(CARD), topic="Открытие", title="Морские течения"))
        nav.key(KEYS.KEY_RIGHT)
        nav.key(KEYS.KEY_DOWN)
        self.assertEqual(nav.active.live.topic, "Морские течения")
        nav.key(KEYS.KEY_LEFT)
        nav.key(KEYS.KEY_RIGHT)
        self.assertFalse(nav.active.waiting)

    @patch("devos.art.curses", KEYS)
    @patch("devos.art.LiveDeck", side_effect=AssertionError("model in replay"))
    def test_replay_horizontal_changes_archive_and_vertical_changes_card(self, _live):
        def archive(action, **data):
            if action == "topics":
                return {"topics": [{"topic": "Тема A"}, {"topic": "Тема B"}], "more": False}
            return {"card": dict(vars(CARD), topic=data["topic"], title=str(data["index"])), "count": 3}
        with patch("devos.art._archive", side_effect=archive):
            nav = art.ArtNavigator(art.Gallery(42, topic="Тема A", replay=True))
            nav.key(KEYS.KEY_DOWN)
            nav.key(KEYS.KEY_RIGHT)
            self.assertEqual(nav.active.topic, "Тема B")
            nav.key(9)
            nav.tick(20)
            self.assertEqual(nav.active.topic, "Тема A")
            self.assertEqual(nav.active.card.title, "1")

    def test_topic_and_replay_are_explicit_and_mutually_exclusive(self):
        parser = cli.parser()
        for flag in ("--art-topic", "--art-replay"):
            self.assertTrue(parser.parse_args(["--art", flag]).art)
            for other in ([], ["--art", "--art-live"]):
                with contextlib.redirect_stderr(StringIO()), self.assertRaises(SystemExit):
                    parser.parse_args([flag, *other])
        with patch.dict("os.environ", {"ART_SUBJECT": ""}), patch("builtins.input", return_value="  Суворов "):
            self.assertEqual(art.choose_subject(False), "Суворов")
        page = {"topics": [{"topic": "Суворов", "count": 2}], "more": False}
        with patch.dict("os.environ", {"ART_SUBJECT": ""}), patch("builtins.input", return_value="1"), \
                patch("devos.art._archive", return_value=page), contextlib.redirect_stdout(StringIO()):
            self.assertEqual(art.choose_subject(True), "Суворов")

    @patch("devos.art.load_card", side_effect=AssertionError("unrelated card"))
    @patch("devos.art._archive")
    def test_topic_history_only_records_new_visible_cards(self, archive, _offline):
        gallery = art.Gallery(42, "", "Суворов")
        gallery.advance(120)
        self.assertIsNone(gallery.card)
        art.draw(Canvas(Screen(20, 72), color=False), gallery)
        archive.assert_not_called()
        archive.side_effect = [{"added": True, "index": 4}, {"added": False, "index": 5},
                               {"added": True, "index": 5}]
        gallery.live.ready = CARD
        gallery.poll(0)
        self.assertEqual(gallery.index, 4)
        self.assertEqual(gallery.card, CARD)
        gallery.live.ready = CARD
        gallery.advance(20)
        self.assertTrue(gallery.waiting)
        self.assertEqual(gallery.card, CARD)
        self.assertEqual(gallery.live.attempt, 1)
        other = art.Card(**dict(vars(CARD), title="Вторая карточка"))
        gallery.live.ready = other
        gallery.poll(2)
        self.assertEqual(gallery.card, other)
        self.assertEqual(gallery.index, 5)
        gallery.move(-1)
        self.assertEqual(gallery.card, CARD)
        gallery.move(1)
        self.assertEqual(gallery.card, other)
        self.assertEqual(archive.call_count, 3)
        gallery.advance(60)
        self.assertTrue(gallery.waiting)
        self.assertEqual(gallery.card, other)

    @patch("devos.art.LiveDeck", side_effect=AssertionError("replay started a model"))
    @patch("devos.art._archive")
    def test_replay_loops_over_original_snapshot_with_no_inference(self, archive, _live):
        def replay(action, topic, index):
            self.assertEqual((action, topic), ("read", "Суворов"))
            return {"card": dict(vars(CARD), title=f"Факт {index}"), "count": 2 if index == 0 else 3}
        archive.side_effect = replay
        gallery = art.Gallery(42, topic="Суворов", replay=True)
        gallery.move(-1)
        self.assertEqual(gallery.card.title, "Факт 1")
        gallery.advance(20)
        self.assertEqual(gallery.card.title, "Факт 0")
        gallery.key(ord(" "))
        gallery.move(1)
        self.assertTrue(gallery.revealed)
        self.assertEqual(gallery.card.title, "Факт 1")

    @patch("devos.art.subprocess.Popen")
    def test_waiting_for_chat_does_not_skip_the_introductory_prompt(self, spawn):
        deck = art.LiveDeck(42, "", "Суворов")
        job = spawn.return_value
        job.poll.return_value = 0
        job.__enter__.return_value = job
        for i, status in enumerate([409, 502]):
            job.stdout = BytesIO(json.dumps({"body": {"status": status}}).encode())
            deck.poll(10 * i)
            deck.poll(10 * i + 1)
            self.assertEqual(deck.attempt, i)

    @patch("devos.art.subprocess.Popen")
    def test_long_topic_wait_keeps_one_job_and_shows_elapsed_seconds(self, spawn):
        deck = art.LiveDeck(42, "", "Суворов")
        job = spawn.return_value
        job.poll.return_value = None
        job.__enter__.return_value = job
        deck.poll(1)
        deck.poll(64)
        self.assertIn("63 с", deck.label)
        self.assertEqual(json.loads(job.stdin.write.call_args.args[0])["data"]["topic"], "Суворов")
        spawn.assert_called_once()
        job.kill.assert_not_called()
        deck.close()

    @patch("devos.art.curses", KEYS)
    @patch("devos.art.load_card", return_value=CARD)
    def test_oled_cycle_leaves_paused_card_and_restores_background(self, load):
        self.assertEqual(cli.parser().parse_args(["--art", "--theme=oled"]).theme, "oled")
        gallery = art.Gallery(42)
        canvas = Canvas(Screen(24, 100), color=False)
        gallery.advance(4)
        gallery.key(ord(" "))
        gallery.key(ord("]"))
        art.draw(canvas, gallery)
        self.assertEqual((canvas.theme, canvas.background), ("oled", "black"))
        self.assertIn("[] OLED", canvas.screen.text())
        gallery.key(ord("["))
        art.draw(canvas, gallery)
        self.assertEqual((canvas.theme, canvas.background), ("ember", "terminal"))
        gallery.key(ord("["))
        self.assertEqual(gallery.theme, art.ART_THEMES[-1])
        self.assertTrue(gallery.paused)
        self.assertEqual(gallery.elapsed, 4)
        load.assert_called_once_with(42, 0)

    @patch("devos.art.load_card", return_value=CARD)
    @patch("devos.art.subprocess.run")
    def test_star_only_marks_confirmed_cards_and_sends_no_history(self, core, _load):
        gallery = art.Gallery(42)
        core.assert_not_called()
        core.return_value.stdout = b'{"body":{"status":400}}'
        gallery.key(ord("s"))
        self.assertTrue(gallery.save_error)
        self.assertNotIn(CARD, gallery.saved)
        core.return_value.stdout = b'{"body":{"saved":true}}'
        gallery.key(ord("*"))
        self.assertFalse(gallery.save_error)
        self.assertIn(CARD, gallery.saved)
        self.assertEqual(json.loads(core.call_args.kwargs["input"]), {"route": "/art/save", "data": vars(CARD)})
        screen = Screen(24, 80)
        art.draw(Canvas(screen, color=False), gallery)
        self.assertIn("★ В коробке", screen.text())

    @patch("devos.art.subprocess.run")
    def test_standalone_prefetch_yields_on_busy_profile_only(self, core):
        live = unittest.mock.Mock()
        core.side_effect = [SimpleNamespace(stdout=b'{"body":{"status":423}}'),
                            SimpleNamespace(stdout=b'{"body":{"saved":true}}')]
        self.assertIsNone(art.save_favorite(CARD, live))
        live.close.assert_called_once()
        self.assertEqual(core.call_count, 2)

    def test_seed_bounds_and_sources_are_checked_before_integrations(self):
        parser = cli.parser()
        for value in (0, 4294967295):
            args = parser.parse_args(["--art", "--art-seed", str(value), "--duration=.25"])
            self.assertEqual((args.art_seed, args.duration), (value, .25))
        invalid = [
            ["--theme=oled"], ["--art-live"], ["--art-seed", "42"], ["--art", "--art-seed", "-1"],
            ["--art", "--art-seed", "4294967296"], ["--art", "--art-seed", "1.5"],
            ["--art", "--source-file=metrics"], ["--source-url", "http://localhost", "--art"],
            ["--art", "--project-root", "."], ["--art", "--command", "echo"],
            ["--art", "--mission", "test"], ["--art", "--qwen"], ["--art", "--config", "config.json"],
        ]
        with patch("devos.cli.runtime_options") as runtime, patch("devos.art.subprocess.run") as core:
            for argv in invalid:
                error = StringIO()
                with self.subTest(argv=argv), contextlib.redirect_stderr(error), self.assertRaises(SystemExit) as exc:
                    cli.main(argv)
                self.assertEqual(exc.exception.code, 2)
                self.assertIn("--art", error.getvalue())
            runtime.assert_not_called()
            core.assert_not_called()

    def test_only_fixed_executable_and_integer_arguments_are_passed(self):
        data = (json.dumps(vars(CARD), ensure_ascii=False) + "\n").encode()
        with patch("devos.art.subprocess.run", return_value=SimpleNamespace(stdout=data)) as run:
            self.assertEqual(art.load_card(0, 42), CARD)
        argv, options = run.call_args
        self.assertTrue(art.CORE.is_absolute())
        self.assertEqual(argv[0], [str(art.CORE), "art", "0", "42"])
        self.assertFalse(options.get("shell"))
        self.assertEqual(options["stdin"], subprocess.DEVNULL)
        self.assertGreater(options["timeout"], 0)
        self.assertTrue(options["check"])

    def test_missing_stale_or_invalid_core_reports_rebuild(self):
        for error in (FileNotFoundError(), subprocess.TimeoutExpired("core", 3),
                      subprocess.CalledProcessError(1, "core")):
            with patch("devos.art.subprocess.run", side_effect=error), self.assertRaisesRegex(RuntimeError, "make kepos-art"):
                art.load_card(0, 0)
        for update in ({"accent": True}, {"accent": 6}, {"durationSecs": 0},
                       {"title": "\x1b[0m"}, {"body": "x" * 176}):
            data = json.dumps({**vars(CARD), **update}).encode()
            with patch("devos.art.subprocess.run", return_value=SimpleNamespace(stdout=data)), self.assertRaises(RuntimeError):
                art.load_card(0, 0)

    @patch("devos.art.load_card", return_value=CARD)
    @patch("devos.art.subprocess.Popen")
    def test_prefetch_does_not_replace_a_visible_or_revisited_card(self, spawn, _load):
        args = cli.parser().parse_args(["--art", "--art-live"])
        self.assertTrue(args.art_live)
        gallery = art.Gallery(42, "ollama:sample")
        deck = gallery.live
        job = spawn.return_value
        job.__enter__.return_value = job
        job.poll.side_effect = [None, 0]
        generated = dict(vars(CARD), title="Сюрприз")
        job.stdout = BytesIO(json.dumps({"body": {"card": generated}}).encode())
        deck.poll(1)
        payload = json.loads(job.stdin.write.call_args.args[0])
        self.assertEqual(payload["route"], "/art")
        self.assertEqual(payload["data"]["model"], "ollama:sample")
        deck.poll(2)
        gallery.move(1)
        self.assertEqual(gallery.card, CARD)
        deck.poll(3)
        deck.poll(4)
        spawn.assert_called_once()
        self.assertEqual(gallery.card, CARD)
        gallery.move(1)
        self.assertEqual(gallery.card.title, "Сюрприз")
        gallery.move(-1)
        self.assertEqual(gallery.card, CARD)
        gallery.move(1)
        self.assertEqual(gallery.card.title, "Сюрприз")
        self.assertEqual(deck.recent, ["Сюрприз"])

    @patch("devos.art.subprocess.Popen", side_effect=FileNotFoundError)
    def test_offline_never_starts_live_and_live_failures_back_off(self, spawn):
        with patch("devos.art.load_card", return_value=CARD):
            self.assertIsNone(art.Gallery(42).live)
            spawn.assert_not_called()
            gallery = art.Gallery(42, "")
            for now in range(20):
                gallery.live.poll(now)
            spawn.assert_called_once()
            gallery.advance(20)
            self.assertEqual(gallery.card, CARD)

    @patch("devos.art.curses", KEYS)
    @patch("devos.art.load_card", return_value=CARD)
    def test_live_holds_the_current_card_when_generation_is_slow(self, load):
        nav = art.ArtNavigator(art.Gallery(42))
        nav.key(ord("L"))
        view = nav.active
        self.assertIsNotNone(view.live)
        with patch.object(view.live, "poll"):
            for i in range(90):
                nav.tick(20)
                nav.poll(i)
            self.assertTrue(view.waiting)
            self.assertEqual((view.index, nav.column), (0, 0))
            view.live.ready = art.Card(**dict(vars(CARD), title="Первый ответ модели"))
            nav.poll(91)
            self.assertEqual((view.index, nav.column), (1, 1))
            self.assertFalse(view.waiting)
            nav.key(KEYS.KEY_RIGHT)
            self.assertTrue(view.waiting)
            nav.key(KEYS.KEY_LEFT)
            self.assertEqual(view.card, CARD)
            self.assertFalse(view.waiting)
            nav.key(KEYS.KEY_RIGHT)
            self.assertEqual(view.card.title, "Первый ответ модели")
        load.assert_called_once()

    @patch("devos.art.subprocess.Popen")
    def test_prompt_trail_advances_on_display_and_fits_the_terminal_pipe(self, spawn):
        deck = art.LiveDeck(1, "")
        job = spawn.return_value
        job.__enter__.return_value = job
        job.poll.return_value = 0
        trail = {"seen": "A" * 2048, "topic": "Музыка", "question": "Что такое синкопа?"}
        job.stdout = BytesIO(json.dumps({"body": {"card": vars(CARD), "trail": trail}}).encode())
        deck.poll(1)
        deck.poll(2)
        self.assertIsNone(deck.trail)
        self.assertEqual(deck.take(), CARD)
        deck.recent = ["Я" * 56] * 16
        deck.poll(3)
        frame = job.stdin.write.call_args.args[0]
        self.assertLessEqual(len(frame), 4096)
        self.assertEqual(json.loads(frame)["data"]["trail"], trail)
        self.assertEqual(json.loads(frame)["data"]["index"], 1)
        deck.close()

    @patch("devos.art.subprocess.Popen")
    def test_bad_output_changes_the_prompt_before_retry(self, spawn):
        deck = art.LiveDeck(1, "")
        job = spawn.return_value
        job.__enter__.return_value = job
        job.poll.return_value = 0
        job.stdout = BytesIO(b'{"body":{"status":502}}')
        deck.poll(1)
        deck.poll(2)
        self.assertIsNone(deck.ready)
        self.assertEqual(deck.index, 0)
        deck.poll(6)
        spawn.assert_called_once()
        deck.poll(7)
        payload = json.loads(job.stdin.write.call_args.args[0])
        self.assertEqual(payload["data"]["attempt"], 1)
        deck.close()

    @patch("devos.art.curses", KEYS)
    def test_escape_and_both_cursor_key_modes(self):
        for sequence, expected in [([27, -1], 27), ([KEYS.KEY_LEFT], KEYS.KEY_LEFT),
                                   ([27, ord("["), ord("C")], KEYS.KEY_RIGHT),
                                   ([27, ord("O"), ord("D")], KEYS.KEY_LEFT),
                                   ([27, ord("["), ord("A")], KEYS.KEY_UP),
                                   ([27, ord("O"), ord("B")], KEYS.KEY_DOWN)]:
            screen = SimpleNamespace(timeout=lambda ms: None, getch=iter(sequence).__next__)
            self.assertEqual(art._read_key(screen), expected)

    @patch("devos.art.curses", KEYS)
    @patch("devos.art.load_card", return_value=CARD)
    def test_only_transitions_call_core_and_manual_browsing_preserves_pause(self, load):
        with patch("devos.art.secrets.randbits", side_effect=[11, 42]):
            self.assertEqual([art.Gallery().seed, art.Gallery().seed], [11, 42])
        load.reset_mock()
        gallery = art.Gallery(0)
        gallery.key(KEYS.KEY_LEFT)
        gallery.advance(19.5)
        gallery.key(ord(" "))
        gallery.advance(60)
        self.assertEqual((gallery.index, gallery.elapsed), (0, 19.5))
        load.assert_called_once_with(0, 0)
        gallery.key(KEYS.KEY_RIGHT)
        self.assertTrue(gallery.paused and gallery.revealed)
        gallery.key(KEYS.KEY_LEFT)
        gallery.key(ord(" "))
        gallery.advance(20.5)
        self.assertEqual((gallery.index, gallery.elapsed), (1, .5))
        self.assertFalse(gallery.paused or gallery.revealed)
        self.assertEqual([call.args for call in load.call_args_list], [(0, 0), (0, 1), (0, 0), (0, 1)])
        for key in (27, ord("q"), ord("Q")):
            self.assertFalse(gallery.key(key))

    @patch("devos.art.load_card", return_value=CARD)
    def test_typewriter_preserves_verse_and_handles_resize_on_native_background(self, load):
        gallery = art.Gallery(42)
        screen = Screen(24, 80)
        canvas = Canvas(screen, color=False)
        gallery.advance(.6)
        art.draw(canvas, gallery)
        self.assertIn("Первая", screen.text())
        self.assertNotIn("Вторая", screen.text())
        gallery.key(ord(" "))
        art.draw(canvas, gallery)
        self.assertIn("Вторая", screen.text())
        gallery.key(ord(" "))
        self.assertEqual(canvas.background, "terminal")
        gallery.advance(10)
        for rows, cols in [(1, 1), (8, 14), (26, 32), (16, 48), (24, 80), (44, 144)]:
            screen = Screen(rows, cols)
            canvas = Canvas(screen, color=False)
            art.draw(canvas, gallery, "amber")
            self.assertEqual(canvas.theme, "amber")
            if cols >= 32:
                text = screen.text()
                self.assertIn("Письмо", text)
                self.assertIn("Поэт · 1900", text)
                lines = text.splitlines()
                row = next(i for i, line in enumerate(lines) if "Первая строка…" in line)
                self.assertEqual(lines[row].index("Первая"), lines[row + 1].index("Вторая строка."))
        load.assert_called_once_with(42, 0)

    @patch("devos.art.load_card", return_value=CARD)
    def test_each_theme_draws_a_living_figure_next_to_the_text(self, _load):
        gallery = art.Gallery(42)
        for accent, (_, palette) in enumerate(art.STYLES):
            screen = Screen(36, 132)
            canvas = Canvas(screen, color=False)
            gallery.card = art.Card(**{**vars(CARD), "accent": accent})
            frames = []
            for seconds in (0, 10):
                gallery.elapsed = seconds
                art.draw(canvas, gallery)
                self.assertEqual(canvas.theme, palette)
                frames.append("".join(line[:60] for line in screen.text().splitlines()[:-2]))
            self.assertTrue(frames[0].strip())
            self.assertNotEqual(*frames)

    @patch("devos.art.load_card", return_value=CARD)
    def test_duration_uses_wall_time_even_when_paused(self, _load):
        screen = Screen(24, 80)
        screen.keypad = lambda enabled: None
        waits = []
        screen.timeout = waits.append
        keys = iter([ord(" "), -1])
        screen.getch = lambda: next(keys)
        args = cli.parser().parse_args(["--art", "--duration=1", "--fps=20"])
        with patch("devos.art.time.monotonic", side_effect=[0, 0, .1, .1, 1]), \
                patch("devos.art.curses", KEYS), patch("devos.art.draw"):
            art.run(screen, args)
        self.assertEqual(waits, [50, 900])


if __name__ == "__main__":
    unittest.main()
