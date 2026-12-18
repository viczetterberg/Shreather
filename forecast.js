// Resort snow forecast page (forecast.html?r=alta|snowbird|brighton|solitude): renders the summary,
// day/night, cams, hourly, model and observed views. Data and maths come from forecast-data.js.

// ---------- shared bits ----------
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r0 = v => v == null ? '–' : Math.round(v).toString();
const in2 = v => v == null ? '–' : v.toFixed(2);
const isPowder = v => v != null && v >= POWDER_IN - 0.5;
const ft = v => Math.round(v).toLocaleString('en-US');
const RESORT_ID = new URLSearchParams(location.search).get('r') || 'alta';
let R = null;   // this page's resort, from data/resorts.json
const wind = (dir, spd) => spd == null ? '–' : `${SNOW.compass(dir)}${Math.round(spd)}`;
// Colour ramp for precip chance and snow cells (one hue, light to dark)
const chanceBg = c => c == null || c < 5 ? '' : `background: color-mix(in oklab, var(--s1) ${Math.round(c * 0.55)}%, transparent)`;

// ---------- renderers ----------
// Next 15 days (snowbars.js)
// Before today, off screen to the left (swipe right to see): the resort's measured days where it has
// them (Alta's plot, SNOTEL), else the past 10 days from Open-Meteo's record (pastWeather)
let lastSummary = null, pastWx = null;
function renderSummary(b, res) {
  lastSummary = [b, res];
  const measured = pastDays(res, b), past = measured.length ? measured : pastWx || [];
  $('summary').innerHTML = next15(b, past);
  $('legend').innerHTML = snowLegend() + (past.length ? `<div class="past-note">← Swipe right for the past ${past.length} days: ${measured.length ? 'measured snow (SNOTEL)' : 'model record (Open-Meteo), snow, rain and the day\'s high/low'}</div>` : '');
  document.querySelector('#s-summary h2').textContent = past.length ? `Past ${past.length} & next 15 days` : 'Next 15 days';
  fitStrips();
}
async function loadHistory() {
  try { pastWx = await pastWeather(R); } catch { return; }
  if (lastSummary && !pastDays(lastSummary[1], lastSummary[0]).length) renderSummary(...lastSummary);
}

// Day & night as a table you swipe sideways, one column per 12 hours under its date, with the row
// names pinned on the left: the snow as a bar under its likely range, what decides it, then
// weather, temperature and wind
function renderPeriods(b) {
  const ps = b.periods;
  const max = Math.max(2, ...ps.map(p => p.snow || 0));
  const lvl = p => p.snowLevel != null ? ft(Math.round(p.snowLevel / 100) * 100)
    : p.fz != null ? `<span title="Freezing level (models); NWS snow level runs out after ~7 days">${ft(Math.round(p.fz / 100) * 100)}<sup>FzL</sup></span>` : '–';
  const d0 = i => i === 0 || ps[i - 1].date !== ps[i].date ? ' class="d0"' : '';   // first column of a day draws the day's line
  const row = (label, unit, f, cls = '') => `<tr${cls ? ` class="${cls}"` : ''}><th scope="row">${label}${unit ? ` <small>${unit}</small>` : ''}</th>${ps.map((p, i) => `<td${d0(i)}>${f(p)}</td>`).join('')}</tr>`;
  const snow = p => {
    const type = precipType(p), rain = type === 'rain' && (p.water || 0) >= 0.01;
    const hi = likelyRange(p)?.[1] ?? p.snow ?? 0, cls = rain ? 'rain' : snowClass(p);
    const txt = rain ? 'Rain' : hi >= 0.5 ? rangeText(p) : (p.snow || 0) > 0.05 ? 'T' : '0';
    return `<div class="dn-snow"><span class="${hi >= 0.5 || rain ? 'c-' + cls : 'zero'}" title="${PTYPE_NAME[type]}">${txt}</span><i class="t-${cls}" style="height:${rain ? 0 : Math.min(100, 100 * (p.snow || 0) / max)}%"></i></div>`;
  };
  const days = [];
  ps.forEach(p => { const g = days.at(-1); if (g && g.date === p.date) g.n++; else days.push({ date: p.date, n: 1 }); });
  $('periods').innerHTML = `<div class="dn-wrap"><table class="dn">
    <thead><tr><th></th>${days.map(g => `<th colspan="${g.n}" class="d0">${g.date === b.today ? 'Today' : `${dow(g.date)} <b>${dom(g.date)}</b>`}</th>`).join('')}</tr>
      <tr class="pn"><th></th>${ps.map((p, i) => `<th${d0(i)}>${p.isDay ? 'Day' : 'Night'}</th>`).join('')}</tr></thead>
    <tbody>
      ${row('Snow', 'in', snow, 'snowrow')}
      ${row('Ratio', '', p => p.slr ? `${Math.round(p.slr)}:1` : '–')}
      ${row('Snow level', 'ft', lvl)}
      ${row('Chance', '%', p => p.chance == null ? '–' : Math.round(p.chance))}
      ${row('Water', 'in', p => in2(p.water))}
      ${row('Weather', '', p => wxIcon(p) || '', 'sec')}
      ${row('Temp', '°F', p => `<b>${r0(p.tempF)}</b>`)}
      ${row('Feels like', '°F', p => r0(p.app))}
      ${row('Wind', 'mph', p => wind(p.wd, p.ws), 'sec')}
      ${row('Gusts', 'mph', p => r0(p.wg))}
    </tbody></table></div>`;
}

