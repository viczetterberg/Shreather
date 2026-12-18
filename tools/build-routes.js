#!/usr/bin/env node
/* Builds data/routes.json: for every backcountry tour, the way up and the way down, drawn on the map.

   node tools/build-routes.js <runs-us.json> [tour-id …]

   Sources (all OpenStreetMap):
   - trails, tracks and roads: OpenFreeMap's zoom-13 vector tiles around the tour (transportation layer)
   - ski runs, glades, gullies and ski-touring routes: OpenSkiMap's run data (runs.geojson, ODbL), cut
     down to the Northeast, Colorado and Utah into <runs-us.json> by hand (see README)
   - ground height: AWS Terrain Tiles (USGS 3DEP), tools/dem-node.js

   A tour is a point (its objective). Up: from the objective, the cheapest way along trails and touring
   routes down to a road that sits well below it (at least 40% of the tour's vertical), keeping to trails
   that carry the tour's name; then turned round to run trailhead → objective. Down: from the objective,
   the cheapest way down that prefers ski runs and touring routes, won't climb, and prefers to come out
   near the trailhead it went up from. When the way down is mostly the way up, `same` is set.
   Near the objective, `lines` holds the named ski lines (gullies, chutes, slides) that end near it.
   Output per tour: { up, down, same, upNames, downNames, upMi, downMi, lines, trailhead } with lines as
   [[lon, lat], …]; a tour with no route found is left out (the map then says so). */
const fs = require('fs'), path = require('path');
const { readFeatures } = require('../mvt.js');
const { elevAt } = require('./dem-node.js');
const ROOT = path.join(__dirname, '..');
const spots = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/spots.json'), 'utf8')).spots;
const RUNS = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const ONLY = process.argv.slice(3);
const CACHE = path.join(require('os').tmpdir(), 'shreather-ofm-cache');
fs.mkdirSync(CACHE, { recursive: true });

const R_EARTH = 6371008.8, RAD = Math.PI / 180, FT = 3.28084;
const dist = (a, b) => {
  const dLat = (b[1] - a[1]) * RAD, dLng = (b[0] - a[0]) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(h));
};
const ROAD = new Set(['minor', 'service', 'tertiary', 'secondary', 'primary', 'trunk']);
const FOOT = new Set(['path', 'track']);
const STOP = new Set('the and via from with trail trails ski tour tours route area mount mountain mtn peak summit north south east west upper lower left right main glade glades gully gulley chute chutes bowl bowls slide slides face side road path loop ccc trip trips day easy'.split(' '));
const words = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !STOP.has(w));

/* ---------- OpenFreeMap tiles (cached on disk between runs) ---------- */
let tpl = null;
const tileXY = (lon, lat, z) => { const n = 2 ** z, r = lat * RAD; return [Math.floor((lon + 180) / 360 * n), Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n)]; };
async function ofmTile(z, x, y) {
  const f = path.join(CACHE, `${z}-${x}-${y}.pbf`);
  let b;
  if (fs.existsSync(f)) b = fs.readFileSync(f);
  else {
    tpl ||= (await (await fetch('https://tiles.openfreemap.org/planet')).json()).tiles[0];
    for (let a = 0; a < 3 && !b; a++) { try { const r = await fetch(tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y)); if (r.ok) b = Buffer.from(await r.arrayBuffer()); } catch { } }
    if (!b) return { ways: [], names: [] };
    fs.writeFileSync(f, b);
  }
  if (b[0] === 0x1f && b[1] === 0x8b) b = require('zlib').gunzipSync(b);
  return {
    ways: readFeatures(b, 'transportation', z, x, y, 2).flatMap(f => f.coords.map(c => ({ cls: f.props.class, coords: c }))),
    names: readFeatures(b, 'transportation_name', z, x, y, 2).filter(f => f.props.name && FOOT.has(f.props.class)),
  };
}
async function area(pin, n) {
  const [cx, cy] = tileXY(pin[0], pin[1], 13), jobs = [];
  for (let dx = -n; dx <= n; dx++) for (let dy = -n; dy <= n; dy++) jobs.push(ofmTile(13, cx + dx, cy + dy));
  const all = await Promise.all(jobs);
  return { ways: all.flatMap(t => t.ways), names: all.flatMap(t => t.names) };
}

/* ---------- the network: trails, tracks, runs; roads are where it ends ---------- */
function Heap() { this.a = []; }
Heap.prototype.push = function (c, n) { const a = this.a; a.push([c, n]); let i = a.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; } };
Heap.prototype.pop = function () { const a = this.a, top = a[0], last = a.pop(); if (a.length) { a[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < a.length && a[l][0] < a[m][0]) m = l; if (r < a.length && a[r][0] < a[m][0]) m = r; if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m; } } return top; };

