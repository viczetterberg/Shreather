// Forecast data for any Shreather spot (data/spots.json: resorts and backcountry tours): fetches public
// model, ensemble, NWS and (where a spot has one) SNOTEL data and runs the snow maths in snow.js. Used by
// forecast.html (full page), resorts.html and tours.html (the lists) and backcountry.html (the map).
// Adapted from Wasatch BC Atlas (MIT licence, LICENSE). Spots without a measured calibration use factor 1
// and the Kuchera ratio, as Wasatch does for Palisades Tahoe.

const POINT = { lat: 40.5884, lon: -111.6386, elevM: 3016, ft: 9895 };
// Where the temperature correction was measured, and where the scorecard checks temperatures
const ATWATER = { lat: 40.5912, lon: -111.6378, elevM: 2667, ft: 8750 };
const TZ = 'America/Denver';
const DAYS = 15;
const POWDER_IN = 6;
// From this day on, snow and water are the average of all ensemble runs (see build())
const ENSEMBLE_FROM_DAY = 5;
// How far off the corrected temperature typically is while it falls: tools/backtest_snow.mjs found
// the blend 2.1°F off on average in 1,506 wet hours at Atwater (winters 2024-25 and 2025-26, and
// Nov 2026, 1 day ahead). The middle half of normal errors spans ±0.85 of that average miss, so
// ±1.8°F. Near freezing that decides rain or snow, so the likely range also runs the forecast this
// much warmer and colder.
const TEMP_SPREAD_F = 1.8;

const MODELS = [
  { id: 'ncep_nbm_conus', name: 'NBM', long: 'NOAA National Blend of Models', color: 'var(--s1)' },
  { id: 'ecmwf_ifs025', name: 'ECMWF', long: 'European model (IFS 0.25°)', color: 'var(--s2)' },
  { id: 'gfs_global', name: 'GFS', long: 'NOAA Global Forecast System', color: 'var(--s3)' },
  { id: 'gem_seamless', name: 'GEM', long: 'Canadian model (2.5 km HRDPS for the first two days)', color: 'var(--s4)' },
];
// Each ensemble is corrected with the factor measured for its parent model. The GFS ensemble
// stays on one grid throughout, so its correction is held at the 4-day value, before the
// deterministic GFS's day-5 jump.
const ENSEMBLES = [
  { id: 'ecmwf_ifs025', suffix: 'ecmwf_ifs025_ensemble', parent: 'ecmwf_ifs025', maxLead: 7, name: 'ECMWF ensemble' },
  { id: 'gfs025', suffix: 'ncep_gefs025', parent: 'gfs_global', maxLead: 4, name: 'GFS ensemble' },
];
// Calibration is by lead day 1–7; later days reuse day 7
const leadOf = hoursAhead => Math.min(7, Math.max(1, Math.ceil((hoursAhead + 1) / 24)));
const factorAt = (calib, model, lead) => calib?.factors?.[model]?.[lead] ?? 1;
const weightsAt = (calib, lead) => Object.fromEntries(MODELS.map(m => [m.id, calib?.blend_weights?.[m.id]?.[lead] ?? 1]));
// Temperature correction (°F to add), measured at the resort's SNOTEL in 3-hour blocks of local
// standard time (SNOTEL's clock: MST in Utah, PST at Palisades Tahoe; mstOf gives either, as US
// daylight-saving rules are the same in both). Two parts, averaged: a by-month table from the calibration, and a rolling
// 14-day bias per lead day that the nightly worker re-measures (absent locally: table only).
// The bias swings with the season and snow cover, so neither works well alone.
function isDst(date) {
  // US rules: second Sunday of March to first Sunday of November
  const y = +date.slice(0, 4);
  const nthSunday = (m, n) => { const d = new Date(Date.UTC(y, m, 1)); return 1 + (7 - d.getUTCDay()) % 7 + 7 * (n - 1); };
  const start = `${y}-03-${String(nthSunday(2, 2)).padStart(2, '0')}`, end = `${y}-11-${String(nthSunday(10, 1)).padStart(2, '0')}`;
  return date >= start && date < end;
}
function mstOf(key) {
  const h = (hourOf(key) - (isDst(dateOf(key)) ? 1 : 0) + 24) % 24;
  return { month: +key.slice(5, 7), block: Math.floor(h / 3) };
}
// `wet`: the model has 0.01"+ this hour. Sensors read closer to the models while it snows than on
// clear nights, so storm hours get the calibration's storm-hour adjustment on top.
function tempBiasAt(calib, roll, model, lead, key, wet = false) {
  const { month, block } = mstOf(key);
  const a = calib?.temperature_bias_month_3h?.[model]?.[month]?.[block] ?? 0;
  const b = roll?.[model]?.[lead]?.[block];
  return (b == null ? a : (a + b) / 2) + (wet ? calib?.temperature_wet_adjust?.[model]?.adjust ?? 0 : 0);
}
// Rolling bias: mean observed − forecast over the 14 days before `asOf`, per model, lead day and
// 3-hour MST block. `prev` is Open-Meteo Previous Runs hourly data at Atwater (timezone GMT);
// `obs` maps UTC hour keys to Atwater °F. Shared by the worker and tools/backfill_scorecard.mjs.
function rollingTempBias(prev, obs, asOf, days = 14) {
  const out = {}, from = asOf - days * 864e5;
  for (const m of MODELS) {
    out[m.id] = {};
    for (let lead = 1; lead <= 7; lead++) {
      const sum = Array(8).fill(0), n = Array(8).fill(0);
      const f = prev[`temperature_2m_previous_day${lead}_${m.id}`];
      prev.time.forEach((t, i) => {
        const ms = Date.parse(t + ':00Z');
        if (ms < from || ms >= asOf || f?.[i] == null || obs[t] == null) return;
        const blk = Math.floor(((new Date(ms).getUTCHours() - 7 + 24) % 24) / 3);
        sum[blk] += obs[t] - f[i]; n[blk]++;
      });
      out[m.id][lead] = sum.map((v, k) => n[k] >= 10 ? Math.round(v / n[k] * 100) / 100 : null);
    }
  }
  return out;
}
// Storm direction from the 700 mb wind; sectors match tools/calibrate.py
function flowSector(deg) {
  if (deg == null) return null;
  if (deg >= 285 || deg < 15) return 'NW';
  if (deg >= 225) return 'W';
  if (deg >= 135) return 'SW';
  return 'other';
}
const directionAt = (calib, model, sector) => (sector && calib?.direction_multipliers?.[model]?.[sector]) || 1;
const HOURLY_VARS = ['precipitation', 'temperature_2m', 'temperature_700hPa', 'apparent_temperature', 'relative_humidity_2m',
  'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m', 'cloud_cover', 'freezing_level_height',
  'wind_direction_700hPa', 'wind_speed_700hPa'];


