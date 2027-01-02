"""Appraiser "quick look" enrichment — the first-wave scrub agreed with MADD.

For scheduled auctions that pass the buy-box (MATCH/REVIEW), fetch the parcel's
property appraiser page and pull the fields the auction site doesn't publish:
owner of record, mailing address, land use, acreage, and appraiser values.
Results land in data/enrichment.json (incremental across runs, keyed like the
dashboard: "county|parcel|case") and the exporter merges them into the feed.

County appraiser sites run on a handful of vendor platforms (qPublic/Beacon,
CamaDisplay, custom ASP.NET), so extraction is a generic label scanner over
tables/definition lists rather than per-county parsers; counties whose pages
defeat it simply stay unenriched (ok=false with the reason). Run with
--debug-dir to snapshot raw HTML for tuning new counties.

This module needs open egress to county sites — it runs in the weekly GitHub
Actions workflow (continue-on-error), never in the browser dashboard.
"""

from __future__ import annotations

import json
import logging
import re
import time
from datetime import datetime, timezone
from pathlib import Path

import requests
from bs4 import BeautifulSoup

from . import landcheck, paperwork, reportall
from .models import et_today_key
from .clerk import ClerkResolver

log = logging.getLogger(__name__)

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "data" / "enrichment.json"

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")
TIMEOUT = 25
HOST_DELAY = 2.0          # seconds between requests to the same host

# Label → enrichment field. Matched case-insensitively against the *leading*
# text of a th/td/dt/label cell; the value is the adjacent cell's text.
LABELS = {
    "owner_name": ["owner name", "owner(s)", "owner of record", "owners", "owner"],
    "mailing_address": ["mailing address", "owner address", "mail address"],
    "property_use": ["property use code", "property use", "land use code",
                     "land use", "use code", "dor use code", "property class",
                     "use description", "dor code"],
    "acreage": ["total acreage", "acreage", "gross acres", "total acres",
                "land size", "acres"],
    "just_value": ["just (market) value", "just value", "market value",
                   "total market value"],
    "assessed_value": ["assessed value", "total assessed value"],
}
# Words county sites print around the data: menus, column headings, buttons. On
# some layouts the cell next to a label is one of these, not the value. Every
# entry was saved as somebody's owner, land use or value before it was listed.
PAGE_WORDS = {n for names in LABELS.values() for n in names} | {
    "actions", "address search", "cap differential", "condition", "conditions",
    "description", "exemptions", "frontage", "land dimensions", "land value",
    "parcel id", "search", "search clear", "tax area", "taxable value", "type",
    "zoning"}
# The same words glued onto a real value: "Owner(s) Mailing Address Actions SMITH
# JOHN ... Change of Mailing Address".
_PAGE_LEAD_RE = re.compile(r"^(?:owner\(s\)\s+mailing address\s+actions)\b\s*", re.I)
_PAGE_TAIL_RE = re.compile(r"\s*\b(?:change of mailing|update mailing)(?: address)?$", re.I)
_OWNER_HEADING_RE = re.compile(r"^owner(?: name\s*\d*| of record)?\s*(?:\[.*)?$", re.I | re.S)


def clean_value(field: str, value):
    """The value, or None when it is the page's own wording instead of data.
    A blank field is honest; "Address Search" as an owner is not."""
    if value is None or isinstance(value, (int, float)):
        return value
    text = _PAGE_TAIL_RE.sub("", _PAGE_LEAD_RE.sub("", str(value).strip())).strip()
    if text.rstrip(":").strip().lower() in PAGE_WORDS or not re.search(r"\w", text):
        return None
    if field == "owner_name" and (_OWNER_HEADING_RE.match(text) or not re.search(r"[A-Za-z]", text)):
        return None
    if field == "acreage" and not re.match(r"[\d,]*\.?\d+\s*(?:ac\b|acres?\b|$)", text, re.I):
        return None                       # a dollar figure or a heading, not a size
    if field in ("just_value", "assessed_value"):
        m = re.search(r"\$?\s*(\d[\d,]*(?:\.\d+)?)", text)
        return float(m.group(1).replace(",", "")) if m else None
    return text