async function network(pin, n, tour) {
  const { ways, names } = await area(pin, n);
  const kx = Math.cos(pin[1] * RAD) * 111320, ky = 110540;
  const cell = (c, m) => `${Math.round(c[0] * kx / m)},${Math.round(c[1] * ky / m)}`;
  const span = (n + 0.6) * 360 / 2 ** 13;   // degrees of longitude the tiles cover either side
  const inside = c => Math.abs(c[0] - pin[0]) < span && Math.abs(c[1] - pin[1]) < span * Math.cos(pin[1] * RAD);
  const ids = new Map(), pts = [], road = [], adj = [];
  const node = (c, isRoad) => {
    const k = cell(c, 5); let i = ids.get(k);
    if (i == null) { i = pts.length; ids.set(k, i); pts.push([c[0], c[1]]); road.push(false); adj.push([]); }
    if (isRoad) road[i] = true;
    return i;
  };
  // where trails named for the tour run (15 m cells)
  const want = tour.want, named = new Set();
  const mark = (l, set) => { for (let j = 1; j < l.length; j++) { const a = l[j - 1], b = l[j], k = Math.max(1, Math.ceil(dist(a, b) / 8)); for (let q = 0; q <= k; q++) set.add(cell([a[0] + (b[0] - a[0]) * q / k, a[1] + (b[1] - a[1]) * q / k], 15)); } };
  const ownTrail = f => want.some(ws => ws.length && ws.every(w => new Set(words(f.props.name)).has(w)));
  for (const f of names) if (ownTrail(f)) f.coords.forEach(l => mark(l, named));
  const near15 = (set, c) => { const [x, y] = cell(c, 15).split(',').map(Number); for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (set.has(`${x + dx},${y + dy}`)) return true; return false; };
  // trail names by 15 m cell, to say which trails a route follows
  const nameAt = new Map();
  for (const f of names) for (const l of f.coords) for (let j = 1; j < l.length; j++) { const a = l[j - 1], b = l[j], k = Math.max(1, Math.ceil(dist(a, b) / 8)); for (let q = 0; q <= k; q++) nameAt.set(cell([a[0] + (b[0] - a[0]) * q / k, a[1] + (b[1] - a[1]) * q / k], 15), f.props.name); }

  const edges = [];   // [a, b, len, kind, name, own]
  const ends = [];
  const addLine = (coords, kind, name, own) => {
    let prev = null;
    for (const c of coords) {
      const i = node(c, kind === 'road');
      if (prev != null && prev !== i && kind !== 'road') {
        const a = pts[prev], b = pts[i], m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        const e = { a: prev, b: i, len: dist(a, b), kind, name: name || nameAt.get(cell(m, 15)) || null, own: own || near15(named, m) };
        adj[prev].push(e); adj[i].push(e); edges.push(e);
      }
      prev = i;
    }
    if (kind !== 'road' && coords.length > 1) ends.push(node(coords[0]), node(coords.at(-1)));
  };
  for (const w of ways) if ((ROAD.has(w.cls) || FOOT.has(w.cls)) && w.coords.some(inside)) addLine(w.coords, ROAD.has(w.cls) ? 'road' : w.cls, null, false);
  // ski runs in the same square: downhill (incl. gullies, glades), skitour, nordic
  const runs = [];
  for (const r of RUNS) {
    const lines = r.g.type === 'LineString' ? [r.g.coordinates] : r.g.type === 'MultiLineString' ? r.g.coordinates : [];
    if (!lines.length) continue;
    const uses = r.p.uses || [];
    const kind = uses.includes('downhill') ? 'downhill' : uses.includes('skitour') ? 'skitour' : uses.includes('nordic') ? 'nordic' : null;
    if (!kind) continue;
    for (const l of lines) {
      if (!l.some(inside)) continue;
      const own = !!r.p.name && want.some(ws => ws.length && ws.every(w => new Set(words(r.p.name)).has(w)))
        || r.p.skiAreas.some(a => want.some(ws => ws.length && ws.every(w => new Set(words(a)).has(w))));
      // runs inside a lift-served resort are only used when the resort is the tour's own (Tuckerman Ravine)
      if (r.p.skiAreas.length && !own && kind === 'downhill' && !r.p.skiAreas.some(a => /ravine|backcountry|bowl|gulf/i.test(a))) continue;
      const c2 = l.map(c => [c[0], c[1]]);
      runs.push({ name: r.p.name, kind, coords: c2, own });
      addLine(c2, kind, r.p.name, own);
    }
  }
  // join lines that stop short of each other (sources don't share points): 15 m within a source, 30 m across
  const grid = new Map();
  pts.forEach((c, i) => { const k = cell(c, 30); (grid.get(k) || grid.set(k, []).get(k)).push(i); });
  for (const e of new Set(ends)) {
    if (adj[e].length > 1 && !road[e]) continue;
    const [x, y] = cell(pts[e], 30).split(',').map(Number);
    let best = null, bd = 30;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const j of grid.get(`${x + dx},${y + dy}`) || []) {
      if (j === e || adj[e].some(a => a.a === j || a.b === j)) continue;
      const d = dist(pts[e], pts[j]);
      if (d < bd) { bd = d; best = j; }
    }
    if (best != null) { const x2 = { a: e, b: best, len: bd, kind: 'link', name: null, own: false }; adj[e].push(x2); adj[best].push(x2); edges.push(x2); }
  }
  // heights for every point (a handful of DEM tiles)
  const elev = await Promise.all(pts.map(c => elevAt(c)));
  return { pts, road, adj, elev, runs, cell };
}

