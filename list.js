// Resorts and Tours lists (<body data-kind="resort"> or "bc"): one card per spot, grouped by state, each
// with its next 15 days (snowbars.js) from the light forecast (forecast-data.js fetchAll lite). Filters:
// starred, state, pass (resorts) or difficulty (tours), and a search box. Forecasts load as cards come
// into view, a few at a time, so a list of 70+ spots stays inside Open-Meteo's free allowance. A card
// with a 6"+ day in the next 5 is outlined gold; starred spots sort first in their state. Each card
// opens the spot's full forecast. Adapted from Wasatch BC Atlas's resorts list (MIT licence).
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ft = v => Math.round(v).toLocaleString('en-US');
const KIND = document.body.dataset.kind;
const FILTER_KEY = `shr.filter.${KIND}`;

let spots = [];
const got = {};   // id -> { b } or { error }
let filter = (() => { try { return localStorage.getItem(FILTER_KEY) || 'all'; } catch { return 'all'; } })();
let query = '';

function chips() {
  const states = STATE_ORDER.filter(s => spots.some(x => x.state === s));
  const extra = KIND === 'resort' ? Object.keys(PASS_NAME).map(p => [`pass:${p}`, PASS_NAME[p]])
    : DIFF_ORDER.filter(d => spots.some(x => x.difficulty === d)).map(d => [`diff:${d}`, cap(d)]);
  const all = [['all', 'All'], ['fav', 'Starred'], ...states.map(s => [`state:${s}`, s]), ...extra];
  if (!all.some(([k]) => k === filter)) filter = 'all';
  $('chips').innerHTML = all.map(([k, l]) => `<button class="chip${k === filter ? ' on' : ''}" data-f="${k}" aria-pressed="${k === filter}">${l}</button>`).join('');
}
function shown() {
  const f = favs(), q = query.trim().toLowerCase();
  return spots.filter(s => {
    if (q && !`${s.name} ${s.region} ${s.state} ${STATE_NAME[s.state] || ''}`.toLowerCase().includes(q)) return false;
    if (filter === 'fav') return f.includes(s.id);
    const [k, v] = filter.split(':');
    if (k === 'state') return s.state === v;
    if (k === 'pass') return s.passes.includes(v);
    if (k === 'diff') return s.difficulty === v;
    return true;
  });
}

function cardBody(s) {
  const x = got[s.id];
  if (!x) return '<div class="rc-wait" aria-busy="true"><div class="skeleton" style="height:176px"></div></div>';
  if (x.error) return `<div class="banner warn rc-wait">${ICON.alert}<div><b>Forecast unavailable</b>${esc(x.error)}</div></div>`;
  return next15(x.b, [], { stacked: true });
}
const powSoon = s => got[s.id]?.b?.days.slice(0, 5).some(d => (d.snow ?? 0) >= POWDER_IN - 0.5);
const facts = s => KIND === 'resort'
  ? `${ft(s.point.ft)} ft · ${ft(s.vertical)} ft vert · ${esc(s.region)}`
  : `${ft(s.point.ft)} ft · ${ft(s.vertical)} ft vert · ${s.maxPitch}° max · ${esc(s.region)}`;

function card(s, star) {
  return `<article class="rcard nx${powSoon(s) ? ' pow' : ''}" data-id="${esc(s.id)}">
    <a class="rc-link" href="${spotHref(s)}" aria-label="${esc(s.name)} full forecast"></a>
    <header>
      <span class="rbadge sb-${s.state.toLowerCase()}" aria-hidden="true">${s.state}</span>
      <div class="rc-name"><div class="rc-title"><h2>${esc(s.name)}</h2>${KIND === 'resort' ? passChips(s) : diffChip(s)}</div><p>${facts(s)}</p></div>
      <button class="icon-btn star${star ? ' on' : ''}" data-star="${esc(s.id)}" aria-pressed="${star}" aria-label="${star ? 'Unstar' : 'Star'} ${esc(s.name)}">${ICON.star}</button>
    </header>
    ${cardBody(s)}
  </article>`;
}

