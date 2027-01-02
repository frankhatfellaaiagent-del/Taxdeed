// Road access in the land check: the app's own functions on made-up roads and lots.
// The bulk job (scraper/landcheck.py) must read every case the same way.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../dashboard/index.html'), 'utf8');
const cut = (a, b) => { const i = html.indexOf(a), j = html.indexOf(b, i); assert(i >= 0 && j > i, a); return html.slice(i, j); };
const code = cut('function wktToLatLngs(', '// ---------- on-demand land check') + cut('const LC_SFHA', 'function runLandCheck(');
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
  const asked = [], c = vm.createContext({ console, fetch: async (u) => { asked.push(u); return answer(u); } });
  vm.runInContext(code, c); c.asked = asked; return c;
}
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
  assert(c.asked.length >= 4); for (const u of c.asked) assert.match(new URL(u).hostname, /\.gov$/);
  assert.doesNotMatch(html + fs.readFileSync(path.join(__dirname, '../scraper/landcheck.py'), 'utf8'), /overpass/i);
});
