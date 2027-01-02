"""The nightly refresh never accepts a site's terms. It stops and says so.

    python -m unittest tests.test_agreement_prompt     (local pages, no network)
"""
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from scraper.scrape import run_scrape
from scraper.sources import AgreementRequired, LiveSource, RateLimiter

CALENDAR = "<div class='CALBOX' dayid='01/20/2099'>Tax Deed</div><a>Next month</a>"
PRESSED = "onclick=\"document.title='pressed'\""


class Prompt(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.src = LiveSource(rate=RateLimiter(base_delay=0))
        cls.src._ensure()

    @classmethod
    def tearDownClass(cls):
        cls.src.close()

    def show(self, html):
        self.src._page.set_content(f"<title>untouched</title>{html}{CALENDAR}")

    def test_every_way_of_asking_stops_and_presses_nothing(self):
        for control in (f"<button {PRESSED}>Accept</button>", f"<button {PRESSED}>I Agree</button>",
                        f"<input type=submit value='I accept the terms' {PRESSED}>",
                        f"<a href='#' {PRESSED}>Agree and continue</a>"):
            with self.subTest(control):
                self.show(f"<div class='ui-dialog'>{control}</div>")
                with self.assertRaises(AgreementRequired):
                    self.src._stop_if_asked_to_agree()
                self.assertEqual(self.src._page.title(), "untouched")

    def test_ordinary_pages_and_announcements_carry_on_untouched(self):
        for html in ("", f"<div class='ui-dialog'>Office closed Monday <button {PRESSED}>OK</button></div>",
                     "<a>Accepted payments</a><a>Lender agreements</a>",
                     "<button style='display:none'>I Agree</button>"):
            with self.subTest(html):
                self.show(html)
                self.src._stop_if_asked_to_agree()
                self.assertEqual(self.src._page.title(), "untouched")
                self.assertIn("CALBOX", self.src._page.content())

    def test_prompt_on_the_home_page_is_not_swallowed(self):
        with mock.patch.object(self.src, "_goto", lambda *a, **k: self.show("<button>Accept</button>")):
            with self.assertRaises(AgreementRequired):
                self.src.calendar_pages("x", "https://x.example/", months=0)


class Run(unittest.TestCase):
    def test_run_stops_reports_and_leaves_the_rest_for_last_saved_data(self):
        asked = []

        class Source:
            is_live = False

            def calendar_pages(self, slug, base_url, months):
                asked.append(slug)
                if slug == "b":
                    raise AgreementRequired(base_url, "I Agree")
                return ["<html></html>"]

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "runs" / "r1"
            run_scrape(Source(), [{"slug": s, "url": f"https://{s}.example/"} for s in "abc"], out)
            meta = json.loads((out / "run_meta.json").read_text())
            saved = {p.name for p in out.glob("?.json")}
        self.assertEqual(set(asked), {"a", "b"})
        self.assertEqual(meta["stopped_for_agreement"],
                         {"county": "b", "url": "https://b.example/", "button": "I Agree"})
        self.assertEqual({k: v["status"] for k, v in meta["counties"].items()}, {"a": "ok", "b": "needs_agreement"})
        # No file for b or c, so the export carries their last listings forward.
        self.assertEqual(saved, {"a.json"})


if __name__ == "__main__":
    unittest.main()
