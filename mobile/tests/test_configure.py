import json
from pathlib import Path
import plistlib
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch
from xml.etree import ElementTree

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import configure


class ConfigurationTests(unittest.TestCase):
    def test_ekza_https_and_fixed_host_without_vpn_or_user_credentials(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for url in ("", "https://kepos.ekza.io/"):
                self.assertEqual(configure.configure("android-ekza", url, root), "https://kepos.ekza.io/")
                resources = root / "android/app/src/main/res"
                values = ElementTree.parse(resources / "values/server.xml")
                self.assertEqual(values.find("string").text, "https://kepos.ekza.io/")
                self.assertEqual(values.find("bool[@name='kepos_quick']").text, "false")
                self.assertEqual(values.find("bool[@name='kepos_ekza']").text, "true")
                android = ElementTree.parse(resources / "xml/transport.xml")
                self.assertIsNone(android.find("domain-config"))
                self.assertEqual(android.find("base-config").get("cleartextTrafficPermitted"), "false")
            for bad in ["http://kepos.ekza.io/", "https://kepos.ekza.io.evil/", "https://example.com/",
                        "https://kepos.ekza.io/#secret", "https://kepos.ekza.io/?chat=private"]:
                with self.assertRaises(ValueError):
                    configure.configure("android-ekza", bad, root)
            configure.configure("android-quick", "", root)
            values = ElementTree.parse(resources / "values/server.xml")
            self.assertEqual(values.find("bool[@name='kepos_ekza']").text, "false")

    def test_one_exact_host_only(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            ios = root / "ios/Kepos"
            ios.mkdir(parents=True)
            shutil.copy(configure.HERE / "ios/Kepos/Info.template.plist", ios)
            for scheme in ["http", "https"]:
                address = scheme + "://home.tail-example.ts.net:8787/"
                for target in ["android", "ios"]:
                    self.assertEqual(configure.configure(target, address, root), address)
                info = plistlib.loads((ios / "Info.plist").read_bytes())
                self.assertEqual(info["KeposServer"], address)
                resources = root / "android/app/src/main/res"
                android = ElementTree.parse(resources / "xml/transport.xml")
                self.assertEqual(android.find("base-config").get("cleartextTrafficPermitted"), "false")
                self.assertEqual(ElementTree.parse(resources / "values/server.xml").find("string").text, address)
                if scheme == "https":
                    self.assertNotIn("NSAppTransportSecurity", info)
                    self.assertIsNone(android.find("domain-config"))
                else:
                    domain = "home.tail-example.ts.net"
                    self.assertEqual(info["NSAppTransportSecurity"], {
                        "NSExceptionDomains": {domain: {"NSExceptionAllowsInsecureHTTPLoads": True}}
                    })
                    self.assertEqual(android.find("domain-config/domain").text, domain)
                    self.assertEqual(android.find("domain-config/domain").get("includeSubdomains"), "false")

    def test_reject_credentials_query_and_other_destinations(self):
        home = "http://mac.tail123.ts.net:8787"
        for value in ["https://example.com", "http://localhost:8787", "http://10.0.0.1:8787",
                      home + "/?chat=hello", home + "/#token", home + "/path", home + "@example.org",
                      home.replace("mac.", "me@mac."), home.replace("8787", "8080"), home + "\n"]:
            with self.assertRaises(ValueError):
                configure.configure("ios", value)

    def test_quick_is_explicit_https_only_and_does_not_need_tailscale(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            url = "https://my-test.trycloudflare.com/"
            for address in ("", url, url.rstrip("/")):
                actual = configure.configure("android-quick", address, root)
                self.assertEqual(actual, url if address else "")
                res = root / "android/app/src/main/res"
                self.assertEqual(ElementTree.parse(res / "values/server.xml").find("bool").text, "true")
                self.assertIsNone(ElementTree.parse(res / "xml/transport.xml").find("domain-config"))
            for bad in ["http://my-test.trycloudflare.com", "https://login.trycloudflare.com",
                        url + "?x", url + "#secret", url + "login", "https://test.trycloudflare.com.evil",
                        "https://foo@example.trycloudflare.com/", "https://example.com"]:
                with self.assertRaises(ValueError):
                    configure.configure("android-quick", bad, root)
            for target in ("ios", "android"):
                with self.assertRaises(ValueError):
                    configure.configure(target, url, root)

    def test_automatic_address_matches_serve(self):
        data = {"BackendState": "Running", "Self": {"Online": True, "DNSName": "mac.tail123.ts.net."},
                "CurrentTailnet": {"MagicDNSEnabled": True}}
        with patch("configure.subprocess.check_output", side_effect=lambda *a, **kw: json.dumps(data)):
            self.assertEqual(configure.discover(), "http://mac.tail123.ts.net:8787")
            data["CertDomains"] = ["mac.tail123.ts.net"]
            self.assertEqual(configure.discover(), "https://mac.tail123.ts.net:8787")
            data["BackendState"] = "Stopped"
            with self.assertRaises(ValueError):
                configure.discover()
