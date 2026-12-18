/* A tour's likely route, worked out from OpenStreetMap: the way up from a trailhead to the tour's pin.

   Shreather's tours are points (the objective), so the line is computed, not drawn by hand:
   1. The trails and tracks around the pin (OpenFreeMap's transportation layer) become a network: points
      within ~5 m are one junction, and a trail that stops within 15 m of another joins it.
   2. From the trail point nearest the pin, the cheapest way along trails to any road. Trails whose name
      holds the tour's words (Tuckerman Ravine → "Tuckerman Ravine Trail") count as a third of their
      length, so the route keeps to the tour's own trail where there is one.
   3. Of the roads it reaches (one per 300 m stretch), the nearest that sits well below the objective
      (at least 40% of the tour's vertical, by elevAt), so a route doesn't take a short cut to a summit
      road (the Mt. Washington Auto Road above the Great Gulf). None that low: no route, not a wrong one.
   Returns { line: [[lon, lat], …] from trailhead to pin, named: [trail names on it], gap: metres from the
   last trail point to the pin } or null when there's no trail within 1.2 km of the pin. */
(function (root) {
  const ROAD = new Set(['minor', 'service', 'tertiary', 'secondary', 'primary', 'trunk', 'raceway']);
  const FOOT = new Set(['path', 'track']);
  const R = 6371008.8, rad = Math.PI / 180;
  const dist = (a, b) => {
    const dLat = (b[1] - a[1]) * rad, dLng = (b[0] - a[0]) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  };

  // a tiny binary heap of [cost, node]
  function Heap() { this.a = []; }
  Heap.prototype.push = function (c, n) {
    const a = this.a; a.push([c, n]); let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; }
  };
  Heap.prototype.pop = function () {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last; let i = 0;
      for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < a.length && a[l][0] < a[m][0]) m = l; if (r < a.length && a[r][0] < a[m][0]) m = r; if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m; }
    }
    return top;
  };

  // ways: [{ cls, coords: [[lon, lat], …] }]; named: lines of the tour's own trails; parks: [[lon, lat]]
  async function planRoute({ pin, pinElev, climb = 0, ways, named = [], parks = [], elevAt }) {
    const kx = Math.cos(pin[1] * rad) * 111320, ky = 110540;
    const cellOf = (c, m) => `${Math.round(c[0] * kx / m)},${Math.round(c[1] * ky / m)}`;

    // nodes: snapped to a 5 m grid so ways that share a point share a node
    const ids = new Map(), pts = [], road = [], adj = [];
    const node = (c, isRoad) => {
      const k = cellOf(c, 5);
      let i = ids.get(k);
      if (i == null) { i = pts.length; ids.set(k, i); pts.push(c); road.push(false); adj.push([]); }
      if (isRoad) road[i] = true;
      return i;
    };
    // where the tour's own trails run: 15 m cells along them
    const namedCells = new Set();
    for (const l of named) for (let j = 1; j < l.length; j++) {
      const a = l[j - 1], b = l[j], n = Math.max(1, Math.ceil(dist(a, b) / 8));
      for (let k = 0; k <= n; k++) namedCells.add(cellOf([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n], 15));
    }
    const isNamed = c => { const [x, y] = cellOf(c, 15).split(',').map(Number); for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (namedCells.has(`${x + dx},${y + dy}`)) return true; return false; };

    const ends = [];
    for (const w of ways) {
      const isRoad = ROAD.has(w.cls);
      if (!isRoad && !FOOT.has(w.cls)) continue;
      let prev = null;
      for (const c of w.coords) {
        const i = node(c, isRoad);
        if (prev != null && prev !== i && !isRoad) {
          const a = pts[prev], b = pts[i], d = dist(a, b), m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
          const cost = d * (isNamed(m) ? 0.33 : 1) * (w.cls === 'track' ? 1.15 : 1);
          adj[prev].push([i, cost, d]); adj[i].push([prev, cost, d]);
        }
        prev = i;
      }
      if (!isRoad && w.coords.length > 1) ends.push(node(w.coords[0]), node(w.coords.at(-1)));
    }
    // trails that stop just short of another (a T-junction without a shared point): join them
    const grid = new Map();
    pts.forEach((c, i) => { const k = cellOf(c, 15); (grid.get(k) || grid.set(k, []).get(k)).push(i); });
    for (const e of ends) {
      if (adj[e].length > 1) continue;
      const [x, y] = cellOf(pts[e], 15).split(',').map(Number);
      let best = null, bd = 15;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const j of grid.get(`${x + dx},${y + dy}`) || []) {
        if (j === e || adj[e].some(a => a[0] === j)) continue;
        const d = dist(pts[e], pts[j]);
        if (d < bd) { bd = d; best = j; }
      }
      if (best != null) { adj[e].push([best, bd, bd]); adj[best].push([e, bd, bd]); }
    }

    // start: the trail point nearest the pin
    let start = -1, sd = 1200;
    pts.forEach((c, i) => { if (!road[i] && adj[i].length) { const d = dist(c, pin); if (d < sd) { sd = d; start = i; } } });
    if (start < 0) return null;

    // cheapest way from the pin's trail point to every road point it can reach
    const cost = new Float64Array(pts.length).fill(Infinity), from = new Int32Array(pts.length).fill(-1);
    cost[start] = 0;
    const h = new Heap(); h.push(0, start);
    const reached = [];
    while (h.a.length) {
      const [c, i] = h.pop();
      if (c > cost[i]) continue;
      if (road[i] && i !== start) { reached.push(i); continue; }   // a road: the trail ends here
      for (const [j, w] of adj[i]) if (c + w < cost[j]) { cost[j] = c + w; from[j] = i; h.push(c + w, j); }
    }
    if (!reached.length) return null;
    const nearPark = i => parks.some(p => dist(p, pts[i]) < 250);
    const ranked = [];
    for (const r of reached.map(i => ({ i, c: cost[i] + (parks.length && !nearPark(i) ? 800 : 0) })).sort((a, b) => a.c - b.c))
      if (!ranked.some(o => dist(pts[o.i], pts[r.i]) < 300)) ranked.push(r);
    // the first, in that order, far enough below the objective (a dozen looks at most)
    let pick = ranked[0];
    if (elevAt && pinElev != null) {
      const need = pinElev - Math.max(60, climb * 0.4);
      pick = null;
      for (const r of ranked.slice(0, 12)) {
        r.e = await elevAt(pts[r.i]);
        if (r.e != null && r.e <= need) { pick = r; break; }
      }
      if (!pick) return null;
    }
    const line = [];
    for (let i = pick.i; i !== -1; i = from[i]) line.push(pts[i]);
    if (sd > 25) line.push(pin);
    return { line, gap: Math.round(sd), length: Math.round(line.slice(1).reduce((s, c, k) => s + dist(line[k], c), 0)), viaPark: nearPark(pick.i), startElev: pick.e ?? null };
  }
  root.planRoute = planRoute;
  if (typeof module !== 'undefined') module.exports = { planRoute };
})(typeof globalThis !== 'undefined' ? globalThis : this);