def clean_entry(entry: dict) -> dict:
    """Drop page wording an earlier run already stored."""
    bad = False
    for f in LABELS:
        if f in entry:
            value = clean_value(f, entry[f])
            if value is None:
                del entry[f]
                bad = True
            else:
                entry[f] = value
    if bad and entry.get("ok") and not any(
            k not in ("fetched_at", "ok", "url", "appraiser_error") for k in entry):
        entry["ok"] = False
        entry["error"] = "only page wording was saved"   # keeps its place in the refresh order
    return entry


def record_key(r: dict) -> str:
    return f"{r.get('county', '')}|{r.get('parcel_id', '')}|{r.get('case_number', '')}"


def select_targets(records: list[dict], counties: list[str] | None = None,
                   limit: int | None = None) -> list[dict]:
    """Every upcoming, unredeemed parcel with an appraiser link — the
    operator's buy-box MATCH/REVIEW first, then everything else, soonest sale
    first within each.

    Each customer team runs its own buy-box in the dashboard, so enrichment
    serves the whole feed; config/buybox.yaml only decides who goes FIRST (it
    used to be a hard filter, which left ~3 in 4 parcels — every county outside
    the operator's list — permanently unverified). Sales that already passed
    aren't worth fetching."""
    from . import judgment
    cfg = judgment.load_buybox(None)

    def date_key(r):
        d = r.get("sale_date") or ""
        return d[6:] + d[:2] + d[3:5] if len(d) == 10 else "99999999"

    def flag(r):
        if r.get("buybox"):                      # older feeds still carry it
            return r["buybox"]
        return judgment.buybox_flag(judgment.record_from_feed(r), cfg)[0]

    today = et_today_key()
    out = [r for r in records
           if r.get("status") != "Redeemed"
           and r.get("appraiser_url")
           and date_key(r) >= today
           and (not counties or r.get("county") in counties)]
    priority = {id(r): 0 if flag(r) in ("MATCH", "REVIEW") else 1 for r in out}
    out.sort(key=lambda r: (priority[id(r)], date_key(r)))
    return out[:limit] if limit else out


def _cell_text(el) -> str:
    return re.sub(r"\s+", " ", el.get_text(" ", strip=True)).strip()


def _value_after(el):
    """The natural 'value' cell for a label cell: next td/dd sibling, or the
    remainder of the row."""
    for sib in el.find_next_siblings(["td", "th", "dd", "div", "span"]):
        txt = _cell_text(sib)
        if txt:
            return txt
    return None


def parse_appraiser_page(html: str) -> dict:
    """Generic label→value scan. Returns whichever LABELS fields it finds."""
    soup = BeautifulSoup(html, "lxml")
    for tag in soup(["script", "style", "noscript"]):
        tag.decompose()
    found: dict[str, str] = {}
    cells = soup.find_all(["th", "td", "dt", "label", "strong", "b", "span", "div"])
    for cell in cells:
        # Label cells are short; skip containers that hold whole tables.
        if len(cell.find_all(["td", "th", "tr", "div"])) > 2:
            continue
        text = _cell_text(cell).rstrip(":").lower()
        if not text or len(text) > 40:
            continue
        for field, names in LABELS.items():
            if field in found:
                continue
            if any(text == n or text.startswith(n + " ") for n in names):
                value = _value_after(cell)
                if value and value.rstrip(":").lower() != text:
                    found[field] = value[:200]
    # Money becomes a number; page wording becomes a blank, never a guess from
    # further down the page.
    return clean_entry(found)


def load_enrichment(path: str | Path | None = None) -> dict:
    p = Path(path) if path else DEFAULT_OUT
    if p.exists():
        try:
            store = json.loads(p.read_text(encoding="utf-8"))
            return {k: clean_entry(v) for k, v in store.items()}
        except (json.JSONDecodeError, OSError):
            log.warning("enrichment store unreadable, starting fresh: %s", p)
    return {}


