"""Land check — the automated "dirt" research MADD asked for.

For a parcel we already have a boundary (or at least a centroid) for, ask the
public GIS layers three questions that decide whether raw land is even worth a
drive:

  * Wetlands  — does USFWS National Wetlands Inventory map wetland ON the parcel?
  * Flood     — is it in a FEMA Special Flood Hazard Area (zone A*/V*)?
  * Access    — is there a public road touching the parcel, or is it landlocked?

Everything here is a deterministic query against a free, public, statewide GIS
service keyed off the parcel geometry — no per-county scraping, no API key, no
LLM. One NWI service covers all of Florida, one FEMA service, one
Census Bureau road service, so
coverage is uniform; the only thing that stops a check is a parcel we have no
geometry for. Results are advisory: we report the facts and a soft verdict
(clear / review / avoid), never a hard "this is unbuildable".

Runs server-side in the enrichment pipeline (open egress), never in the browser.
Every network call is guarded; a source that doesn't answer yields "unknown"
for that dimension, never an exception.
"""

from __future__ import annotations

import json
import logging
import math
import re

import requests

log = logging.getLogger(__name__)

TIMEOUT = 25
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")

# USFWS National Wetlands Inventory — layer 0 is the wetlands polygons. The
# official public REST host is fwspublicservices.wim.usgs.gov; fwsprimary is a
# mirror. (www.fws.gov/wetlands/... is the public website behind a WAF, not an
# API — it 403s scripted queries — so it's deliberately not in this list.) Try
# each in order and use whichever answers (logged, so we can pin the winner).
NWI_URLS = [
    "https://fwspublicservices.wim.usgs.gov/wetlandsmapservice/rest/services/Wetlands/MapServer/0/query",
    "https://fwsprimary.wim.usgs.gov/server/rest/services/Wetlands/MapServer/0/query",
]
# FEMA National Flood Hazard Layer — layer 28 is the flood hazard zones.
FEMA_URL = "https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer/28/query"
# US Census Bureau road centerlines (a US government work, free for a paid app):
# layer 1 is secondary roads, layer 2 local roads and their private/trail classes.
ROAD_URLS = [
    "https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/"
    f"Transportation_LargeScale/MapServer/{n}/query" for n in (1, 2)]

# FEMA zones that are a Special Flood Hazard Area (the 1%-annual "100-year").
SFHA_ZONES = {"A", "AE", "AH", "AO", "AR", "A99", "V", "VE"}
# Census road classes (MTFCC) a lot can be reached from: state and county roads,
# local streets, frontage roads, alleys. Not interstates or ramps: touching one
# is not a way in. S1740 is a private ranch or service road.
ACCESS_ROADS = {"S1200", "S1400", "S1640", "S1730"}
PRIVATE_ROADS = {"S1740"}
NEAR_M = 35.0        # a road this close to the boundary = frontage
FAR_M = 150.0        # no road within this = likely landlocked


# ---------------------------------------------------------------- geometry ----
def _rings_from_wkt(wkt: str) -> list[list[list[float]]]:
    """WKT POLYGON/MULTIPOLYGON -> list of [lng,lat] rings. [] if unparseable."""
    if not wkt:
        return []
    rings = []
    # Rings are separated by "))" / "),(" in WKT; the robust approach is to read
    # each innermost parenthesis group and pull its coordinate pairs.
    for group in re.findall(r"\(([^()]*)\)", wkt):
        pts = re.findall(r"(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)", group)
        if len(pts) >= 3:
            rings.append([[float(x), float(y)] for x, y in pts])
    if not rings:
        pts = re.findall(r"(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)", wkt)
        if len(pts) >= 3:
            rings = [[[float(x), float(y)] for x, y in pts]]
    return rings


def _centroid(rings: list) -> tuple[float, float] | None:
    pts = [p for ring in rings for p in ring]
    if not pts:
        return None
    return (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))


def _envelope_ring(lng: float, lat: float, pad: float = 0.0009) -> list:
    """A small box (~100m) around a point, for a centroid-only fallback."""
    return [[lng - pad, lat - pad], [lng + pad, lat - pad],
            [lng + pad, lat + pad], [lng - pad, lat + pad], [lng - pad, lat - pad]]