// Hourly: one day at a time (chips pick the day; Today is the next 24 hours). Its snow, high, low
// and top gust up top, then the hours as columns you swipe through: weather, a temperature line,
// snow bars, wind (arrow, speed, gust), chance and snow level. Row names stay pinned on the left.
let hourlyDay = null;
const HX_W = 46;   // px per hour column
function renderHourly(b) {
  const days = b.days.map(d => d.date);
  if (!hourlyDay || !days.includes(hourlyDay)) hourlyDay = b.today;
  $('jump').innerHTML = days.map(d => `<button role="tab" data-day="${d}" aria-selected="${d === hourlyDay}">${d === b.today ? 'Today' : dow(d) + ' ' + dom(d)}</button>`).join('');
  $('hourly-day').textContent = hourlyDay === b.today ? 'Next 24 h' : `${dow(hourlyDay)} ${dom(hourlyDay)}`;
  const hs = hourlyDay === b.today ? b.hours.filter(h => h.t >= b.nowKey).slice(0, 24) : b.hours.filter(h => dateOf(h.t) === hourlyDay);
  if (!hs.length) { $('hourly').innerHTML = '<p class="muted">No hourly data for this day.</p>'; centreJump(); return; }

  const temps = hs.map(h => h.tempF).filter(v => v != null), gusts = hs.map(h => h.wg).filter(v => v != null);
  const snowTot = hs.reduce((s, h) => s + (h.snow || 0), 0);
  const tile = (v, l, cls = '') => `<div${cls ? ` class="${cls}"` : ''}><b>${v}</b><span>${l}</span></div>`;
  const top = `<div class="nx-tiles hx-tiles">${tile(snowTot >= 0.05 ? `${snowTot < 0.95 ? snowTot.toFixed(1) : Math.round(snowTot)}"` : '0"', 'Snow', snowTot >= POWDER_IN - 0.5 ? 'pow' : 'snow')}${temps.length ? tile(`${Math.round(Math.max(...temps))}°`, 'High', 'hi') + tile(`${Math.round(Math.min(...temps))}°`, 'Low', 'lo') : ''}${gusts.length ? tile(Math.round(Math.max(...gusts)), 'Gusts', 'gust') : ''}</div>`;

  const n = hs.length, W = n * HX_W, cx = i => i * HX_W + HX_W / 2;
  const cols = f => hs.map((h, i) => `<div class="hx-c">${f(h, i)}</div>`).join('');
  const row = (title, cls, body) => `<div class="hx-t">${title}</div><div class="hx-r ${cls}">${body}</div>`;

  // temperature: a line through every hour, warm colour above freezing and cold below
  const tv = hs.map(h => h.tempF);
  const known = tv.filter(v => v != null);
  let tempRow = '';
  if (known.length) {
    const lo = Math.min(...known) - 2, hi = Math.max(...known) + 2, H = 66, T = 18, B = H - 6;
    const y = v => T + (B - T) * (hi - v) / Math.max(1, hi - lo);
    const pts = tv.map((v, i) => v == null ? null : [cx(i), y(v)]);
    let d = '', pen = false;
    pts.forEach(p => { if (!p) { pen = false; return; } d += `${pen ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`; pen = true; });
    const fz = y(32), off = Math.max(0, Math.min(1, (fz - T) / (B - T)));
    tempRow = `<svg class="hx-temp" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">
      <defs><linearGradient id="hx-tg" gradientUnits="userSpaceOnUse" x1="0" y1="${T}" x2="0" y2="${B}"><stop offset="0" stop-color="#ffb067"/><stop offset="${off}" stop-color="#ffb067"/><stop offset="${off}" stop-color="#7cc0ff"/><stop offset="1" stop-color="#7cc0ff"/></linearGradient></defs>
      ${lo < 32 && hi > 32 ? `<line x1="0" x2="${W}" y1="${fz}" y2="${fz}" class="fz"/>` : ''}
      <path d="${d}" class="tl-line"/>
      ${pts.map((p, i) => p ? `<circle cx="${p[0]}" cy="${p[1].toFixed(1)}" r="2.6" class="${tv[i] > 32 ? 'w' : 'c'}"/><text x="${p[0]}" y="${(p[1] - 7).toFixed(1)}">${Math.round(tv[i])}°</text>` : '').join('')}
    </svg>`;
  }

  // snow: bars to the day's biggest hour (at least 0.3" tall), rain as green
  const smax = Math.max(0.3, ...hs.map(h => h.snow || 0));
  const snowCell = h => {
    const v = h.snow || 0, type = precipType(h), rain = type === 'rain' && (h.water || 0) >= 0.01;
    const lab = rain && v < 0.05 ? 'R' : v >= 0.05 ? v.toFixed(1) : '';
    return `<span class="${lab ? '' : 'zero'}">${lab || '·'}</span><i class="t-${rain ? 'rain' : snowClass(h)}" style="height:${rain && v < 0.05 ? 12 : v >= 0.05 ? Math.max(8, 100 * v / smax) : 0}%"></i>`;
  };
  // wind: arrow pointing where it blows, speed, gust; a red-flag speed (avalanche.js FLAGS) lights up
  const windCell = h => h.ws == null ? '–' : `<i style="transform:rotate(${(h.wd ?? 0) + 180}deg)"${h.wd == null ? ' hidden' : ''}>${ICON.arrow}</i><b>${Math.round(h.ws)}</b><small>${h.wg != null ? 'g' + Math.round(h.wg) : ''}</small>`;
  const hasLvl = hs.some(h => h.snowLevel != null);
  const lvlCell = h => { const v = hasLvl ? h.snowLevel : h.fz; return v == null ? '–' : `${(Math.round(v / 100) / 10).toFixed(1)}k`; };

  $('hourly').innerHTML = top + `<div class="st-scroll hx"><div class="hx-track" style="width:${W}px">
    <div class="hx-r hx-time">${cols((h, i) => i === 0 && h.t === b.nowKey ? '<b>Now</b>' : hourOf(h.t) === 0 && i ? `<b>${dow(dateOf(h.t))}</b>` : hourLabel(hourOf(h.t)))}</div>
    <div class="hx-r hx-wx">${cols(h => wxIcon({ ...h, isDay: hourOf(h.t) >= 7 && hourOf(h.t) < 19 }) || '')}</div>
    ${tempRow ? row('Temp °F', 'hx-tr', tempRow) : ''}
    ${row('Snow in', 'hx-snow', cols(snowCell))}
    ${row('Wind mph', 'hx-wind', hs.map(h => `<div class="hx-c${(h.ws || 0) >= FLAGS.windMph ? ' hot' : ''}">${windCell(h)}</div>`).join(''))}
    ${row('Chance %', 'hx-pc', cols(h => h.chance == null ? '–' : `<span style="${chanceBg(h.chance)}">${Math.round(h.chance)}</span>`))}
    ${row(hasLvl ? 'Snow level ft' : 'Freezing level ft', 'hx-lvl', cols(lvlCell))}
  </div></div>`;
  $('hourly').querySelector('.hx').scrollLeft = 0;
  fitStrips();
  centreJump();
}
// Centre the chosen day in the picker by scrolling the picker sideways only; scrollIntoView
// also scrolled the page. Runs again when the Hourly tab opens (a hidden picker has no width)
function centreJump() {
  const jump = $('jump'), sel = jump.querySelector('[aria-selected="true"]');
  if (sel) { const r = sel.getBoundingClientRect(), jr = jump.getBoundingClientRect(); jump.scrollLeft += r.left - jr.left - (jr.width - r.width) / 2; }
}

