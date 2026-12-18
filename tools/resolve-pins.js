#!/usr/bin/env node
/* Finds where each tour's objective really is, for data/spots.json (whose points came from the old
   app and are sometimes kilometres off). node tools/resolve-pins.js <runs-us.json> <audit.json> > pins.json
   Evidence, in order: (1) an OpenSkiMap run carrying the tour's name (objective = its top); (2) a trail
   with the tour's name from a Nominatim search (objective = its highest point); (3) a peak, hut, pass or
   other feature with the tour's name whose ground height is within 400 ft of the listed height (huts and
   lakes: any height). Runs and trails must top out within 500 ft of the listed height. A pin whose ground
   is already within 250 ft of the listed height stays (most summits). Nothing found: the pin stays.
   ALIAS gives the name a tour goes by on the map where the old app used another. Every move is printed
   for a person to check. */
// moves a person checked and turned down: the match was only a shared word
const KEEP = new Set(['baldface', 'flat-tops-trappers-lake']);
const ALIAS = { 'black-mountain-ccc-trail': 'Black Mountain Ski Trail', 'doublehead-ccc-trail': 'Doublehead Ski Trail' };
const fs = require('fs'), path = require('path');
const { elevAt } = require('./dem-node.js');
const spots = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/spots.json'), 'utf8')).spots.filter(s => s.kind === 'bc');
const RUNS = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const AUDIT = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const FT = 3.28084, RAD = Math.PI / 180;
const km = (a, b) => { const dl = (b[1] - a[1]) * RAD, dn = (b[0] - a[0]) * RAD, h = Math.sin(dl / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dn / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
const STOP = new Set('the and via from with trail trails ski tour tours route area mount mountain mtn peak summit north south east west upper lower main glade glades gully chute chutes bowl bowls side face loop ccc trip trips day easy hut huts notch pass'.split(' '));
const words = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\bmt\b/g, 'mount').split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !STOP.has(w));
const has = (name, ws) => { const h = new Set(words(name)); return ws.length && ws.every(w => h.has(w)); };
const linesOf = g => g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : g.type === 'Polygon' ? g.coordinates : g.type === 'MultiPolygon' ? g.coordinates.flat() : g.type === 'Point' ? [[g.coordinates]] : [];
(async () => {
  const out = {};
  for (const s of spots) {
    const pin = [s.point.lon, s.point.lat], name = ALIAS[s.id] || s.name, parts = name.split(/\s+[-–—]\s+/);
    const sets = [words(name), words(parts.at(-1)), parts.length > 1 ? words(parts[0]) : []].filter(w => w.length && w.join('').length >= 5);
    const pinFt0 = (await elevAt(pin)) * FT;
    if (KEEP.has(s.id)) { console.error(`keep ${s.state} ${s.id.padEnd(34)} checked by hand`); continue; }
    if (Math.abs(pinFt0 - s.point.ft) <= 250) { console.error(`ok   ${s.state} ${s.id.padEnd(34)} ${s.point.ft}ft (pin ground ${Math.round(pinFt0)}) pin already at the right height`); continue; }
    const fits = ft => Math.abs(ft - s.point.ft) <= 500;
    const R = ALIAS[s.id] ? 30 : Math.max(...sets.map(w => w.join('').length)) >= 8 ? 25 : 10;   // short names: stay close
    let pick = null;
    // (1) ski runs named for it
    for (const ws of sets) {
      const hits = RUNS.filter(r => r.p.name && has(r.p.name, ws) && !(r.p.uses || []).every(u => u === 'hike' || u === 'fatbike' || u === 'sled'))
        .map(r => ({ r, pts: linesOf(r.g).flat() })).filter(x => x.pts.some(c => km(c, pin) < R));
      if (!hits.length) continue;
      // the cluster nearest the pin; its highest point
      hits.sort((a, b) => Math.min(...a.pts.map(c => km(c, pin))) - Math.min(...b.pts.map(c => km(c, pin))));
      const first = hits[0].pts[0], group = hits.filter(h => h.pts.some(c => km(c, first) < 4));
      let top = null;
      for (const h of group) for (const c of h.pts) { const e = c[2] ?? await elevAt(c); if (!top || e > top.e) top = { c, e }; }
      if (!fits(top.e * FT)) continue;
      pick = { lon: top.c[0], lat: top.c[1], ft: Math.round(top.e * FT), why: `run "${group[0].r.p.name}"${group.length > 1 ? ` +${group.length - 1}` : ''}` };
      break;
    }
    // (2) a trail named for it (Nominatim, with its shape)
    if (!pick) {
      let more = [];
      if (ALIAS[s.id]) {
        const ST = { NH: 'New Hampshire', VT: 'Vermont', ME: 'Maine', NY: 'New York', MA: 'Massachusetts', CO: 'Colorado' };
        const u = `https://nominatim.openstreetmap.org/search?${new URLSearchParams({ q: `${ALIAS[s.id]}, ${ST[s.state]}`, format: 'jsonv2', limit: 5, countrycodes: 'us', polygon_geojson: 1 })}`;
        const j = await (await fetch(u, { headers: { 'User-Agent': 'Shreather-data-build/1.0 (static ski forecast site; one-off batch)' } })).json();
        more = j.map(x => ({ name: x.name, type: x.type, lat: +x.lat, lon: +x.lon, km: km(pin, [+x.lon, +x.lat]), geo: x.geojson }));
        await new Promise(r => setTimeout(r, 1100));
      }
      const cands = [...more, ...(AUDIT[s.id]?.cands || [])].filter(x => x.geo && /^(path|footway|track|bridleway|piste)$/.test(x.type) && x.km < R && sets.some(ws => has(x.name, ws)));
      if (cands.length) {
        cands.sort((a, b) => a.km - b.km);
        let top = null;
        for (const c of linesOf(cands[0].geo).flat()) { const e = await elevAt(c); if (e != null && (!top || e > top.e)) top = { c, e }; }
        if (top && fits(top.e * FT)) pick = { lon: top.c[0], lat: top.c[1], ft: Math.round(top.e * FT), why: `trail "${cands[0].name}"` };
      }
    }
    // (3) a named feature at the right height (huts, lakes and parks at any height)
    if (!pick) {
      for (const x of (AUDIT[s.id]?.cands || []).filter(x => !x.err && x.km < 25 && sets.some(ws => has(x.name, ws))).sort((a, b) => a.km - b.km)) {
        const anyHeight = /hut|shelter|camp_site/.test(x.type);   // (lakes: the skiing is above them)
        if (!/^(peak|saddle|valley|ridge|cliff|hill|alpine_hut|wilderness_hut|shelter|water|lake|camp_site|col|couloir|gorge)$/.test(x.type)) continue;
        const e = await elevAt([x.lon, x.lat]);
        if (e == null) continue;
        if (anyHeight || Math.abs(e * FT - s.point.ft) < 400) { pick = { lon: x.lon, lat: x.lat, ft: Math.round(e * FT), why: `${x.type} "${x.name}"` }; break; }
      }
    }
    const pinFt = Math.round((await elevAt(pin)) * FT);
    if (pick) {
      const d = km(pin, [pick.lon, pick.lat]);
      out[s.id] = { ...pick, lon: +pick.lon.toFixed(5), lat: +pick.lat.toFixed(5), moved_km: +d.toFixed(2) };
      console.error(`${d > 0.3 ? 'MOVE' : 'ok  '} ${s.state} ${s.id.padEnd(34)} ${s.point.ft}ft (pin ground ${pinFt}) → ${pick.ft}ft, ${d.toFixed(1)} km, ${pick.why}`);
    } else console.error(`---- ${s.state} ${s.id.padEnd(34)} ${s.point.ft}ft (pin ground ${pinFt}) no evidence`);
  }
  console.log(JSON.stringify(out, null, 1));
})();
