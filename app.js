/* Shreather map — MapLibre GL 5.24, adapted from Wasatch BC Atlas (MIT licence, LICENSE).
 * Every Shreather tour as a pin and every resort as a dot, over 3D terrain with slope, aspect and
 * avalanche-rose shading worked out in the browser from AWS Terrain Tiles (USGS 3DEP), and every US
 * avalanche center's forecast zones with today's danger (avalanche.org public map layer).
 */
'use strict';

const USGS = 'https://basemap.nationalmap.gov/arcgis/rest/services';

/* ---------- storage (best effort) ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('shr.map.' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('shr.map.' + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

/* ---------- when the map can't draw, say why instead of leaving a dark screen ---------- */
function mapError(html) {
  const el = document.getElementById('map-error');
  el.innerHTML = html + '<button type="button" onclick="location.reload()">Reload</button>';
  el.hidden = false;
}
const WEBGL_HELP = `<b>The map can't draw: 3D graphics (WebGL) are switched off in this browser for this page.</b>
  <p>Chrome switches WebGL off for a site after a graphics crash; quitting and reopening Chrome clears that.
  If the map is still blank, turn on Settings → System → <i>Use graphics acceleration when available</i> and relaunch.
  <code>chrome://gpu</code> should list WebGL as “Hardware accelerated”.</p>`;
if (typeof maplibregl === 'undefined') {
  mapError('<b>The map library didn’t load.</b><p>You may be offline, or an extension or network filter blocked it.</p>');
  throw new Error('MapLibre did not load');
}

/* ---------- analysis tiles: wbca://mode/z/x/y?k=mask&s=minSlope, rendered in workers ---------- */
const workers = Array.from({ length: Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 1)) }, () => new Worker('tile-worker.js'));
const pending = new Map();
let jobId = 0;
workers.forEach(w => w.onmessage = ({ data }) => {
  const p = pending.get(data.id);
  if (!p) return;
  pending.delete(data.id);
  data.error ? p.reject(new Error(data.error)) : p.resolve({ data: data.png });
});
maplibregl.addProtocol('wbca', (params, abort) => {
  const u = new URL(params.url.replace('wbca://', 'http://x/'));
  const [, mode, z, x, y] = u.pathname.split('/');
  const id = ++jobId;
  // same tile column/row always goes to the same worker so its DEM cache gets reused
  const w = workers[(+x * 7 + +y * 13) % workers.length];
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    abort.signal.addEventListener('abort', () => { pending.delete(id); reject(new DOMException('aborted', 'AbortError')); });
    w.postMessage({ id, mode, z: +z, x: +x, y: +y, mask: +(u.searchParams.get('k') || 0), minSlope: +(u.searchParams.get('s') || 30), size: +(u.searchParams.get('p') || 256), bands: (u.searchParams.get('b') || '').split(',').filter(Boolean).map(Number) });
  });
});

/* ---------- point sampling ---------- */
function lngLatToTile(lng, lat, z) {
  const n = 2 ** z, lr = lat * Math.PI / 180;
  const fx = (lng + 180) / 360 * n;
  const fy = (1 - Math.log(Math.tan(lr) + 1 / Math.cos(lr)) / Math.PI) / 2 * n;
  const x = Math.floor(fx), y = Math.floor(fy);
  return { x, y, q: Math.min(255, Math.floor((fx - x) * 256)), r: Math.min(255, Math.floor((fy - y) * 256)) };
}

async function sampleAt(lng, lat, z = SAMPLE_Z) {
  const t = lngLatToTile(lng, lat, z);
  const g = await paddedGrid(z, t.x, t.y);
  if (!g) return null;
  const i = (t.r + 1) * 258 + (t.q + 1);
  const [slope, aspect] = hornAt(g, i, cellSize(z, t.y, t.r));
  return { elev: g[i], slope, aspect };
}

/* ---------- geometry helpers ---------- */
function haversine(a, b) {
  const R = 6371008.8, toR = Math.PI / 180;
  const dLat = (b[1] - a[1]) * toR, dLng = (b[0] - a[0]) * toR;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * toR) * Math.cos(b[1] * toR) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function densify(coords, step = 15) {
  const out = [];
  for (let i = 0; i < coords.length; i++) {
    if (i === 0) { out.push(coords[0]); continue; }
    const a = coords[i - 1], b = coords[i], d = haversine(a, b);
    const n = Math.max(1, Math.ceil(d / step));
    for (let k = 1; k <= n; k++) out.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
  }
  return out;
}

function inRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inPolygon(pt, geom) {
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
  return polys.some(p => inRing(pt, p[0]) && !p.slice(1).some(h => inRing(pt, h)));
}
function bboxOf(geom) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = c => { if (typeof c[0] === 'number') { b[0] = Math.min(b[0], c[0]); b[1] = Math.min(b[1], c[1]); b[2] = Math.max(b[2], c[0]); b[3] = Math.max(b[3], c[1]); } else c.forEach(walk); };
  walk(geom.coordinates);
  return b;
}

const fmt = (n, d = 0) => n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const aspectLabel = a => isNaN(a) ? 'flat' : `${ASPECTS[sectorOf(a)]} (${fmt(a)}°)`;

/* ---------- state ---------- */
const state = {
  mode: store.get('mode', 'slope'),
  mask: store.get('mask', 0),
  minSlope: store.get('minSlope', 30),
  route: store.get('route', []),
  routeName: store.get('routeName', null),
  tours: null,
  streams: null,
  avyPaths: null,
  zones: null,
};

/* ---------- map ---------- */
// Two base maps. Topo: USGS topo, tiles to zoom 16. Photo: USGS imagery (over the Cottonwoods a
// winter, snow-on flight), its cached tiles to zoom 16 asked for one zoom deeper than usual so they're
// sharp on phone screens, then from zoom 16 the full-resolution aerial photo (USGS NAIP Plus) through
// the worker's /photo/ route, which keeps each drawn tile (worker/index.js).
const BASEMAP = `${USGS}/USGSTopo/MapServer/tile/{z}/{y}/{x}`;
const IMAGERY = `${USGS}/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}`;
const SNOW_NOAA = 'https://mapservices.weather.noaa.gov/raster/rest/services/snow/NOHRSC_Snow_Analysis/MapServer';
const SNOW_DEPTH = `${SNOW_NOAA}/export?bbox={bbox-epsg-3857}&bboxSR=3857&imageSR=3857&size=256,256&format=png32&transparent=true&layers=show:0&f=image`;
// (Wasatch's sharper aerial photo came through its own worker; Shreather is static, so USGS imagery
// to zoom 16, stretched beyond)
const BASE_LAYERS = { topo: ['base'], photo: ['imagery'] };
const TERRAIN_EXAG = 1.4, ANALYSIS_OPACITY = 0.6, MAX_ZOOM = 19;
// Shading tiles are drawn at 512 px on sharp screens so they stay crisp
const TILE_PX = devicePixelRatio >= 1.5 ? 512 : 256;
const basemap = () => store.get('basemap', 'photo');

let map;
try { map = new maplibregl.Map({
  container: 'map',
  center: store.get('center', [-71.30, 44.265]),   // Mount Washington
  zoom: store.get('zoom', 11.8),
  pitch: store.get('pitch', 55),
  bearing: store.get('bearing', 15),
  maxPitch: 80,
  maxZoom: MAX_ZOOM,
  hash: false,
  attributionControl: { compact: true },
  style: {
    version: 8,
    glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
    sources: {
      base: { type: 'raster', tiles: [BASEMAP], tileSize: 256, maxzoom: 16, attribution: '<a href="https://www.usgs.gov/programs/national-geospatial-program/national-map" target="_blank">USGS The National Map</a>' },
      imagery: { type: 'raster', tiles: [IMAGERY], tileSize: 128, maxzoom: 16 },
      dem: { type: 'raster-dem', tiles: [DEM_URL], encoding: 'terrarium', tileSize: 256, maxzoom: DEM_MAX_Z, attribution: '<a href="https://registry.opendata.aws/terrain-tiles/" target="_blank">AWS Terrain Tiles / USGS 3DEP</a>' },
      demhs: { type: 'raster-dem', tiles: [DEM_URL], encoding: 'terrarium', tileSize: 256, maxzoom: DEM_MAX_Z },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#1a2028' } },
      { id: 'base', type: 'raster', source: 'base', layout: { visibility: basemap() === 'topo' ? 'visible' : 'none' } },
      { id: 'imagery', type: 'raster', source: 'imagery', layout: { visibility: basemap() === 'photo' ? 'visible' : 'none' } },
      { id: 'hillshade', type: 'hillshade', source: 'demhs', paint: { 'hillshade-exaggeration': 0.35, 'hillshade-shadow-color': '#26303a' } },
    ],
    sky: { 'sky-color': '#9cc3e6', 'horizon-color': '#dfe9f2', 'fog-color': '#dfe9f2', 'sky-horizon-blend': 0.5, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.85 },
  },
}); } catch (e) {
  mapError(/webgl/i.test(e.message) ? WEBGL_HELP : `<b>The map couldn’t start.</b><p>${esc(e.message)}</p>`);
  throw e;
}
// The graphics card can drop the map mid-session (out of memory, a GPU reset). MapLibre 5.24's own
// recovery throws and comes back without the slope shading, so ask for a reload instead.
map.on('webglcontextlost', () => mapError('<b>The graphics card dropped the map.</b><p>Reload to redraw it. Your route, tour, pins and view are kept.</p>'));
// Turning the map: a quarter turn either way and a slow full turn (tap again, or touch the map, to
// stop). With a mouse, twisting the map otherwise takes a right-drag; on a phone, two fingers do it,
// so there only the full turn shows (backcountry.css).
class RotateControl {
  onAdd(m) {
    const el = document.createElement('div');
    el.className = 'maplibregl-ctrl maplibregl-ctrl-group rotate-ctrl';
    const arrow = flip => `<svg viewBox="0 0 24 24" aria-hidden="true"${flip ? ' style="transform:scaleX(-1)"' : ''}><path d="M9 7H4V2"/><path d="M4.6 7A8.5 8.5 0 1 1 3.5 13"/></svg>`;
    el.innerHTML = `<button type="button" class="rot-turn" data-turn="-90" aria-label="Turn left" title="Turn left">${arrow(false)}</button>`
      + '<button type="button" class="rot-spin" aria-label="Spin 360°" title="Spin 360°" aria-pressed="false">360°</button>'
      + `<button type="button" class="rot-turn" data-turn="90" aria-label="Turn right" title="Turn right">${arrow(true)}</button>`;
    const spinBtn = el.querySelector('.rot-spin');
    let left = 0;   // degrees of the full turn still to go
    const spin = on => {
      left = on ? 360 : 0;
      spinBtn.setAttribute('aria-pressed', String(on)); spinBtn.classList.toggle('on', on);
      if (on) step(); else m.stop();
    };
    const step = () => {
      if (left <= 0) return spin(false);
      const d = Math.min(45, left); left -= d;
      m.easeTo({ bearing: m.getBearing() + d, duration: 1500 * d / 45, easing: t => t });
    };
    m.on('moveend', () => { if (left > 0) step(); else if (spinBtn.classList.contains('on')) spin(false); });
    for (const ev of ['mousedown', 'touchstart', 'wheel']) m.getCanvasContainer().addEventListener(ev, () => { if (left > 0) spin(false); }, { passive: true });
    spinBtn.onclick = () => spin(!spinBtn.classList.contains('on'));
    el.querySelectorAll('.rot-turn').forEach(b => b.onclick = () => { spin(false); m.easeTo({ bearing: m.getBearing() + +b.dataset.turn, duration: 600 }); });
    return el;
  }
  onRemove() {}
}
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
map.addControl(new RotateControl(), 'top-right');
map.addControl(new maplibregl.ScaleControl({ unit: 'imperial' }), 'bottom-right');
map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true } }), 'top-right');
// The map credits start folded to their (i) button instead of covering the map
map.once('idle', () => document.querySelector('.maplibregl-ctrl-attrib.maplibregl-compact-show')?.classList.remove('maplibregl-compact-show'));