function search(net, start, edgeCost, isEnd, endCost) {
  const { pts, adj } = net, cost = new Float64Array(pts.length).fill(Infinity), from = new Array(pts.length).fill(null);
  cost[start] = 0;
  const h = new Heap(); h.push(0, start);
  let best = null, bestC = Infinity;
  while (h.a.length) {
    const [c, i] = h.pop();
    if (c > cost[i] || c >= bestC) continue;
    if (i !== start && isEnd(i)) { const t = c + endCost(i); if (t < bestC) { bestC = t; best = i; } continue; }
    for (const e of adj[i]) {
      const j = e.a === i ? e.b : e.a, w = edgeCost(e, i, j);
      if (w === Infinity) continue;
      if (c + w < cost[j]) { cost[j] = c + w; from[j] = { i, e }; h.push(c + w, j); }
    }
  }
  if (best == null) return null;
  const line = [], used = [];
  for (let i = best; i != null; i = from[i]?.i) { line.push(net.pts[i]); if (from[i]) used.push(from[i].e); }
  return { end: best, line: line.reverse(), used: used.reverse(), cost: bestC };   // from the start to the end
}
const lengthOf = l => l.slice(1).reduce((s, c, k) => s + dist(l[k], c), 0);
const namesOf = used => {
  const m = new Map();
  for (const e of used) if (e.name) m.set(e.name, (m.get(e.name) || 0) + e.len);
  return [...m].filter(([, l]) => l >= 150).sort((a, b) => b[1] - a[1]).map(([k]) => k).slice(0, 4);
};
// thin a line to points ~10 m apart or more, rounded to ~1 m
const thin = l => l.filter((c, i) => i === 0 || i === l.length - 1 || dist(c, l[i - 1]) >= 0).reduce((o, c, i, a) => { if (!o.length || i === a.length - 1 || dist(o.at(-1), c) >= 10) o.push([+c[0].toFixed(5), +c[1].toFixed(5)]); return o; }, []);

/* ---------- the fall line, for a named couloir, bowl or face ----------
   From the top, 25 m steps down the steepest way (16 directions, a little momentum so an even slope
   doesn't zigzag), held to the named aspect (45° for the first 200 m, then 70°) so it stays on that face. Couloirs and bowls are the
   terrain's drainage lines, so this follows them. Stops on flat ground or at the trailhead's height. */
const ASPECT = { north: 0, northeast: 45, east: 90, southeast: 135, south: 180, southwest: 225, west: 270, northwest: 315 };
const ASPECT_HINT = { 'quandary-peak-cristo-couloir': 180 };   // the Cristo is Quandary's south couloir
const aspectOf = t => ASPECT_HINT[t.id] ?? (() => { const m = t.name.toLowerCase().match(/\b(north|south|east|west)(east|west)?\b/); return m ? ASPECT[m[0]] : null; })();
const offset = (p, deg, m) => [p[0] + m * Math.sin(deg * RAD) / (111320 * Math.cos(p[1] * RAD)), p[1] + m * Math.cos(deg * RAD) / 110540];
const angle = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
async function fallLine(top, aspect, stopElev) {
  const line = [top];
  let p = top, e = await elevAt(top), flat = 0, heading = aspect;
  for (let k = 0; k < 480; k++) {
    let best = null;
    for (let a = 0; a < 360; a += 22.5) {
      if (aspect != null && angle(a, aspect) > (k < 8 ? 45 : 70)) continue;   // stays on the named face
      const q = offset(p, a, 25), eq = await elevAt(q);
      if (eq == null || eq > e - 0.3) continue;
      const sc = (e - eq) - (heading == null ? 0 : angle(a, heading) / 180 * 1.5);
      if (!best || sc > best.s) best = { q, e: eq, a, s: sc };
    }
    if (!best) break;
    flat = (e - best.e) / 25 < 0.12 ? flat + 25 : 0;
    p = best.q; e = best.e; heading = best.a; line.push(p);
    if (flat >= 250 || e <= stopElev) break;
  }
  return line;
}