function renderModels(b) {
  const lastDay = b.days.length;
  const rows = MODELS.map(m => {
    const vals = b.days.map(d => d.byModel[m.id]);
    const tot = vals.reduce((s, v) => s + (v || 0), 0);
    const ends = vals.findIndex(v => v == null);
    return `<tr><th><i class="key" style="background:${m.color}"></i>${m.name}</th>
      ${vals.map(v => `<td class="${isPowder(v) ? 'pw' : ''}">${v == null ? '<span class="muted">·</span>' : v < 0.05 ? '0' : v.toFixed(1)}</td>`).join('')}
      <td class="tot">${Math.round(tot)}"${ends >= 0 ? `<small> to day ${ends}</small>` : ''}</td></tr>`;
  });
  const nwsTot = b.days.reduce((s, d) => s + (d.nws || 0), 0);
  rows.push(`<tr><th><i class="key" style="background:var(--s7)"></i>NWS</th>
    ${b.days.map(d => `<td>${d.nws == null ? '<span class="muted">·</span>' : d.nws < 0.05 ? '0' : d.nws.toFixed(1)}</td>`).join('')}<td class="tot">${Math.round(nwsTot)}"</td></tr>`);
  rows.push(`<tr class="ensrow"><th>Ensemble median</th>
    ${b.days.map(d => `<td>${d.ens ? d.ens.p50.toFixed(1) : '·'}</td>`).join('')}<td class="tot">${Math.round(b.days.reduce((s, d) => s + (d.ens?.p50 || 0), 0))}"</td></tr>`);
  rows.push(`<tr class="ensrow"><th>Storm flow</th>${b.days.map(d => `<td>${d.sector ? (d.sector === 'other' ? '·' : d.sector) : '·'}</td>`).join('')}<td></td></tr>`);
  rows.push(`<tr class="blendrow"><th>${esc(R.name)} blend</th>${b.days.map(d => `<td class="${isPowder(d.snow) ? 'pw' : ''}">${d.snow == null ? '·' : d.snow.toFixed(1)}</td>`).join('')}
    <td class="tot">${Math.round(b.days.reduce((s, d) => s + (d.snow || 0), 0))}"</td></tr>`);
  $('models').innerHTML = `<table class="mtable"><thead><tr><th>Snow by day</th>
    ${b.days.map(d => `<th>${dow(d.date)[0]}<small>${dom(d.date)}</small></th>`).join('')}<th>${lastDay} days</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
  renderCumulative(b);
}

// Redraw the models chart when its width changes (turning the phone, resizing the window)
let cumB = null;
if ('ResizeObserver' in window) { let w0 = 0; new ResizeObserver(([e]) => { const w = Math.round(e.contentRect.width); if (cumB && Math.abs(w - w0) > 2) { w0 = w; renderCumulative(cumB); } }).observe($('cumulative')); }
function renderCumulative(b) {
  cumB = b;
  const W = Math.max(280, Math.round($('cumulative').clientWidth) || 720), H = W < 500 ? 210 : 240, L = 34, R = 76, T = 12, B = 26;
  const n = b.days.length;
  const every = Math.max(2, Math.ceil(26 / ((W - L - R) / n)));   // a day label every 2nd or 3rd day, never touching
  const series = MODELS.map(m => {
    let s = 0; const pts = [];
    b.days.forEach((d, i) => { if (d.byModel[m.id] == null) return; s += d.byModel[m.id]; pts.push([i + 1, s]); });
    return { ...m, pts: [[0, 0], ...pts] };
  });
  let bs = 0; const blend = [[0, 0], ...b.days.map((d, i) => [i + 1, bs += d.snow || 0])];
  // Ensemble band: 10th–90th percentile of each run's running total
  const band = [[0, 0, 0], ...b.days.map((d, i) => d.cum && [i + 1, d.cum.p10, d.cum.p90]).filter(Boolean)];
  const hi = band.at(-1)[2];
  const ymax = Math.max(6, ...series.flatMap(s => s.pts.map(p => p[1])), bs, hi) * 1.08;
  const x = i => L + (W - L - R) * i / n, y = v => T + (H - T - B) * (1 - v / ymax);
  const path = pts => pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
  const step = ymax > 60 ? 20 : ymax > 30 ? 10 : 5;
  const grid = []; for (let v = 0; v <= ymax; v += step) grid.push(v);
  const bandPath = band.length > 1 ? `M${band.map(p => `${x(p[0])},${y(p[2])}`).join('L')}L${band.slice().reverse().map(p => `${x(p[0])},${y(p[1])}`).join('L')}Z` : '';
  // Labels in a column at the right edge, level with each line's end and nudged apart so they don't collide
  // (NBM stops a few days early, so a label at its own end would sit on the other lines)
  const ends = [...series.map(s => ({ name: s.name, color: s.color, v: s.pts.at(-1)[1], i: s.pts.at(-1)[0] })), { name: 'Blend', color: 'var(--text)', v: bs, i: n }]
    .sort((a, b2) => b2.v - a.v);
  let lastY = -Infinity;
  ends.forEach(e => { e.y = Math.max(y(e.v), lastY + 13); lastY = e.y; });
  $('cumulative').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Cumulative snow by model over ${n} days">
    ${grid.map(v => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 6}" y="${y(v) + 3}" class="ax" text-anchor="end">${v}"</text>`).join('')}
    ${b.days.map((d, i) => (i % every === 0) ? `<text x="${x(i + 0.5)}" y="${H - 8}" class="ax" text-anchor="middle">${dow(d.date)[0]}${dom(d.date)}</text>` : '').join('')}
    ${bandPath ? `<path d="${bandPath}" class="band"/>` : ''}
    ${series.map(s => `<path d="${path(s.pts)}" fill="none" stroke="${s.color}" stroke-width="2"/>`).join('')}
    <path d="${path(blend)}" fill="none" stroke="var(--text)" stroke-width="3"/>
    ${ends.map(e => `<text x="${W - R + 6}" y="${e.y + 4}" class="lbl" fill="${e.color}">${e.name} ${Math.round(e.v)}"</text>`).join('')}
    <line id="cross" x1="0" x2="0" y1="${T}" y2="${H - B}" class="cross" visibility="hidden"/>
    <rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent" id="cum-hit"/>
  </svg>`;
  const svg = $('cumulative').querySelector('svg'), cross = svg.querySelector('#cross');
  svg.querySelector('#cum-hit').addEventListener('pointermove', ev => {
    const pt = svg.createSVGPoint(); pt.x = ev.clientX; pt.y = ev.clientY;
    const p = pt.matrixTransform(svg.getScreenCTM().inverse());
    const i = Math.max(1, Math.min(n, Math.round((p.x - L) / ((W - L - R) / n))));
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
    const d = b.days[i - 1];
    const at = s => { const q = s.pts.find(pp => pp[0] === i); return q ? Math.round(q[1]) + '"' : '–'; };
    const bd = band.find(q => q[0] === i);
    showTip(ev, `<b>Through ${dow(d.date)} ${dom(d.date)}</b><br>Blend ${Math.round(blend[i][1])}"<br>${series.map(s => `<span style="color:${s.color}">■</span> ${s.name} ${at(s)}`).join('<br>')}${bd ? `<br><span class="muted">Ensemble 10–90% ${Math.round(bd[1])}–${Math.round(bd[2])}"</span>` : ''}`);
  });
  svg.querySelector('#cum-hit').addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); hideTip(); });
}