/* ---------- tour styling ---------- */
const TOUR_COLOR = '#2ee6ff';
// Chevron and objective pin, drawn once on a canvas so they need no icon sprite (works offline)
function addTourImages() {
  const px = 2, mk = (w, h, draw) => {
    const c = document.createElement('canvas'); c.width = w * px; c.height = h * px;
    const g = c.getContext('2d'); g.scale(px, px); draw(g);
    return g.getImageData(0, 0, w * px, h * px);
  };
  if (!map.hasImage('tour-chev')) map.addImage('tour-chev', mk(18, 18, g => {
    g.lineCap = 'round'; g.lineJoin = 'round';
    const path = () => { g.beginPath(); g.moveTo(6, 4); g.lineTo(12, 9); g.lineTo(6, 14); };
    g.strokeStyle = '#06121c'; g.lineWidth = 5.5; path(); g.stroke();
    g.strokeStyle = '#ffffff'; g.lineWidth = 2.4; path(); g.stroke();
  }), { pixelRatio: px });
  // the picked tour's pin: bigger, yellow, so it reads as "this one"
  if (!map.hasImage('tour-pin-on')) map.addImage('tour-pin-on', mk(44, 54, g => {
    g.beginPath(); g.arc(22, 20, 18.5, Math.PI * 0.8, Math.PI * 2.2); g.lineTo(22, 52); g.closePath();
    g.fillStyle = '#06121c'; g.fill();
    g.beginPath(); g.arc(22, 20, 15.5, 0, Math.PI * 2); g.fillStyle = '#ffcf4a'; g.fill();
    g.beginPath(); g.moveTo(11.5, 28); g.lineTo(19.5, 13.5); g.lineTo(23.5, 20); g.lineTo(26.5, 16); g.lineTo(33, 28); g.closePath();
    g.fillStyle = '#06121c'; g.fill();
  }), { pixelRatio: px });
  // you, while recording: a dot, and an arrow once you're moving (it turns with your heading)
  const meBody = g => { g.beginPath(); g.arc(24, 24, 10, 0, Math.PI * 2); g.fillStyle = '#ffffff'; g.fill(); g.beginPath(); g.arc(24, 24, 7.5, 0, Math.PI * 2); g.fillStyle = '#ff5ad1'; g.fill(); };
  if (!map.hasImage('me-dot')) map.addImage('me-dot', mk(48, 48, meBody), { pixelRatio: px });
  if (!map.hasImage('me-arrow')) map.addImage('me-arrow', mk(48, 48, g => {
    g.beginPath(); g.moveTo(24, 1.5); g.lineTo(33, 15); g.lineTo(15, 15); g.closePath(); g.fillStyle = '#ffffff'; g.fill();
    g.beginPath(); g.moveTo(24, 5.5); g.lineTo(30, 14.5); g.lineTo(18, 14.5); g.closePath(); g.fillStyle = '#ff5ad1'; g.fill();
    meBody(g);
  }), { pixelRatio: px });
  if (!map.hasImage('tour-pin')) map.addImage('tour-pin', mk(34, 42, g => {
    g.beginPath(); g.arc(17, 16, 14, Math.PI * 0.82, Math.PI * 2.18); g.lineTo(17, 40); g.closePath();
    g.fillStyle = '#06121c'; g.fill();
    g.beginPath(); g.arc(17, 16, 11.5, 0, Math.PI * 2); g.fillStyle = TOUR_COLOR; g.fill();
    g.beginPath(); g.moveTo(9, 22); g.lineTo(15, 11); g.lineTo(18, 16); g.lineTo(20, 13); g.lineTo(25, 22); g.closePath();
    g.fillStyle = '#06121c'; g.fill();
  }), { pixelRatio: px });
}
// With a tour picked, the others step back so the picked one (drawn as the yellow route) stands out
function styleTours(selectedId) {
  if (!map.getLayer('tours-line')) return;
  // No tour picked: every line at full strength. A tour picked: it is drawn as the yellow route,
  // so its cyan copy hides and the rest step back.
  const v = (full, picked, others) => selectedId ? ['case', ['==', ['get', 'id'], selectedId], picked, others] : full;
  map.setPaintProperty('tours-glow', 'line-opacity', v(0.32, 0, 0.12));
  map.setPaintProperty('tours-casing', 'line-opacity', v(0.95, 0, 0.45));
  map.setPaintProperty('tours-line', 'line-opacity', v(1, 0, 0.5));
  map.setPaintProperty('tours-arrows', 'icon-opacity', v(1, 0, 0.4));
  map.setPaintProperty('tours-pin', 'icon-opacity', v(1, 0, 0.45));
  map.setPaintProperty('tours-pin', 'text-opacity', v(1, 0, 0.5));
  map.setFilter('tour-picked', ['==', ['get', 'id'], selectedId || '']);
  // Several tours share a summit (Tuckerman and Sherburne; the Mansfield trails): the picked one wins the spot
  map.setLayoutProperty('tours-pin', 'symbol-sort-key', selectedId ? ['case', ['==', ['get', 'id'], selectedId], 0, 1] : 1);
}
// Focus: fade every shading layer so the lines read at a glance; the toggle is remembered
const FOCUS_FADE = { analysis: ['raster-opacity', 0.18], ates: ['raster-opacity', 0.2], runout: ['raster-opacity', 0.2], 'avy-fill': ['fill-opacity', 0.04], 'avy-line': ['line-opacity', 0.25], 'zones-line': ['line-opacity', 0.25], hillshade: ['hillshade-exaggeration', 0.15], base: ['raster-saturation', -0.55], imagery: ['raster-saturation', -0.55], photo: ['raster-saturation', -0.55] };
function applyFocus(on) {
  state.focus = on; store.set('focus', on);
  const b = document.getElementById('focus-btn');
  if (b) { b.setAttribute('aria-pressed', String(on)); b.classList.toggle('on', on); }
  if (!map.getLayer('analysis')) return;
  for (const [id, [prop, v]] of Object.entries(FOCUS_FADE)) {
    if (!map.getLayer(id)) continue;
    if (on) map.setPaintProperty(id, prop, v);
    else if (id === 'analysis') map.setPaintProperty(id, prop, ANALYSIS_OPACITY);
    else map.setPaintProperty(id, prop, { ates: 0.55, runout: 0.55, 'avy-line': 0.85, 'zones-line': 0.8, hillshade: 0.35, base: 0, imagery: 0, photo: 0 }[id] ?? null);
  }
  if (!on && map.getLayer('avy-fill')) map.setPaintProperty('avy-fill', 'fill-opacity', ['case', ['boolean', ['feature-state', 'hover'], false], 0.35, 0.14]);
}

function analysisTiles() {
  const q = state.mode === 'match' ? `&k=${state.mask}&s=${state.minSlope}&b=${BAND_FT.join(',')}` : '';
  return [`wbca://${state.mode}/{z}/{x}/{y}?p=${TILE_PX}${q}`];
}

