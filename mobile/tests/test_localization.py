from pathlib import Path
import re
import unittest
from xml.etree import ElementTree


ROOT = Path(__file__).resolve().parents[1]


class MobileLabels(unittest.TestCase):
    def test_android_strings_match_and_include_both_offline_speech_locales(self):
        resources = ROOT / "android/app/src/main/res"

        def strings(directory):
            root = ElementTree.parse(resources / directory / "strings.xml")
            return {item.attrib["name"]: item.text for item in root.iter("string")}

        ru, zh = strings("values"), strings("values-zh")
        self.assertEqual(ru.keys(), zh.keys())
        self.assertEqual((ru["voice_locale"], zh["voice_locale"]), ("ru-RU", "zh-CN"))
        for key in ru.keys() - {"voice_locale"}:
            self.assertRegex(ru[key], "[а-яА-Я]")
            self.assertRegex(zh[key], "[\u4e00-\u9fff]")

    def test_ios_labels_and_privacy_notice_match_native_keys(self):
        ios = ROOT / "ios/Kepos"
        used = set(re.findall(r'NSLocalizedString\("([^"]+)"', (ios / "Kepos.swift").read_text()))
        self.assertIn("mac_unavailable", used)
        for locale in ("ru", "zh-Hans"):
            resources = ios / (locale + ".lproj")
            labels = (resources / "Localizable.strings").read_text()
            self.assertEqual(set(re.findall(r'^"([^"]+)" = ".+";', labels, re.MULTILINE)), used)
            self.assertIn("NSLocalNetworkUsageDescription", (resources / "InfoPlist.strings").read_text())
