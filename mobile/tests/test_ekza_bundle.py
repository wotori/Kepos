import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ekza_bundle


class EkzaBundleTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.web, self.cache, self.out = root / "web", root / "cache", root / "out"
        self.owner = self.web / "dist/owner"
        self.assets = self.owner / "assets"
        self.assets.mkdir(parents=True)
        (self.web / "public").mkdir()
        (self.web / "public/kepos.svg").write_bytes(b"logo")
        self.cache.mkdir()
        self.source = b"library\n// picker.mjs\noriginal"
        self.digest = hashlib.sha256(self.source).hexdigest()
        (self.cache / self.digest).write_bytes(self.source)
        self.build("one")

    def build(self, revision):
        (self.owner / "index.html").write_text(
            f'<script src="/assets/index-{revision}.js"></script><link href="/assets/index-main.css">')
        (self.assets / f"index-{revision}.js").write_text(revision)
        (self.assets / "index-main.css").write_text("css")
        (self.assets / "voice-worklet.js").write_text("mic")
        (self.assets / "TreeCanvas.js").write_text("tree")

    def package(self):
        with patch.object(ekza_bundle, "PINS", {"picker.js": self.digest}), \
                patch.object(ekza_bundle, "urlopen", side_effect=AssertionError("unexpected network")):
            ekza_bundle.package(self.web, self.cache, self.out)

    def test_build_uses_current_entry_lazy_assets_and_verified_offline_cache(self):
        self.package()
        self.assertIn('data-entry="/assets/index-one.js"', (self.out / "index.html").read_text())
        (self.assets / "index-one.js").unlink()
        self.build("two")
        self.package()
        html = (self.out / "index.html").read_text()
        self.assertIn('data-entry="/assets/index-two.js"', html)
        self.assertIn('href="/assets/index-main.css"', html)
        self.assertFalse((self.out / "assets/index-one.js").exists())
        self.assertEqual((self.out / "assets/voice-worklet.js").read_text(), "mic")
        self.assertEqual((self.out / "assets/TreeCanvas.js").read_text(), "tree")
        self.assertEqual((self.out / "picker.js").read_bytes(), self.source)
        picker, = (self.out / "assets").glob("picker-*.js")
        relay, = (self.out / "assets").glob("relay-*.js")
        chinese, = (self.out / "assets").glob("zh-relay-*.js")
        session, = (self.out / "assets").glob("session-*.js")
        self.assertIn(f'src="/assets/{picker.name}"', html)
        self.assertIn(relay.name, picker.read_text())
        self.assertIn(chinese.name, picker.read_text())
        self.assertIn(session.name, picker.read_text())
        self.assertNotIn("original", relay.read_text())
        self.assertIn("export { manager, guestChat, account, session }", relay.read_text())
        self.assertIn("mobileConnection", session.read_text())

    def test_only_exact_verified_ui_labels_are_localized(self):
        source = br'button("\u0414\u0440\u0443\u0437\u044C\u044F", device.label, "friends")'
        translated = ekza_bundle.chinese_relay(source)
        self.assertEqual(translated, br'button("\u597d\u53cb", device.label, "friends")')
        with self.assertRaisesRegex(ValueError, "Untranslated"):
            ekza_bundle.chinese_relay(br'button("\u0414", "other")')

    def test_pinned_input_must_have_one_known_entry_point(self):
        for changed in (b"other", self.source * 2):
            self.digest = hashlib.sha256(changed).hexdigest()
            (self.cache / self.digest).write_bytes(changed)
            with self.assertRaisesRegex(ValueError, "picker entry"):
                self.package()

    def test_fails_closed_for_missing_entry_unknown_file_or_changed_picker(self):
        (self.assets / "index-one.js").unlink()
        with self.assertRaisesRegex(ValueError, "entry"):
            self.package()
        self.build("two")
        leak = self.assets / "settings.json"
        leak.write_text("{}")
        with self.assertRaisesRegex(ValueError, "asset"):
            self.package()
        leak.unlink()
        (self.cache / self.digest).write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "build input"):
            self.package()
        self.assertFalse((self.out / "index.html").exists())
