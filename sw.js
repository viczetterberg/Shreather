// Offline shell, adapted from Wasatch BC Atlas (MIT licence). The app's own pages and scripts come from
// the network when there is one (so a new version on GitHub Pages shows at once), with the saved copy
// used offline, or when the network takes more than 3 s (one bar of signal). Bump CACHE when the list
// of files changes. Live forecasts and avalanche data are never cached here (each page keeps its own
// last copy). Map tiles, map fonts and elevation tiles go in a second cache, cache-first, so a tour's map
// viewed (or saved with "Save this tour's map") at home still draws with no signal on the skin track.
const CACHE = 'shreather-shell-v5';
const TILES = 'shreather-tiles-v1';
const TILE_MAX = 12000;          // entries kept; the oldest go first past this
const SHELL = [
  './', 'index.html', 'home.css', 'home.js', 'resorts.html', 'tours.html', 'resorts.css', 'list.js', 'spots.js',
  'backcountry.html', 'backcountry.css', 'app.css', 'app.js', 'mvt.js', 'route.js', 'dem.js', 'tile-worker.js', 'risk.js', 'avalanche.js',
  'forecast.html', 'forecast.css', 'forecast.js', 'forecast-data.js', 'snow.js', 'snowbars.js', 'theme.js', 'shreather.css',
  'data/spots.json', 'data/routes.json', 'data/alta_calibration.json', 'data/snowbird_calibration.json', 'data/brighton_calibration.json', 'data/solitude_calibration.json',
  'manifest.json', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
  'lib/maplibre-gl-5.24.0.js', 'lib/maplibre-gl-5.24.0.css',
];
const isTile = u => u.hostname === 'basemap.nationalmap.gov' || u.hostname === 'demotiles.maplibre.org'
  || (u.hostname === 'tiles.openfreemap.org' && u.pathname !== '/planet')   // (its index names the current tiles)
  || u.hostname === 'tiles.opensnowmap.org' || u.hostname === 'carto.nationalmap.gov'
  || (u.hostname === 's3.amazonaws.com' && u.pathname.startsWith('/elevation-tiles-prod/'));
const isFont = u => u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com';

self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(p => new Request(p, { cache: 'no-cache' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== TILES).map(k => caches.delete(k)))).then(() => self.clients.claim())));

let puts = 0;
async function trim(c) {
  const keys = await c.keys();
  if (keys.length > TILE_MAX) await Promise.all(keys.slice(0, keys.length - TILE_MAX + 1000).map(k => c.delete(k)));
}
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  if (isTile(u) || isFont(u)) {
    e.respondWith(caches.open(TILES).then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok || r.type === 'opaque') { await c.put(e.request, r.clone()); if (++puts % 300 === 0) trim(c); }
      return r;
    }));
    return;
  }
  if (u.origin !== location.origin) return;
  // Pages carry ?r=<spot> etc., so a page matches its cached copy without it
  const nav = e.request.mode === 'navigate';
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const fresh = fetch(e.request, { cache: 'no-cache' }).then(async r => {
      if (r.ok) await c.put(nav ? new Request(u.origin + u.pathname) : e.request, r.clone()).catch(() => {});
      return r;
    });
    e.waitUntil(fresh.catch(() => {}));   // the saved copy still gets refreshed if the cache answers first
    const slow = new Promise(res => setTimeout(res, 3000, null));
    const r = await Promise.race([fresh.catch(() => null), slow]);
    if (r && r.ok) return r;
    const hit = await c.match(e.request, { ignoreSearch: nav });
    if (hit) return hit;
    try { return await fresh; } catch { return Response.error(); }
  })());
});