def _geom_param(rings: list) -> str:
    return json.dumps({"rings": rings, "spatialReference": {"wkid": 4326}})


def _line_gap_m(a: list, b: list) -> float:
    """Shortest distance in metres between two lines of [lng, lat] points.

    Whole segments, not just corner points: a straight country road can run half
    a mile between two points. Same method as lcLineGap in dashboard/index.html.
    """
    lng0, lat0 = a[0][0], a[0][1]
    kx, ky = 111320 * math.cos(math.radians(lat0)), 110940
    la = [((p[0] - lng0) * kx, (p[1] - lat0) * ky) for p in a]
    lb = [((p[0] - lng0) * kx, (p[1] - lat0) * ky) for p in b]

    def to_seg(p, u, v):
        dx, dy = v[0] - u[0], v[1] - u[1]
        ln = dx * dx + dy * dy
        t = max(0.0, min(1.0, ((p[0] - u[0]) * dx + (p[1] - u[1]) * dy) / ln)) if ln else 0.0
        return math.hypot(p[0] - u[0] - t * dx, p[1] - u[1] - t * dy)

    def side(u, v, p):
        return (v[0] - u[0]) * (p[1] - u[1]) - (v[1] - u[1]) * (p[0] - u[0])

    best = math.inf
    for p, q in zip(la, la[1:] or la):
        for u, v in zip(lb, lb[1:] or lb):
            if side(p, q, u) * side(p, q, v) < 0 and side(u, v, p) * side(u, v, q) < 0:
                return 0.0
            best = min(best, to_seg(p, u, v), to_seg(q, u, v), to_seg(u, p, q), to_seg(v, p, q))
    return best


# --------------------------------------------------------------- ArcGIS -------
def _attr(feature: dict, name: str):
    """Read an attribute by bare name, tolerating a layer-qualified key.

    Some ArcGIS services (the USFWS national NWI service among them) return
    fields qualified with the layer name, e.g. ``Wetlands.WETLAND_TYPE``. Match
    the bare key first, then any key whose final dotted segment equals `name`.
    """
    if name in feature:
        return feature[name]
    for key, val in feature.items():
        if key.rsplit(".", 1)[-1] == name:
            return val
    return None


def _point_param(lng: float, lat: float) -> str:
    return json.dumps({"x": lng, "y": lat, "spatialReference": {"wkid": 4326}})


def _arcgis_query(url: str, geometry: str, geom_type: str, out_fields: str,
                  session) -> list[dict] | None:
    """Features from an ArcGIS layer intersecting `geometry`. None on failure.

    `geom_type` is an Esri geometry type (esriGeometryPolygon / esriGeometryPoint);
    `geometry` is the matching JSON string.
    """
    try:
        resp = session.post(url, timeout=TIMEOUT, data={
            "geometry": geometry,
            "geometryType": geom_type,
            "inSR": "4326",
            "spatialRel": "esriSpatialRelIntersects",
            "outFields": out_fields,
            "returnGeometry": "false",
            "f": "json",
        })
        resp.raise_for_status()
        data = resp.json()
        if "error" in data:
            log.warning("ArcGIS error from %s (%s): %s", url, geom_type, data["error"])
            return None
        return [f.get("attributes", {}) for f in data.get("features", [])]
    except (requests.RequestException, ValueError) as exc:
        log.warning("ArcGIS query failed %s (%s): %s", url, geom_type, exc)
        return None


def _arcgis_intersect(url: str, rings: list, out_fields: str, session) -> list[dict] | None:
    """Features from an ArcGIS layer intersecting the polygon. None on failure."""
    return _arcgis_query(url, _geom_param(rings), "esriGeometryPolygon", out_fields, session)