function render() {
  const f = favs(), list = shown();
  const at = {};
  $('list').querySelectorAll('.st-scroll[data-opened]').forEach(s => { at[s.closest('.rcard').dataset.id] = s.scrollLeft; });
  const groups = STATE_ORDER.map(st => [st, list.filter(s => s.state === st)]).filter(([, l]) => l.length);
  $('list').innerHTML = list.length ? groups.map(([st, l]) => {
    l.sort((a, b) => (f.includes(b.id) - f.includes(a.id)) || a.name.localeCompare(b.name));
    return `<h2 class="group">${STATE_NAME[st] || st}<span>${l.length}</span></h2>${l.map(s => card(s, f.includes(s.id))).join('')}`;
  }).join('') : `<p class="empty">${filter === 'fav' ? 'No starred spots yet. Tap ☆ on a card to star it.' : 'Nothing matches.'}</p>`;
  $('list').querySelectorAll('.st-scroll').forEach(s => { const v = at[s.closest('.rcard').dataset.id]; if (v != null) s.dataset.at = v; });
  fitStrips();
  watch();
  status();
}

// ---------- forecasts, loaded as their cards come into view ----------
const queue = [], MAX_AT_ONCE = 4;
let running = 0, forced = false;
const io = new IntersectionObserver(entries => {
  for (const e of entries) if (e.isIntersecting) { want(e.target.dataset.id); io.unobserve(e.target); }
}, { rootMargin: '400px 0px' });
function watch() { $('list').querySelectorAll('.rcard').forEach(c => { if (!got[c.dataset.id]) io.observe(c); }); }
function want(id) { if (!got[id] && !queue.includes(id)) { queue.push(id); pump(); } }
function pump() {
  while (running < MAX_AT_ONCE && queue.length) {
    const id = queue.shift();
    if (got[id]) continue;
    running++;
    fetchAll(forced, id, raw => { try { got[id] = { b: build(raw), at: raw.at, saved: true }; redraw(id); } catch { /* wait for fresh */ } }, { lite: true })
      .then(raw => { got[id] = { b: build(raw), at: raw.at }; })
      .catch(e => { if (!got[id]?.b) got[id] = { error: e.message }; })
      .finally(() => { running--; redraw(id); pump(); status(); });
  }
}
// Redraw one card in place, keeping where its strip was swiped to
function redraw(id) {
  const el = $('list').querySelector(`.rcard[data-id="${CSS.escape(id)}"]`);
  const s = spots.find(x => x.id === id);
  if (!el || !s) return;
  const tmp = document.createElement('div');
  tmp.innerHTML = card(s, favs().includes(id));
  el.replaceWith(tmp.firstElementChild);
  fitStrips();
}
function status() {
  const ids = shown().map(s => s.id), done = ids.filter(id => got[id]?.b);
  const busy = running > 0 || queue.length > 0;
  $('refresh').classList.toggle('spin', busy);
  if (!done.length) { $('status').textContent = busy ? 'Loading…' : `${ids.length} ${KIND === 'resort' ? 'resorts' : 'tours'}`; return; }
  const at = Math.min(...done.map(id => got[id].at || Date.now()));
  $('status').textContent = `${ids.length} ${KIND === 'resort' ? 'resorts' : 'tours'} · ${busy ? 'updating…' : `updated ${new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`}`;
}

async function load() {
  $('status').textContent = 'Loading…';
  try { spots = (await loadSpots()).filter(s => s.kind === KIND); }
  catch (e) { $('status').textContent = `Couldn't load the list: ${e.message}`; return; }
  migrateFavs(await loadSpots());
  chips();
  render();
}

$('list').addEventListener('click', ev => {
  const btn = ev.target.closest('[data-star]');
  if (btn) { toggleFav(btn.dataset.star); if (filter === 'fav') render(); else redraw(btn.dataset.star); return; }
  // The strip sits above the card's link so it can be swiped; a tap on it opens the forecast too
  const strip = ev.target.closest('.st-scroll');
  if (strip) location.href = spotHref({ id: strip.closest('.rcard').dataset.id });
});
$('chips').addEventListener('click', ev => {
  const b = ev.target.closest('[data-f]');
  if (!b) return;
  filter = b.dataset.f;
  try { localStorage.setItem(FILTER_KEY, filter); } catch { /* private mode */ }
  chips(); render(); scrollTo({ top: 0 });
});
$('search').addEventListener('input', ev => { query = ev.target.value; render(); });
$('refresh').onclick = () => { forced = true; for (const k in got) delete got[k]; queue.length = 0; render(); };
$('legend').innerHTML = snowLegend();
load();