async function plan(tour) {
  const pin = [tour.point.lon, tour.point.lat], listed = tour.point.ft / FT;
  const pinElev = (await elevAt(pin)) ?? listed;
  const climb = tour.vertical / FT;
  const parts = tour.name.split(/\s+[-–—]\s+/);
  tour.want = [words(parts.at(-1)), words(tour.name), parts.length > 1 ? words(parts[0]) : []];
  for (const n of [2, 3]) {
    const net = await network(pin, n, tour);
    const { pts, road, elev, adj } = net;
    // A pin at a road, well below the tour's listed height, is the trailhead (glades, passes): the
    // objective is then the top of the nearest backcountry run that climbs at least half the vertical
    let top = pin, topElev = Math.min(pinElev, listed), trailhead = null, how = null;
    let roadD = Infinity;
    pts.forEach((c, i) => { if (road[i]) roadD = Math.min(roadD, dist(c, pin)); });
    if (pinElev < listed - 400 / FT && roadD < 400) {
      let best = null;
      for (const r of net.runs) {
        if (r.kind === 'nordic' || !r.coords.some(c => dist(c, pin) < 3500)) continue;
        let hi = null;
        for (const c of r.coords) { const e = await elevAt(c); if (e != null && (!hi || e > hi.e)) hi = { c, e }; }
        if (!hi || hi.e < pinElev + climb * 0.5) continue;
        const d = dist(hi.c, pin);
        if (!best || d < best.d) best = { ...hi, d, name: r.name };
      }
      if (!best) return { none: 'starts at the road; its ski lines are not mapped', road: true };
      trailhead = pin; top = best.c; topElev = best.e; how = best.name;
    }
    // the way up ends at a road well below the top (or, from a trailhead pin, at about the pin's height)
    const need = trailhead ? pinElev + 30 : topElev - Math.max(60, climb * 0.4);
    const low = i => road[i] && elev[i] != null && elev[i] <= need;
    const toTh = i => trailhead ? dist(pts[i], trailhead) * 0.5 : 0;
    // start: the trail or run point nearest the top, within 1.5 km
    let start = -1, sd = 1500;
    pts.forEach((c, i) => { if (!road[i] && adj[i].length) { const d = dist(c, top); if (d < sd) { sd = d; start = i; } } });
    if (start < 0) return { none: 'no trail within 1.5 km of the objective' };
    // UP, searched from the top: trails and touring routes; resort runs only grudgingly; a trail named
    // for the tour at half cost (not long nordic trails, which would pull a route round the valley)
    const W_UP = { path: 1, track: 1.15, skitour: 1.3, nordic: 1.2, downhill: 2.5, link: 1.2 };
    const own = e => e.own && e.kind !== 'nordic' ? 0.5 : 1;
    const up = search(net, start, (e, i, j) => {
      const fall = elev[i] != null && elev[j] != null ? Math.max(0, elev[j] - elev[i]) : 0;   // going up while searching down = wasted climb
      return e.len * W_UP[e.kind] * own(e) + fall * 3;
    }, low, toTh);
    if (!up) continue;
    const upMi = lengthOf(up.line) / 1609.34;
    if (upMi < 0.3) return { none: 'no real way up found' };
    if (sd > 1200) return { none: `nearest trail is ${Math.round(sd)} m from the objective` };
    if (upMi > Math.max(6, tour.vertical / 350 + 2.5)) return { none: `best way up is ${upMi.toFixed(1)} mi for ${tour.vertical} ft: not trusted` };
    const th = pts[up.end], thElev = elev[up.end];
    const upUsed = new Set(up.used);
    // DOWN: prefers runs, won't climb, ends near the trailhead
    const W_DN = { downhill: 0.3, skitour: 0.35, nordic: 0.8, path: 1, track: 1, link: 1.2 };
    const dnCost = (e, i, j) => {
      const rise = elev[i] != null && elev[j] != null ? elev[j] - elev[i] : 0;
      return e.len * W_DN[e.kind] * own(e) * (upUsed.has(e) ? 1.1 : 1) + Math.max(0, rise) * 15;
    };
    const backToTh = i => dist(pts[i], th) * 0.4;
    let downLine = null, downNames = [], fall = false;
    const aspect = aspectOf(tour);
    if (aspect != null) {
      // the named face: down its fall line, then the trails out
      const fl = await fallLine(top, aspect, thElev);
      let join = -1, jn = -1;
      for (let k = 6; k < fl.length && join < 0; k++) {
        let bd = 35;
        pts.forEach((c, i) => { if (!road[i] && adj[i].length) { const d = dist(c, fl[k]); if (d < bd) { bd = d; jn = i; } } });
        if (bd < 35) join = k;
      }
      if (join < 0) {   // ran out on flat ground: the nearest trail within 400 m of where it stopped
        let bd = 400;
        pts.forEach((c, i) => { if (!road[i] && adj[i].length) { const d = dist(c, fl.at(-1)); if (d < bd) { bd = d; jn = i; } } });
        if (jn >= 0) join = fl.length - 1;
      }
      if (join >= 0) {
        const out = search(net, jn, dnCost, low, backToTh);
        if (out) { downLine = [...fl.slice(0, join + 1), ...out.line]; downNames = namesOf(out.used); fall = true; }
      }
    }
    if (!downLine) {
      const d = search(net, start, dnCost, low, backToTh) || up;
      downLine = d.line; downNames = namesOf(d.used);
      if (sd > 25) downLine.unshift(top);
    }
    const upLine = up.line.slice().reverse();   // searched from the top: turn it to run trailhead → top
    // the last stretch to an off-trail top, drawn dashed
    const approach = sd > 25 ? [pts[start], top].map(c => [+c[0].toFixed(5), +c[1].toFixed(5)]) : undefined;
    const near = (c, line) => line.some(d => dist(c, d) < 30);
    const dl = thin(downLine), ul = thin(upLine);
    const shared = dl.filter(c => near(c, ul)).length / Math.max(1, dl.length);
    // named ski lines with any part within 700 m of the top (gullies, slides, chutes): ways to ski it
    const lines = net.runs.filter(r => r.name && r.kind !== 'nordic' && r.coords.some(c => dist(c, top) < 700) && lengthOf(r.coords) > 120)
      .filter((r, i, a) => a.findIndex(o => o.name === r.name) === i).slice(0, 12).map(r => ({ name: r.name, line: thin(r.coords) }));
    return {
      up: ul, down: shared > 0.8 && !fall ? null : dl, same: shared > 0.8 && !fall, fall: fall || undefined,
      upNames: namesOf(up.used), downNames: fall ? ['the fall line', ...downNames] : downNames,
      upMi: +upMi.toFixed(1), downMi: +(lengthOf(downLine) / 1609.34).toFixed(1),
      trailhead: [+th[0].toFixed(5), +th[1].toFixed(5)], top: trailhead ? [+top[0].toFixed(5), +top[1].toFixed(5)] : undefined,
      topName: how || undefined, approach, thFt: Math.round(thElev * FT), gap: Math.round(sd),
      lines: lines.length ? lines : undefined,
    };
  }
  return { none: 'no road far enough below the objective' };
}