def check_wetlands(rings: list, session) -> dict:
    # Try the full parcel polygon first (best signal), then fall back to a
    # centroid point on the SAME host. The NWI ArcGIS instances are stricter
    # than FEMA's about polygon geometry — a heavy/awkward ring can draw a 400
    # "Failed to execute query" or time out where a simple point never does — so
    # a point-in-wetland check keeps the dimension answerable instead of unknown.
    cen = _centroid(rings)
    pt = _point_param(cen[0], cen[1]) if cen else None
    poly = _geom_param(rings)
    feats = None
    for url in NWI_URLS:
        # outFields="*" on purpose: the USFWS national service qualifies its
        # columns with the layer name (Wetlands.WETLAND_TYPE, Wetlands.ACRES),
        # so naming bare fields draws a 400 "Failed to execute query". "*" is
        # portable across the differently-qualified mirrors; _attr() below reads
        # the type under whichever key form comes back.
        feats = _arcgis_query(url, poly, "esriGeometryPolygon", "*", session)
        if feats is None and pt is not None:
            feats = _arcgis_query(url, pt, "esriGeometryPoint", "*", session)
            if feats is not None:
                log.info("NWI answered via centroid point at %s", url)
        if feats is not None:
            if url != NWI_URLS[0]:
                log.info("NWI answered from fallback endpoint %s", url)
            break
    if feats is None:
        return {"status": "unknown"}
    if not feats:
        return {"status": "none"}
    types = sorted({(_attr(f, "WETLAND_TYPE") or "").strip() for f in feats if _attr(f, "WETLAND_TYPE")})
    # "Freshwater Pond"/"Riverine" etc. all count; drop nothing but blanks.
    return {"status": "wetland", "types": types or ["mapped wetland"], "features": len(feats)}


def check_flood(rings: list, session) -> dict:
    feats = _arcgis_intersect(FEMA_URL, rings, "FLD_ZONE,ZONE_SUBTY", session)
    if feats is None:
        return {"status": "unknown"}
    zones = sorted({(f.get("FLD_ZONE") or "").strip() for f in feats if f.get("FLD_ZONE")})
    if not zones:
        return {"status": "none"}
    sfha = [z for z in zones if z in SFHA_ZONES]
    return {"status": "sfha" if sfha else "mapped", "zones": zones,
            "sfha_zones": sfha}


# ----------------------------------------------------------------- roads ------
def _roads_near(rings: list, session) -> list[dict] | None:
    """Mapped roads within 400 m of the parcel. None unless every layer answers:
    half a road map would call a lot landlocked when it isn't."""
    xs = [p[0] for r in rings for p in r]
    ys = [p[1] for r in rings for p in r]
    dy = 400 / 110940
    dx = 400 / (111320 * math.cos(math.radians(ys[0])))
    box = f"{min(xs) - dx},{min(ys) - dy},{max(xs) + dx},{max(ys) + dy}"
    roads: list[dict] = []
    for url in ROAD_URLS:
        try:
            resp = session.get(url, params={
                "f": "json", "geometry": box, "geometryType": "esriGeometryEnvelope",
                "inSR": 4326, "outSR": 4326, "spatialRel": "esriSpatialRelIntersects",
                "outFields": "MTFCC", "returnGeometry": "true"}, timeout=TIMEOUT)
            resp.raise_for_status()
            data = resp.json()
        except (requests.RequestException, ValueError) as exc:
            log.debug("Road query failed: %s", exc)
            return None
        if data.get("error") or data.get("exceededTransferLimit") or not isinstance(data.get("features"), list):
            return None
        roads += data["features"]
    return roads


def classify_access(roads: list[dict], rings: list) -> dict:
    """Road access from road features and the real lot outline."""
    def nearest(classes, lines) -> float:
        return min((_line_gap_m(path, line)
                    for f in roads if _attr(f.get("attributes") or {}, "MTFCC") in classes
                    for path in (f.get("geometry") or {}).get("paths") or [] if path
                    for line in lines), default=math.inf)

    edge = nearest(ACCESS_ROADS, rings)
    metres = round(edge) if math.isfinite(edge) else None
    if edge <= NEAR_M:
        return {"status": "frontage", "nearest_road_m": metres}
    if edge < FAR_M:
        return {"status": "verify", "nearest_road_m": metres}
    if nearest(PRIVATE_ROADS, rings) <= NEAR_M:
        return {"status": "verify", "nearest_road_m": metres, "private_road": True}
    return {"status": "landlocked", "nearest_road_m": metres}