// ---------- time ----------
// Hour keys ('2026-11-14T06:00') are local time at the resort: Mountain, or Pacific at Palisades Tahoe
const keyFmts = {};
function localKey(date, tz = TZ) {
  keyFmts[tz] ||= new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(keyFmts[tz].formatToParts(date).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:00`;
}
const dateOf = k => k.slice(0, 10);
const hourOf = k => +k.slice(11, 13);
function addDays(d, n) {
  const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dow = d => DOW[new Date(d + 'T12:00:00Z').getUTCDay()];
const dom = d => +d.slice(8, 10);
const hourLabel = h => h === 0 ? '12a' : h < 12 ? `${h}a` : h === 12 ? '12p' : `${h - 12}p`;
// OpenSnow's convention: a day's snow is the night before plus the day itself (6 pm to 6 pm)
const skiDay = k => hourOf(k) >= 18 ? addDays(dateOf(k), 1) : dateOf(k);
// 12-hour periods: day 6 am–6 pm, night 6 pm–6 am (named for the evening it starts)
function periodOf(k) {
  const h = hourOf(k), d = dateOf(k);
  if (h >= 6 && h < 18) return `${d}D`;
  return `${h >= 18 ? d : addDays(d, -1)}N`;
}

// NWS grid values cover ranges like "2026-10-20T22:00:00+00:00/PT2H"; spread them onto local hours.
function expandNws(series, { spread = false, scale = 1, tz = TZ } = {}) {
  const out = {};
  for (const { validTime, value } of series?.values || []) {
    if (value == null) continue;
    const [start, dur] = validTime.split('/');
    const m = dur.match(/P(?:(\d+)D)?(?:T(?:(\d+)H)?)?/);
    const hours = (+(m[1] || 0)) * 24 + (+(m[2] || 0)) || 1;
    const t0 = new Date(start).getTime();
    for (let i = 0; i < hours; i++) out[localKey(new Date(t0 + i * 3600e3), tz)] = value * scale / (spread ? hours : 1);
  }
  return out;
}

// ---------- NWS winter storm alerts (kept off the alert banner) ----------
const SNOW_ALERT = /winter storm|winter weather|blizzard|heavy snow|snow squall|lake effect/i;

// ---------- spots ----------
let spotsP = null;
async function loadSpots() {
  spotsP ||= getJSON('data/spots.json').then(c => c.spots.map(r => ({
    ...r, tz: r.tz || TZ, canyon: r.canyon || r.region, point: { ...r.point, elevM: Math.round(r.point.ft * 0.3048), tz: r.tz || TZ },
  }))).catch(e => { spotsP = null; throw e; });
  return spotsP;
}
const loadResorts = async () => (await loadSpots()).filter(r => r.kind === 'resort');
const resortById = async id => { const rs = await loadSpots(); return rs.find(r => r.id === id) || rs.find(r => r.id === 'alta') || rs[0]; };

// The spot's NWS grid ('GYX/45,60'), looked up once from its point and kept: Wasatch's four resorts
// carry theirs in spots.json
async function nwsGrid(r) {
  if (r.nws) return r.nws;
  const key = 'shr.nws.' + r.id;
  try { const v = localStorage.getItem(key); if (v) return v; } catch { /* storage unavailable */ }
  const p = (await getJSON(`https://api.weather.gov/points/${r.point.lat.toFixed(4)},${r.point.lon.toFixed(4)}`)).properties;
  const g = `${p.gridId}/${p.gridX},${p.gridY}`;
  try { localStorage.setItem(key, g); } catch { /* quota */ }
  return g;
}

// Snow on the ground at a point: NOAA's National Snow Analysis (NOHRSC, observed and modelled at 1 km),
// inches, as Shreather showed it. Kept 3 hours.
async function snowDepth(pt) {
  const key = `shr.depth.${pt.lat.toFixed(3)},${pt.lon.toFixed(3)}`;
  try { const c = JSON.parse(localStorage.getItem(key)); if (c && Date.now() - c.at < 3 * 3600e3) return c.in; } catch { /* fetch fresh */ }
  const d = await getJSON(`https://mapservices.weather.noaa.gov/raster/rest/services/snow/NOHRSC_Snow_Analysis/MapServer/identify?geometry=${pt.lon},${pt.lat}&geometryType=esriGeometryPoint&sr=4326&layers=all:0&tolerance=1&mapExtent=${pt.lon - 1},${pt.lat - 1},${pt.lon + 1},${pt.lat + 1}&imageDisplay=400,400,96&returnGeometry=false&f=json`, 10000);
  const px = parseFloat(d.results?.find(x => x.layerName === 'Image')?.attributes['Service Pixel Value']);
  const v = isNaN(px) || px < 0 ? null : Math.round(px * 39.37);
  try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), in: v })); } catch { /* quota */ }
  return v;
}