function renderObserved(data) {
  const el = $('observed');
  const d = data.snotel?.[0]?.data;
  if (!d) {
    // No SNOTEL station here: NOAA's snow analysis for the depth on the ground
    el.innerHTML = '<div class="obs-tiles"><div class="tile"><b id="nohrsc">…</b><span>Snow depth (NOAA analysis)</span></div></div><p class="muted small">NOHRSC National Snow Analysis: observed and modelled at 1 km. It may not match the snow on the trail.</p>';
    snowDepth(R.point).then(v => { const b = $('nohrsc'); if (b) b.textContent = v == null ? '–' : v + '"'; }).catch(() => { const b = $('nohrsc'); if (b) b.textContent = '–'; });
    return;
  }
  const series = code => (d.find(e => e.stationElement.elementCode === code)?.values || []);
  const depth = series('SNWD'), swe = series('WTEQ'), prec = series('PREC'), tobs = series('TOBS');
  const byDate = arr => Object.fromEntries(arr.map(v => [v.date.slice(0, 10), v.value]));
  const D = byDate(depth), P = byDate(prec), T = byDate(tobs), S = byDate(swe);
  const dates = Object.keys(D).sort();
  const daily = dates.slice(1).map((dt, i) => {
    const prev = dates[i];
    const dd = D[dt] != null && D[prev] != null ? D[dt] - D[prev] : null;
    const pw = P[dt] != null && P[prev] != null ? P[dt] - P[prev] : null;
    return { date: dt, depth: D[dt], gain: dd != null && dd > 0 ? dd : 0, change: dd, water: pw != null && pw >= 0 && pw < 6 ? pw : null, temp: T[dt] };
  });
  const last = daily.slice(-15);
  const sums = [[0, 5], [5, 10], [10, 15]].map(([a, z]) => last.slice(-z, a ? -a : undefined));
  const latest = daily.at(-1);
  const max = Math.max(4, ...last.map(x => x.gain));
  el.innerHTML = `
    <div class="obs-tiles">
      <div class="tile"><b>${latest?.depth ?? '–'}"</b><span>Snow depth</span></div>
      <div class="tile"><b>${latest?.change == null ? '–' : (latest.change > 0 ? '+' : '') + latest.change + '"'}</b><span>24 h change</span></div>
      <div class="tile"><b>${S[dates.at(-1)] ?? '–'}"</b><span>Snow water</span></div>
      <div class="tile"><b>${P[dates.at(-1)] ?? '–'}"</b><span>Season precip</span></div>
    </div>
    <div class="obs-groups">${['Last 5 days', '6–10 days ago', '11–15 days ago'].map((lbl, i) => {
      const g = sums[i];
      return `<div><span>${lbl}</span><b>${g.reduce((s, x) => s + x.gain, 0)}"</b><small>${g.reduce((s, x) => s + (x.water || 0), 0).toFixed(2)}" water</small></div>`;
    }).join('')}</div>
    <div class="bars obs">${last.map(x => `<div class="bar" data-tip="${esc(`${dow(x.date)} ${dom(x.date)}: depth ${x.depth ?? '–'}" (${x.change == null ? '–' : (x.change > 0 ? '+' : '') + x.change}") · water ${x.water == null ? '–' : x.water.toFixed(2)}" · ${x.temp ?? '–'}°F`)}">
      <div class="area"><i style="height:${Math.max(2, 100 * x.gain / max)}%">${x.gain ? `<span class="bv">${x.gain}</span>` : ''}</i></div><span class="bd">${dow(x.date)[0]}<br>${dom(x.date)}</span></div>`).join('')}</div>
  `;
}

const NWS_OFFICE = { SLC: 'Salt Lake City', REV: 'Reno', GYX: 'Gray, ME', BTV: 'Burlington', ALY: 'Albany', BOX: 'Boston', BGM: 'Binghamton', BUF: 'Buffalo', CAR: 'Caribou', BOU: 'Boulder', GJT: 'Grand Junction', PUB: 'Pueblo', CTP: 'State College' };
const office = data => (data.grid || R.nws || '').split('/')[0];
function renderNws(data) {
  const al = (data.alerts?.features || []).filter(f => !SNOW_ALERT.test(f.properties.event));   // winter storm alerts are left out
  const until = t => t ? ` <span class="muted">until ${new Date(t).toLocaleString('en-US', { timeZone: R.tz, weekday: 'short', hour: 'numeric', minute: '2-digit' })}</span>` : '';
  $('alerts').innerHTML = al.map(({ properties: a }) => `<details class="alert"><summary><b>${esc(a.event)}</b>${until(a.ends || a.expires)}</summary>${a.description ? `<p>${esc(a.description)}</p>` : ''}<small>${esc(a.senderName || 'NWS')}</small></details>`).join('');
  const afd = data.afd?.productText;
  if (!afd) { $('afd').innerHTML = '<p class="muted">Forecast discussion unavailable.</p>'; return; }
  // Lead with the key messages / synopsis, then the full text
  const m = afd.match(/\.(KEY MESSAGES|SYNOPSIS)\.\.\.([\s\S]*?)(?=\n&&|\n\.[A-Z /]+\.\.\.)/);
  const issued = new Date(data.afd.issuanceTime).toLocaleString('en-US', { timeZone: R.tz, weekday: 'short', hour: 'numeric', minute: '2-digit' });
  $('afd').innerHTML = `${m ? `<p class="afd-lead"><b>${m[1] === 'KEY MESSAGES' ? 'Key messages' : 'Synopsis'}</b> <span class="muted">· NWS ${NWS_OFFICE[office(data)] || office(data)}, ${issued}</span></p><pre>${esc(m[2].trim())}</pre>` : ''}
    <details><summary>Full forecast discussion</summary><pre>${esc(afd)}</pre></details>`;
}


// Weather video (Alta): the channel's newest upload as a still frame that starts YouTube's player
// when tapped
function renderVideo(v) {
  const x = v.videos?.[0];
  $('s-video').hidden = !x;
  if (!x) return;
  const name = new RegExp(`,?\\s*(?:meteorologist\\s+)?${v.name}\\s*$`, 'i');
  $('video-src').textContent = v.name; $('video-src').href = v.url;
  $('video').innerHTML = `<button class="cam vid" data-yt="${esc(x.id)}" aria-label="Play ${esc(x.title)}">
      <img src="https://i.ytimg.com/vi/${esc(x.id)}/hqdefault.jpg" alt="" loading="lazy">
      <span class="cam-play" aria-hidden="true">${ICON.play}</span></button>
    <div class="vid-meta"><b>${esc(x.title.replace(name, ''))}</b></div>`;
}

// Trail map (Alta): pinch or wheel to zoom, drag to pan, double tap to zoom in. Opens zoomed out
// (most of the map's height on screen, centred); it never zooms out past the whole map.
const tm = { s: 0, x: 0, y: 0, min: 0, max: 0, ready: false };
function openMap() {
  const img = $('tm-img');
  if (!img.src) { img.src = R.trailMap.img; img.onload = () => { tm.ready = true; mapFit(true); }; }
  else if (tm.ready) mapFit(false);
}
// Fit limits to the panel; first time (or reset) centre the map at the starting zoom
function mapFit(reset) {
  const box = $('tm-scroll'), W = box.clientWidth, H = box.clientHeight, { w, h } = R.trailMap;
  if (!W || !H) return;
  tm.min = Math.min(W / w, H / h);           // whole map visible
  tm.max = Math.max(1.6, tm.min * 6);
  if (reset || !tm.s) { tm.s = Math.max(tm.min, (H / h) * 0.7); tm.x = (W - w * tm.s) / 2; tm.y = (H - h * tm.s) / 2; }
  mapApply();
}
// Keep the map on screen: centred along a side that fits, edges clamped along one that doesn't
function mapApply() {
  const box = $('tm-scroll'), W = box.clientWidth, H = box.clientHeight, { w, h } = R.trailMap;
  tm.s = Math.min(tm.max, Math.max(tm.min, tm.s));
  const sw = w * tm.s, sh = h * tm.s;
  tm.x = sw <= W ? (W - sw) / 2 : Math.min(0, Math.max(W - sw, tm.x));
  tm.y = sh <= H ? (H - sh) / 2 : Math.min(0, Math.max(H - sh, tm.y));
  $('tm-img').style.transform = `translate3d(${tm.x}px, ${tm.y}px, 0) scale(${tm.s})`;
}
// Zoom by factor k about a point in the panel (px from its top left)
function mapZoomAt(k, px, py) {
  const s0 = tm.s, s1 = Math.min(tm.max, Math.max(tm.min, s0 * k));
  tm.x = px - (px - tm.x) * s1 / s0; tm.y = py - (py - tm.y) * s1 / s0; tm.s = s1;
  mapApply();
}
{
  const box = $('tm-scroll'), pts = new Map();
  let last = null, lastTap = 0, moved = 0;
  const rel = e => { const r = box.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const pair = () => { const [a, b] = [...pts.values()]; return { d: Math.hypot(a[0] - b[0], a[1] - b[1]), m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] }; };
  box.addEventListener('pointerdown', e => {
    if (!tm.ready) return;
    try { box.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    pts.set(e.pointerId, rel(e));
    last = pts.size === 2 ? pair() : null;
    if (pts.size === 1) moved = 0;
  });
  box.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    const prev = pts.get(e.pointerId), cur = rel(e);
    pts.set(e.pointerId, cur);
    if (pts.size === 1) { tm.x += cur[0] - prev[0]; tm.y += cur[1] - prev[1]; moved += Math.hypot(cur[0] - prev[0], cur[1] - prev[1]); mapApply(); }
    else if (pts.size === 2 && last) {
      const now = pair();
      tm.x += now.m[0] - last.m[0]; tm.y += now.m[1] - last.m[1];
      mapZoomAt(now.d / Math.max(1, last.d), now.m[0], now.m[1]);
      last = now; moved = 99;
    }
  });
  const up = e => {
    if (!pts.has(e.pointerId)) return;
    const p = pts.get(e.pointerId);
    pts.delete(e.pointerId);
    last = pts.size === 2 ? pair() : null;
    if (e.type !== 'pointerup' || pts.size || moved > 10) { if (moved > 10) lastTap = 0; return; }
    const t = Date.now();
    if (t - lastTap < 320) { mapZoomAt(tm.s * 2.2 > tm.max ? tm.min / tm.s * 1.0001 : 2.2, p[0], p[1]); lastTap = 0; }
    else lastTap = t;
  };
  box.addEventListener('pointerup', up);
  box.addEventListener('pointercancel', up);
  box.addEventListener('wheel', e => { if (!tm.ready) return; e.preventDefault(); const [x, y] = rel(e); mapZoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025)), x, y); }, { passive: false });
  // Safari's own pinch gesture would zoom the whole page
  ['gesturestart', 'gesturechange'].forEach(t => box.addEventListener(t, e => e.preventDefault()));
  const zb = (k) => () => { const W = box.clientWidth, H = box.clientHeight; mapZoomAt(k, W / 2, H / 2); };
  $('tm-in').addEventListener('click', zb(1.6));
  $('tm-out').addEventListener('click', zb(1 / 1.6));
}
window.addEventListener('resize', () => { if (!$('t-map').hidden && tm.ready) mapFit(false); });

// Extras from the worker: Alta's report (its 24 h snow, on What fell) and the weather video (Alta
// only). Each draws on its own; one that fails leaves its part out.
function loadExtras() {
  renderSocial();
  // (Wasatch's worker added Alta's report and weather videos; Shreather is a static site without one)
}

// UDOT Cottonwoods on Instagram (Alta): Instagram's own profile embed, cut down to its row of newest
// posts. Laid out 360 px wide, the embed's header is 146 px tall and each post 120 px square
// (measured 2026-12-02, steady from 325 to 390 px); the frame is scaled to the card's width.
const IG_W = 360, IG_HEAD = 146, IG_ROW = 120;
function renderSocial() {
  if (!R.instagram) return;
  const box = $('ig-strip');
  $('s-social').hidden = false;
  $('ig-src').href = R.instagram;
  box.innerHTML = `<iframe src="${esc(R.instagram)}embed/" title="UDOT Cottonwoods on Instagram" loading="lazy" scrolling="no"></iframe>`;
  new ResizeObserver(fitSocial).observe(box);
  fitSocial();
}
function fitSocial() {
  const box = $('ig-strip'), f = box.querySelector('iframe'), s = box.clientWidth / IG_W;
  if (!f || !s) return;
  box.style.height = `${Math.round(IG_ROW * s)}px`;
  f.style.transform = `translateY(${-IG_HEAD * s}px) scale(${s})`;
}

// ---------- resort header, opening day, cams ----------
function renderHeader() {
  document.title = `${R.name} · Shreather`;
  $('rname').textContent = R.name;
  $('badge').innerHTML = `<span class="rbadge" aria-hidden="true">${R.state}</span>`;
  // back to the list this spot is in, and the tab bar follows
  const bc = R.kind === 'bc';
  document.querySelector('.topbar [data-up]').href = bc ? 'tours.html' : 'resorts.html';
  document.querySelector('.topbar [data-up]').setAttribute('aria-label', bc ? 'All tours' : 'All resorts');
  document.querySelectorAll('.tabbar a').forEach(a => a.toggleAttribute('aria-current', a.dataset.sec === (bc ? 'tours' : 'resorts')));
  const star = $('star'), paintStar = () => { const on = favs().includes(R.id); star.classList.toggle('on', on); star.setAttribute('aria-pressed', on); star.setAttribute('aria-label', on ? 'Unstar' : 'Star'); };
  star.innerHTML = ICON.star; star.onclick = () => { toggleFav(R.id); paintStar(); }; paintStar();
  $('facts').innerHTML = [`<span>${esc(R.region)}${R.region.includes(R.state) ? '' : `, ${R.state}`}</span>`, `<span><b>${ft(R.vertical)}</b> ft vert</span>`,
    bc ? `<span><b>${R.maxPitch}°</b> max</span>` : '', bc ? diffChip(R) : passChips(R)].filter(Boolean).join('');
  // straight to this spot on the 3D map, picked and highlighted
  $('go-map').href = `backcountry.html?spot=${encodeURIComponent(R.id)}`;
  $('go-map').innerHTML = `${ICON.map}<span>${bc ? 'Show this tour on the map' : 'Show on the 3D map'}</span>${ICON.chev}`;
  $('social').innerHTML = R.instagram ? `<a class="ig" href="${esc(R.instagram)}" target="_blank" rel="noopener" aria-label="UDOT Cottonwoods on Instagram" title="@udotcottonwoods">${ICON.instagram}</a>` : '';
  const today = localKey(new Date(), R.tz).slice(0, 10);
  if (bc) $('opening').innerHTML = '';
  else $('opening').innerHTML = R.opening && R.opening > today
    ? `<span class="pill warn">Opens ${new Date(R.opening + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}</span>`
    : '';
  document.querySelector('.tabs [data-tab="cams"]').hidden = !R.cams;
  if (R.cams) renderCams();
  document.querySelector('.tabs [data-tab="map"]').hidden = !R.trailMap;
  if (R.trailMap) { $('tm-pdf').href = R.trailMap.pdf; $('tm-pdf').innerHTML = ICON.external; Object.assign($('tm-img'), { alt: `${R.name} trail map`, width: R.trailMap.w, height: R.trailMap.h }); }
  if (location.hash === '#map') showTab('map');
}

// Cams. Pictures (Alta, Snowbird) sit right on the page, reload every minute while the Cams tab is
// open, and open full screen on a tap. YouTube streams (Brighton, Solitude) show a still frame and
// start the player when tapped, so the page stays light. A resort with neither links to its page.
const CAM_REFRESH_MS = 60e3;
const camSrc = src => `${src}${src.includes('?') ? '&' : '?'}t=${Math.floor(Date.now() / CAM_REFRESH_MS)}`;
function renderCams() {
  const c = R.cams, imgs = c.images || [];
  const pics = imgs.map((v, i) => `<button class="cam pic${i === 0 ? ' hero' : ''}" data-cam="${i}" aria-label="${esc(v.name)}, full screen">
      <img src="${esc(camSrc(v.src))}" alt="" loading="${i < 4 ? 'eager' : 'lazy'}" decoding="async" onerror="this.closest('.cam').classList.add('down')">
      <span class="cam-name">${esc(v.name)}</span></button>`).join('');
  const yt = c.youtube.map(v => `<button class="cam" data-yt="${esc(v.id)}" aria-label="Play ${esc(v.name)} live">
      <img src="https://i.ytimg.com/vi/${esc(v.id)}/hqdefault_live.jpg" alt="" loading="lazy">
      <span class="cam-play" aria-hidden="true">${ICON.play}</span><span class="cam-name">${esc(v.name)}</span></button>`).join('');
  $('cams').innerHTML = pics || yt
    ? `<div class="cam-grid">${pics}${yt}</div>`
    : `<a class="cam-link" href="${esc(c.page)}" target="_blank" rel="noopener"><span><b>${esc(R.name)} cams</b></span>${ICON.external}</a>`;
  if (!$('t-cams').hidden) loadCamTimes();
}
// How old each picture is, from the cam host's Last-Modified (api/camtimes); none when unknown
let camTimes = null;
function camAge(i) {
  const t = camTimes?.[i]; if (!t) return null;
  const m = Math.max(0, Math.round((Date.now() - Date.parse(t)) / 60e3));
  return { text: m < 1 ? 'Now' : m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`, old: m > 60 };
}
function paintCamAges() {
  document.querySelectorAll('#cams .cam.pic').forEach(b => {
    const a = camAge(+b.dataset.cam);
    let el = b.querySelector('.cam-age');
    if (!a) { el?.remove(); return; }
    if (!el) { el = document.createElement('span'); el.className = 'cam-age'; b.appendChild(el); }
    el.textContent = a.text; el.classList.toggle('old', a.old);
  });
}
async function loadCamTimes() {
  if (!R.cams.images?.length) return;
  return;   // picture ages came from Wasatch's worker
  paintCamAges();
}
function refreshCams() {
  loadCamTimes();
  document.querySelectorAll('#cams .cam.pic').forEach(b => {
    const v = R.cams.images[+b.dataset.cam], img = b.querySelector('img'), next = camSrc(v.src);
    if (img.src !== next) { b.classList.remove('down'); img.src = next; }
  });
  const lb = document.querySelector('.lightbox img');
  if (lb && !lb.closest('[hidden]')) lb.src = camSrc(R.cams.images[+lb.dataset.cam].src);
}
setInterval(() => { if (!document.hidden && !$('t-cams').hidden && R) refreshCams(); }, CAM_REFRESH_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('t-cams').hidden && R) refreshCams(); });

