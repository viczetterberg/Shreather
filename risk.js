// Avalanche sheet on the map: today's rating for the forecast zone under your picked tour (or under the
// middle of the map), from avalanche.org's map layer (avalanche.js), with the zone's travel advice, a link
// to the center's full forecast, and red-flag numbers from the forecast of the nearest Shreather spot.
// Where no avalanche center forecasts (most of Vermont, Maine and New York), it says so.
// Adapted from Wasatch BC Atlas (MIT licence), which showed UAC Salt Lake only.

// First sentence of the travel advice on the North American Public Avalanche Danger Scale (avalanche.org)
const TRAVEL_ADVICE = [
  null,
  'Generally safe avalanche conditions.',
  'Heightened avalanche conditions on specific terrain features.',
  'Dangerous avalanche conditions.',
  'Very dangerous avalanche conditions.',
  'Avoid all avalanche terrain.',
];

const risk = globalThis.risk = { layer: null, err: null, zone: null, spot: null, fc: {} };
const $r = id => document.getElementById(id);
const escR = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Today's forecast: snow, water, rain (water not falling as snow) and the daytime high
function forecastToday(b) {
  const d = b.days[0];
  if (!d) return null;
  const hs = b.allHours.filter(h => skiDay(h.t) === d.date);
  const rain = hs.reduce((s, h) => s + (h.water || 0) * (1 - (h.frac ?? 1)), 0);
  // the warmest hour of the day itself (6 am–6 pm), so it still reads in the evening
  const temps = hs.filter(h => hourOf(h.t) >= 6 && hourOf(h.t) < 18 && h.tempF != null).map(h => h.tempF);
  return { snow: d.snow ?? 0, water: d.water ?? 0, rain, high: temps.length ? Math.max(...temps) : null };
}

// Where the sheet looks: the picked tour, else the middle of the map
function focusPoint() {
  const t = state.tourId && tourById(state.tourId);
  if (t) return { lon: t.point.lon, lat: t.point.lat, spot: t };
  const c = map.getCenter();
  return { lon: c.lng, lat: c.lat, spot: null };
}
// The Shreather spot nearest a point (for the red-flag numbers), within about 25 km
function nearestSpot(lon, lat) {
  const all = (state.tours || []).concat(state.resorts || []);
  let best = null, bd = Infinity;
  for (const s of all) {
    const d = Math.hypot((s.point.lon - lon) * Math.cos(lat * Math.PI / 180), s.point.lat - lat);
    if (d < bd) { bd = d; best = s; }
  }
  return bd < 0.23 ? best : null;
}

function follow() {
  if (!risk.layer) return;
  const p = focusPoint();
  risk.zone = avyZoneAt(risk.layer, p.lon, p.lat);
  risk.spot = p.spot || nearestSpot(p.lon, p.lat);
  paintButton();
  renderRisk();
}
globalThis.riskFollow = follow;

// Zones on the map, coloured by today's danger (no rating: grey)
function paintZones() {
  if (!risk.layer || !map.getSource('zones')) return;
  map.getSource('zones').setData({ type: 'FeatureCollection', features: risk.layer.features.map(f => ({
    type: 'Feature', geometry: f.geometry,
    properties: { name: f.properties.name, color: f.properties.danger_level >= 1 ? DANGER[f.properties.danger_level]?.color : '#8b919e' },
  })) });
}
globalThis.paintZones = paintZones;

async function loadRisk() {
  // The last saved layer draws at once, and stays when there's no signal to fetch today's
  risk.layer = savedAvalanche(); risk.err = null;
  if (risk.layer) { paintZones(); follow(); }
  try { risk.layer = await fetchAvalanche(); } catch (e) { risk.err = e.message; }
  paintZones();
  follow();
  if (state.tourId) renderCard();
}

function paintButton() {
  const el = $r('avy-level'), z = risk.zone, lvl = z?.level;
  el.classList.toggle('stale', avyExpired(z));
  if (DANGER[lvl]) { el.textContent = `${lvl} ${DANGER[lvl].name}`; el.style.cssText = chipStyle(lvl); }
  else { el.textContent = !risk.layer ? (risk.err ? 'Offline' : '…') : z ? 'No rating' : 'None here'; el.style.cssText = ''; }
}