// ---------- fetching ----------
const CACHE_MIN = 20;
// Sources the forecast can do without: a fetch missing only these is still saved and isn't "down"
const OPTIONAL = ['corrections', 'snotel', 'report', 'alerts'];
// An older saved forecast is still drawn at once while a fresh one loads (see fetchAll's onSaved)
const SAVED_MAX_H = 48;

async function getJSON(url, ms = 12000) {
  // Time out so one slow source (USDA's SNOTEL server sometimes hangs) can't hold up the page
  const r = await fetch(url, { headers: { Accept: 'application/geo+json, application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} from ${new URL(url).host}`);
  return r.json();
}

function omQuery(extra, point = POINT) {
  const q = new URLSearchParams({
    latitude: point.lat, longitude: point.lon, elevation: point.elevM, forecast_days: 16, timezone: point.tz || TZ,
    temperature_unit: 'fahrenheit', wind_speed_unit: 'mph', precipitation_unit: 'inch', ...extra,
  });
  return q.toString();
}

// Open-Meteo through this site's worker (worker/index.js /api/om/, kept 15 min in Cloudflare's cache),
// for when Open-Meteo doesn't answer the phone itself: its free service limits each internet address,
// and a phone network or a busy home connection shares one address among many people. Pages only;
// the worker's own nightly run asks Open-Meteo directly.
const OM_PROXY = null;   // Shreather is a static site (GitHub Pages): no worker to ask
const viaSite = (kind, query) => OM_PROXY ? getJSON(`${OM_PROXY}${kind}?${query}`, 20000) : Promise.reject(new Error('no site copy'));

// Model forecasts from Open-Meteo. When its forecast server doesn't answer (it hung for hours on
// 2026-11-13, and it turns away an address that's used up its share), ask this site's copy and its
// Previous Runs server at once and take the first answer; Previous Runs' plain variables are the same
// latest run, lacking only some models' freezing level, which the blend then takes from the models
// that have it. If all fail, the first reason is the one reported.
async function getForecast(query) {
  // 20 s: a point Open-Meteo hasn't been asked for lately can take 8-10 s (Dec 2026); Wasatch's 6 s
  // suited its five much-asked resorts
  try { return await getJSON('https://api.open-meteo.com/v1/forecast?' + query, 20000); }
  catch (e) {
    return Promise.any([viaSite('forecast', query), getJSON('https://previous-runs-api.open-meteo.com/v1/forecast?' + query)]).catch(() => { throw e; });
  }
}
async function getEnsemble(query) {
  try { return await getJSON('https://ensemble-api.open-meteo.com/v1/ensemble?' + query); }
  catch (e) { return viaSite('ensemble', query).catch(() => { throw e; }); }
}

// Save a forecast; when the phone's storage for this site is full, drop the oldest saved forecasts
// (other spots') until it fits
function saveForecast(key, json) {
  for (let tries = 0; tries < 30; tries++) {
    try { localStorage.setItem(key, json); return; } catch { /* full or private mode */ }
    const old = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k !== key && /^shr\..*-forecast-/.test(k)) old.push([JSON.parse(localStorage.getItem(k))?.at || 0, k]);
      }
    } catch { return; }
    if (!old.length) return;
    old.sort((a, b) => a[0] - b[0]).slice(0, 3).forEach(([, k]) => localStorage.removeItem(k));
  }
}

