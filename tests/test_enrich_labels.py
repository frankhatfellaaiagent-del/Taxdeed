"""The nightly refresh must never save a county page's own wording as data.

    python -m unittest tests.test_enrich_labels        (no network)
"""
import json
import tempfile
import unittest
from pathlib import Path

from scraper.enrich import clean_value, load_enrichment, parse_appraiser_page


def page(*rows):
    return "<table>" + "".join(
        "<tr>" + "".join(f"<td>{c}</td>" for c in row) + "</tr>" for row in rows) + "</table>"


class PageWording(unittest.TestCase):
    def test_citrus_menu_is_not_the_owner(self):
        # Made-up page with the layout that fooled it: the menu comes before the
        # data, and the headings sit side by side.
        got = parse_appraiser_page(page(
            ("Owner", "Address Search", "Map Search"),
            ("Mailing Address", "12 EXAMPLE CT"),
            ("Land Use", "Type", "Units"),
            ("Just Value", "Non-Sch. Assessed", "Taxable")))
        self.assertEqual(got, {"mailing_address": "12 EXAMPLE CT"})

    def test_a_normal_page_still_reads(self):
        got = parse_appraiser_page(page(
            ("Owner Name:", "SMITH JOHN &amp; TYPE HOLDINGS LLC"), ("Mailing Address", "PO BOX 1 OCALA FL 34470"),
            ("Property Use", "0000 - VACANT RESIDENTIAL"), ("Acreage", "1,204.50 acres"),
            ("Just Value", "$12,340"), ("Assessed Value", "$0")))
        self.assertEqual(got, {
            "owner_name": "SMITH JOHN & TYPE HOLDINGS LLC", "mailing_address": "PO BOX 1 OCALA FL 34470",
            "property_use": "0000 - VACANT RESIDENTIAL", "acreage": "1,204.50 acres",
            "just_value": 12340.0, "assessed_value": 0.0})

    def test_what_each_county_page_had_saved(self):
        for field, wording in [
                ("owner_name", "Address Search"), ("property_use", "Type"), ("just_value", "Non-Sch. Assessed"),       # Citrus
                ("owner_name", "Search Clear"), ("property_use", "Description"), ("assessed_value", "Exemptions"),     # Hillsborough
                ("owner_name", "Parcel ID"), ("property_use", "Land Dimensions"),                                      # Pinellas
                ("owner_name", "Owner Of Record [Change Mailing Address] Address History Information Site Address"),                                            # Lee
                ("owner_name", "Owner Name2"), ("owner_name", "$100"),                                                 # Polk
                ("property_use", "Zoning"), ("acreage", "Land Value"),                                                 # Charlotte
                ("property_use", "Frontage"), ("just_value", "Assessed Value"), ("assessed_value", "Taxable Value"),   # Lake
                ("property_use", "Conditions"), ("acreage", "Tax Area"),                                               # Pasco
                ("mailing_address", "Actions"), ("assessed_value", "Cap Differential"), ("acreage", "$10.00")]:       # Palm Beach, Duval
            self.assertIsNone(clean_value(field, wording), f"{field}: {wording}")

    def test_wording_around_a_real_value_is_trimmed(self):
        self.assertEqual(clean_value("owner_name", "Owner(s) Mailing Address Actions DOE JANE 1 MAIN ST Change of Mailing Address"), "DOE JANE 1 MAIN ST")
        self.assertEqual(clean_value("owner_name", "Owner(s) Mailing Address Actions DOE JANE 1 MAIN ST Change of Mailing"), "DOE JANE 1 MAIN ST")
        self.assertEqual(clean_value("mailing_address", "1 MAIN ST EUSTIS, FL 32726 Update Mailing Address"), "1 MAIN ST EUSTIS, FL 32726")

    def test_names_that_look_like_wording_survive(self):
        for name in ("OWNER FINANCE LLC", "SEARCH JOHN", "ACTIONS LLC", "TYPE ONE HOMES", "3M COMPANY", "REPARTO UNIVERSITARIO"):
            self.assertEqual(clean_value("owner_name", name), name)
        for size in (".14", "0.5", "10", "2.34 AC"):
            self.assertEqual(clean_value("acreage", size), size)

    def test_what_was_already_saved_is_cleaned_when_read(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "enrichment.json"
            p.write_text(json.dumps({
                "a": {"ok": True, "fetched_at": "x", "url": "u", "owner_name": "Address Search", "property_use": "Type"},
                "b": {"ok": True, "fetched_at": "x", "owner_name": "Address Search", "mailing_address": "1 MAIN ST", "case_docs": [1]}}))
            got = load_enrichment(p)
        self.assertFalse(got["a"]["ok"]); self.assertNotIn("owner_name", got["a"])
        self.assertEqual(got["b"], {"ok": True, "fetched_at": "x", "mailing_address": "1 MAIN ST", "case_docs": [1]})


if __name__ == "__main__":
    unittest.main()
