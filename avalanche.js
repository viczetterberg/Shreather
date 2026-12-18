// Avalanche danger for anywhere in the US, from avalanche.org's public map layer (every forecast
// zone of every US avalanche center with today's rating, straight from the browser: no server needed).
// Mount Washington Avalanche Center covers the Presidential Range; CAIC Colorado; UAC Utah. Vermont,
// Maine, New York and the rest of the Northeast have no avalanche center forecast.
// Adapted from Wasatch BC Atlas (MIT licence), which read UAC Salt Lake through its own worker.

// North American Public Avalanche Danger Scale: names and colours (avalanche.org)
const DANGER = [
  null,
  { name: 'Low', color: '#50b848', ink: '#0b1a06' },
  { name: 'Moderate', color: '#fff200', ink: '#1d1a00' },
  { name: 'Considerable', color: '#f7941e', ink: '#1f1000' },
  { name: 'High', color: '#ed1c24', ink: '#fff' },
  { name: 'Extreme', color: '#231f20', ink: '#fff', border: '#ed1c24' },
];

// Red-flag thresholds, each with its source
const FLAGS = {
  newSnowIn: 12,      // avalanche.org, "Loading / Loading Rate": a foot of new snow in 24 hours
  waterIn: 1,         // avalanche.org, same page: an inch of snow water equivalent in 24 hours
  windMph: 15,        // Avalanche Canada glossary, "wind transport": 25–40 km/h builds wind slabs best
};

const AVY_URL = 'https://api.avalanche.org/v2/public/products/map-layer';
const AVY_KEY = 'shr.avy-v1';
const AVY_SAVED_H = 72;   // a saved copy older than this isn't shown
async function fetchAvalanche() {
  try {
    const c = JSON.parse(localStorage.getItem(AVY_KEY));
    if (c && Date.now() - c.at < 30 * 60e3) return c.data;
  } catch { /* storage unavailable */ }
  const r = await fetch(AVY_URL, { signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`${r.status} from avalanche.org`);
  const data = await r.json();
  try { localStorage.setItem(AVY_KEY, JSON.stringify({ at: Date.now(), data })); } catch { /* quota */ }
  return data;
}
// The last copy fetchAvalanche saved (up to AVY_SAVED_H old), with when it was saved
function savedAvalanche() {
  try {
    const c = JSON.parse(localStorage.getItem(AVY_KEY));
    if (c?.data && Date.now() - c.at < AVY_SAVED_H * 3600e3) return { ...c.data, savedAt: c.at };
  } catch { /* storage unavailable */ }
  return null;
}

function avyInRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function avyInPoly(pt, geom) {
  const polys = geom?.type === 'Polygon' ? [geom.coordinates] : geom?.type === 'MultiPolygon' ? geom.coordinates : [];
  return polys.some(p => avyInRing(pt, p[0]) && !p.slice(1).some(h => avyInRing(pt, h)));
}
// The forecast zone at a point: { name, center, centerId, level (1–5, or null for no rating), link,
// warning, offSeason, travelAdvice, end }, or null where no avalanche center forecasts
function avyZoneAt(layer, lon, lat) {
  const f = layer?.features?.find(x => avyInPoly([lon, lat], x.geometry));
  if (!f) return null;
  const p = f.properties;
  return {
    name: p.name, center: p.center, centerId: p.center_id, link: p.link || p.center_link,
    level: p.danger_level >= 1 && p.danger_level <= 5 ? p.danger_level : null,
    warning: !!p.warning?.product, offSeason: !!p.off_season, travelAdvice: p.travel_advice, end: p.end_date,
  };
}
// Past the end of the day it was issued for (avalanche.org's end_date, UTC)
const avyExpired = z => !!z?.end && Date.now() > Date.parse(/[Z+]|-\d\d:\d\d$/.test(z.end.slice(10)) ? z.end : z.end + 'Z');

// Wind blowing FROM `deg` loads the slopes facing the same way it blows TO (the lee side)
function leeAspects(deg) {
  if (deg == null) return [];
  const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const to = (deg + 180) % 360;
  const i = Math.round(to / 45) % 8;
  return [names[(i + 7) % 8], names[i], names[(i + 1) % 8]];
}

// SNOTEL daily series → [{date, depth, gain, water}] (Utah resorts that have a station)
function snotelDaily(snotel) {
  const d = snotel?.[0]?.data;
  if (!d) return [];
  const series = code => Object.fromEntries((d.find(e => e.stationElement.elementCode === code)?.values || []).map(v => [v.date.slice(0, 10), v.value]));
  const D = series('SNWD'), P = series('PREC'), T = series('TOBS');
  const dates = Object.keys(D).sort();
  return dates.slice(1).map((dt, i) => {
    const prev = dates[i];
    const dd = D[dt] != null && D[prev] != null ? D[dt] - D[prev] : null;
    const pw = P[dt] != null && P[prev] != null ? P[dt] - P[prev] : null;
    return { date: dt, depth: D[dt], gain: dd != null && dd > 0 ? dd : 0, change: dd, water: pw != null && pw >= 0 && pw < 6 ? pw : null, temp: T[dt] };
  });
}

const chipStyle = lvl => { const g = DANGER[lvl]; return g ? `background:${g.color};color:${g.ink}${g.border ? `;box-shadow:inset 0 0 0 2px ${g.border}` : ''}` : ''; };

Object.assign(globalThis, { DANGER, FLAGS, fetchAvalanche, savedAvalanche, avyZoneAt, avyInPoly, avyExpired, leeAspects, snotelDaily, chipStyle });