// onSaved(forecast): called first with the last saved forecast when it's too old to use as is but
// under SAVED_MAX_H, so the page can draw it at once (marked saved: true): on one bar of signal the
// fresh fetch can take 20 s or fail.
// lite: the lists' cards, for many spots at once: the four models' snow inputs only (no ensembles, NWS
// or discussion), so a list of 70 resorts stays inside Open-Meteo's free allowance
const LITE_VARS = ['precipitation', 'temperature_2m', 'temperature_700hPa', 'cloud_cover'];
async function fetchAll(force, resortId = 'alta', onSaved, { lite = false } = {}) {
  const r = await resortById(resortId);
  // v6: the calibration gained the measured snow ratio; v7: it moved to Alta's mid-mountain plot.
  // A saved copy carries its calibration, so a new one makes old copies go
  const cacheKey = `shr.${r.id}-forecast-v1${lite ? '-lite' : ''}`;
  if (!force) {
    let c = null;
    try { c = JSON.parse(localStorage.getItem(cacheKey)); } catch { /* storage unavailable: fetch fresh */ }
    if (c?.data && Date.now() - c.at < CACHE_MIN * 60e3) return { ...c, resort: r };
    if (c?.data && onSaved && Date.now() - c.at < SAVED_MAX_H * 3600e3) onSaved({ ...c, resort: r, saved: true });
  }
  const today = localKey(new Date(), r.tz).slice(0, 10);
  const pt = r.point;
  // From yesterday, so today's ski day has its evening before (6 pm to midnight) too
  const det = getForecast(omQuery({ hourly: (lite ? LITE_VARS : HOURLY_VARS).join(','), models: MODELS.map(m => m.id).join(','), past_days: 1 }, pt));
  const grid = lite ? null : nwsGrid(r);
  const jobs = lite ? { det } : {
    // Measured snow ratio and model corrections: Alta, Snowbird, Brighton and Solitude only (Wasatch BC Atlas)
    ...(r.calib ? { calib: getJSON(`data/${r.id}_calibration.json`) } : {}),
    det,
    ens: getEnsemble(omQuery({ hourly: 'precipitation,temperature_2m', models: ENSEMBLES.map(e => e.id).join(','), past_days: 1 }, pt)),
    nws: grid.then(g => getJSON(`https://api.weather.gov/gridpoints/${g}`)),
    alerts: getJSON(`https://api.weather.gov/alerts/active?point=${pt.lat},${pt.lon}`),
    // Forecast discussion from the spot's NWS office (GYX Gray ME, BTV Burlington, ALY Albany, BOU Boulder…)
    afd: grid.then(g => getJSON(`https://api.weather.gov/products/types/AFD/locations/${g.split('/')[0]}`)).then(l => getJSON(l['@graph'][0]['@id'])),
    grid,
    ...(r.snotel ? { snotel: getJSON(`https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data?stationTriplets=${r.snotel.triplet}&elements=SNWD,WTEQ,PREC,TOBS&duration=DAILY`
      + `&beginDate=${addDays(today, -31)}&endDate=${today}`, 8000) } : {}),
  };
  // SNOTEL only feeds the measured readings, so it gets as long as the forecast takes plus a moment:
  // when USDA's server hangs (Dec 2026), the page doesn't wait for it
  const { snotel, ...forecastJobs } = jobs;
  if (snotel) {
    const late = new Promise((_, no) => { snotel.catch(() => {}); Promise.allSettled(Object.values(forecastJobs)).then(() => setTimeout(() => no(new Error('signal timed out')), 1500)); });
    forecastJobs.snotel = Promise.race([snotel, late]);
  }
  const names = Object.keys(forecastJobs);
  const settled = await Promise.allSettled(Object.values(forecastJobs));
  const out = { at: Date.now(), data: {}, errors: {} };
  settled.forEach((s, i) => s.status === 'fulfilled' ? (out.data[names[i]] = s.value) : (out.errors[names[i]] = String(s.reason?.message || s.reason)));
  if (out.data.afd) out.data.afd = { productText: out.data.afd.productText, issuanceTime: out.data.afd.issuanceTime };
  if (out.data.nws) {
    const p = out.data.nws.properties;
    out.data.nws = { snowLevel: p.snowLevel, snowfallAmount: p.snowfallAmount, probabilityOfPrecipitation: p.probabilityOfPrecipitation, updateTime: p.updateTime };
  }
  // Only cache a complete fetch, so one source's hiccup isn't kept for the whole cache window
  // (the corrections endpoint doesn't exist on a local server, so it doesn't count). SNOTEL doesn't
  // count either: the forecast doesn't use it, and USDA's server can be down for hours (Dec 2026),
  // which would otherwise make every open wait out its timeout again. Its readings come back with
  // the next fetch after CACHE_MIN.
  if (!Object.keys(out.errors).filter(k => !OPTIONAL.includes(k)).length) {
    saveForecast(cacheKey, JSON.stringify(out));
  }
  return { ...out, resort: r };
}