def _fetch_appraiser(rec: dict, session, dbg: Path | None, idx: int) -> dict:
    """Appraiser page → owner / mailing / use / acreage / values."""
    url = rec.get("appraiser_url")
    if not url:
        return {}
    try:
        resp = session.get(url, timeout=TIMEOUT)
        resp.raise_for_status()
    except requests.RequestException as exc:
        return {"appraiser_error": str(exc)[:200]}
    if dbg and idx < 25:
        name = re.sub(r"[^A-Za-z0-9]", "_", rec.get("parcel_id", ""))[:40]
        (dbg / f"{rec['county']}_{name}.html").write_text(resp.text, encoding="utf-8")
    fields = parse_appraiser_page(resp.text)
    return fields or {"appraiser_error": "no recognizable fields on page"}


def enrich_records(records: list[dict], counties: list[str] | None = None,
                   limit: int | None = 200, out_path: str | Path | None = None,
                   debug_dir: str | Path | None = None, refresh_days: int = 30,
                   read_docs: bool = True, use_browser: bool = True,
                   fail_retry_days: int = 7, max_minutes: float | None = None) -> dict:
    """Run the quick-look scrub over the selected parcels.

    Per parcel, in order: the county appraiser record, the clerk's case file
    (scraper/clerk.py), the paperwork inside that file (scraper/paperwork.py),
    and — only when an API key is configured — the ReportAll parcel record.
    Every source is optional; whatever answers gets stored.

    Good entries younger than refresh_days are left alone, and failed lookups
    (a blocked host, an unparseable page) wait fail_retry_days before another
    try — so each run widens coverage instead of re-hitting the same parcels.
    max_minutes stops starting new parcels once the budget is spent (progress
    is saved), so enrichment can never push the daily job past its timeout and
    cost that day's data refresh."""
    out_p = Path(out_path) if out_path else DEFAULT_OUT
    store = load_enrichment(out_p)
    now = datetime.now(timezone.utc)

    def is_fresh(entry: dict) -> bool:
        try:
            age = now - datetime.fromisoformat(entry["fetched_at"])
        except (KeyError, ValueError):
            return False
        # Entries emptied by clean_entry wait their normal turn; hundreds of them
        # coming due on one night would crowd out new listings.
        waits = entry.get("ok") or entry.get("error") == "only page wording was saved"
        return age.days < (refresh_days if waits else fail_retry_days)

    targets = [r for r in select_targets(records, counties, None)
               if not is_fresh(store.get(record_key(r), {}))]
    if limit:
        targets = targets[:limit]

    dbg = Path(debug_dir) if debug_dir else None
    if dbg:
        dbg.mkdir(parents=True, exist_ok=True)

    session = requests.Session()
    session.headers["User-Agent"] = UA

    clerk_resolver = ClerkResolver(session=requests.Session())
    browser_ctx = _BrowserPortals() if use_browser else None
    log.info("Enriching %d parcels (appraiser + clerk case files%s%s)",
             len(targets),
             ", paperwork" if read_docs else "",
             ", ReportAll" if reportall.enabled() else "")

    last_hit: dict[str, float] = {}
    n_ok = n_fail = n_cases = n_docs = n_parcels = 0
    deadline = time.monotonic() + max_minutes * 60 if max_minutes else None
    try:
        for i, r in enumerate(targets):
            if deadline and time.monotonic() > deadline:
                log.info("Time budget (%s min) reached after %d of %d parcels; "
                         "the rest go first next run", max_minutes, i, len(targets))
                break
            entry: dict = {"fetched_at": now.isoformat(timespec="seconds"), "ok": False}
            if r.get("appraiser_url"):
                entry["url"] = r["appraiser_url"]
                host = r["appraiser_url"].split("/")[2] if "//" in r["appraiser_url"] else ""
                wait = HOST_DELAY - (time.monotonic() - last_hit.get(host, 0))
                if wait > 0:
                    time.sleep(wait)
                last_hit[host] = time.monotonic()
                entry.update(_fetch_appraiser(r, session, dbg, i))

            # Clerk case file — this parcel's own record, not the county page.
            case: dict = {}
            try:
                case = clerk_resolver.resolve(r)
                if not case and browser_ctx is not None:
                    case = browser_ctx.resolve(r, clerk_resolver)
            except Exception as exc:                      # noqa: BLE001
                log.debug("clerk resolve failed for %s: %s", record_key(r), exc)
            if case:
                n_cases += 1
                entry.update(case)
                # Read the paperwork the case file links to.
                if read_docs and case.get("case_docs"):
                    try:
                        read = paperwork.read_case_docs(case["case_docs"], session)
                        entry.update(read)
                        n_docs += read.get("docs_read", 0)
                    except Exception as exc:              # noqa: BLE001
                        log.debug("paperwork read failed: %s", exc)

            # ReportAll parcel record (skipped entirely without an API key).
            if reportall.enabled():
                try:
                    parcel = reportall.lookup(
                        county=r.get("county", ""), parcel_id=r.get("parcel_id", ""),
                        address=r.get("property_address", ""),
                        lat=r.get("lat"), lng=r.get("lng"))
                    if parcel:
                        n_parcels += 1
                        entry["parcel"] = parcel
                except Exception as exc:                  # noqa: BLE001
                    log.debug("ReportAll lookup failed: %s", exc)

            # "ok" means at least one source answered with something usable.
            useful = [k for k in entry
                      if k not in ("fetched_at", "ok", "url", "appraiser_error")]
            if useful:
                entry["ok"] = True
                n_ok += 1
            else:
                entry["error"] = entry.pop("appraiser_error", "nothing resolved")
                n_fail += 1

            store[record_key(r)] = entry
            if (i + 1) % 25 == 0:
                log.info("  %d/%d done (%d ok, %d case files, %d docs read)",
                         i + 1, len(targets), n_ok, n_cases, n_docs)
                out_p.parent.mkdir(parents=True, exist_ok=True)
                out_p.write_text(json.dumps(store, indent=0, sort_keys=True),
                                 encoding="utf-8")
    finally:
        if browser_ctx is not None:
            browser_ctx.close()

    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_p.write_text(json.dumps(store, indent=0, sort_keys=True), encoding="utf-8")
    summary = {"attempted": n_ok + n_fail, "queued": len(targets), "ok": n_ok, "failed": n_fail,
               "case_files": n_cases, "docs_read": n_docs,
               "reportall_parcels": n_parcels, "store_total": len(store)}
    log.info("Enrichment done: %s", summary)
    return summary


