// Road access in the land check: the app's own functions on made-up roads and lots.
// The bulk job (scraper/landcheck.py) must read every case the same way.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../dashboard/index.html'), 'utf8');
const cut = (a, b) => { const i = html.indexOf(a), j = html.indexOf(b, i); assert(i >= 0 && j > i, a); return html.slice(i, j); };
const code = 'const S={};' + cut('function parcelLatLng(', 'const inBounds') + cut('function wktToLatLngs(', 'function runLandCheck(');
const LAT = 28.9, LNG = -81.3, KX = 111320 * Math.cos(LAT * Math.PI / 180), KY = 110940;
const at = ([x, y]) => [LNG + x / KX, LAT + y / KY];                       // metres east/north of the lot's corner
const road = (cls, ...pts) => ({ attributes: { MTFCC: cls }, geometry: { paths: [pts.map(at)] } });
const lot = (w, h) => 'POLYGON((' + [[0, 0], [w, 0], [w, h], [0, h], [0, 0]].map((p) => at(p).join(' ')).join(', ') + '))';
const LOT = { geometry: lot(40, 60) }, POINT = { lat: LAT, lng: LNG };
// The bulk job's answer for the same parcel; each service gives the same features.
const bulk = (p, byHost) => JSON.parse(execFileSync('python3', ['-c', `
import json, sys
from scraper import landcheck as L
p, by = json.load(sys.stdin)
class R:
    def __init__(s, f): s.f = f
    def raise_for_status(s): pass
    def json(s): return {"features": s.f}
class S:
    headers = {}
    def get(s, url, **k): return R(next((f for key, f in by if key in url), []))
    post = get
print(json.dumps(L.assess(p.get("geometry"), p.get("lat"), p.get("lng"), S())))`],
  { cwd: path.join(__dirname, '..'), input: JSON.stringify([p, byHost]), encoding: 'utf8' }));