(async () => {
  const out = {}, tours = spots.filter(s => s.kind === 'bc' && (!ONLY.length || ONLY.includes(s.id)));
  const file = path.join(ROOT, 'data/routes.json');
  const prev = ONLY.length && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).routes : {};
  for (const t of tours) {
    let r;
    try { r = await plan(t); } catch (e) { r = { none: e.message }; }
    const tag = r.none ? `NONE (${r.none})` : r.road ? 'starts at the road' : `up ${r.upMi} mi [${r.upNames.join(', ')}] th ${r.thFt}ft · ${r.same ? 'down same way' : `down ${r.downMi} mi [${r.downNames.join(', ')}]`}${r.lines ? ` · ${r.lines.length} lines` : ''} · gap ${r.gap}m`;
    console.log(`${t.state} ${t.id.padEnd(34)} ${t.point.ft}ft/${t.vertical}: ${tag}`);
    if (!r.none) { delete r.gap; delete r.thFt; out[t.id] = r; } else { delete prev[t.id]; if (r.road) out[t.id] = { road: true }; }
  }
  const routes = { ...prev, ...out };
  fs.writeFileSync(file, JSON.stringify({ what: 'Each tour\'s way up and way down, worked out from OpenStreetMap trails (OpenFreeMap) and ski runs (OpenSkiMap) by tools/build-routes.js', built: new Date().toISOString().slice(0, 10), routes }));
  console.log(`\n${Object.values(out).filter(r => r.up).length}/${tours.length} routed → data/routes.json (${(fs.statSync(file).size / 1024).toFixed(0)} KB)`);
})();
