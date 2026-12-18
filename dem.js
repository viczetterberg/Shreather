/* Shared terrain maths for the page and the tile workers (no DOM).
 * Elevation: AWS Terrain Tiles, Terrarium encoding (USGS 3DEP in the US).
 */
'use strict';

const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const DEM_MAX_Z = 15;
const SAMPLE_Z = 14;            // point sampling zoom (~7 m/px in the Wasatch)
const EARTH_CIRC = 40075016.686;
const FT = 3.28084;
// Elevation bands for the avalanche rose (low / middle / high), set per region by the map (app.js
// REGIONS): roughly below, near and above treeline. Wasatch BC Atlas used UAC Salt Lake's 8,000/9,500 ft.
let BAND_FT = [8000, 9500];
const ASPECTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

/* ---------- DEM tile cache ---------- */
const tileCache = new Map();
function demTile(z, x, y) {
  const n = 2 ** z;
  x = ((x % n) + n) % n;
  if (y < 0 || y >= n) return Promise.resolve(null);
  const k = `${z}/${x}/${y}`;
  if (tileCache.has(k)) {
    const p = tileCache.get(k);
    tileCache.delete(k); tileCache.set(k, p);
    return p;
  }
  const url = DEM_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y);
  const p = fetch(url)
    .then(r => { if (!r.ok) throw new Error(r.status); return r.blob(); })
    .then(b => createImageBitmap(b))
    .then(bmp => {
      const c = new OffscreenCanvas(256, 256);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0);
      const d = ctx.getImageData(0, 0, 256, 256).data;
      const e = new Float32Array(65536);
      for (let i = 0; i < 65536; i++) e[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
      return e;
    })
    .catch(() => { tileCache.delete(k); return null; });
  tileCache.set(k, p);
  if (tileCache.size > 500) tileCache.delete(tileCache.keys().next().value);
  return p;
}