// Full-screen cam: swipe or arrow keys for the next one; the link opens the resort's own cam page
const lightbox = document.createElement('div');
lightbox.className = 'lightbox'; lightbox.hidden = true;
lightbox.setAttribute('role', 'dialog'); lightbox.setAttribute('aria-modal', 'true');
lightbox.innerHTML = `<img alt=""><div class="lb-bar"><b></b><span class="cam-age"></span><a class="icon-btn lb-link" target="_blank" rel="noopener">${ICON.external}</a><button class="icon-btn" aria-label="Close">${ICON.close}</button></div>`;
document.body.appendChild(lightbox);
function openCam(i) {
  const n = R.cams.images.length; i = (i + n) % n;
  const v = R.cams.images[i], img = lightbox.querySelector('img');
  img.dataset.cam = i; img.src = camSrc(v.src); img.alt = v.name;
  lightbox.querySelector('b').textContent = v.name;
  const a = camAge(i), ae = lightbox.querySelector('.cam-age');
  ae.textContent = a?.text || ''; ae.hidden = !a; ae.classList.toggle('old', !!a?.old);
  const ln = lightbox.querySelector('.lb-link');
  ln.href = R.cams.page; ln.setAttribute('aria-label', `${R.name} cams page`);
  lightbox.hidden = false; document.documentElement.classList.add('lb-open');
}
function closeCam() { lightbox.hidden = true; document.documentElement.classList.remove('lb-open'); }
lightbox.addEventListener('click', e => { if (e.target.closest('button') || e.target === lightbox) closeCam(); });
document.addEventListener('keydown', e => {
  if (lightbox.hidden) return;
  if (e.key === 'Escape') closeCam();
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') openCam(+lightbox.querySelector('img').dataset.cam + (e.key === 'ArrowRight' ? 1 : -1));
});
{
  let x0 = null;
  lightbox.addEventListener('touchstart', e => { x0 = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  lightbox.addEventListener('touchend', e => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0; x0 = null;
    if (Math.abs(dx) > 50) openCam(+lightbox.querySelector('img').dataset.cam + (dx < 0 ? 1 : -1));
  });
}
document.addEventListener('click', ev => {
  const pic = ev.target.closest('.cam[data-cam]');
  if (pic) { openCam(+pic.dataset.cam); return; }
  const b = ev.target.closest('.cam[data-yt]');
  if (!b) return;
  const f = document.createElement('iframe');
  // live cams start muted; the weather video plays with sound
  f.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(b.dataset.yt)}?autoplay=1${b.classList.contains('vid') ? '' : '&mute=1'}&playsinline=1`;
  f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  f.allowFullscreen = true;
  f.title = b.getAttribute('aria-label');
  f.className = 'cam-frame';
  b.replaceWith(f);
});

// ---------- tooltip ----------
const tip = document.createElement('div');
tip.className = 'tip'; tip.hidden = true; document.body.appendChild(tip);
function showTip(ev, html) {
  tip.innerHTML = html; tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = Math.min(window.innerWidth - r.width - 8, ev.clientX + 14) + 'px';
  tip.style.top = Math.max(8, ev.clientY - r.height - 10) + 'px';
}
function hideTip() { tip.hidden = true; }
document.addEventListener('pointerover', ev => { const t = ev.target.closest('[data-tip]'); if (t) showTip(ev, esc(t.dataset.tip)); });
document.addEventListener('pointerout', ev => { if (ev.target.closest('[data-tip]')) hideTip(); });
document.addEventListener('focusin', ev => {
  const t = ev.target.closest('[data-tip]'); if (!t) return;
  const r = t.getBoundingClientRect(); showTip({ clientX: r.left, clientY: r.top }, esc(t.dataset.tip));
});
document.addEventListener('focusout', hideTip);

// ---------- boot ----------
async function load(force) {
  let saved = null;
  $('status').textContent = 'Loading…';
  $('refresh').classList.add('spin');
  try {
    if (!R) { R = await resortById(RESORT_ID); renderHeader(); loadExtras(); loadHistory(); if (location.hash) showTab(location.hash.slice(1)); }
    const show = res => {
      const b = build(res);
      renderSummary(b, res); renderPeriods(b); renderHourly(b); renderModels(b);
      renderObserved(res.data); renderNws(res.data);
      const errs = Object.entries(res.errors);
      const when = new Date(res.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      const down = errs.filter(([k]) => !OPTIONAL.includes(k));
      $('status').innerHTML = [`${ft(R.point.ft)} ft`, res.saved ? `saved ${when} · updating…` : `updated ${when}`, ...(down.length ? [`<span class="warn">${down.length} source${down.length > 1 ? 's' : ''} down</span>`] : [])]
        .map(t => `<span class="part">${t}</span>`).join('');
      if (!res.saved) $('alerts').insertAdjacentHTML('beforeend', down.length ? `<div class="alert"><b>Some sources didn't answer:</b> ${esc(down.map(([k]) => k).join(', '))}. The rest of the blend is shown.</div>` : '');
      window.resortForecast = b; // handy for poking at numbers in the console
    };
    // A saved forecast too old to reuse is drawn at once, then replaced; if the fresh one fails it stays
    show(await fetchAll(force, R.id, s => { saved = s; show(s); }));
  } catch (e) {
    const off = navigator.onLine === false;
    if (saved) {
      const when = new Date(saved.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      $('status').innerHTML = [`${ft(R.point.ft)} ft`, `<span class="warn">saved ${when}, ${off ? 'no signal' : "couldn't update"}</span>`].map(t => `<span class="part">${t}</span>`).join('');
      return;
    }
    $('status').innerHTML = `<span class="warn">${off ? 'No signal' : 'Forecast unavailable'}</span>`;
    $('summary').innerHTML = `<div class="banner ${off ? 'info' : 'danger'}">${ICON[off ? 'wifiOff' : 'alert']}<div><b>${off ? 'No signal' : 'Forecast failed to load'}</b>${off ? 'This forecast loads when you are back in coverage.' : esc(e.message)}</div></div>`;
    ['periods', 'hourly'].forEach(id => { $(id).innerHTML = ''; });
    console.error(e);
  } finally {
    $('refresh').classList.remove('spin');
  }
}

