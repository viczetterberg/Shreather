// Shared by the home page, the Resorts and Tours lists, the forecast page and the map: starred spots,
// and the short labels for passes, difficulty and states.

const FAV_KEY = 'shr.favs';
// Stars from the old one-page Shreather ('backcountry-favorites', numeric ids) carry over once, mapped
// through each spot's `old` id in data/spots.json
function migrateFavs(spots) {
  try {
    if (localStorage.getItem(FAV_KEY) != null) return;
    const old = JSON.parse(localStorage.getItem('backcountry-favorites') || '[]');
    const ids = spots.filter(s => old.includes(s.old)).map(s => s.id);
    localStorage.setItem(FAV_KEY, JSON.stringify(ids));
  } catch { /* storage unavailable */ }
}
const favs = () => { try { return JSON.parse(localStorage.getItem(FAV_KEY)) || []; } catch { return []; } };
const setFavs = f => { try { localStorage.setItem(FAV_KEY, JSON.stringify(f)); } catch { /* private mode: stars just don't stick */ } };
const toggleFav = id => { const f = favs(); setFavs(f.includes(id) ? f.filter(x => x !== id) : [...f, id]); };

const STATE_NAME = { NH: 'New Hampshire', VT: 'Vermont', ME: 'Maine', NY: 'New York', MA: 'Massachusetts', PA: 'Pennsylvania', CO: 'Colorado', UT: 'Utah' };
const STATE_ORDER = ['NH', 'VT', 'ME', 'NY', 'MA', 'PA', 'CO', 'UT'];
const PASS_NAME = { ikon: 'Ikon', epic: 'Epic', indy: 'Indy' };
const DIFF_ORDER = ['easy', 'moderate', 'difficult', 'expert', 'extreme'];
const DIFF_COLOR = { easy: 'var(--ok)', moderate: 'var(--c-snow)', difficult: 'var(--c-mix)', expert: 'var(--c-pow)', extreme: 'var(--danger)' };
const cap = s => s ? s[0].toUpperCase() + s.slice(1) : '';
const spotHref = s => `forecast.html?r=${encodeURIComponent(s.id)}`;
const passChips = s => (s.passes || []).map(p => `<span class="pass p-${p}">${PASS_NAME[p] || p}</span>`).join('');
const diffChip = s => s.difficulty ? `<span class="diff" style="--d:${DIFF_COLOR[s.difficulty] || 'var(--muted)'}">${cap(s.difficulty)}</span>` : '';

Object.assign(globalThis, { migrateFavs, favs, setFavs, toggleFav, STATE_NAME, STATE_ORDER, PASS_NAME, DIFF_ORDER, DIFF_COLOR, cap, spotHref, passChips, diffChip });