// 258x258 grid: the tile plus a 1px border from its neighbours, so slope has no seams.
const gridCache = new Map();
function paddedGrid(z, x, y) {
  const k = `${z}/${x}/${y}`;
  if (gridCache.has(k)) return gridCache.get(k);
  const offs = [[-1, -1], [0, -1], [1, -1], [-1, 0], [0, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
  const p = Promise.all(offs.map(([dx, dy]) => demTile(z, x + dx, y + dy))).then(ts => {
    const c = ts[4];
    if (!c) { gridCache.delete(k); return null; }
    const W = 258, g = new Float32Array(W * W);
    for (let r = -1; r <= 256; r++) {
      const ty = r < 0 ? 0 : r > 255 ? 2 : 1;
      for (let q = -1; q <= 256; q++) {
        const tx = q < 0 ? 0 : q > 255 ? 2 : 1;
        let t = ts[ty * 3 + tx], lr = (r + 256) % 256, lq = (q + 256) % 256;
        if (!t) { t = c; lr = Math.min(255, Math.max(0, r)); lq = Math.min(255, Math.max(0, q)); }
        g[(r + 1) * W + (q + 1)] = t[lr * 256 + lq];
      }
    }
    return g;
  });
  gridCache.set(k, p);
  if (gridCache.size > 60) gridCache.delete(gridCache.keys().next().value);
  return p;
}

// Ground size of one pixel in row r of an S px tile, in metres
function cellSize(z, y, r, S = 256) {
  const n = Math.PI - 2 * Math.PI * (y + (r + 0.5) / S) / 2 ** z;
  return EARTH_CIRC * Math.cos(Math.atan(Math.sinh(n))) / (S * 2 ** z);
}

// Slope for tiles finer than the elevation data (512 px tiles for sharp screens, and zooms past
// DEM_MAX_Z): the gradient is worked out at the data's own pixels (Horn's 3x3 window, read at zoom
// min(z + log2(S/256), DEM_MAX_Z)), then blended bilinearly to each of the tile's S² pixels, with the
// elevation for the bands. Blending the gradient rather than the elevation keeps slope bands smooth
// curves when zoomed in, not stair-stepped blocks. Returns { gx, gs, el } (gx east, gs south), or null.
async function sampleGrad(z, x, y, S) {
  const dz = Math.min(z + Math.log2(S / 256), DEM_MAX_Z), k = 2 ** (dz - z) * 256 / S;
  const at = c => (c + 0.5) * k - 0.5;                     // tile-pixel centre → data-pixel index
  const x0 = Math.floor(at(x * S)) - 1, x1 = Math.floor(at(x * S + S - 1)) + 2;
  const y0 = Math.floor(at(y * S)) - 1, y1 = Math.floor(at(y * S + S - 1)) + 2;
  const tx0 = Math.floor(x0 / 256), tx1 = Math.floor(x1 / 256), ty0 = Math.floor(y0 / 256), ty1 = Math.floor(y1 / 256);
  const nx = tx1 - tx0 + 1, tiles = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) tiles.push(demTile(dz, tx, ty));
  const ts = await Promise.all(tiles);
  const mid = ts[Math.floor((ty1 - ty0) / 2) * nx + Math.floor((tx1 - tx0) / 2)] || ts.find(Boolean);
  if (!mid) return null;
  const el = (ix, iy) => {
    const t = ts[(Math.floor(iy / 256) - ty0) * nx + Math.floor(ix / 256) - tx0];
    if (t) return t[(iy & 255) * 256 + (ix & 255)];
    return mid[Math.min(255, Math.max(0, iy & 255)) * 256 + Math.min(255, Math.max(0, ix & 255))];   // missing neighbour: nearest edge
  };
  // the data patch, and Horn's sums (not yet divided by the cell size) at its inner pixels
  const PW = x1 - x0 + 1, PH = y1 - y0 + 1, E = new Float32Array(PW * PH), HX = new Float32Array(PW * PH), HS = new Float32Array(PW * PH);
  for (let j = 0; j < PH; j++) for (let i = 0; i < PW; i++) E[j * PW + i] = el(x0 + i, y0 + j);
  for (let j = 1; j < PH - 1; j++) for (let i = 1; i < PW - 1; i++) {
    const o = j * PW + i;
    HX[o] = (E[o - PW + 1] + 2 * E[o + 1] + E[o + PW + 1]) - (E[o - PW - 1] + 2 * E[o - 1] + E[o + PW - 1]);
    HS[o] = (E[o + PW - 1] + 2 * E[o + PW] + E[o + PW + 1]) - (E[o - PW - 1] + 2 * E[o - PW] + E[o - PW + 1]);
  }
  const gx = new Float32Array(S * S), gs = new Float32Array(S * S), ev = new Float32Array(S * S);
  for (let r = 0; r < S; r++) {
    const v = at(y * S + r) - y0, iy = Math.floor(v), fy = v - iy, cs8 = 8 * cellSize(z, y, r, S) / k;   // one data pixel is 1/k tile pixels
    for (let q = 0; q < S; q++) {
      const u = at(x * S + q) - x0, ix = Math.floor(u), fx = u - ix, o = iy * PW + ix, j = r * S + q;
      const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
      gx[j] = (HX[o] * w00 + HX[o + 1] * w10 + HX[o + PW] * w01 + HX[o + PW + 1] * w11) / cs8;
      gs[j] = (HS[o] * w00 + HS[o + 1] * w10 + HS[o + PW] * w01 + HS[o + PW + 1] * w11) / cs8;
      ev[j] = E[o] * w00 + E[o + 1] * w10 + E[o + PW] * w01 + E[o + PW + 1] * w11;
    }
  }
  return { gx, gs, el: ev };
}

// Horn's method on the 3x3 window centred at grid index i of a W-wide grid. Returns [slopeDeg, aspectDeg|NaN].
function hornAt(g, i, cs, W = 258) {
  const a = g[i - W - 1], b = g[i - W], c = g[i - W + 1];
  const d = g[i - 1], f = g[i + 1];
  const gg = g[i + W - 1], h = g[i + W], ii = g[i + W + 1];
  const gx = ((c + 2 * f + ii) - (a + 2 * d + gg)) / (8 * cs);   // dz/dx, east positive
  const gs = ((gg + 2 * h + ii) - (a + 2 * b + c)) / (8 * cs);   // dz/dy, south positive
  return slopeAspect(gx, gs);
}
function slopeAspect(gx, gs) {
  const slope = Math.atan(Math.hypot(gx, gs)) * 180 / Math.PI;
  const aspect = slope < 1 ? NaN : (Math.atan2(-gx, gs) * 180 / Math.PI + 360) % 360;
  return [slope, aspect];
}

const sectorOf = a => Math.floor(((a + 22.5) % 360) / 45);
const bandOf = elevM => { const ft = elevM * FT; return ft >= BAND_FT[1] ? 2 : ft >= BAND_FT[0] ? 1 : 0; };

/* ---------- colour ramps (display only) ---------- */
const SLOPE_CLASSES = [
  [27, 30, [242, 230, 0], '27–30°'],
  [30, 35, [255, 153, 0], '30–35°'],
  [35, 40, [255, 34, 0], '35–40°'],
  [40, 45, [176, 0, 138], '40–45°'],
  [45, 50, [90, 0, 160], '45–50°'],
  [50, 91, [20, 20, 20], '50°+'],
];
const ASPECT_COLORS = [
  [40, 90, 220], [100, 60, 210], [190, 60, 190], [230, 70, 90],
  [240, 150, 30], [230, 210, 40], [80, 190, 80], [40, 170, 190],
];
const MATCH_COLOR = [226, 40, 30];

function slopeColor(s) {
  for (const [lo, hi, c] of SLOPE_CLASSES) if (s >= lo && s < hi) return c;
  return null;
}

/* ---------- avalanche terrain tiles (tools/terrain_wasatch.py) ----------
 * One byte per pixel = runout class × 8 + ATES class, zooms 11–14, Central Wasatch only.
 * runout: 0 none · 1 extended reach (alpha 18°) · 2 typical reach (24°) · 3 start zone
 * ATES:   0 non-avalanche · 1 simple · 2 challenging · 3 complex · 4 extreme (AutoATES v2.0 method)
 */
const RUNOUT_URL = 'tiles/runout/{z}/{x}/{y}.png';
const RUNOUT_MIN_Z = 11, RUNOUT_MAX_Z = 14;
const ATES_COLORS = [null, [63, 163, 77], [47, 111, 219], [25, 25, 28], [208, 2, 27]];
const ATES_NAMES = ['Non-avalanche', 'Simple', 'Challenging', 'Complex', 'Extreme'];
const RUNOUT_COLORS = [null, [255, 214, 130], [240, 138, 36], [196, 50, 80]];
const SAFE_COLOR = [40, 200, 110];
const SAFE_MAX_SLOPE = 25;      // Cody Townsend: on high-danger days he skis 20–25° with no overhead hazard

const terrainCache = new Map();
function terrainTileRaw(z, x, y) {
  const k = `${z}/${x}/${y}`;
  if (terrainCache.has(k)) return terrainCache.get(k);
  const url = new URL(RUNOUT_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y), self.location.href).href;
  const p = fetch(url)
    .then(r => r.ok ? r.blob() : null)
    .then(b => b && createImageBitmap(b, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' }))
    .then(bmp => {
      if (!bmp) return null;
      const c = new OffscreenCanvas(256, 256);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0);
      const d = ctx.getImageData(0, 0, 256, 256).data;
      const v = new Uint8Array(65536);
      for (let i = 0; i < 65536; i++) v[i] = d[i * 4];
      return v;
    })
    .catch(() => null);
  terrainCache.set(k, p);
  if (terrainCache.size > 300) terrainCache.delete(terrainCache.keys().next().value);
  return p;
}
// The avalanche-terrain class at each pixel of an S px tile at any zoom from 11 up, as a function
// (r, q, key) → key(value); null = no coverage. Deeper zooms and 512 px tiles read the zoom-14 tile
// with each pixel taking the class with the most weight among its four nearest data pixels, so the
// edges between classes come out as smooth curves instead of big squares.
async function terrainGrid(z, x, y, S = 256) {
  if (z < RUNOUT_MIN_Z) return null;
  const zs = Math.min(z, RUNOUT_MAX_Z), F = 2 ** (z - zs);
  const t = await terrainTileRaw(zs, Math.floor(x / F), Math.floor(y / F));
  if (!t) return null;
  const sc = 256 / (S * F), ox = (x % F) * 256 / F - 0.5, oy = (y % F) * 256 / F - 0.5;
  const cl = i => i < 0 ? 0 : i > 255 ? 255 : i, w = new Float32Array(8);
  return (r, q, key) => {
    const u = ox + (q + 0.5) * sc, v = oy + (r + 0.5) * sc;
    if (sc >= 1) return key(t[cl(Math.round(v)) * 256 + cl(Math.round(u))]);   // not finer than the data
    const ix = Math.floor(u), iy = Math.floor(v), fx = u - ix, fy = v - iy;
    w.fill(0);
    w[key(t[cl(iy) * 256 + cl(ix)])] += (1 - fx) * (1 - fy);
    w[key(t[cl(iy) * 256 + cl(ix + 1)])] += fx * (1 - fy);
    w[key(t[cl(iy + 1) * 256 + cl(ix)])] += (1 - fx) * fy;
    w[key(t[cl(iy + 1) * 256 + cl(ix + 1)])] += fx * fy;
    let best = 0;
    for (let i = 1; i < 8; i++) if (w[i] > w[best]) best = i;
    return best;
  };
}
const atesOf = v => v & 7, runoutOf = v => v >> 3;

/* Render one analysis tile, S px square (256, or 512 for sharp screens), to PNG bytes. */
async function renderTile(z, x, y, mode, mask, minSlope, S = 256) {
  const img = new ImageData(S, S), px = img.data;
  const put = (j, c) => { const o = j * 4; px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = 255; };
  if (mode === 'ates' || mode === 'runout') {
    const t = await terrainGrid(z, x, y, S);
    if (t) for (let r = 0; r < S; r++) for (let q = 0; q < S; q++) {
      const c = mode === 'ates' ? ATES_COLORS[t(r, q, atesOf)] : RUNOUT_COLORS[t(r, q, runoutOf)];
      if (c) put(r * S + q, c);
    }
    return encodePng(img);
  }
  // 256 px tiles up to the data's zoom read it directly; finer tiles blend its gradient (sampleGrad)
  const native = S === 256 && z <= DEM_MAX_Z, W = 258;
  const [g, terr] = await Promise.all([native ? paddedGrid(z, x, y) : sampleGrad(z, x, y, S), mode === 'safe' ? terrainGrid(z, x, y, S) : null]);
  if (!g || (mode === 'safe' && !terr)) return encodePng(img);
  for (let r = 0; r < S; r++) {
    const cs = native ? cellSize(z, y, r) : 0;
    for (let q = 0; q < S; q++) {
      const j = r * S + q, i = (r + 1) * W + q + 1;
      const [s, a] = native ? hornAt(g, i, cs) : slopeAspect(g.gx[j], g.gs[j]);
      let c = null;
      if (mode === 'slope') c = slopeColor(s);
      else if (mode === 'aspect') { if (s >= 10 && !isNaN(a)) c = ASPECT_COLORS[sectorOf(a)]; }
      else if (mode === 'match') {
        if (s >= minSlope && !isNaN(a) && (mask >> (bandOf(native ? g[i] : g.el[j]) * 8 + sectorOf(a))) & 1) c = MATCH_COLOR;
      }
      else if (mode === 'safe') { if (s < SAFE_MAX_SLOPE && terr(r, q, runoutOf) === 0) c = SAFE_COLOR; }
      if (c) put(j, c);
    }
  }
  return encodePng(img);
}
async function encodePng(img) {
  const cv = new OffscreenCanvas(img.width, img.height);
  cv.getContext('2d').putImageData(img, 0, 0);
  const blob = await cv.convertToBlob({ type: 'image/png' });
  return blob.arrayBuffer();
}