// A straight road with a point only every 2 km: the nearest corner point is 1 km off.
const straight = (cls, y) => road(cls, [-1000, y], [1000, y]);
const CASES = [
  ['a long straight road along the front', LOT, [straight('S1400', -10)], 'frontage', 10],
  ['a road that cuts through a big tract', { geometry: lot(900, 900) }, [straight('S1400', 450)], 'frontage', 0],
  ['a road along the side that closes the outline', LOT, [road('S1400', [-12, -500], [-12, 500])], 'frontage', 12],
  ['a road 80 m off', LOT, [straight('S1200', -80)], 'verify', 80],
  ['a road 200 m off', LOT, [straight('S1400', -200)], 'landlocked', 200],
  ['nothing mapped', LOT, [], 'landlocked', null],
  ['only an interstate, ramp, trail or footpath', LOT, ['S1100', 'S1630', 'S1500', 'S1710', 'S1820'].map((c) => straight(c, -5)), 'landlocked', null],
  ['only a private road', LOT, [straight('S1740', -5)], 'verify', null],
  ['a private road beside it and a street further off', LOT, [straight('S1740', -5), straight('S1400', -300)], 'verify', 300],
];
function app(answer) {
  const asked = [], c = vm.createContext({ console, setTimeout: (f) => setTimeout(f, 0), URLSearchParams, localStorage: { getItem: () => null }, fetch: async (u, o) => { asked.push(u); return answer(u, o); } });
  vm.runInContext(code, c); c.asked = asked; return c;
}
const stateMap = (u) => /Florida_Statewide_Cadastral/.test(u);
const ok = (body) => ({ ok: true, json: async () => body });
const plain = (v) => JSON.parse(JSON.stringify(v));
for (const [name, p, roads, status, metres] of CASES) test(name, async () => {
  const c = app((u) => ok({ features: /MapServer\/2\/query/.test(u) && /Transportation/.test(u) ? roads : [] }));
  c.p = p; const out = plain(await vm.runInContext('lcRun(p)', c));
  assert.equal(out.access.status, status); assert.equal(out.access.nearest_road_m, metres);
  assert.equal(out.verdict, { frontage: 'clear', verify: 'review', landlocked: 'avoid' }[status]);
  if (name.startsWith('only a private')) assert.match(out.reasons[2], /only a private road/);
  const py = bulk(p, [['Transportation_LargeScale/MapServer/2/', roads]]);
  assert.deepEqual(py.access, out.access); assert.equal(py.verdict, out.verdict);
});
test('a road map that only half answers is "could not read", never "landlocked"', async () => {
  for (const bad of [{ ok: false, status: 500 }, ok({ error: { code: 400 } }), ok({ features: [], exceededTransferLimit: true }), ok({})]) {
    const c = app((u) => /Transportation_LargeScale\/MapServer\/1\//.test(u) ? bad : ok({ features: [] }));
    c.p = LOT; const out = plain(await vm.runInContext('lcRun(p)', c));
    assert.equal(out.access.status, 'unknown'); assert.match(out.reasons[2], /check it yourself/);
  }
});
test('a map that drops one request still gives its answer', async () => {
  const dropped = new Set(), c = app((u) => { const host = u.split('?')[0]; if (/Transportation|NFHL/.test(u) && !dropped.has(host)) { dropped.add(host); return { ok: false, status: 503 }; } return ok({ features: [] }); });
  c.p = LOT; const out = plain(await vm.runInContext('lcRun(p)', c));
  assert.equal(dropped.size, 3); assert.equal(out.access.status, 'landlocked'); assert.equal(out.flood.status, 'none');
});
test('a street address alone never earns an answer about road access', async () => {
  const wet = [{ attributes: { WETLAND_TYPE: 'Freshwater Pond' } }], sfha = [{ attributes: { FLD_ZONE: 'AE' } }];
  for (const [by, verdict] of [[[], 'clear'], [[['Wetlands', wet], ['NFHL', sfha]], 'review']]) {
    const c = app((u) => ok({ features: (by.find(([k]) => u.includes(k)) || [0, []])[1] }));
    c.p = POINT; const out = plain(await vm.runInContext('lcRun(p)', c)), py = bulk(POINT, by);
    assert.equal(out.verdict, verdict); assert.deepEqual(out.access, { status: 'unknown', by_address: true });
    assert.match(out.reasons[2], /not checked/); assert(!c.asked.some((u) => /Transportation/.test(u)));
    if (verdict === 'review') for (const i of [0, 1]) assert.match(out.reasons[i], /within about 100 m of the address/);
    assert.deepEqual(py.reasons, out.reasons); assert.equal(py.verdict, verdict); assert.deepEqual(py.access, out.access);
  }
});
test('a wetlands map that does not answer is not a clean result', async () => {
  const c = app((u) => /Wetlands/.test(u) ? { ok: false, status: 503 } : ok({ features: [] }));
  c.p = POINT; const out = plain(await vm.runInContext('lcRun(p)', c));
  assert.equal(out.verdict, 'review'); assert.match(out.reasons[0], /couldn.t read the map/);
});
test('only government map services are asked', async () => {
  const c = app(() => ok({ features: [] })); c.p = LOT; await vm.runInContext('lcRun(p)', c);
  assert(c.asked.length >= 4); for (const u of c.asked) assert(stateMap(u) || /\.gov$/.test(new URL(u).hostname), u);
  assert.doesNotMatch(html + fs.readFileSync(path.join(__dirname, '../scraper/landcheck.py'), 'utf8'), /overpass/i);
});

// ---------- lot lines ----------
// One real parcel number per county whose auctions and state map write it differently.
const SAME = [['Clay', '050524-005932-004-45', '05-05-24-005932-004-45'], ['Duval', '000204-0000', '0002040000R'], ['Flagler', '2110282775000400340', '21-10-28-2775-00040-0340'],
  ['Lake', '01-22-24-250003700000', '01-22-24-2500-037-00000'], ['Leon', '321715C0080', '321715  C0080'], ['Pinellas', '03-31-15-35329-000-4050', '15 31 03 35329 000 4050'],
  ['Lee', '01-43-25-00-00003.0060', '01432500000030060'], ['Lee', '01-44-26-09-00091.0010', '014426L2090910010'], ['Palm Beach', '00-37-41-33-03-047-0101', '00374133030470101'],
  ['Miami-Dade', '30-3121-023-0590', '3031210230590'], ['St. Lucie', '1301-612-0386-000-5', '1301-612-0386-000-5']];
const outline = (w, h) => ({ rings: [[[0, 0], [w, 0], [w, h], [0, h], [0, 0]].map(at)] });
test('a parcel number is recognized however the state writes it', () => {
  const c = app(() => ok({ features: [] }));
  for (const [county, ours, theirs] of SAME) { c.p = { county, parcel: ours }; assert(plain(vm.runInContext('lotIds(p)', c)).includes(theirs), county + ' ' + ours); }
});
test('lot lines found by parcel number give a real road answer', async () => {
  const c = app((u, o) => stateMap(u) ? ok({ features: [{ attributes: { PARCEL_ID: '0002040000R' }, geometry: outline(40, 60) }] })
    : ok({ features: /MapServer\/2\/query/.test(u) && /Transportation/.test(u) ? [straight('S1400', -200)] : [] }));
  c.p = { id: 'x', county: 'Duval', parcel: '000204-0000', lat: LAT - 0.0019, lng: LNG };      // the address point is out by the road
  const out = plain(await vm.runInContext('lcRun(p)', c));
  assert.equal(out.from, 'boundary'); assert.deepEqual(out.access, { status: 'landlocked', nearest_road_m: 200 });
  assert.match(new URL(c.asked[0]).searchParams.get('where'), /^CO_NO=26 AND PARCEL_ID IN \(.*'0002040000R'.*\)$/);
  assert(Math.abs(c.p.lat - LAT) < 0.001, 'the pin moves onto the lot');
});
test('no match, two different matches, or an outline miles away all mean "not checked"', async () => {
  const far = { rings: [[[0, 5000], [40, 5000], [40, 5060], [0, 5000]].map(at)] };
  for (const features of [[], [{ attributes: { PARCEL_ID: 'A' }, geometry: outline(9, 9) }, { attributes: { PARCEL_ID: 'B' }, geometry: outline(9, 9) }], [{ attributes: { PARCEL_ID: 'A' }, geometry: far }]]) {
    const c = app((u) => ok({ features: stateMap(u) ? features : [] }));
    c.p = { id: 'x', county: 'Polk', parcel: '1', ...POINT }; const out = plain(await vm.runInContext('lcRun(p)', c));
    assert.equal(out.from, 'centroid'); assert.match(out.reasons[2], /not checked/); assert.equal(c.p.geometry, undefined);
  }
});
test('counties that list account numbers are searched only around the address', async () => {
  const c = app(() => ok({ features: [] }));
  for (const [p, n] of [[{ id: 'a', county: 'Citrus', parcel: '1040531' }, 0], [{ id: 'b', county: 'Brevard', parcel: '2002854', ...POINT }, 1]]) {
    c.asked.length = 0; c.p = p; await vm.runInContext('lotLines(p)', c); assert.equal(c.asked.length, n);
    if (n) { const s = new URL(c.asked[0]).searchParams; assert.equal(s.get('where'), "CO_NO=15 AND ALT_KEY='2002854'"); assert.equal(s.get('geometryType'), 'esriGeometryEnvelope'); }
  }
});
test('an odd parcel number cannot change the question, and a failed lookup is tried again', async () => {
  let up = false; const c = app(() => up ? ok({ features: [] }) : { ok: false, status: 503 });
  c.p = { id: 'x', county: 'Polk', parcel: "1') OR (1=1" }; assert.equal(await vm.runInContext('lotLines(p)', c), false);
  assert.match(new URL(c.asked[0]).searchParams.get('where'), /'1''\) OR \(1=1'/);
  up = true; await vm.runInContext('lotLines(p)', c); assert.equal(c.asked.length, 2); await vm.runInContext('lotLines(p)', c); assert.equal(c.asked.length, 2);
});
test('results saved before are corrected, or dropped once the lot lines are known', () => {
  const c = app(() => ok({ features: [] }));
  vm.runInContext(`LC_MEM.x = undefined; localStorage.getItem = () => JSON.stringify({ verdict: 'avoid', from: 'centroid', reasons: ['Wetland: a', 'Flood: b', 'Access: no public road on the parcel'],
    wetland: { status: 'none' }, flood: { status: 'none' }, access: { status: 'landlocked' } })`, c);
  const r = plain(vm.runInContext("landCheckCached({ id: 'x' })", c)); assert.equal(r.verdict, 'clear'); assert.match(r.reasons[2], /not checked/);
  assert.equal(vm.runInContext("landCheckCached({ id: 'x', geometry: 'POLYGON((0 0))' })", c), null);
});