def backfill_geometry(records: list[dict], counties: list[str] | None = None,
                      limit: int | None = None, out_path: str | Path | None = None,
                      include_redeemed: bool = False, include_past: bool = False) -> dict:
    """Resolve the parcel boundary (and centroid) for feed records by APN.

    A lookup by parcel number, standing on its own — it doesn't touch the
    appraiser/clerk pipeline and never marks a record "enriched". For every
    record whose stored ReportAll parcel is missing (or lacks `geometry_wkt`),
    call ReportAll by county+APN and merge the parcel record into the store, so
    the per-card map can outline the exact lot. Cheap relative to a full
    enrichment (one API call per parcel), and safe to repeat: a record that
    already has geometry is skipped, so re-runs only fill what's still missing.

    Only auctions still to come and not redeemed are looked up — a past sale's
    parcel isn't worth an API call. Soonest sales first; pass include_redeemed
    (and include_past, mainly for tests) to widen the net. A no-op without a
    key."""
    out_p = Path(out_path) if out_path else DEFAULT_OUT
    store = load_enrichment(out_p)
    if not reportall.enabled():
        log.info("ReportAll not configured — geometry backfill skipped")
        return {"attempted": 0, "filled": 0, "store_total": len(store)}
    now = datetime.now(timezone.utc)
    county_set = {c.lower() for c in counties} if counties else None
    today_key = now.strftime("%Y%m%d")

    def wants(r: dict) -> bool:
        if not r.get("parcel_id"):
            return False
        if county_set and str(r.get("county", "")).lower() not in county_set:
            return False
        if not include_redeemed and str(r.get("status", "")).lower() == "redeemed":
            return False
        # Future sales only: don't spend a lookup on an auction that already
        # happened (or on a record with no usable sale date).
        if not include_past:
            key = _sale_sort_key(r.get("sale_date", ""))
            if key == "99999999" or key < today_key:
                return False
        parcel = (store.get(_feed_key(r), {}) or {}).get("parcel") or {}
        return not parcel.get("geometry_wkt")

    # Soonest upcoming sales first, so a capped run covers what matters most.
    targets = [r for r in records if wants(r)]
    targets.sort(key=lambda r: _sale_sort_key(r.get("sale_date", "")))
    if limit:
        targets = targets[:limit]
    log.info("Resolving parcel geometry for %d feed records", len(targets))

    n_filled = n_try = 0
    for i, r in enumerate(targets):
        n_try += 1
        try:
            parcel = reportall.lookup(county=r.get("county", ""),
                                      parcel_id=r.get("parcel_id", ""),
                                      address=r.get("property_address", ""),
                                      lat=r.get("lat"), lng=r.get("lng"))
        except Exception as exc:                          # noqa: BLE001
            log.debug("ReportAll geometry lookup failed: %s", exc)
            continue
        if parcel and parcel.get("geometry_wkt"):
            key = _feed_key(r)
            entry = store.get(key, {})
            entry.setdefault("fetched_at", now.isoformat(timespec="seconds"))
            entry["parcel"] = {**(entry.get("parcel") or {}), **parcel}
            entry["geom_backfilled_at"] = now.isoformat(timespec="seconds")
            store[key] = entry
            n_filled += 1
        time.sleep(0.3)   # be polite to the API
        if (i + 1) % 50 == 0:
            log.info("  %d/%d done (%d filled)", i + 1, len(targets), n_filled)
            out_p.parent.mkdir(parents=True, exist_ok=True)
            out_p.write_text(json.dumps(store, indent=0, sort_keys=True),
                             encoding="utf-8")
    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_p.write_text(json.dumps(store, indent=0, sort_keys=True), encoding="utf-8")
    summary = {"attempted": n_try, "filled": n_filled, "store_total": len(store)}
    log.info("Geometry backfill done: %s", summary)
    return summary