// ---------- model maths ----------
function build({ data, errors }) {
  const calib = data.calib;
  const det = data.det?.hourly;
  if (!det) throw new Error(`Model forecast unavailable${errors?.det ? ` (${errors.det})` : ''}`);
  const M2FT = data.det.hourly_units?.freezing_level_height === 'm' ? 3.28084 : 1;

  // Open-Meteo answers in the time zone it was asked for, which is the resort's
  const tz = data.det.timezone || TZ;
  const nowKey = localKey(new Date(), tz);
  const today = dateOf(nowKey);
  const snowLevel = expandNws(data.nws?.snowLevel, { scale: 3.28084, tz });
  const nwsSnow = expandNws(data.nws?.snowfallAmount, { spread: true, scale: 1 / 25.4, tz });

  // Ensemble members: precipitation_member07_ncep_gefs025 etc.; the control run has no member tag.
  const members = [];
  const eh = data.ens?.hourly;
  if (eh) {
    for (const e of ENSEMBLES) {
      for (const k of Object.keys(eh)) {
        if (!k.startsWith('precipitation') || !k.endsWith(e.suffix)) continue;
        const tk = 'temperature_2m' + k.slice('precipitation'.length);
        if (eh[tk]) members.push({ ens: e, p: eh[k], t: eh[tk] });
      }
    }
  }
  const ensIndex = eh ? Object.fromEntries(eh.time.map((t, i) => [t, i])) : {};
  const nowIdx = Math.max(0, det.time.indexOf(nowKey));
  const windFactor = data.corrections?.wind?.active ? data.corrections.wind : null;
  const roll = data.corrections?.temperature?.bias || null;
  // Measured snow-to-water ratios (Utah resorts; Palisades Tahoe has none yet and keeps Kuchera)
  const table = calib?.snow_ratio || null;
  // Hours already measured on Alta's mid-mountain plot (9,662 ft) count what fell, for every model,
  // ensemble run and NWS alike, so a day under way is what fell so far plus the forecast for the
  // rest. Open-Meteo's hours and Alta's both end at their time.
  const measured = {};
  for (const o of data.report?.hourly || []) if (o.t <= nowKey && o.snow != null && o.water != null) measured[o.t] = o;

  // Storm direction per calendar day: speed-weighted mean 700 mb wind across the models that
  // have it (NBM doesn't), the same daily measure the calibration used
  const flowAcc = {};
  det.time.forEach((t, i) => {
    for (const m of MODELS) {
      const wd = det[`wind_direction_700hPa_${m.id}`]?.[i], ws = det[`wind_speed_700hPa_${m.id}`]?.[i];
      if (wd == null || ws == null) continue;
      const a = flowAcc[dateOf(t)] ||= [0, 0];
      a[0] += ws * Math.sin(wd * Math.PI / 180); a[1] += ws * Math.cos(wd * Math.PI / 180);
    }
  });
  const flowDeg = Object.fromEntries(Object.entries(flowAcc).map(([d, [x, y]]) => [d, (Math.atan2(x, y) * 180 / Math.PI + 360) % 360]));

  const hours = det.time.map((t, i) => {
    const lead = leadOf(i - nowIdx);
    const obs = measured[t];
    const weights = weightsAt(calib, lead);
    const sector = flowSector(flowDeg[dateOf(t)]);
    const per = {};
    for (const m of MODELS) {
      const g = v => det[`${v}_${m.id}`]?.[i] ?? null;
      const bias = tempBiasAt(calib, roll, m.id, lead, t, (det[`precipitation_${m.id}`]?.[i] ?? 0) >= 0.01);
      const x = {
        water: g('precipitation'), tempRaw: g('temperature_2m'), temp700F: g('temperature_700hPa'),
        app: g('apparent_temperature'), rh: g('relative_humidity_2m'), ws: g('wind_speed_10m'),
        wd: g('wind_direction_10m'), wg: g('wind_gusts_10m'), cc: g('cloud_cover'),
        fz: g('freezing_level_height') == null ? null : g('freezing_level_height') * M2FT,
      };
      x.tempF = x.tempRaw == null ? null : x.tempRaw + bias;
      if (x.app != null) x.app += bias;
      x.k = factorAt(calib, m.id, lead) * directionAt(calib, m.id, sector);
      x.res = SNOW.hour(x, x.k, table);
      if (obs && x.res) x.res = { ...x.res, snow: obs.snow, water: obs.water };
      per[m.id] = x;
    }
    const pick = f => Object.fromEntries(MODELS.map(m => [m.id, f(per[m.id])]));
    const detSnow = SNOW.blend(pick(x => x.res?.snow), weights);
    let snow = detSnow;
    let water = SNOW.blend(pick(x => x.res?.water), weights);
    const wet = Object.fromEntries(MODELS.map(m => [m.id, per[m.id].res && per[m.id].res.water > 0.002 ? per[m.id].res.slr : null]));
    const frac = SNOW.blend(pick(x => x.res?.frac), weights);

    const ei = ensIndex[t];
    // From day 5 a single run is too noisy to lean on: its correction factor grows (GFS ×1.9–5,
    // ECMWF ×2.9 at Alta), so one run's extreme storm became 30"+ days the ensembles didn't back.
    // Snow and water come from the average of all ensemble runs instead, each corrected the same
    // way as the "likely range" below (hours where no run reports anything count as dry, never as
    // a single-run fallback)
    if (i - nowIdx >= (ENSEMBLE_FROM_DAY - 1) * 24 && members.length) {
      let s = 0, w = 0;
      for (const mb of members) {
        if (ei == null || mb.p[ei] == null || mb.t[ei] == null) continue;
        const ml = Math.min(lead, mb.ens.maxLead);
        const r = SNOW.hour({ water: mb.p[ei], tempF: mb.t[ei] + tempBiasAt(calib, roll, mb.ens.parent, ml, t, mb.p[ei] >= 0.01) },
          factorAt(calib, mb.ens.parent, ml) * directionAt(calib, mb.ens.parent, sector), table);
        s += r.snow; w += r.water;
      }
      snow = s / members.length; water = w / members.length;
    }

    // The same hour run TEMP_SPREAD_F warmer and colder, as a share of the blend's snow, applied to
    // the snow shown (the ensemble average from day 5)
    const shifted = dT => SNOW.blend(pick(x => x.res ? SNOW.hour({ ...x, tempF: x.tempF + dT }, x.k, table).snow : null), weights);
    const kWarm = !obs && detSnow > 0.001 ? shifted(TEMP_SPREAD_F) / detSnow : 1;
    const kCold = !obs && detSnow > 0.001 ? shifted(-TEMP_SPREAD_F) / detSnow : 1;

    // Ensemble chance of 0.01"+ in the 3 hours centred on this one
    let chance = null;
    if (ei != null && members.length) {
      let wetN = 0, n = 0;
      for (const mb of members) {
        const a = [mb.p[ei - 1], mb.p[ei], mb.p[ei + 1]].filter(v => v != null);
        if (!a.length) continue;
        n++; if (a.reduce((s, v) => s + v, 0) >= 0.01) wetN++;
      }
      chance = n ? 100 * wetN / n : null;
    }

    const wsRaw = SNOW.blend(pick(x => x.ws), weights), wgRaw = SNOW.blend(pick(x => x.wg), weights);
    return {
      t, lead, sector, per, snow, water, frac,
      snowWarm: snow == null ? null : snow * kWarm, snowCold: snow == null ? null : snow * kCold,
      slr: !obs && snow > 0.02 ? SNOW.blend(wet, weights) : null,
      measured: !!obs,
      tempF: SNOW.blend(pick(x => x.tempF), weights),
      tempRaw: SNOW.blend(pick(x => x.tempRaw), weights),
      app: SNOW.blend(pick(x => x.app), weights),
      rh: SNOW.blend(pick(x => x.rh), weights),
      wsRaw, wgRaw,
      ws: wsRaw == null ? null : wsRaw * (windFactor?.speed ?? 1),
      wd: SNOW.blendDirection(pick(x => x.wd), weights),
      wg: wgRaw == null ? null : wgRaw * (windFactor?.gust ?? 1),
      cc: SNOW.blend(pick(x => x.cc), weights),
      fz: SNOW.blend(pick(x => x.fz), weights),
      snowLevel: snowLevel[t] ?? null,
      nwsSnow: obs ? obs.snow : nwsSnow[t] ?? null,
      chance,
    };
  });

  // Share of the water that falls as snow, weighted by how much falls each hour (null when dry)
  const wetFrac = hs => {
    let w = 0, s = 0;
    for (const h of hs) if (h.water > 0 && h.frac != null) { w += h.water; s += h.water * h.frac; }
    return w >= 0.005 ? s / w : null;
  };

  // Per-member snow by ski day and by 12-hour period
  const memberDay = members.map(() => ({}));
  const memberPeriod = members.map(() => ({}));
  const memberPeriodWater = members.map(() => ({}));
  if (eh) {
    const ensNow = Math.max(0, eh.time.indexOf(nowKey));
    eh.time.forEach((t, i) => {
      const day = skiDay(t), per = periodOf(t), lead = leadOf(i - ensNow);
      members.forEach((mb, j) => {
        const obs = measured[t];
        const w = obs ? obs.water : mb.p[i], tf = mb.t[i];
        if (w == null || tf == null) return;
        const ml = Math.min(lead, mb.ens.maxLead);
        const s = obs ? obs.snow : SNOW.hour({ water: w, tempF: tf + tempBiasAt(calib, roll, mb.ens.parent, ml, t, w >= 0.01) },
          factorAt(calib, mb.ens.parent, ml) * directionAt(calib, mb.ens.parent, flowSector(flowDeg[dateOf(t)])), table).snow;
        memberDay[j][day] = (memberDay[j][day] || 0) + s;
        memberPeriod[j][per] = (memberPeriod[j][per] || 0) + s;
        memberPeriodWater[j][per] = (memberPeriodWater[j][per] || 0) + w;
      });
    });
  }
  const spread = (byMember, key) => {
    const v = byMember.map(m => m[key]).filter(x => x != null).sort((a, b) => a - b);
    if (v.length < 10) return null;
    return {
      n: v.length, p10: SNOW.quantile(v, 0.1), p25: SNOW.quantile(v, 0.25), p50: SNOW.quantile(v, 0.5),
      p75: SNOW.quantile(v, 0.75), p90: SNOW.quantile(v, 0.9),
      pPowder: 100 * v.filter(x => x >= POWDER_IN).length / v.length,
      pInch: 100 * v.filter(x => x >= 1).length / v.length,
    };
  };

  // Days
  const days = [];
  const memberRun = members.map(() => 0);
  for (let d = 0; d < DAYS; d++) {
    const date = addDays(today, d);
    const hs = hours.filter(h => skiDay(h.t) === date);
    const sum = f => hs.reduce((s, h) => s + (f(h) || 0), 0);
    const covered = f => hs.some(h => f(h) != null);
    const byModel = Object.fromEntries(MODELS.map(m => [m.id,
      covered(h => h.per[m.id].res) ? sum(h => h.per[m.id].res?.snow) : null]));
    const rawWater = Object.fromEntries(MODELS.map(m => [m.id,
      covered(h => h.per[m.id].water) ? sum(h => h.per[m.id].water) : null]));
    // Running total per ensemble run, so the chart's band is a real cumulative range
    const runs = [];
    memberDay.forEach((md, j) => { if (md[date] != null) { memberRun[j] += md[date]; runs.push(memberRun[j]); } });
    runs.sort((a, c) => a - c);
    days.push({
      cum: runs.length >= 10 ? { p10: SNOW.quantile(runs, 0.1), p90: SNOW.quantile(runs, 0.9) } : null,
      date, snow: covered(h => h.snow) ? sum(h => h.snow) : null, water: covered(h => h.water) ? sum(h => h.water) : null,
      snowWarm: covered(h => h.snowWarm) ? sum(h => h.snowWarm) : null, snowCold: covered(h => h.snowCold) ? sum(h => h.snowCold) : null,
      frac: wetFrac(hs),
      byModel, rawWater, sector: flowSector(flowDeg[date]),
      nws: covered(h => h.nwsSnow) && hs.filter(h => h.nwsSnow != null).length >= 18 ? sum(h => h.nwsSnow) : null,
      ens: spread(memberDay, date),
    });
  }

  // 12-hour periods, starting with the one we're in
  const periods = [];
  const firstPer = periodOf(nowKey);
  const perKeys = [...new Set(hours.map(h => periodOf(h.t)))];
  for (const pk of perKeys.slice(perKeys.indexOf(firstPer), perKeys.indexOf(firstPer) + DAYS * 2)) {
    const hs = hours.filter(h => periodOf(h.t) === pk);
    if (hs.length < 6) continue;
    const vals = f => hs.map(f).filter(v => v != null);
    const mean = f => { const v = vals(f); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
    const isDay = pk.endsWith('D');
    const temps = vals(h => h.tempF), apps = vals(h => h.app);
    const snow = vals(h => h.snow).reduce((a, b) => a + b, 0);
    const snowWarm = vals(h => h.snowWarm).reduce((a, b) => a + b, 0), snowCold = vals(h => h.snowCold).reduce((a, b) => a + b, 0);
    const water = vals(h => h.water).reduce((a, b) => a + b, 0);
    let chance = null;
    if (members.length) {
      const w = memberPeriodWater.map(m => m[pk]).filter(v => v != null);
      if (w.length >= 10) chance = 100 * w.filter(v => v >= 0.01).length / w.length;
    }
    const slrHours = hs.filter(h => h.slr != null && h.snow > 0.02);
    periods.push({
      key: pk, date: pk.slice(0, 10), isDay,
      tempF: temps.length ? (isDay ? Math.max(...temps) : Math.min(...temps)) : null,
      app: apps.length ? (isDay ? Math.max(...apps) : Math.min(...apps)) : null,
      snow, water, snowWarm, snowCold, frac: wetFrac(hs), chance,
      slr: slrHours.length ? slrHours.reduce((s, h) => s + h.slr * h.snow, 0) / slrHours.reduce((s, h) => s + h.snow, 0) : null,
      snowLevel: mean(h => h.snowLevel), fz: mean(h => h.fz),
      rh: mean(h => h.rh), ws: mean(h => h.ws), wd: SNOW.blendDirection(Object.fromEntries(hs.map((h, i) => [i, h.wd])), Object.fromEntries(hs.map((h, i) => [i, h.ws || 0.1]))),
      wg: vals(h => h.wg).length ? Math.max(...vals(h => h.wg)) : null, cc: mean(h => h.cc),
      ens: spread(memberPeriod, pk),
    });
  }

  return {
    hours: hours.filter(h => dateOf(h.t) >= today && dateOf(h.t) < addDays(today, DAYS)), allHours: hours,
    days, periods, nowKey, today, calib, windFactor, memberCount: members.length,
  };
}

// When imported as a module (the worker), these become globals as they already are in the browser
Object.assign(globalThis, {
  POINT, ATWATER, loadSpots, loadResorts, resortById, nwsGrid, snowDepth, TZ, DAYS, POWDER_IN, ENSEMBLE_FROM_DAY, TEMP_SPREAD_F, MODELS, ENSEMBLES, HOURLY_VARS, leadOf, tempBiasAt, rollingTempBias, mstOf, flowSector,
  localKey, dateOf, hourOf, addDays, dow, dom, skiDay, getJSON, omQuery, getForecast, fetchAll, build,
});

/* ---------- the past 10 days at a spot: what fell, and how warm it got ----------
   Open-Meteo's record of the last days (its models' analysis, past_days) for the spot's point and
   height, turned into snow with the same rules as the forecast (SNOW.hour: rain/snow split by
   temperature, Kuchera ratio) and summed by ski day, 6 pm to 6 pm, like the forecast's days.
   Highs and lows are for the calendar day. Kept 3 hours (shr.<id>-history-v1). Oldest day first. */
const HISTORY_DAYS = 10;
async function pastWeather(r) {
  const key = `shr.${r.id}-history-v1`;
  try { const c = JSON.parse(localStorage.getItem(key)); if (c && Date.now() - c.at < 3 * 3600e3) return c.days; } catch { }
  const tz = r.tz || TZ;
  const q = omQuery({ past_days: HISTORY_DAYS, forecast_days: 1, hourly: 'precipitation,temperature_2m,temperature_700hPa' }, { ...r.point, tz });
  const j = await getJSON(`https://api.open-meteo.com/v1/forecast?${q}`, 20000);
  const h = j.hourly, today = localKey(new Date(), tz).slice(0, 10);
  const skiDay = t => +t.slice(11, 13) >= 18 ? addDays(t.slice(0, 10), 1) : t.slice(0, 10);
  const days = Array.from({ length: HISTORY_DAYS }, (_, i) => addDays(today, i - HISTORY_DAYS)).map(date => {
    let snow = 0, water = 0, snowWater = 0, n = 0;
    const temps = [];
    h.time.forEach((t, i) => {
      if (t.slice(0, 10) === date && h.temperature_2m[i] != null) temps.push(h.temperature_2m[i]);
      if (skiDay(t) !== date) return;
      const x = SNOW.hour({ water: h.precipitation[i], tempF: h.temperature_2m[i], temp700F: h.temperature_700hPa?.[i] }, 1, null);
      if (!x) return;
      n++; snow += x.snow; water += x.water; snowWater += x.water * x.frac;
    });
    return n < 18 ? { date, snow: null } : { date, snow, water, frac: water > 0.005 ? snowWater / water : null,
      hi: temps.length ? Math.max(...temps) : null, lo: temps.length ? Math.min(...temps) : null };
  });
  try { localStorage.setItem(key, JSON.stringify({ at: Date.now(), days })); } catch { }
  return days;
}