map.once('style.load', async () => {
  map.setTerrain({ source: 'dem', exaggeration: TERRAIN_EXAG });

  // Shading is worked out to zoom 18, past the elevation data's 15, by blending its gradient (dem.js sampleGrad)
  map.addSource('analysis', { type: 'raster', tiles: analysisTiles(), tileSize: 256, minzoom: 11, maxzoom: 18 });
  map.addLayer({ id: 'analysis', type: 'raster', source: 'analysis', paint: { 'raster-opacity': ANALYSIS_OPACITY, 'raster-fade-duration': 0, 'raster-resampling': 'linear' } });
  // Avalanche center forecast zones, each in today's danger colour (avalanche.org; risk.js fills it)
  map.addSource('zones', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'zones-fill', type: 'fill', source: 'zones', paint: { 'fill-color': ['coalesce', ['get', 'color'], '#888'], 'fill-opacity': 0.1 } });
  map.addLayer({ id: 'zones-line', type: 'line', source: 'zones', paint: { 'line-color': ['coalesce', ['get', 'color'], '#5fb3ff'], 'line-width': 2, 'line-dasharray': [3, 2], 'line-opacity': 0.8 } });
  map.addLayer({ id: 'zones-label', type: 'symbol', source: 'zones', maxzoom: 11, layout: { 'text-field': ['get', 'name'], 'text-font': ['Open Sans Semibold'], 'text-size': 12 }, paint: { 'text-color': '#e8eaed', 'text-halo-color': '#0f1117', 'text-halo-width': 1.5 } });

  // Snow depth: NOAA's SNODAS analysis (the National Operational Hydrologic Remote Sensing Center's daily
  // model of snow on the ground at 1 km, the data behind OpenSnow's snow depth map), drawn by NOAA's map
  // service. The date in the URL fetches it fresh each day; it's never kept in the offline cache.
  const today = new Date().toISOString().slice(0, 10);
  map.addSource('snowdepth', { type: 'raster', tileSize: 256, maxzoom: 11, attribution: 'Snow depth: <a href="https://www.nohrsc.noaa.gov/" target="_blank">NOAA NOHRSC SNODAS</a>',
    tiles: [`${SNOW_DEPTH}&_=${today}`] });
  map.addLayer({ id: 'snowdepth', type: 'raster', source: 'snowdepth', layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.62, 'raster-fade-duration': 150 } });
  // Contour lines: USGS's (The National Map), for reading the terrain on the photo map
  map.addSource('contours', { type: 'raster', tileSize: 256, minzoom: 11, maxzoom: 16, attribution: 'Contours: USGS The National Map',
    tiles: ['https://carto.nationalmap.gov/arcgis/rest/services/contours/MapServer/export?bbox={bbox-epsg-3857}&bboxSR=3857&imageSR=3857&size=512,512&format=png32&transparent=true&f=image'] });
  map.addLayer({ id: 'contours', type: 'raster', source: 'contours', minzoom: 11, layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.9, 'raster-fade-duration': 150 } });

  // Trails: OpenStreetMap footpaths and tracks (OpenFreeMap vector tiles, no key), dashed white for
  // paths and sand for tracks and old roads, named along the line from zoom 13
  const TRAIL = ['in', ['get', 'class'], ['literal', ['path', 'track']]];
  const TW = (a, b) => ['interpolate', ['linear'], ['zoom'], 11, a, 16, b];
  map.addSource('osm', { type: 'vector', url: 'https://tiles.openfreemap.org/planet' });
  map.addLayer({ id: 'trails-casing', type: 'line', source: 'osm', 'source-layer': 'transportation', minzoom: 11, filter: TRAIL, layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#0f1117', 'line-width': TW(2.6, 5.5), 'line-opacity': 0.65 } });
  map.addLayer({ id: 'trails-line', type: 'line', source: 'osm', 'source-layer': 'transportation', minzoom: 11, filter: TRAIL, layout: { 'line-join': 'round', 'line-cap': 'butt' }, paint: { 'line-color': ['match', ['get', 'class'], 'track', '#e3c48a', '#ffffff'], 'line-width': TW(1.2, 2.6), 'line-dasharray': [2.4, 1.6] } });
  map.addLayer({ id: 'trails-label', type: 'symbol', source: 'osm', 'source-layer': 'transportation_name', minzoom: 13, filter: TRAIL, layout: { 'symbol-placement': 'line', 'text-field': ['get', 'name'], 'text-font': ['Open Sans Semibold'], 'text-size': 12, 'text-offset': [0, -0.8] }, paint: { 'text-color': '#ffffff', 'text-halo-color': '#0f1117', 'text-halo-width': 1.6 } });
  // Ski runs and ski-touring routes: OpenSnowMap's piste overlay (OpenStreetMap piste tags)
  map.addSource('pistes', { type: 'raster', tiles: ['https://tiles.opensnowmap.org/pistes/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 18, attribution: '<a href="https://www.opensnowmap.org" target="_blank">OpenSnowMap</a>' });
  map.addLayer({ id: 'pistes', type: 'raster', source: 'pistes', minzoom: 10, layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.95, 'raster-fade-duration': 150 } });

  // Resorts: a dot and a name, tap for its forecast
  map.addSource('resorts', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'resorts-dot', type: 'circle', source: 'resorts', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 7, 4, 13, 7], 'circle-color': '#4a90d9', 'circle-stroke-color': '#0f1117', 'circle-stroke-width': 2 } });
  map.addLayer({ id: 'resorts-label', type: 'symbol', source: 'resorts', minzoom: 8.5, layout: { 'text-field': ['get', 'name'], 'text-font': ['Open Sans Semibold'], 'text-size': 12, 'text-offset': [0, 1], 'text-anchor': 'top', 'text-optional': true }, paint: { 'text-color': '#cfe2f7', 'text-halo-color': '#0f1117', 'text-halo-width': 1.6 } });

  // Tours, drawn the onX way and then some: a soft glow, a dark casing, a bright dashed core and
  // direction chevrons, with a pin and name at each objective. Cyan because every warm and purple hue
  // is already taken by slope shading (yellow to purple), avalanche paths (pink) and the route (yellow).
  addTourImages();
  map.addSource('tours', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addSource('tour-ends', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  const W = (a, b) => ['interpolate', ['linear'], ['zoom'], 10, a, 15, b];
  // The picked tour's likely route: OpenStreetMap trails near its pin that carry its name (traceRoute)
  map.addSource('likely', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  // the way down, cyan; beside the way up when it's the same trail; named ski lines thinner and dashed
  const DN = '#2ee6ff', isK = k => ['all', ['==', '$type', 'LineString'], ['==', 'k', k]];
  map.addLayer({ id: 'likely-lines', type: 'line', source: 'likely', filter: isK('line'), layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': DN, 'line-width': W(1.4, 3), 'line-dasharray': [2, 1.5], 'line-opacity': 0.8 } });
  map.addLayer({ id: 'likely-lines-label', type: 'symbol', source: 'likely', filter: isK('line'), minzoom: 13, layout: { 'symbol-placement': 'line', 'text-field': ['get', 'name'], 'text-font': ['Open Sans Semibold'], 'text-size': 11, 'symbol-spacing': 400 }, paint: { 'text-color': DN, 'text-halo-color': '#06121c', 'text-halo-width': 2 } });
  map.addLayer({ id: 'likely-approach', type: 'line', source: 'likely', filter: isK('approach'), layout: { 'line-cap': 'round' }, paint: { 'line-color': '#ffcf4a', 'line-width': W(2, 3.5), 'line-dasharray': [1, 2] } });
  map.addLayer({ id: 'likely-glow', type: 'line', source: 'likely', filter: isK('up'), layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#ffcf4a', 'line-width': W(12, 24), 'line-blur': W(5, 9), 'line-opacity': 0.45 } });
  map.addLayer({ id: 'likely-casing', type: 'line', source: 'likely', filter: isK('up'), layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#06121c', 'line-width': W(5, 9) } });
  map.addLayer({ id: 'likely-line', type: 'line', source: 'likely', filter: isK('up'), layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#ffcf4a', 'line-width': W(2.8, 5) } });
  map.addLayer({ id: 'likely-down-casing', type: 'line', source: 'likely', filter: isK('down'), layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#06121c', 'line-width': W(4.5, 8), 'line-offset': ['interpolate', ['linear'], ['zoom'], 10, ['case', ['==', ['get', 'same'], 1], 4, 0], 15, ['case', ['==', ['get', 'same'], 1], 7, 0]] } });
  map.addLayer({ id: 'likely-down', type: 'line', source: 'likely', filter: isK('down'), layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': DN, 'line-width': W(2.4, 4.5), 'line-offset': ['interpolate', ['linear'], ['zoom'], 10, ['case', ['==', ['get', 'same'], 1], 4, 0], 15, ['case', ['==', ['get', 'same'], 1], 7, 0]] } });
  map.addLayer({ id: 'likely-start', type: 'circle', source: 'likely', filter: ['all', ['==', '$type', 'Point'], ['==', 'k', 'th']], paint: { 'circle-radius': W(5, 8), 'circle-color': '#06121c', 'circle-stroke-color': '#ffcf4a', 'circle-stroke-width': 3 } });
  // arrows: up the way up, down the way down
  map.addLayer({ id: 'likely-arrows', type: 'symbol', source: 'likely', filter: ['all', ['==', '$type', 'LineString'], ['in', 'k', 'up', 'down']], minzoom: 11, layout: { 'symbol-placement': 'line', 'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 11, 50, 16, 120], 'icon-image': 'tour-chev', 'icon-size': W(0.6, 0.9), 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-offset': ['case', ['==', ['get', 'same'], 1], ['literal', [0, 9]], ['literal', [0, 0]]] } });
  map.addLayer({ id: 'likely-start-label', type: 'symbol', source: 'likely', filter: ['all', ['==', '$type', 'Point'], ['==', 'k', 'th']], layout: { 'text-field': 'Trailhead', 'text-font': ['Open Sans Semibold'], 'text-size': 12, 'text-anchor': 'top', 'text-offset': [0, 0.9], 'text-allow-overlap': true }, paint: { 'text-color': '#ffcf4a', 'text-halo-color': '#06121c', 'text-halo-width': 2 } });
  map.addLayer({ id: 'tours-glow', type: 'line', source: 'tours', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': TOUR_COLOR, 'line-width': W(10, 22), 'line-blur': W(4, 8), 'line-opacity': 0.32 } });
  map.addLayer({ id: 'tours-casing', type: 'line', source: 'tours', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#06121c', 'line-width': W(5, 9), 'line-opacity': 0.95 } });
  map.addLayer({ id: 'tours-line', type: 'line', source: 'tours', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': TOUR_COLOR, 'line-width': W(2.6, 5), 'line-dasharray': [2.2, 1.1], 'line-opacity': 1 } });
  map.addLayer({ id: 'tours-arrows', type: 'symbol', source: 'tours', minzoom: 12, layout: { 'symbol-placement': 'line', 'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 12, 60, 16, 110], 'icon-image': 'tour-chev', 'icon-size': W(0.7, 1), 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true } });
  map.addLayer({ id: 'tours-hit', type: 'line', source: 'tours', paint: { 'line-color': '#000', 'line-width': 22, 'line-opacity': 0 } });
  map.addLayer({ id: 'tours-pin', type: 'symbol', source: 'tour-ends', layout: { 'icon-image': 'tour-pin', 'icon-anchor': 'bottom', 'icon-size': W(0.75, 1), 'icon-allow-overlap': true, 'text-field': ['get', 'name'], 'text-font': ['Open Sans Semibold'], 'text-size': W(12, 15), 'text-anchor': 'top', 'text-offset': [0, 0.3], 'text-max-width': 8, 'text-optional': true, 'text-variable-anchor': ['top', 'bottom', 'left', 'right'], 'text-radial-offset': 0.4 }, paint: { 'text-color': '#ffffff', 'text-halo-color': '#06121c', 'text-halo-width': 2.2, 'text-halo-blur': 0.3 } });
  // the picked tour, drawn above the rest: big yellow pin and a name that never hides
  map.addLayer({ id: 'tour-picked', type: 'symbol', source: 'tour-ends', filter: ['==', ['get', 'id'], ''], layout: { 'icon-image': 'tour-pin-on', 'icon-anchor': 'bottom', 'icon-size': W(0.9, 1.1), 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'text-field': ['get', 'name'], 'text-font': ['Open Sans Semibold'], 'text-size': W(14, 17), 'text-anchor': 'top', 'text-offset': [0, 0.35], 'text-max-width': 10, 'text-allow-overlap': true, 'text-ignore-placement': true }, paint: { 'text-color': '#ffcf4a', 'text-halo-color': '#06121c', 'text-halo-width': 2.6 } });

  map.addSource('tour-marks', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'tour-marks-dot', type: 'circle', source: 'tour-marks', paint: { 'circle-radius': ['match', ['get', 'kind'], 'death', 4, 5], 'circle-color': ['match', ['get', 'kind'], 'death', '#2b0a12', 'place', '#ffcf4a', '#ffffff'], 'circle-stroke-color': ['match', ['get', 'kind'], 'death', '#ff6b8a', 'place', '#0b0f14', '#7c3aed'], 'circle-stroke-width': 2 } });
  map.addLayer({ id: 'tour-marks-label', type: 'symbol', source: 'tour-marks', layout: { 'text-field': ['case', ['==', ['get', 'kind'], 'death'], ['concat', '† ', ['get', 'name']], ['get', 'name']], 'text-font': ['Open Sans Semibold'], 'text-size': ['match', ['get', 'kind'], 'death', 10, 12], 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-optional': true }, paint: { 'text-color': ['match', ['get', 'kind'], 'death', '#ffb3c2', '#ffffff'], 'text-halo-color': '#1a0a2a', 'text-halo-width': 1.5 } });

  map.addSource('route', { type: 'geojson', data: routeGeoJSON() });
  map.addLayer({ id: 'route-casing', type: 'line', source: 'route', filter: ['==', '$type', 'LineString'], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#0b0f14', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 7, 15, 11] } });
  map.addLayer({ id: 'route-line', type: 'line', source: 'route', filter: ['==', '$type', 'LineString'], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#ffcf4a', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3.5, 15, 6] } });
  // a recorded track (Start tour, or one picked from Past tours) and where you are while recording
  map.addSource('track', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'track-casing', type: 'line', source: 'track', filter: ['==', '$type', 'LineString'], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#1a0420', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 6, 15, 10] } });
  map.addLayer({ id: 'track-line', type: 'line', source: 'track', filter: ['==', '$type', 'LineString'], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#ff5ad1', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3, 15, 5] } });
  // you, live while recording: a soft circle for the GPS accuracy, and the dot or heading arrow
  map.addSource('me', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'me-acc', type: 'circle', source: 'me', paint: { 'circle-radius': 0, 'circle-color': '#ff5ad1', 'circle-opacity': 0.12, 'circle-stroke-color': '#ff5ad1', 'circle-stroke-opacity': 0.35, 'circle-stroke-width': 1, 'circle-pitch-alignment': 'map' } });
  map.addLayer({ id: 'me', type: 'symbol', source: 'me', layout: { 'icon-image': ['case', ['has', 'heading'], 'me-arrow', 'me-dot'], 'icon-rotate': ['coalesce', ['get', 'heading'], 0], 'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-size': 1.3 } });

  bindUI();
  applyLayerToggles();
  setRegion();
  refreshAnalysis();
  renderLegend();
  updateRoute();
  loadTours();
  globalThis.paintZones?.();
  if (location.hash === '#avalanche') globalThis.openAvalanche?.();
});

for (const l of ['resorts-dot', 'tours-pin', 'tour-picked']) {
  map.on('mouseenter', l, () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', l, () => { map.getCanvas().style.cursor = ''; });
}

map.on('click', e => {
  const tourHit = map.getLayer('tours-hit') && map.queryRenderedFeatures([[e.point.x - 8, e.point.y - 8], [e.point.x + 8, e.point.y + 8]], { layers: ['tour-picked', 'tours-pin', 'tours-hit'] })[0];
  if (tourHit) { selectTour(tourHit.properties.id); return; }
  const resort = map.getLayer('resorts-dot') && map.queryRenderedFeatures([[e.point.x - 8, e.point.y - 8], [e.point.x + 8, e.point.y + 8]], { layers: ['resorts-dot'] })[0];
  if (resort) {
    const r = state.resorts.find(x => x.id === resort.properties.id);
    if (!r) return;
    new maplibregl.Popup({ maxWidth: '260px' }).setLngLat([r.point.lon, r.point.lat])
      .setHTML(`<b>${esc(r.name)}</b><div class="muted">${fmt(r.point.ft)} ft · ${fmt(r.vertical)} ft vert · ${esc(r.region)}</div><div style="margin-top:4px">${passChips(r)}</div><a class="pop-go" href="${spotHref(r)}">Forecast ${ICON.chev}</a>`)
      .addTo(map);
  }
});
// one label per zone: the centre of the bbox if it falls inside, else the widest horizontal chord through it
function labelPoint(f) {
  const b = f.bbox, c = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  if (inPolygon(c, f.geometry)) return c;
  let best = c, bestW = 0;
  for (let k = 1; k < 20; k++) {
    const lat = b[1] + (b[3] - b[1]) * k / 20;
    let run = 0, start = null;
    for (let j = 0; j <= 100; j++) {
      const lng = b[0] + (b[2] - b[0]) * j / 100, on = inPolygon([lng, lat], f.geometry);
      if (on && start === null) start = lng;
      if ((!on || j === 100) && start !== null) { const w = lng - start; if (w > bestW) { bestW = w; best = [(start + lng) / 2, lat]; } start = null; }
    }
  }
  return best;
}
const inBbox = (pt, b) => pt[0] >= b[0] && pt[0] <= b[2] && pt[1] >= b[1] && pt[1] <= b[3];

/* cursor readout */
const readout = document.getElementById('readout');
let readoutSeq = 0, readoutTimer = null;
map.on('mousemove', e => {
  clearTimeout(readoutTimer);
  readoutTimer = setTimeout(async () => {
    const seq = ++readoutSeq;
    const s = await sampleAt(e.lngLat.lng, e.lngLat.lat);
    if (seq !== readoutSeq || !s) return;
    const zone = globalThis.risk?.layer && avyZoneAt(globalThis.risk.layer, e.lngLat.lng, e.lngLat.lat);
    readout.textContent = `${fmt(s.elev * FT)} ft · ${fmt(s.slope)}° · ${aspectLabel(s.aspect)}${zone ? ' · ' + zone.centerId + ' ' + zone.name : ''}`;
  }, 60);
});
map.on('mouseout', () => { readout.textContent = ''; });

// A long jump (New Hampshire to Colorado) can land before the elevation tiles there have loaded, so the
// camera is placed for ground at sea level and ends up inside 11,000 ft terrain: a blank screen. Once
// the tiles are in, setting the centre again lifts the camera back above the ground.
// (The camera's own ground height stays stale until the next move, so it can't be checked: the centre is
// simply set once more after each move, and the move that causes is skipped.)
let regrounding = false;
function reground() {
  if (regrounding) { regrounding = false; return; }
  map.once('idle', () => { if (map.isMoving()) return; regrounding = true; map.jumpTo({ center: map.getCenter() }); });
}
map.on('load', reground);
map.on('moveend', () => {
  reground();
  const c = map.getCenter();
  if (setRegion()) { refreshAnalysis(); if (document.getElementById('rose')) buildRose(); }
  store.set('center', [+c.lng.toFixed(5), +c.lat.toFixed(5)]);
  store.set('zoom', +map.getZoom().toFixed(2));
  store.set('pitch', +map.getPitch().toFixed(1));
  store.set('bearing', +map.getBearing().toFixed(1));
});

/* ---------- UI ---------- */
function bindUI() {
  const $ = id => document.getElementById(id);

  bindMenu();

  // base map, shading and layers: the menu's option rows
  document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => setMode(b.dataset.mode));
  setMode(state.mode);
  document.querySelectorAll('[data-base]').forEach(b => b.onclick = () => setBasemap(b.dataset.base));
  setBasemap(basemap());
  document.querySelectorAll('[data-layer]').forEach(b => {
    b.setAttribute('aria-pressed', String(store.get('layer.' + b.dataset.layer, b.getAttribute('aria-pressed') === 'true')));
    b.onclick = () => { const on = b.getAttribute('aria-pressed') !== 'true'; b.setAttribute('aria-pressed', String(on)); store.set('layer.' + b.dataset.layer, on); applyLayerToggles(); menuValues(); };
  });
  // the Trails button in the top bar is the same switch as Layers › Trails
  const tbtn = $('trails-btn');
  if (tbtn) tbtn.onclick = () => document.querySelector('[data-layer="trails"]').click();
  const fb = $('focus-btn');
  if (fb) fb.onclick = () => applyFocus(!state.focus);
  applyFocus(store.get('focus', false));

  // rose: min slope stepper, All / Clear
  const slope = d => { state.minSlope = Math.min(50, Math.max(20, state.minSlope + d)); $('minslope').textContent = `${state.minSlope}°`; store.set('minSlope', state.minSlope); refreshAnalysis(); updateRoute(); };
  $('minslope').textContent = `${state.minSlope}°`;
  $('ms-down').onclick = () => slope(-1);
  $('ms-up').onclick = () => slope(1);
  buildRose();
  document.querySelectorAll('[data-rose]').forEach(b => b.onclick = () => { state.mask = b.dataset.rose === 'all' ? 0xffffff : 0; roseChanged(); });

  bindTourCard();
}

/* ---------- the menu: closed until asked for, so the map has the whole screen ----------
   One page at a time, each opening the next: Menu › Tours › a canyon › a tour; Base map; Shading › Rose;
   Layers. Back steps up a page; on phones it rises from the bottom and drags down to close. */
const PAGE_TITLE = { root: 'Menu', tours: 'Tours', plan: 'Tour', base: 'Base map', shade: 'Shading', rose: 'Avalanche rose', layers: 'Layers' };
const MODE_NAME = { none: 'Off', slope: 'Slope', aspect: 'Aspect', match: 'Rose' };
const LAYER_NAME = { snowdepth: 'Snow depth', contours: 'Contour lines', trails: 'Trails', pistes: 'Ski runs', zones: 'Avalanche zones', resorts: 'Resorts' };
let menuStack = ['root'];
function showPage() {
  const cur = menuStack.at(-1);
  document.querySelectorAll('#panel .tab').forEach(t => { t.hidden = t.id !== 'pg-' + cur; });
  document.getElementById('pnl-title').textContent = cur === 'area' ? AREA_NAME[state.area] || state.area || 'Tours'
    : PAGE_TITLE[cur];
  document.getElementById('pnl-back').hidden = menuStack.length < 2;
  document.getElementById('pg-' + cur).scrollTop = 0;
  if (cur === 'area') renderTours();
}
function openMenu(...pages) {
  menuStack = pages.length ? pages : ['root'];
  menuValues();
  showPage();
  setSheet('open');
}
function goPage(name) { menuStack.push(name); showPage(); }
function goBack() { if (menuStack.length > 1) { menuStack.pop(); showPage(); } else closeMenu(); }
function closeMenu() { setSheet('closed'); }
function setSheet(st) {
  document.getElementById('panel').dataset.state = st;
  document.getElementById('menu-btn').setAttribute('aria-expanded', String(st === 'open'));
}
// what each Menu row is set to, beside it
function menuValues() {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  const f = state.tourId && tourById(state.tourId);
  set('m-tours', state.tours ? String(state.tours.length) : '');
  document.getElementById('m-plan-row').hidden = !f;
  set('m-plan', f ? f.name : '');
  set('m-base', basemap() === 'topo' ? 'Topo' : 'Photo');
  set('m-shade', MODE_NAME[state.mode] || '');
  set('m-rose', state.mask ? `${popcount(state.mask)}/24` : '');
  const on = [...document.querySelectorAll('[data-layer]')].filter(b => b.getAttribute('aria-pressed') === 'true').map(b => LAYER_NAME[b.dataset.layer]);
  set('m-layers', on.length ? on.join(', ') : 'Off');
}
function bindMenu() {
  const $ = id => document.getElementById(id);
  $('menu-btn').onclick = () => $('panel').dataset.state === 'open' ? closeMenu() : openMenu();
  $('pnl-back').onclick = goBack;
  $('pnl-close').onclick = closeMenu;
  document.querySelectorAll('#panel [data-go]').forEach(b => b.addEventListener('click', () => goPage(b.dataset.go)));
  $('tm-open').onclick = () => openMenu('root', 'tours', 'area', 'plan');
  $('tm-clear').onclick = clearTour;
  addEventListener('keydown', e => { if (e.key === 'Escape' && $('panel').dataset.state === 'open') closeMenu(); });
  map.on('click', () => { if (!matchMedia('(min-width: 900px)').matches) closeMenu(); });
  bindSheet();
  menuValues();
}
// Phones: drag the menu down by its handle or title row, or by its page when that's scrolled to the top
function bindSheet() {
  const sheet = document.getElementById('panel'), grips = [document.getElementById('sheet-handle'), sheet.querySelector('.pnl-head')];
  const phone = () => innerWidth < 900;
  let drag = null;   // { y0, on: moving the sheet }
  const move = y => {
    if (!drag.on) { drag.on = true; sheet.classList.add('dragging'); }
    sheet.style.transform = `translateY(${Math.max(0, y - drag.y0)}px)`;
  };
  const end = y => {
    const d = drag; drag = null;
    if (!d?.on) return false;
    sheet.classList.remove('dragging'); sheet.style.transform = '';
    if (y - d.y0 > 70) closeMenu();
    return true;
  };
  // handle and title row: pointer events, followed on the window so the drag holds wherever the finger goes
  let swallowUntil = 0;
  for (const el of grips) {
    el.addEventListener('pointerdown', e => {
      if (!phone() || e.button) return;
      drag = { y0: e.clientY, on: false };
      const mv = ev => { if (ev.pointerId === e.pointerId && drag && (drag.on || ev.clientY - drag.y0 > 6)) move(ev.clientY); };
      const up = ev => {
        if (ev.pointerId !== e.pointerId) return;
        removeEventListener('pointermove', mv); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
        if (drag && end(ev.clientY)) swallowUntil = performance.now() + 400;
        drag = null;
      };
      addEventListener('pointermove', mv); addEventListener('pointerup', up); addEventListener('pointercancel', up);
    });
  }
  // a drag that ends on Back or Close doesn't also press it
  sheet.querySelector('.pnl-head').addEventListener('click', e => { if (performance.now() < swallowUntil) { e.stopPropagation(); e.preventDefault(); } }, true);
  // the page: touch events, so it still scrolls natively unless it's at the top and pulled down
  let t = null;   // { y0, el, mode: null | 'sheet' | 'scroll' }
  sheet.addEventListener('touchstart', e => {
    if (!phone() || e.touches.length !== 1 || !e.target.closest('.tab') || e.target.closest('#rose, input, select, canvas')) { t = null; return; }
    t = { y0: e.touches[0].clientY, el: e.target.closest('.tab'), mode: null };
  }, { passive: true });
  sheet.addEventListener('touchmove', e => {
    if (!t) return;
    const y = e.touches[0].clientY, dy = y - t.y0;
    if (!t.mode) {
      if (Math.abs(dy) < 6) return;
      t.mode = dy > 0 && t.el.scrollTop <= 0 ? 'sheet' : 'scroll';
      if (t.mode === 'sheet') drag = { y0: t.y0, on: false };
    }
    if (t.mode === 'sheet') { e.preventDefault(); move(y); }
  }, { passive: false });
  const tEnd = e => { if (t?.mode === 'sheet') end(e.changedTouches[0].clientY); t = null; };
  sheet.addEventListener('touchend', tEnd);
  sheet.addEventListener('touchcancel', tEnd);
}

function applyLayerToggles() {
  const on = id => document.querySelector(`[data-layer="${id}"]`)?.getAttribute('aria-pressed') === 'true';
  const vis = (ids, v) => ids.forEach(id => map.getLayer(id) && map.setLayoutProperty(id, 'visibility', v ? 'visible' : 'none'));
  vis(['zones-fill', 'zones-line', 'zones-label'], on('zones'));
  vis(['resorts-dot', 'resorts-label'], on('resorts'));
  vis(['trails-casing', 'trails-line', 'trails-label'], on('trails'));
  vis(['pistes'], on('pistes'));
  vis(['snowdepth'], on('snowdepth'));
  vis(['contours'], on('contours'));
  renderSnowKey(on('snowdepth'));
  const tb = document.getElementById('trails-btn');
  if (tb) { tb.setAttribute('aria-pressed', String(on('trails'))); tb.classList.toggle('on', on('trails')); }
}

// Snow depth's colours, from NOAA's own legend for the layer (so they always match), under the slope key
let snowLegend = null;
async function renderSnowKey(show) {
  const el = document.getElementById('snow-key');
  if (!el) return;
  el.hidden = !show;
  if (!show || el.childElementCount) return;
  try {
    snowLegend ||= fetch(`${SNOW_NOAA}/legend?f=json`).then(r => r.json());
    const items = (await snowLegend).layers.find(l => l.layerId === 3).legend;
    // NOAA's classes are inches: label every other one, by its top end (in feet from 3 ft up)
    const top = l => +String(l.label).split('-').pop().trim();
    const lab = v => v < 30 ? `${Math.round(v)}"` : `${Math.round(v / 12)}'`;
    el.innerHTML = '<span class="key-name">Snow</span>' + items.map((l, i) => `<span><img src="data:${l.contentType};base64,${l.imageData}" alt="">${i % 2 ? lab(top(l)) : '&nbsp;'}</span>`).join('');
  } catch { el.innerHTML = '<span>Snow depth (NOAA)</span>'; }
}

function refreshAnalysis() {
  map.setLayoutProperty('analysis', 'visibility', state.mode === 'none' ? 'none' : 'visible');
  if (state.mode !== 'none') map.getSource('analysis').setTiles(analysisTiles());
  renderLegend();
}

// The shading's colours, on the map under the top bar: slope and aspect as a strip, Rose and Low-angle as one swatch
function renderLegend() {
  const el = document.getElementById('legend');
  const rgb = c => `rgb(${c.join(',')})`;
  const ramp = items => { el.className = 'key-row ramp'; el.innerHTML = items.map(([c, l]) => `<span><i style="background:${rgb(c)}"></i>${l}</span>`).join(''); };
  el.className = 'key-row';
  if (state.mode === 'slope') ramp(SLOPE_CLASSES.map(([lo, , c], i) => [c, i === SLOPE_CLASSES.length - 1 ? `${lo}°+` : lo]));
  else if (state.mode === 'aspect') ramp(ASPECTS.map((a, i) => [ASPECT_COLORS[i], a]));
  else if (state.mode === 'match') el.innerHTML = `<span><i style="background:${rgb(MATCH_COLOR)}"></i>Rose ${state.minSlope}°+ · ${popcount(state.mask)}/24</span>`;
  else el.innerHTML = '';
}
function setBasemap(name) {
  store.set('basemap', name);
  document.querySelectorAll('[data-base]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.base === name)));
  for (const [k, ids] of Object.entries(BASE_LAYERS)) ids.forEach(id => map.getLayer(id) && map.setLayoutProperty(id, 'visibility', k === name ? 'visible' : 'none'));
  menuValues();
}
function setMode(mode) {
  if (!MODE_NAME[mode]) mode = 'slope';
  state.mode = mode; store.set('mode', mode);
  document.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.mode === mode)));
  if (map.getSource('analysis')) refreshAnalysis();
  else renderLegend();
  menuValues();
}
const popcount = m => { let n = 0; while (m) { n += m & 1; m >>>= 1; } return n; };

/* ---------- regions: the rose's elevation bands follow where the map is ---------- */
// Roughly below / near / above treeline: the Presidentials' treeline sits near 4,500 ft, Colorado's near
// 11,500 ft, and UAC Salt Lake's bands are 8,000 and 9,500 ft
const REGIONS = [
  { id: 'ne', name: 'Northeast', test: (lon) => lon > -85, bands: [3500, 4500] },
  { id: 'ut', name: 'Utah', test: (lon) => lon < -109.05, bands: [8000, 9500] },
  { id: 'co', name: 'Colorado', test: () => true, bands: [10500, 11500] },
];
let regionId = null;
// true when the region (and so the bands) changed
function setRegion() {
  const c = map.getCenter(), r = REGIONS.find(x => x.test(c.lng, c.lat));
  if (r.id === regionId) return false;
  regionId = r.id; BAND_FT = r.bands;
  return true;
}

/* ---------- rose ---------- */
// 8 aspects × 3 elevation bands (UAC Salt Lake: below 8,000′, 8,000–9,500′, above 9,500′; outer ring
// lowest). Tap a petal, or slide a finger across several, to mark where today's problems are; the
// map then shades those slopes (Rose) and the tour card counts the miles in them.
function buildRose() {
  const svg = document.getElementById('rose');
  const radii = [[78, 108], [46, 78], [14, 46]];   // band 0 (low) outer … band 2 (upper) inner
  const toXY = (r, deg) => [r * Math.sin(deg * Math.PI / 180), -r * Math.cos(deg * Math.PI / 180)];
  let html = '';
  for (let band = 0; band < 3; band++) {
    const [r0, r1] = radii[band];
    for (let s = 0; s < 8; s++) {
      const a0 = s * 45 - 22.5 + 1.2, a1 = s * 45 + 22.5 - 1.2;
      const [x0, y0] = toXY(r1, a0), [x1, y1] = toXY(r1, a1), [x2, y2] = toXY(r0 + 1.5, a1), [x3, y3] = toXY(r0 + 1.5, a0);
      const bl = [`<${fmt(BAND_FT[0])}′`, `${fmt(BAND_FT[0])}–${fmt(BAND_FT[1])}′`, `>${fmt(BAND_FT[1])}′`];
      html += `<path data-bit="${band * 8 + s}" d="M${x0.toFixed(1)},${y0.toFixed(1)} A${r1},${r1} 0 0 1 ${x1.toFixed(1)},${y1.toFixed(1)} L${x2.toFixed(1)},${y2.toFixed(1)} A${r0 + 1.5},${r0 + 1.5} 0 0 0 ${x3.toFixed(1)},${y3.toFixed(1)} Z"><title>${ASPECTS[s]} · ${bl[band]}</title></path>`;
    }
  }
  ASPECTS.forEach((a, s) => { const [x, y] = toXY(117, s * 45); html += `<text x="${x.toFixed(1)}" y="${(y + 4).toFixed(1)}"${s === 0 ? ' class="n"' : ''}>${a}</text>`; });
  [[`${+(BAND_FT[1] / 1000).toFixed(1)}k`, 46], [`${+(BAND_FT[0] / 1000).toFixed(1)}k`, 78]].forEach(([t, r]) => { const [x, y] = toXY(r, 22.5); html += `<text class="ring" x="${x.toFixed(1)}" y="${(y + 3).toFixed(1)}">${t}</text>`; });
  svg.innerHTML = html;
  // tap toggles; a drag paints every petal it crosses the same way as the first one
  let paint = null;
  const bitAt = e => { const el = document.elementFromPoint(e.clientX, e.clientY); return el?.closest?.('#rose path')?.dataset.bit; };
  const set = bit => { if (bit == null) return; const m = 1 << +bit, on = !!(state.mask & m); if (on !== paint) { state.mask = paint ? state.mask | m : state.mask & ~m; paintRose(); } };
  svg.addEventListener('pointerdown', e => {
    const bit = bitAt(e); if (bit == null) return;
    e.preventDefault();
    try { svg.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    paint = !(state.mask & (1 << +bit)); set(bit);
  });
  svg.addEventListener('pointermove', e => { if (paint != null) set(bitAt(e)); });
  const end = () => { if (paint == null) return; paint = null; state.mask >>>= 0; roseChanged(); };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);
  paintRose();
}
function paintRose() {
  document.querySelectorAll('#rose path').forEach(p => p.classList.toggle('on', !!((state.mask >>> +p.dataset.bit) & 1)));
  const n = popcount(state.mask);
  document.getElementById('rose-count').textContent = n ? `${n}/24` : '';
  menuValues();
  renderLegend();
}
function roseChanged() {
  store.set('mask', state.mask);
  paintRose();
  setMode(state.mask ? 'match' : state.mode === 'match' ? 'slope' : state.mode);
  updateRoute();
}

/* ---------- the picked tour's line (drawn yellow) ---------- */
function routeGeoJSON() {
  return { type: 'FeatureCollection', features: state.route.length > 1 ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: state.route }, properties: {} }] : [] };
}

// Avalanche terrain at a point from the zoom-14 terrain tile: { runout, ates }, or null outside the model
async function terrainAt(lng, lat) {
  const t = lngLatToTile(lng, lat, RUNOUT_MAX_Z);
  const tile = await terrainTileRaw(RUNOUT_MAX_Z, t.x, t.y);
  if (!tile) return null;
  const v = tile[t.r * 256 + t.q];
  return { runout: v >> 3, ates: v & 7 };
}
// Name of an NHD stream within `m` metres of the point ('' for an unnamed one), or null
function nearStream(p, m = 25) {
  if (!state.streams) return null;
  const kx = Math.cos(p[1] * Math.PI / 180) * 111320, ky = 110540, pad = m / ky * 1.5;
  for (const s of state.streams) {
    const b = s.bbox;
    if (p[0] < b[0] - pad * 1.4 || p[0] > b[2] + pad * 1.4 || p[1] < b[1] - pad || p[1] > b[3] + pad) continue;
    for (let i = 1; i < s.line.length; i++) {
      const ax = (s.line[i - 1][0] - p[0]) * kx, ay = (s.line[i - 1][1] - p[1]) * ky;
      const bx = (s.line[i][0] - p[0]) * kx, by = (s.line[i][1] - p[1]) * ky;
      const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
      const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
      if (Math.hypot(ax + t * dx, ay + t * dy) <= m) return s.name || '';
    }
  }
  return null;
}
const mi = m => fmt(m / 1609.344, 2);
const hm = h => { const t = Math.round(h * 60); return t < 60 ? `${t} min` : `${Math.floor(t / 60)} h${t % 60 ? ' ' + (t % 60) + ' min' : ''}`; };

let routeSeq = 0;
async function updateRoute() {
  store.set('route', state.route);
  store.set('routeName', state.routeName);
  if (map.getSource('route')) map.getSource('route').setData(routeGeoJSON());
  const seq = ++routeSeq;
  const profEl = document.getElementById('profile'), checksEl = document.getElementById('route-checks');
  if (state.route.length < 2) { profEl.innerHTML = ''; checksEl.innerHTML = ''; return; }

  const pts = densify(state.route, 15);
  const [samples, terr] = await Promise.all([Promise.all(pts.map(p => sampleAt(p[0], p[1]))), Promise.all(pts.map(p => terrainAt(p[0], p[1])))]);
  if (seq !== routeSeq) return;

  const bins = [0, 0, 0, 0, 0];               // <25, 25–30, 30–35, 35–40, 40+
  const atesD = [0, 0, 0, 0, 0], bandD = [0, 0, 0];
  let dist = 0, gain = 0, maxSlope = 0, maxSlopeAt = 0;
  let near30 = 0, covered = 0, overhead = 0, trap = 0, southSteep = 0, roseHit = 0;
  const trapNames = new Set();
  const prof = [];
  for (let i = 0; i < pts.length; i++) {
    const s = samples[i], tr = terr[i];
    const d = i ? haversine(pts[i - 1], pts[i]) : 0;
    dist += d;
    if (!s) continue;
    if (i && samples[i - 1]) { const dz = s.elev - samples[i - 1].elev; if (dz > 0) gain += dz; }
    if (s.slope > maxSlope) { maxSlope = s.slope; maxSlopeAt = dist; }
    bins[s.slope < 25 ? 0 : s.slope < 30 ? 1 : s.slope < 35 ? 2 : s.slope < 40 ? 3 : 4] += d;
    if (s.slope >= 27 && s.slope < 30) near30 += d;
    bandD[bandOf(s.elev)] += d;
    if (s.slope >= 28 && !isNaN(s.aspect) && [3, 4, 5].includes(sectorOf(s.aspect))) southSteep += d;
    if (state.mask && s.slope >= state.minSlope && !isNaN(s.aspect) && (state.mask >>> (bandOf(s.elev) * 8 + sectorOf(s.aspect))) & 1) roseHit += d;
    if (tr) {
      covered += d; atesD[tr.ates] += d;
      // under slopes that can slide: inside the typical reach, not a start zone itself, and not
      // protected by forest (AutoATES still rates it challenging or worse)
      if (tr.runout === 2 && tr.ates >= 2) {
        overhead += d;
        const st = nearStream(pts[i]);
        if (st != null) { trap += d; if (st) trapNames.add(st); }
      }
    }
    prof.push([dist, s.elev, s.slope]);
  }

  const crossed = new Map();
  if (state.avyPaths) {
    for (const f of state.avyPaths.features) {
      for (const p of pts) {
        if (inBbox(p, f.bbox) && inPolygon(p, f.geometry)) {
          crossed.set(f.properties.name || 'Unnamed path', (crossed.get(f.properties.name || 'Unnamed path') || 0) + 1);
          break;
        }
      }
    }
  }
  const nCrossed = [...crossed.values()].reduce((a, b) => a + b, 0);
  const names = [...crossed.entries()].map(([n, c]) => c > 1 ? `${n} ×${c}` : n);
  const hours = gain * FT / (store.get('pace', 1000) || 1000);
  renderProfile(prof);

  // Hazard rows, numbers only. Where each comes from:
  //  terrain class and overhead: AutoATES v2.0 method on 10 m 3DEP (tools/terrain_wasatch.py), typical
  //  (24° alpha) runout reach outside dense trees; slide paths: Utah SGID Avalanche Paths (1989);
  //  terrain trap: USGS NHD streams within 25 m under overhead hazard; slope: 3DEP z14, every 15 m;
  //  SE–SW 28°+: the slopes that warm first; bands: UAC Salt Lake elevation bands; today: Alta blend.
  const rows = [];
  const row = (level, label, value, extra = '') => rows.push(`<div class="hz ${level}"><span>${label}</span><b>${value}</b>${extra}</div>`);
  const binColors = [[110, 120, 130], ...SLOPE_CLASSES.slice(1, 4).map(c => c[2]), [90, 0, 160]];
  if (covered > dist * 0.5) {
    const worst = atesD.reduce((w, v, k) => v > 15 ? k : w, 0);
    const bar = atesD.map((v, k) => v > 0 && ATES_COLORS[k] ? `<i style="width:${100 * v / covered}%;background:rgb(${ATES_COLORS[k].join(',')})"></i>` : '').join('');
    row(worst >= 3 ? 'bad' : worst === 2 ? 'warn' : 'ok', 'Terrain class', ATES_NAMES[worst], `<div class="ates-bar">${bar}</div>`);
    row(overhead > 400 ? 'bad' : overhead > 15 ? 'warn' : 'ok', 'Overhead hazard', overhead > 15 ? `${mi(overhead)} mi · ${hm(hours * overhead / dist)}` : '0');
    if (trap > 15) row('bad', 'Terrain trap', `${mi(trap)} mi`, trapNames.size ? `<small>${esc([...trapNames].join(', '))}</small>` : '');
  }
  row(nCrossed ? 'warn' : 'ok', 'Slide paths crossed', String(nCrossed), names.length ? `<small>${esc(names.join(', '))}</small>` : '');
  row(maxSlope >= 30 ? 'warn' : 'ok', 'Steepest', `${fmt(maxSlope)}° at ${mi(maxSlopeAt)} mi`,
    `<div class="slope-bins">${bins.map((v, k) => v > 0 ? `<i style="width:${100 * v / dist}%;background:rgb(${binColors[k].join(',')})"></i>` : '').join('')}</div>`);
  row(bins[2] + bins[3] + bins[4] > 15 ? 'warn' : 'ok', '30°+', `${mi(bins[2] + bins[3] + bins[4])} mi`);
  if (near30 > 30) row('warn', '27–30°', `${mi(near30)} mi`);
  row(southSteep > 30 ? 'warn' : 'ok', 'SE–SW 28°+', `${mi(southSteep)} mi`);
  if (state.mask) row(roseHit > 15 ? 'bad' : 'ok', 'On your rose', `${mi(roseHit)} mi`);
  row('info', '<8k · 8–9.5k · >9.5k', `${mi(bandD[0])} · ${mi(bandD[1])} · ${mi(bandD[2])} mi`);
  const today = await (globalThis.altaToday?.() ?? null);
  if (seq !== routeSeq) return;
  if (today) row(today.highF > 32 ? 'warn' : 'info', 'Alta today', `${Math.round(today.highF)}°${today.fz ? ` · FzL ${fmt(Math.round(today.fz / 100) * 100)}′` : ''}${today.snow >= 0.5 ? ` · ${Math.round(today.snow)}"` : ''}`);
  checksEl.innerHTML = rows.join('');
}

function renderProfile(prof) {
  const el = document.getElementById('profile');
  if (prof.length < 2) { el.innerHTML = ''; return; }
  const W = 300, H = 110, pad = { l: 34, r: 4, t: 6, b: 16 };
  const maxD = prof[prof.length - 1][0];
  const es = prof.map(p => p[1] * FT), lo = Math.min(...es), hi = Math.max(...es), span = Math.max(hi - lo, 50);
  const X = d => pad.l + (d / maxD) * (W - pad.l - pad.r);
  const Y = e => pad.t + (1 - (e - lo) / span) * (H - pad.t - pad.b);
  let bars = '';
  for (let i = 1; i < prof.length; i++) {
    const c = slopeColor(prof[i][2]);
    if (c) bars += `<rect x="${X(prof[i - 1][0])}" y="${pad.t}" width="${Math.max(0.6, X(prof[i][0]) - X(prof[i - 1][0]))}" height="${H - pad.t - pad.b}" fill="rgb(${c.join(',')})" opacity="0.35"/>`;
  }
  const line = prof.map(p => `${X(p[0]).toFixed(1)},${Y(p[1] * FT).toFixed(1)}`).join(' ');
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Elevation profile">
    ${bars}
    <polyline points="${line}" fill="none" stroke="#ffcf4a" stroke-width="1.6" vector-effect="non-scaling-stroke"/>
    <text x="2" y="${pad.t + 8}">${fmt(lo + span)}′</text><text x="2" y="${H - pad.b}">${fmt(lo)}′</text>
    <text x="${W - pad.r}" y="${H - 3}" text-anchor="end">${fmt(maxD / 1609.344, 2)} mi</text>
  </svg>`;
}

/* ---------- UAC route ratings (the chip on a tour) ---------- */
/* ---------- Tours: Shreather's backcountry spots (data/spots.json), one pin each ---------- */
// Menu › Tours › a state › its tours, by region. A tour is a point (its summit or objective), not a
// drawn line: the guidebooks give the objective, so the card has its figures, the terrain under the pin,
// today's avalanche zone and the forecast, and Start tour records your own track.
const AREA_NAME = STATE_NAME;
const tourById = id => state.tours?.find(x => x.id === id);
state.tourId = store.get('tourId', null);

async function loadTours() {
  const list = document.getElementById('tour-list');
  let all;
  try { all = await loadSpots(); } catch (e) { list.innerHTML = `<li class="muted">Tours didn't load (${esc(e.message)}).</li>`; return; }
  migrateFavs(all);
  state.tours = all.filter(x => x.kind === 'bc');
  state.resorts = all.filter(x => x.kind === 'resort');
  const pt = x => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [x.point.lon, x.point.lat] }, properties: { id: x.id, name: x.name } });
  map.getSource('tour-ends')?.setData({ type: 'FeatureCollection', features: state.tours.map(pt) });
  map.getSource('resorts')?.setData({ type: 'FeatureCollection', features: state.resorts.map(pt) });
  if (state.tourId && !tourById(state.tourId)) state.tourId = null;
  styleTours(state.tourId);
  renderTours();
  renderCard();
  if (tourById(state.tourId)) traceRoute(tourById(state.tourId));
  resumeRecording();
  // backcountry.html?spot=<id>, from a forecast page's 3D map link
  const want = new URLSearchParams(location.search).get('spot');
  if (want) {
    history.replaceState(null, '', location.pathname + location.hash);
    if (tourById(want)) selectTour(want);
    else { const r = state.resorts.find(x => x.id === want); if (r) map.flyTo({ center: [r.point.lon, r.point.lat], zoom: 13, duration: 900 }); }
  }
}
const hoursUp = (ft, pace) => hm(ft / pace);
// Tours › the states, each with its count › that state's tours, by region
function renderTours() {
  if (!state.tours) return;
  const pace = store.get('pace', 1000), f = favs();
  const byArea = {};
  state.tours.forEach(x => (byArea[x.state] ||= []).push(x));
  const areas = STATE_ORDER.filter(a => byArea[a]);
  const pickedArea = tourById(state.tourId)?.state;
  document.getElementById('area-list').innerHTML = areas.map(a => `<button class="mrow" data-area="${a}"><span>${esc(STATE_NAME[a] || a)}</span>${a === pickedArea ? '<i class="dot" aria-label="Your tour"></i>' : ''}<em>${byArea[a].length}</em></button>`).join('');
  document.querySelectorAll('#area-list [data-area]').forEach(b => b.onclick = () => { state.area = b.dataset.area; goPage('area'); });
  if (!byArea[state.area]) state.area = pickedArea || areas[0];
  const mine = (byArea[state.area] || []).slice().sort((a, b) => a.region.localeCompare(b.region) || (f.includes(b.id) - f.includes(a.id)) || a.name.localeCompare(b.name));
  let region = null;
  document.getElementById('tour-list').innerHTML = mine.map(p => {
    const head = p.region !== region ? `<li class="tour-region">${esc(region = p.region)}</li>` : '';
    const n = trips().filter(t => t.tourId === p.id).length;
    return `${head}<li class="tour${state.tourId === p.id ? ' selected' : ''}" tabindex="0" role="button" data-id="${esc(p.id)}">
      <div class="tour-top"><b>${f.includes(p.id) ? '★ ' : ''}${esc(p.name)}</b>${diffChip(p)}</div>
      <div class="tour-stats"><span><b>${fmt(p.vertical)}</b> ft</span><span><b>${p.maxPitch}°</b> max</span><span><b>${hoursUp(p.vertical, pace)}</b></span>${n ? `<span class="done">${ICON.history}${n}</span>` : ''}</div>
    </li>`;
  }).join('');
  document.querySelectorAll('#tour-list .tour').forEach(li => {
    li.onclick = () => selectTour(li.dataset.id);
    li.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectTour(li.dataset.id); } };
  });
}
function markTour(id) {
  styleTours(id);
  document.querySelectorAll('.tour').forEach(li => li.classList.toggle('selected', !!id && li.dataset.id === id));
}
function selectTour(id) {
  const p = tourById(id);
  if (!p) return;
  state.tourId = id;
  state.area = p.state;
  markTour(id);
  renderTours();
  shownTrip = null; baseTrack();
  pane = null;
  renderCard();
  closeMenu();
  globalThis.riskFollow?.();
  const wide = matchMedia('(min-width: 900px)').matches;
  map.flyTo({ center: [p.point.lon, p.point.lat], zoom: Math.max(map.getZoom(), 13.6), pitch: map.getPitch(), padding: wide ? { top: 0, bottom: 0, left: 0, right: 0 } : { top: 0, bottom: 160, left: 0, right: 0 }, duration: 900 });
  traceRoute(p);
}
/* The picked tour stands out: its yellow pin, and its route drawn as a yellow line from the trailhead.
   Shreather's tours are points, so the route is worked out (route.js) from OpenStreetMap's trails around
   the pin: the way along trails from the pin down to a road well below it, keeping to trails that carry
   the tour's name. Worked-out routes are kept on this phone, so they show again offline. */
const ROUTE_STOP = new Set('the and via from with trail trails ski tour tours route area mount mountain mtn peak summit north south east west upper lower left right main glade glades gully gulley chute chutes bowl bowls slide slides face side road path loop'.split(' '));
const words = s => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !ROUTE_STOP.has(w));
let routeFor = null;
function traceRoute(p) {
  routeFor = p?.id ?? null;
  drawRoute(null);
  showRouteNote(p ? 'busy' : null);
  if (p) findRoute(p);
}
function drawRoute(r) {
  const L = (coordinates, props) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates }, properties: props });
  const f = [];
  if (r) {
    for (const l of r.lines || []) f.push(L(l.line, { k: 'line', name: l.name }));
    // the way down: its own line, or back down the way up (drawn alongside it)
    const down = r.down || (r.same || !r.built ? r.line.slice().reverse() : null);
    if (down) f.push(L(down, { k: 'down', same: r.down ? 0 : 1 }));
    if (r.approach) f.push(L(r.approach, { k: 'approach' }));
    f.push(L(r.line, { k: 'up' }));
    f.push({ type: 'Feature', geometry: { type: 'Point', coordinates: r.line[0] }, properties: { k: 'th' } });
  }
  map.getSource('likely')?.setData({ type: 'FeatureCollection', features: f });
}
/* Each tour's way up and way down, built ahead of time (tools/build-routes.js) from OpenStreetMap trails and
   OpenSkiMap's ski runs and touring routes. Tours it couldn't route are worked out here instead (route.js). */
let builtRoutes = null;
const loadBuilt = () => builtRoutes ||= fetch('data/routes.json').then(r => r.json()).then(j => j.routes).catch(() => { builtRoutes = null; return {}; });
// OpenFreeMap's zoom-13 tiles in a square around the pin: 5×5 (about ±9 km), else 7×7 for long approaches
let osmTiles = null;
const osmCache = new Map();
async function osmTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (!osmCache.has(key)) osmCache.set(key, (async () => {
    osmTiles ||= fetch('https://tiles.openfreemap.org/planet').then(r => r.json()).then(j => j.tiles[0]);
    const r = await fetch((await osmTiles).replace('{z}', z).replace('{x}', x).replace('{y}', y));
    if (!r.ok) return { ways: [], names: [] };
    let b = new Uint8Array(await r.arrayBuffer());
    if (b[0] === 0x1f && b[1] === 0x8b) b = new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    return {
      ways: readFeatures(b, 'transportation', z, x, y, 2).flatMap(f => f.coords.map(c => ({ cls: f.props.class, coords: c }))),
      names: readFeatures(b, 'transportation_name', z, x, y, 2).filter(f => f.props.name && (f.props.class === 'path' || f.props.class === 'track'))
    };
  })().catch(() => { osmCache.delete(key); return { ways: [], names: [] }; }));
  return osmCache.get(key);
}
async function trailsAround(p, n) {
  const z = 13, [cx, cy] = tileXY(p.point.lon, p.point.lat, z), jobs = [];
  for (let dx = -n; dx <= n; dx++) for (let dy = -n; dy <= n; dy++) jobs.push(osmTile(z, cx + dx, cy + dy));
  const all = await Promise.all(jobs);
  return { ways: all.flatMap(t => t.ways), names: all.flatMap(t => t.names) };
}
async function findRoute(p) {
  const b = (await loadBuilt())[p.id];
  if (routeFor !== p.id) return;
  if (b?.up) {
    showRoute(p, { built: true, line: b.up, down: b.down, same: b.same, approach: b.approach, lines: b.lines, length: b.upMi * 1609.34, downMi: b.downMi, names: b.upNames, downNames: b.downNames, fall: b.fall });
    return;
  }
  const saved = store.get('routes2', {})[p.id];
  if (saved) { if (routeFor === p.id) showRoute(p, saved); return; }
  // the tour's own trails: the specific part ("… - Current Creek"), else the whole name, else the approach
  const parts = p.name.split(/\s+[-–—]\s+/);
  const sets = [words(parts.at(-1)), words(p.name), parts.length > 1 ? words(parts[0]) : []]
    .filter((w, i, a) => w.length && a.findIndex(o => o.join() === w.join()) === i);
  let r = null, names = [];
  for (const n of [2, 3]) {
    let t;
    try { t = await trailsAround(p, n); } catch { break; }
    if (routeFor !== p.id) return;
    let own = [];
    for (const need of sets) { own = t.names.filter(f => { const have = new Set(words(f.props.name)); return need.every(w => have.has(w)); }); if (own.length) break; }
    r = await planRoute({ pin: [p.point.lon, p.point.lat], pinElev: p.point.ft / FT, climb: p.vertical / FT, ways: t.ways, named: own.flatMap(f => f.coords), elevAt: c => sampleAt(c[0], c[1], 12).then(s => s?.elev ?? null) });
    if (routeFor !== p.id) return;
    if (r) { names = trailNames(r.line, t.names); break; }
  }
  const out = r ? { line: r.line.map(c => [+c[0].toFixed(5), +c[1].toFixed(5)]), length: r.length, names } : { none: true };
  const all = store.get('routes2', {}); all[p.id] = out; store.set('routes2', all);
  showRoute(p, out);
}
// the named trails a route follows, most of its length first
function trailNames(line, named) {
  const count = new Map();
  for (const c of line.filter((_, k) => k % 2 === 0)) {
    let best = null, bd = 25;
    for (const f of named) for (const l of f.coords) for (const q of l) { const d = Math.abs(q[0] - c[0]) * 80000 + Math.abs(q[1] - c[1]) * 111000; if (d < bd) { bd = d; best = f.props.name; } }
    if (best) count.set(best, (count.get(best) || 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1]).filter(([, n]) => n >= 3).map(([k]) => k).slice(0, 3);
}
function showRoute(p, r) {
  if (r.none || !r.line?.length) { drawRoute(null); showRouteNote('none'); return; }
  drawRoute(r);
  showRouteNote(r);
  // the whole route in view (not while recording: then the map follows you)
  if (!rec && r.line.length > 1) {
    const bb = [...r.line, ...(r.down || []), ...(r.lines || []).flatMap(l => l.line)].reduce((b, c) => [Math.min(b[0], c[0]), Math.min(b[1], c[1]), Math.max(b[2], c[0]), Math.max(b[3], c[1])], [180, 90, -180, -90]);
    const wide = matchMedia('(min-width: 900px)').matches;
    // after the fly to the pin, or that would cut the fit short
    const fit = () => routeFor === p.id && !rec && map.fitBounds([[bb[0], bb[1]], [bb[2], bb[3]]], { padding: wide ? { top: 120, bottom: 120, left: 150, right: 150 } : { top: 120, bottom: 200, left: 50, right: 80 }, pitch: map.getPitch(), bearing: map.getBearing(), maxZoom: 15, duration: 900 });
    if (map.isMoving()) map.once('moveend', () => setTimeout(fit, 50)); else fit();
  }
}
function showRouteNote(r) {
  const el = document.getElementById('route-note');
  if (!el) return;
  el.hidden = r == null;
  if (r == null) return;
  el.innerHTML = r === 'busy' ? '<span>Working out the route…</span>'
    : r === 'none' ? '<span>No trail route found to this pin on OpenStreetMap.</span>'
    : `<i></i><span><b>Up ${mi(r.length)} mi</b>${r.names.length ? ` · ${esc(r.names.slice(0, 3).join(', '))}` : ''}</span>`
      + `<i class="dn"></i><span><b>Down</b> ${r.down ? `${r.downMi} mi · ${esc((r.downNames || []).slice(0, 3).join(', '))}` : 'the same way'}${r.lines?.length ? ` · or a dashed line` : ''}</span>`
      + `<small>${r.built ? 'Routed from OpenStreetMap trails and OpenSkiMap runs' : 'Worked out from OpenStreetMap trails'}: check the line on the ground.</small>`;
}
// The × on the picked-tour card: back to every pin at full strength
function clearTour() {
  if (rec) return;
  state.tourId = null;
  markTour(null);
  traceRoute(null);
  shownTrip = null; baseTrack();
  pane = null;
  renderCard();
  renderTours();
  globalThis.riskFollow?.();
}
function showTourMarks() { map.getSource('tour-marks')?.setData({ type: 'FeatureCollection', features: [] }); }

/* Save a tour's map for offline use: every basemap and elevation tile within about 2.5 km of its pin.
   The service worker keeps them (sw.js), so the map draws with no signal. */
const tileXY = (lon, lat, z) => {
  const n = 2 ** z, r = lat * Math.PI / 180;
  return [Math.floor((lon + 180) / 360 * n), Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n)];
};
function offlineTiles(p) {
  const { lon, lat } = p.point, dLat = 0.022, dLon = dLat / Math.cos(lat * Math.PI / 180);
  const W = lon - dLon, S = lat - dLat, E = lon + dLon, N = lat + dLat;
  const urls = [];
  const add = (tpl, z0, z1) => {
    for (let z = z0; z <= z1; z++) {
      const [x0, y0] = tileXY(W, N, z), [x1, y1] = tileXY(E, S, z);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) urls.push(tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y));
    }
  };
  add(basemap() === 'topo' ? BASEMAP : IMAGERY, 11, 16);
  add(DEM_URL, 10, DEM_MAX_Z);
  return urls;
}
async function saveOffline(btn, p) {
  const label = btn.querySelector('span');
  if (!navigator.serviceWorker?.controller) { label.textContent = 'Reload once, then save'; return; }
  navigator.storage?.persist?.().catch(() => {});   // ask the browser not to clear saved maps when space runs low
  const urls = offlineTiles(p);
  let done = 0, bad = 0, i = 0;
  btn.disabled = true;
  const worker = async () => {
    while (i < urls.length) {
      const u = urls[i++];
      try { const r = await fetch(u); if (!r.ok) bad++; } catch { bad++; }
      done++;
      if (done % 10 === 0 || done === urls.length) label.textContent = `Saving map ${Math.round(100 * done / urls.length)}%`;
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  const saved = store.get('offline', {});
  saved[p.id] = { at: new Date().toISOString(), tiles: urls.length - bad, missing: bad };
  store.set('offline', saved);
  btn.disabled = false;
  renderCard();
}

/* ---------- the tour card: four numbers, then Start tour, Past tours, Learn more ---------- */
let pane = null;   // 'rec' | 'past' | 'learn' | null
const PACES = [700, 1000, 1300, 1600];
function bindTourCard() {
  document.querySelectorAll('.tc-act').forEach(b => b.onclick = () => {
    const act = b.dataset.act, p = state.tourId && tourById(state.tourId);
    if (!p) return;
    if (act === 'start') {
      if (rec && rec.tourId !== p.id) { selectTour(rec.tourId); return; }
      if (rec) { pane = 'rec'; } else { startRecording(p); pane = 'rec'; }
    } else pane = pane === act ? null : act;
    if (act !== 'past') { shownTrip = null; baseTrack(); }
    renderCard();
  });
  document.getElementById('save-offline').onclick = e => { const p = tourById(state.tourId); if (p) saveOffline(e.currentTarget, p); };
}
function renderCard() {
  const p = state.tourId && tourById(state.tourId);
  store.set('tourId', p ? state.tourId : null);
  showTourMarks();
  document.getElementById('tc-empty').hidden = !!p;
  document.getElementById('tc').hidden = !p;
  renderMini(p);
  menuValues();
  if (!p) { if (menuStack.at(-1) === 'plan') goBack(); return; }
  const pace = store.get('pace', 1000);
  document.getElementById('tc-name').textContent = p.name;
  document.getElementById('tc-chip').innerHTML = diffChip(p);
  // the four numbers, from the guidebook (Shreather's list); time = vertical ÷ pace
  document.getElementById('route-stats').innerHTML = `
    <div class="stat"><b>${fmt(p.vertical)}<small> ft</small></b><span>Vertical</span></div>
    <div class="stat"><b>${p.maxPitch}<small>°</small></b><span>Max pitch</span></div>
    <div class="stat"><b>${hm(p.vertical / pace)}</b><select id="pace" aria-label="Climbing pace">${PACES.map(v => `<option value="${v}"${v === pace ? ' selected' : ''}>${fmt(v)} ft/hr</option>`).join('')}</select></div>
    <div class="stat"><b>${fmt(p.point.ft)}<small> ft</small></b><span>Summit</span></div>`;
  document.getElementById('pace').onchange = e => { store.set('pace', +e.target.value); renderCard(); renderTours(); };

  const mine = rec && rec.tourId === p.id, n = trips().filter(t => t.tourId === p.id).length;
  const start = document.querySelector('.tc-act[data-act="start"]');
  start.classList.toggle('live', !!rec);
  start.innerHTML = rec ? `${ICON.stop}<span>${mine ? fmtClock(Date.now() - rec.start) : 'Recording'}</span>` : `${ICON.play}<span>Start tour</span>`;
  document.querySelector('.tc-act[data-act="past"] span').innerHTML = `Past tours${n ? ` <em>${n}</em>` : ''}`;
  if (pane === 'rec' && !mine) pane = null;
  document.querySelectorAll('.tc-act').forEach(b => b.setAttribute('aria-pressed', String(pane === b.dataset.act || (b.dataset.act === 'start' && pane === 'rec'))));
  document.getElementById('tc-rec').hidden = pane !== 'rec';
  document.getElementById('tc-past').hidden = pane !== 'past';
  document.getElementById('tc-learn').hidden = pane !== 'learn';
  if (pane === 'rec') renderRec();
  if (pane === 'past') renderPast(p);
  if (pane === 'learn') renderLearn(p);

  const o = store.get('offline', {})[p.id];
  const btn = document.getElementById('save-offline');
  if (!btn.disabled) btn.querySelector('span').textContent = o ? `Map saved ${new Date(o.at).toLocaleDateString([], { month: 'short', day: 'numeric' })}` : "Save this tour's map";
  btn.classList.toggle('saved', !!o);
  renderStatus(p);
}

// The picked tour on the map's bottom edge: name, vertical, time; tap for the whole tour card
function renderMini(p) {
  const box = document.getElementById('tour-mini');
  box.hidden = !p;
  if (!p) return;
  const pace = store.get('pace', 1000), mine = rec && rec.tourId === p.id;
  document.getElementById('tm-open').innerHTML = `<b>${mine ? '<i class="rec-dot" aria-label="Recording"></i>' : ''}<span>${esc(p.name)}</span>${diffChip(p)}</b>`
    + `<small><strong>${fmt(p.vertical)}</strong> ft · <strong>${p.maxPitch}°</strong> max · <strong>${hm(p.vertical / pace)}</strong></small>`;
  document.getElementById('tm-clear').hidden = !!rec;
}

// Today at the tour: its avalanche zone's rating and the next five days of snow, each linking on
const statusCache = {};
async function renderStatus(p) {
  const box = document.getElementById('tc-status');
  const zone = globalThis.risk?.layer && avyZoneAt(globalThis.risk.layer, p.point.lon, p.point.lat);
  const avy = zone
    ? `<a class="tc-pill" style="${DANGER[zone.level] && !avyExpired(zone) ? chipStyle(zone.level) : ''}" href="${esc(zone.link)}" target="_blank" rel="noopener">${esc(zone.centerId)} ${DANGER[zone.level] ? `${zone.level} ${DANGER[zone.level].name}` : 'no rating'} ${ICON.external}</a>`
    : '<span class="tc-pill info">No avalanche center forecast</span>';
  const snow = b => { const t = Math.round(b.days.slice(0, 5).reduce((s, d) => s + (d.snow || 0), 0)); return `<a class="tc-pill info" href="${spotHref(p)}">${t}" next 5 days ${ICON.chev}</a>`; };
  box.innerHTML = avy + (statusCache[p.id] ? snow(statusCache[p.id]) : `<a class="tc-pill info" href="${spotHref(p)}">Forecast ${ICON.chev}</a>`);
  if (statusCache[p.id]) return;
  try {
    statusCache[p.id] = build(await fetchAll(false, p.id, null, { lite: true }));
    if (state.tourId === p.id) renderStatus(p);
  } catch { /* the plain forecast link stays */ }
}

// Learn more: the terrain right under the pin (3DEP), where the tour is from, and the links
async function renderLearn(p) {
  const el = document.getElementById('tour-guide');
  const book = { 'ne-bc': ['Best Backcountry Skiing in the Northeast', 'https://bestbackcountryskiing.com/'], 'co-bc': ['Backcountry Ski & Snowboard Routes: Colorado', 'https://14erskiers.com/blog/backcountry-ski-snowboard-routes-colorado/'] };
  const src = (p.book || []).map(k => book[k]).filter(Boolean).map(([t, u]) => `<li><a href="${u}" target="_blank" rel="noopener">${esc(t)}</a></li>`).join('');
  el.innerHTML = `<div class="checks" id="pin-terrain"><div class="muted">Reading the terrain…</div></div>
    <details open><summary>About</summary><ul class="guide-list"><li>${esc(p.region)}, ${esc(STATE_NAME[p.state] || p.state)} · ${esc(cap(p.difficulty))}</li>${src}
    <li><a href="${spotHref(p)}">Full forecast for ${esc(p.name)}</a></li></ul></details>`;
  const s = await sampleAt(p.point.lon, p.point.lat);
  const box = document.getElementById('pin-terrain');
  if (!box) return;
  box.innerHTML = s ? `<div class="check info"><b>At the pin</b><span>${fmt(s.elev * FT)} ft · ${fmt(s.slope)}° · ${aspectLabel(s.aspect)}</span></div>` : '';
}

/* ---------- Start tour: record the GPS track while the app is open, saved on this phone ---------- */
// GPS fixes come from the browser (watchPosition) while the page is on screen; the screen is kept on
// (Wake Lock) while recording. Climb is summed from the 3DEP elevation under each fix (sampleAt), with
// a 5 m dead band so jitter doesn't add up. A fix is kept every 8 m or more, if accurate to 50 m.
let rec = store.get('rec', null), recWatch = null, recTick = null, wakeLock = null, recErr = '';
const trips = () => store.get('trips', []);
const fmtClock = ms => { const t = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
function startRecording(p) {
  rec = { tourId: p.id, name: p.name, start: Date.now(), dist: 0, gain: 0, hi: null, ref: null, pts: [] };
  store.set('rec', rec);
  watchRecording();
}
function resumeRecording() {
  if (!rec || recWatch != null) return;
  if (state.tourId !== rec.tourId) selectTour(rec.tourId);
  pane = 'rec';
  watchRecording();
  renderCard();
}
function watchRecording() {
  recErr = '';
  if (!navigator.geolocation) { recErr = 'No GPS'; return; }
  recWatch = navigator.geolocation.watchPosition(onFix, e => { recErr = e.code === 1 ? 'Location blocked' : 'No GPS fix'; renderRec(); }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 60000 });
  clearInterval(recTick);
  recTick = setInterval(() => { if (rec) { renderRec(); const s = document.querySelector('.tc-act.live span'); if (s && rec.tourId === state.tourId) s.textContent = fmtClock(Date.now() - rec.start); } }, 1000);
  keepAwake();
  showTrack(rec.pts, true);
  paintFollow();
}

/* ---------- you, while recording, and how the map follows you ----------
   Every GPS fix moves the arrow (it turns with your direction of travel once you're moving).
   POV: behind you, tilted low and turned the way you're heading. Bird's-eye: straight down, north up.
   Free: the map stays put. Dragging the map switches to Free; tap POV or Bird's-eye to follow again. */
let me = null, followMode = store.get('follow', 'pov');
function showMe(pos) {
  const { longitude: lng, latitude: lat, accuracy, heading, speed } = pos.coords;
  let h = heading != null && !isNaN(heading) && (speed ?? 1) > 0.4 ? heading : null;
  if (h == null && me && haversine([me.lng, me.lat], [lng, lat]) > 6) h = bearingDeg([me.lng, me.lat], [lng, lat]);
  if (h == null && me) h = me.heading;
  me = { lng, lat, accuracy, heading: h };
  map.getSource('me')?.setData({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [lng, lat] }, properties: h == null ? {} : { heading: h } }] });
  // GPS accuracy in metres as a circle that keeps its ground size at every zoom
  const r0 = accuracy / (156543.03 * Math.cos(lat * Math.PI / 180));
  map.setPaintProperty('me-acc', 'circle-radius', ['interpolate', ['exponential', 2], ['zoom'], 0, r0, 22, r0 * 2 ** 22]);
  followMe();
}
function hideMe() {
  me = null;
  map.getSource('me')?.setData({ type: 'FeatureCollection', features: [] });
  document.getElementById('follow-ctl').hidden = true;
}
const bearingDeg = (a, b) => {
  const r = Math.PI / 180, y = Math.sin((b[0] - a[0]) * r) * Math.cos(b[1] * r), x = Math.cos(a[1] * r) * Math.sin(b[1] * r) - Math.sin(a[1] * r) * Math.cos(b[1] * r) * Math.cos((b[0] - a[0]) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
};
let following = false;
function followMe() {
  if (!me || followMode === 'free') return;
  const wide = matchMedia('(min-width: 900px)').matches, padding = wide ? { top: 0, bottom: 0, left: 0, right: 0 } : { top: 60, bottom: 200, left: 0, right: 0 };
  following = true;
  if (followMode === 'pov') map.easeTo({ center: [me.lng, me.lat], bearing: me.heading ?? map.getBearing(), pitch: 72, zoom: 16.2, padding, duration: 900 });
  else map.easeTo({ center: [me.lng, me.lat], bearing: 0, pitch: 0, zoom: 15.4, padding, duration: 900 });
  map.once('moveend', () => { following = false; });
}
function setFollow(m) { followMode = m; store.set('follow', m); paintFollow(); followMe(); }
function paintFollow() {
  const el = document.getElementById('follow-ctl');
  el.hidden = !rec;
  el.querySelectorAll('[data-follow]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.follow === followMode)));
}
document.querySelectorAll('#follow-ctl [data-follow]').forEach(b => b.onclick = () => setFollow(b.dataset.follow));
map.on('dragstart', e => { if (rec && e.originalEvent && followMode !== 'free') setFollow('free'); });
async function keepAwake() { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { wakeLock = null; } }
document.addEventListener('visibilitychange', () => { if (rec && document.visibilityState === 'visible') keepAwake(); });
async function onFix(pos) {
  if (!rec) return;
  const { longitude: lng, latitude: lat, accuracy } = pos.coords;
  recErr = '';
  showMe(pos);
  if (accuracy > 50) return;
  const last = rec.pts.at(-1), d = last ? haversine(last, [lng, lat]) : 0;
  if (last && d < 8) return;
  const s = await sampleAt(lng, lat);
  if (!rec) return;
  const e = s?.elev ?? pos.coords.altitude ?? null;
  if (e != null) {
    if (rec.ref == null) rec.ref = e;
    else if (e - rec.ref >= 5) { rec.gain += e - rec.ref; rec.ref = e; }
    else if (rec.ref - e >= 5) rec.ref = e;
    rec.hi = Math.max(rec.hi ?? e, e);
  }
  rec.dist += d;
  rec.pts.push([+lng.toFixed(6), +lat.toFixed(6), Math.round((pos.timestamp - rec.start) / 1000), e == null ? null : Math.round(e)]);
  store.set('rec', rec);
  if (!shownTrip) showTrack(rec.pts, true);
  renderRec();
}
function stopRecording(save) {
  if (recWatch != null) navigator.geolocation.clearWatch(recWatch);
  hideMe();
  recWatch = null; clearInterval(recTick); wakeLock?.release?.(); wakeLock = null;
  if (save && rec && rec.pts.length > 1) {
    const all = trips();
    all.push({ id: rec.start.toString(36), tourId: rec.tourId, name: rec.name, start: rec.start, end: Date.now(), dist: Math.round(rec.dist), gain: Math.round(rec.gain * 10) / 10, hi: rec.hi == null ? null : Math.round(rec.hi), pts: rec.pts });
    store.set('trips', all);
  }
  rec = null; store.set('rec', null);
  shownTrip = null; baseTrack();
  pane = save ? 'past' : null;
  renderCard(); renderTours();
}
function renderRec() {
  const el = document.getElementById('tc-rec');
  if (!rec || el.hidden) return;
  const f = tourById(rec.tourId), plan = f?.vertical || 0, up = rec.gain * FT;
  const pct = plan ? Math.min(100, Math.round(100 * up / plan)) : 0;
  el.innerHTML = `<div class="rec-grid">
      <div class="stat big"><b>${fmtClock(Date.now() - rec.start)}</b><span>Time</span></div>
      <div class="stat"><b>${mi(rec.dist)}<small> mi</small></b><span>Distance</span></div>
      <div class="stat"><b>${fmt(up)}<small> ft</small></b><span>Climbed</span></div>
      <div class="stat"><b>${rec.pts.at(-1)?.[3] != null ? fmt(rec.pts.at(-1)[3] * FT) : '–'}<small> ft</small></b><span>Now</span></div>
    </div>
    <div class="rec-prog"><i style="width:${pct}%"></i><span>${pct}% of ${fmt(plan)} ft</span></div>
    ${recErr ? `<div class="tc-pill bad">${esc(recErr)}</div>` : rec.pts.length ? '' : '<div class="tc-pill info">Finding GPS…</div>'}
    <div class="rec-btns"><button class="cta primary" id="rec-save">${ICON.stop}Finish</button><button class="cta" id="rec-drop">Discard</button></div>`;
  el.querySelector('#rec-save').onclick = () => stopRecording(true);
  el.querySelector('#rec-drop').onclick = () => { if (confirm('Discard this recording?')) stopRecording(false); };
}

/* ---------- Past tours: the recordings for this tour; tap one to see its track ---------- */
let shownTrip = null;
function renderPast(p) {
  const el = document.getElementById('tc-past');
  const list = trips().filter(t => t.tourId === p.id).sort((a, b) => b.start - a.start);
  if (!list.length) { el.innerHTML = '<div class="tc-none">None yet</div>'; return; }
  el.innerHTML = `<ul class="trips">${list.map(t => {
    const d = new Date(t.start);
    return `<li class="${shownTrip === t.id ? 'on' : ''}"><button class="trip" data-id="${t.id}">
        <span class="trip-when"><b>${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}</b><small>${d.getFullYear() !== new Date().getFullYear() ? d.getFullYear() + ' · ' : ''}${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</small></span>
        <span><b>${hm((t.end - t.start) / 3600e3)}</b><small>time</small></span><span><b>${mi(t.dist)}</b><small>mi</small></span><span><b>${fmt(t.gain * FT)}</b><small>ft</small></span>
      </button><button class="trip-del" data-del="${t.id}" aria-label="Delete">${ICON.close}</button></li>`;
  }).join('')}</ul>`;
  el.querySelectorAll('.trip').forEach(b => b.onclick = () => {
    const t = trips().find(x => x.id === b.dataset.id);
    if (!t) return;
    shownTrip = shownTrip === t.id ? null : t.id;
    if (shownTrip) showTrack(t.pts); else baseTrack();
    if (shownTrip) {
      const bb = t.pts.reduce((b, c) => [Math.min(b[0], c[0]), Math.min(b[1], c[1]), Math.max(b[2], c[0]), Math.max(b[3], c[1])], [180, 90, -180, -90]);
      map.fitBounds([[bb[0], bb[1]], [bb[2], bb[3]]], { padding: { top: 70, bottom: 300, left: 40, right: 50 }, pitch: map.getPitch(), duration: 800 });
    }
    renderPast(p);
  });
  el.querySelectorAll('.trip-del').forEach(b => b.onclick = () => {
    if (!confirm('Delete this tour from this phone?')) return;
    store.set('trips', trips().filter(x => x.id !== b.dataset.del));
    if (shownTrip === b.dataset.del) { shownTrip = null; baseTrack(); }
    renderCard(); renderTours();
  });
}
// The live recording when there is one, else nothing
const baseTrack = () => showTrack(rec?.pts ?? null, !!rec);
function showTrack(pts, me = false) {
  const src = map.getSource('track');
  if (!src) return;
  const feats = [];
  if (pts?.length > 1) feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: pts.map(c => [c[0], c[1]]) }, properties: {} });
  if (me && pts?.length) feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: pts.at(-1).slice(0, 2) }, properties: {} });
  src.setData({ type: 'FeatureCollection', features: feats });
}