// ---------- tabs: Snow, Hourly, Cams, Report, Models. The hash keeps the tab on reload; replacing it
// rather than adding history means Back still goes to the resort list ----------
const TABS = ['snow', 'hourly', 'cams', 'map', 'report', 'models'];
function showTab(id) {
  if (!TABS.includes(id) || (id === 'map' && !R?.trailMap) || (id === 'cams' && R && !R.cams)) id = 'snow';
  document.querySelectorAll('.tabs [data-tab]').forEach(t => t.setAttribute('aria-selected', t.dataset.tab === id));
  TABS.forEach(t => { $('t-' + t).hidden = t !== id; });
  if (id === 'snow') fitStrips();
  if (id === 'hourly') centreJump();
  if (id === 'cams' && R?.cams) refreshCams();
  if (id === 'map') openMap();
}
document.querySelector('.tabs').addEventListener('click', ev => {
  const t = ev.target.closest('[data-tab]'); if (!t) return;
  ev.preventDefault();
  history.replaceState(null, '', '#' + t.dataset.tab);
  showTab(t.dataset.tab);
  window.scrollTo(0, 0);
});
showTab(location.hash.slice(1));

$('refresh').addEventListener('click', () => load(true));
$('jump').addEventListener('click', ev => {
  const d = ev.target.closest('[data-day]')?.dataset.day; if (!d || !window.resortForecast) return;
  hourlyDay = d; renderHourly(window.resortForecast);
});
load(false);