def check_access(rings: list, session) -> dict:
    """Nearest mapped road to the parcel, from the US Census Bureau."""
    roads = _roads_near(rings, session)
    return {"status": "unknown"} if roads is None else classify_access(roads, rings)


# ---------------------------------------------------------------- verdict -----
def derive(wet: dict, flood: dict, access: dict) -> dict:
    # A plain read of ALL THREE dimensions, whether they flag or not — the card
    # should say "no wetland here" out loud, not go silent on a clean parcel.
    # avoid/review only trip on real problems; the verdict is unchanged.
    avoid = review = False
    by_address = bool(access.get("by_address"))
    where = "within about 100 m of the address" if by_address else "on the parcel"

    ws = wet.get("status")
    if ws == "wetland":
        review = True
        wet_line = f"Wetland: mapped {where} (" + ", ".join(wet.get("types", [])) + ") — confirm"
    elif ws == "none":
        wet_line = f"Wetland: none mapped {where}"
    else:
        wet_line = "Wetland: couldn't read the map — check it yourself"

    fs = flood.get("status")
    if fs == "sfha":
        review = True
        flood_line = "Flood: " + (f"FEMA high-risk zone {where}" if by_address else "in a FEMA high-risk zone") + " (" + ", ".join(flood.get("sfha_zones", [])) + ")"
    elif fs == "mapped":
        zones = flood.get("zones", [])
        flood_line = "Flood: outside the FEMA high-risk zone" + (f" (zone {', '.join(zones)})" if zones else "")
    elif fs == "none":
        flood_line = "Flood: not in a mapped FEMA flood zone"
    else:
        flood_line = "Flood: couldn't read the map — check it yourself"

    a_s = access.get("status")
    m = access.get("nearest_road_m")
    if a_s == "landlocked":
        avoid = True
        access_line = "Access: no road mapped on the parcel" + (f" — nearest ~{m} m away" if m else "") + " — likely landlocked"
    elif a_s == "verify":
        review = True
        access_line = ("Access: only a private road is mapped next to the parcel — confirm you'd have the right to use it"
                       if access.get("private_road") else
                       f"Access: nearest road ~{m} m away — confirm legal access")
    elif a_s == "frontage":
        access_line = f"Access: a mapped road runs along the parcel (~{m} m)"
    elif by_address:
        access_line = ("Access: not checked. We only have a street address for this parcel, "
                       "not its lot lines, so look at the satellite map")
    else:
        access_line = "Access: couldn't read the road map — check it yourself"

    reasons = [wet_line, flood_line, access_line]
    # A map we couldn't read is not a clean result.
    if any(d.get("status") == "unknown" and not d.get("by_address") for d in (wet, flood, access)):
        review = True
    verdict = "avoid" if avoid else "review" if review else "clear"
    if all(d.get("status") == "unknown" for d in (wet, flood, access)):
        verdict = "unknown"
    return {"verdict": verdict, "reasons": reasons}


def assess(geometry_wkt: str | None, lat=None, lng=None, session=None) -> dict:
    """Full land check for one parcel. Never raises."""
    sess = session or requests.Session()
    sess.headers.setdefault("User-Agent", UA)
    rings = _rings_from_wkt(geometry_wkt or "")
    by_address = not rings
    if not rings and lat is not None and lng is not None:
        rings = [_envelope_ring(float(lng), float(lat))]
    if not rings:
        return {"verdict": "unknown", "reasons": ["No parcel boundary or coordinates to check"],
                "wetland": {"status": "unknown"}, "flood": {"status": "unknown"},
                "access": {"status": "unknown"}}
    wet = check_wetlands(rings, sess)
    flood = check_flood(rings, sess)
    # A location looked up from a street address sits beside that street by
    # definition, so only a real outline can say anything about road access.
    access = {"status": "unknown", "by_address": True} if by_address else check_access(rings, sess)
    out = derive(wet, flood, access)
    out.update({"wetland": wet, "flood": flood, "access": access,
                "from": "centroid" if by_address else "boundary"})
    return out