def landcheck_records(records: list[dict], counties: list[str] | None = None,
                      limit: int | None = None, out_path: str | Path | None = None,
                      include_redeemed: bool = False, include_past: bool = False,
                      refresh_days: int = 30) -> dict:
    """Run the GIS land check (wetlands / flood / access) per parcel.

    The automated "dirt" research: for each upcoming, not-redeemed parcel we
    have a boundary for (from the geometry backfill) — or a centroid, as a
    coarser fallback — query the public wetlands, flood and road layers and
    store a `land_check` block the dashboard renders. Free public GIS, no key.
    Safe to repeat: a record with a land_check newer than refresh_days is
    skipped, so re-runs only fill gaps. Soonest sales first."""
    out_p = Path(out_path) if out_path else DEFAULT_OUT
    store = load_enrichment(out_p)
    now = datetime.now(timezone.utc)
    county_set = {c.lower() for c in counties} if counties else None
    today_key = now.strftime("%Y%m%d")

    def is_fresh(entry: dict) -> bool:
        ts = (entry.get("land_check") or {}).get("checked_at")
        try:
            return bool(ts) and (now - datetime.fromisoformat(ts)).days < refresh_days
        except ValueError:
            return False

    def geom_for(r: dict, entry: dict):
        return ((entry.get("parcel") or {}).get("geometry_wkt")) or r.get("parcel_geometry")

    def wants(r: dict) -> bool:
        if county_set and str(r.get("county", "")).lower() not in county_set:
            return False
        if not include_redeemed and str(r.get("status", "")).lower() == "redeemed":
            return False
        if not include_past:
            key = _sale_sort_key(r.get("sale_date", ""))
            if key == "99999999" or key < today_key:
                return False
        entry = store.get(_feed_key(r), {}) or {}
        has_loc = geom_for(r, entry) or (r.get("lat") is not None and r.get("lng") is not None)
        return bool(has_loc) and not is_fresh(entry)

    targets = [r for r in records if wants(r)]
    targets.sort(key=lambda r: _sale_sort_key(r.get("sale_date", "")))
    if limit:
        targets = targets[:limit]
    log.info("Land check for %d feed records", len(targets))

    sess = requests.Session()
    sess.headers["User-Agent"] = UA
    n_done = n_flag = n_try = 0
    for i, r in enumerate(targets):
        n_try += 1
        key = _feed_key(r)
        entry = store.get(key, {})
        try:
            res = landcheck.assess(geom_for(r, entry), lat=r.get("lat"),
                                   lng=r.get("lng"), session=sess)
        except Exception as exc:                          # noqa: BLE001
            log.debug("land check failed: %s", exc)
            continue
        res["checked_at"] = now.isoformat(timespec="seconds")
        entry.setdefault("fetched_at", now.isoformat(timespec="seconds"))
        entry["land_check"] = res
        store[key] = entry
        n_done += 1
        if res.get("verdict") in ("avoid", "review"):
            n_flag += 1
        time.sleep(0.5)   # polite to the free GIS + Overpass
        if (i + 1) % 25 == 0:
            log.info("  %d/%d land-checked (%d flagged)", i + 1, len(targets), n_flag)
            out_p.parent.mkdir(parents=True, exist_ok=True)
            out_p.write_text(json.dumps(store, indent=0, sort_keys=True), encoding="utf-8")
    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_p.write_text(json.dumps(store, indent=0, sort_keys=True), encoding="utf-8")
    summary = {"attempted": n_try, "checked": n_done, "flagged": n_flag, "store_total": len(store)}
    log.info("Land check done: %s", summary)
    return summary