async function renderRisk() {
  const body = $r('avy-body');
  if (!body || $r('avy-sheet').hidden) return;
  const z = risk.zone, lvl = z?.level, g = DANGER[lvl], old = avyExpired(z);
  $r('avy-sub').textContent = z ? `${z.centerId} · ${z.name}` : risk.spot ? `${risk.spot.region}, ${risk.spot.state}` : '';
  let h;
  if (!risk.layer) h = `<div class="avy-hero none"><span class="avy-num">–</span><span class="avy-name">${risk.err ? 'Offline' : 'Loading'}</span><span class="avy-adv">avalanche.org</span></div>`;
  else if (!z) h = `<div class="avy-hero none"><span class="avy-num">–</span><span class="avy-name">No forecast here</span><span class="avy-adv">No avalanche center covers this spot. Read the terrain and the weather yourself.</span></div>`;
  else if (g) h = `<div class="avy-hero${old ? ' stale' : ''}" style="${chipStyle(lvl)}"><span class="avy-num">${lvl}</span><span class="avy-name">${g.name}</span><span class="avy-adv">${TRAVEL_ADVICE[lvl]}</span></div>`;
  else h = `<div class="avy-hero none"><span class="avy-num">–</span><span class="avy-name">No rating</span><span class="avy-adv">${z.offSeason ? 'Off season' : 'No rating issued today'} · ${escR(z.center)}</span></div>`;
  const at = risk.layer?.savedAt;
  if (at && z) {
    const t = new Date(at), today = new Date().toDateString() === t.toDateString();
    const when = `${today ? '' : t.toLocaleDateString([], { weekday: 'short' }) + ' '}${t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    h += `<div class="avy-saved${old ? ' old' : ''}">${ICON.wifiOff}<b>${old ? 'Expired rating' : `Saved ${when}`}</b></div>`;
  }
  if (z?.warning) h += `<div class="avy-warn">${ICON.alert}<b>Avalanche warning</b></div>`;
  h += '<div class="avy-stats" id="avy-stats"></div>';
  if (z) h += `<a class="cta primary" href="${escR(z.link)}" target="_blank" rel="noopener">Full ${escR(z.centerId)} forecast ${ICON.external}</a>`;
  h += `<button class="cta" data-act="rose">${ICON.slope}Mark problem aspects</button>`;
  body.innerHTML = h;
  body.querySelectorAll('[data-act]').forEach(b => b.onclick = () => { closeAvalanche(); openMenu('root', 'shade', 'rose'); });

  // red flags from the nearest spot's forecast (today: 6 pm yesterday to 6 pm)
  const s = risk.spot;
  if (!s) return;
  const stats = $r('avy-stats');
  if (!risk.fc[s.id]) {
    stats.innerHTML = '<div class="skeleton" style="height:70px;grid-column:1/-1"></div>';
    try { risk.fc[s.id] = build(await fetchAll(false, s.id, null, { lite: true })); } catch { stats.innerHTML = ''; return; }
  }
  if (risk.spot !== s || !$r('avy-stats')) return;
  const f0 = forecastToday(risk.fc[s.id]);
  const tile = (hot, v, label) => `<div class="avy-stat${hot ? ' hot' : ''}"><b>${v}</b><span>${label}</span></div>`;
  $r('avy-stats').innerHTML = f0 ? [
    tile(f0.snow >= FLAGS.newSnowIn || f0.water >= FLAGS.waterIn, `${Math.round(f0.snow)}"`, 'Snow today'),
    f0.rain >= 0.05 ? tile(true, `${f0.rain.toFixed(2)}"`, 'Rain today') : tile(f0.high != null && f0.high > 32, f0.high == null ? '–' : `${Math.round(f0.high)}°`, 'High today'),
    `<a class="avy-stat src" href="${spotHref(s)}"><b>${escR(s.name)}</b><span>Forecast from · ${fmt(s.point.ft)} ft</span></a>`,
  ].join('') : '';
}

function openAvalanche() {
  $r('avy-sheet').hidden = false;
  document.documentElement.classList.add('avy-open');
  renderRisk();
  $r('avy-close').focus();
}
function closeAvalanche() {
  $r('avy-sheet').hidden = true;
  document.documentElement.classList.remove('avy-open');
  if (location.hash === '#avalanche') history.replaceState(null, '', location.pathname);
  $r('avy-btn').focus();
}
globalThis.openAvalanche = openAvalanche;

$r('avy-btn').onclick = openAvalanche;
$r('avy-close').onclick = closeAvalanche;
$r('avy-sheet').addEventListener('click', e => { if (e.target.id === 'avy-sheet') closeAvalanche(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$r('avy-sheet').hidden) closeAvalanche(); });
let followT = null;
map.on('moveend', () => { if (!state.tourId) { clearTimeout(followT); followT = setTimeout(follow, 250); } });
loadRisk();
if (location.hash === '#avalanche') openAvalanche();
