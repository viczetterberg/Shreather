// Home: how many spots, the avalanche rating where it matters to you (your first starred spot inside a
// forecast zone, else Mount Washington's Presidential Range), and your starred spots with their next
// five days of snow (the lists' light forecast, forecast-data.js).
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MT_WASHINGTON = { lat: 44.2706, lon: -71.3033 };

async function main() {
  let spots;
  try { spots = await loadSpots(); } catch (e) { $('fav-list').innerHTML = `<li class="muted">Couldn't load the spots: ${esc(e.message)}</li>`; return; }
  migrateFavs(spots);
  const f = favs(), mine = spots.filter(s => f.includes(s.id));
  $('n-resorts').textContent = spots.filter(s => s.kind === 'resort').length;
  $('n-tours').textContent = spots.filter(s => s.kind === 'bc').length;
  $('n-favs').textContent = mine.length;
  avalanche(mine);
  if (!mine.length) return;
  $('favs').hidden = false;
  const row = (s, b) => {
    const five = b ? b.days.slice(0, 5) : [];
    const max = Math.max(4, ...five.map(d => d.snow || 0));
    const tot = five.reduce((a, d) => a + (d.snow || 0), 0);
    return `<li><a href="${spotHref(s)}">
      <span class="nm">${esc(s.name)}</span>
      <span class="meta">${s.kind === 'resort' ? 'Resort' : 'Tour'} · ${esc(s.region)}, ${s.state}</span>
      <span class="five" aria-hidden="true">${five.map(d => `<i class="${(d.snow || 0) >= POWDER_IN - 0.5 ? 'pow' : ''}" style="height:${Math.max(2, 34 * (d.snow || 0) / max)}px"></i>`).join('')}</span>
      <span class="tot">${b ? `${Math.round(tot)}"` : '…'}</span>
    </a></li>`;
  };
  const got = {};
  const draw = () => { $('fav-list').innerHTML = mine.map(s => row(s, got[s.id])).join(''); };
  draw();
  await Promise.all(mine.map(s => fetchAll(false, s.id, raw => { try { got[s.id] = build(raw); draw(); } catch { /* keep waiting */ } }, { lite: true })
    .then(raw => { got[s.id] = build(raw); draw(); }).catch(() => {})));
}

async function avalanche(mine) {
  let layer = savedAvalanche();
  try { layer = await fetchAvalanche(); } catch { /* keep the saved copy */ }
  if (!layer) return;
  const z = mine.map(s => avyZoneAt(layer, s.point.lon, s.point.lat)).find(Boolean) || avyZoneAt(layer, MT_WASHINGTON.lon, MT_WASHINGTON.lat);
  if (!z) return;
  const g = DANGER[z.level];
  $('avy-home-lvl').textContent = g ? `${z.level} ${g.name}` : 'No rating';
  $('avy-home-lvl').style.cssText = g && !avyExpired(z) ? chipStyle(z.level) : 'background:var(--surface-3)';
  $('avy-home-name').textContent = z.name;
  $('avy-home').href = 'backcountry.html#avalanche';
  $('avy-home').hidden = false;
}

main();