def _feed_key(r: dict) -> str:
    """Store key for a FEED record (fields are flat, not the scraper's attrs)."""
    return f"{r.get('county', '')}|{r.get('parcel_id', '')}|{r.get('case_number', '')}"


def _sale_sort_key(d: str) -> str:
    # MM/DD/YYYY -> YYYYMMDD so soonest sorts first; blanks sort last.
    return (d[6:] + d[:2] + d[3:5]) if len(d) == 10 else "99999999"


class _BrowserPortals:
    """Lazily-started browser for portals that can't be resolved over HTTP.

    Playwright only starts if a record actually needs it (today: Marion's
    NewVision portal), and any failure downgrades to no browser at all."""

    def __init__(self):
        self._pw = None
        self._browser = None
        self._resolver = None
        self._broken = False

    def _ensure(self):
        if self._resolver is not None or self._broken:
            return self._resolver
        try:
            from playwright.sync_api import sync_playwright

            from .clerk_browser import NewVisionResolver
            self._pw = sync_playwright().start()
            # Marion's portal errors on its search navigation over HTTP/2
            # (net::ERR_HTTP2_PROTOCOL_ERROR, reproducible every time) —
            # force HTTP/1.1 so that request goes through.
            self._browser = self._pw.chromium.launch(args=["--disable-http2"])
            page = self._browser.new_page()
            self._resolver = NewVisionResolver(page)
        except Exception as exc:                          # noqa: BLE001
            log.info("browser portals unavailable (%s)", str(exc)[:120])
            self._broken = True
        return self._resolver

    def resolve(self, rec: dict, clerk_resolver) -> dict:
        cfg = clerk_resolver._county_cfg(rec.get("county", ""))
        if cfg.get("platform") != "newvision":
            return {}
        resolver = self._ensure()
        if resolver is None:
            return {}
        try:
            return resolver.resolve(rec, cfg)
        except Exception as exc:                          # noqa: BLE001
            log.debug("newvision resolve failed: %s", exc)
            return {}

    def close(self):
        for obj, meth in ((self._browser, "close"), (self._pw, "stop")):
            try:
                if obj is not None:
                    getattr(obj, meth)()
            except Exception:                             # noqa: BLE001
                pass
