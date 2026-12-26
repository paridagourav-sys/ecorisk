import { CARGO, LIMITS, RAW, WEIGHTS, WHAT_IF, score, worst } from './lane.js';

const $ = id => document.getElementById(id);
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const tidy = s => s.replaceAll(' — ', ': ');           // the server's wording, without long dashes
const cap = s => s[0].toUpperCase() + s.slice(1);
const list = (a, word) => (a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ` ${word} ` + a.at(-1));
const groups = (a, by) => a.reduce((m, x) => m.set(by(x), [...(m.get(by(x)) ?? []), x]), new Map());
const num = (v, d = 1) => (+v.toFixed(d)).toString();
const kmh = ms => Math.round(ms * 3.6);
const sky = w => w.description.replace(' intensity', '');            // "Heavy intensity rain" reads better as "Heavy rain"

/* ---------- wording ---------- */
const ROUTE = {
  words: ['Dispatch OK', 'Dispatch with precautions', 'Reschedule if possible', 'Hold dispatch'],
  marks: ['Go', 'Precautions', 'Reschedule', 'Hold'], limits: LIMITS, weights: WEIGHTS,
  names: { wet: 'Rain', wind: 'Wind', heat: 'Heat', visibility: 'Visibility' },
};
const BUILDING = {
  words: ['Low risk', 'Medium risk', 'High risk', 'Critical risk'],
  marks: ['Low', 'Medium', 'High', 'Critical'], limits: [0.25, 0.5, 0.75], weights: { flood: 0.3, fire: 0.25, wind: 0.2, heat: 0.15, drought: 0.1 },
  names: { flood: 'Flood', fire: 'Fire', wind: 'Wind', heat: 'Heat or cold', drought: 'Drought' },
};
const cargoName = c => $('cargo').querySelector(`[value="${c}"]`).textContent;
const level = (kind, s) => kind.limits.filter(l => s >= l).length;

// Whole points, unless rounding would push the number past a mark the score hasn't reached (29.6 is still "Dispatch OK").
const digits = (kind, s) => (level(kind, Math.round(s * 100) / 100) === level(kind, s) ? 0 : 1);
const points = (kind, s) => (s * 100).toFixed(digits(kind, s));
// Rounds the parts so they add up to the score that is shown.
function split(kind, s, parts) {
  const ten = 10 ** digits(kind, s), rows = Object.entries(parts).map(([k, v]) => ({ k, v, n: Math.floor(v * 100 * ten + 1e-9) }));
  let left = Math.round(+points(kind, s) * ten) - rows.reduce((a, r) => a + r.n, 0);
  for (const r of [...rows].sort((a, b) => (b.v * 100 * ten - b.n) - (a.v * 100 * ten - a.n))) if (left-- > 0) r.n++;
  return rows.map(r => ({ ...r, n: r.n / ten })).sort((a, b) => b.v - a.v);
}

// "Jajpur, Odisha, IN" becomes ["Jajpur", "Odisha, India"]
const countries = new Intl.DisplayNames('en', { type: 'region' });
function place(text) {
  const [town, ...rest] = text.split(',').map(s => s.trim());
  if (/^[a-z]{2}$/i.test(rest.at(-1) ?? '')) try { rest.push(countries.of(rest.pop().toUpperCase())); } catch { /* keep it as it was */ }
  return [town, rest.join(', ')];
}

/* ---------- asking the server ---------- */
class Failure extends Error { constructor(title, text, field) { super(title); Object.assign(this, { title, text, field }); } }
async function ask(url, body) {
  let r, data;
  try {
    r = await fetch(url, { signal: AbortSignal.timeout(25000), ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    data = await r.json();
  } catch { /* no connection, a timeout, or a reply that isn't data */ }
  if (r?.ok && data) return data;
  if (r?.status === 404 && data?.detail) {
    const field = Object.keys(body).find(k => data.detail.startsWith(`Location '${body[k]}'`));
    if (field) throw new Failure(`Can’t find ${$(field).value}`, 'Check the spelling, or add the state or country, like “Koira, Odisha, IN”.', field);
  }
  if (!navigator.onLine) throw new Failure('You’re offline', 'EcoRisk needs a connection to read the weather. Your entries are still here.');
  throw new Failure('No weather right now', 'The weather service didn’t answer, so there is no score. Your entries are fine. Try again in a minute.');
}

/* ---------- the big answer, shared by both pages ---------- */
function answer(box, kind) {
  const word = el('span', { className: 'wait', textContent: 'Checking' }), verdict = el('p', { className: 'verdict short' }, word), why = el('p', { className: 'why', textContent: 'Reading the current weather.' });
  const said = el('div', {}, verdict, why), beam = el('div', { className: 'beam', hidden: true }), drivers = el('div', { className: 'drivers', hidden: true });
  said.setAttribute('role', 'status'); beam.setAttribute('aria-hidden', 'true');
  beam.append(...[0, ...kind.limits].map((l, i) => { const s = el('s', {}, el('b', { textContent: Math.round(l * 100) }), kind.marks[i]); s.style.left = l * 100 + '%'; return s; }));
  const blocks = Object.fromEntries(Object.keys(kind.names).map(k => { const i = el('i'); i.style.width = 0; beam.append(i); return [k, i]; }));
  box.append(said, beam, drivers);
  let was;
  const say = (text, cls, lvl) => {
    word.textContent = text; word.className = ''; verdict.className = 'verdict ' + cls; verdict.dataset.level = lvl;
    if (was !== text && !calm.matches) word.animate([{ transform: 'translateY(-26px) scaleY(1.05)', opacity: 0 }, { transform: 'scale(1.01, .84)', opacity: 1, offset: 0.5 }, { transform: 'none' }], { duration: 380, easing: 'cubic-bezier(.3, 0, .6, 1)' });
    was = text;
  };
  const clear = () => { box.querySelector('.note')?.remove(); box.querySelector('.btn')?.remove(); };
  return {
    show(d, parts, because, details) {
      clear();
      const lvl = level(kind, d.overall_score), rows = split(kind, d.overall_score, parts);
      if (d.demo_mode) box.prepend(el('p', { className: 'note', textContent: 'Example only: this copy has no weather key, so the weather below is made up.' }));
      say(kind.words[lvl], kind.words[lvl].length < 14 ? 'short' : kind.words[lvl].length < 23 ? 'mid' : '', lvl);
      why.replaceChildren(el('b', { textContent: `Risk score ${points(kind, d.overall_score)} out of 100.` }), ' ' + because(rows));
      let at = 0;
      rows.forEach((r, i) => { const b = blocks[r.k]; b.dataset.rank = i; b.style.left = at * 100 + '%'; b.style.width = r.v * 100 + '%'; b.hidden = r.v < 0.002; at += r.v; });
      drivers.replaceChildren(...rows.map((r, i) => {
        const e = el('div', {}, el('h2', { textContent: kind.names[r.k] }), el('b', { textContent: r.n }), el('small', { textContent: ` of ${Math.round(kind.weights[r.k] * 100)} points` }), el('p', { textContent: details[r.k] }));
        e.dataset.rank = i; return e;
      }));
      beam.hidden = drivers.hidden = false;
    },
    fail(e, again) {
      clear(); say(e.title, 'fail', ''); why.textContent = e.text; beam.hidden = drivers.hidden = true;
      if (!e.field) { const b = el('button', { className: 'btn solid', type: 'button', textContent: 'Try again' }); b.onclick = again; box.append(b); }
    },
  };
}

/* ---------- forms: a sentence with fields in it ---------- */
const fit = f => { f.parentElement.dataset.text = f.tagName === 'SELECT' ? f.selectedOptions[0].textContent : f.value; };
const known = new Map(['Jajpur', 'Bhubaneswar'].map(t => [t.toLowerCase(), t + ', IN']));   // short names of the regular towns, and what to look up
const query = f => known.get(f.value.trim().toLowerCase()) ?? f.value.trim();

function sentence(form, view, more, run) {
  const fields = [...form.querySelectorAll('input, select')];
  let turn = 0, shown;
  const now = () => fields.map(f => f.value.trim()).join('|');
  const mark = f => { for (const g of fields) g.removeAttribute('aria-invalid'); f?.setAttribute('aria-invalid', 'true'); };
  const go = async () => {
    const empty = fields.find(f => !f.value.trim()), mine = ++turn, asked = now();
    mark(empty); view.classList.remove('stale');
    if (empty) { shown = asked; more.hidden = true; view.classList.remove('busy'); run.fail(new Failure('Which town?', 'Fill in the empty box above, then press Check.', empty.id), go); empty.focus(); return; }
    view.classList.add('busy');
    try { const d = await run.ask(); if (mine !== turn) return; run.show(d); more.hidden = false; }
    catch (e) { if (mine !== turn) return; if (!(e instanceof Failure)) throw e; more.hidden = true; run.fail(e, go); if (e.field) { mark($(e.field)); $(e.field).focus({ preventScroll: true }); } }
    finally { if (mine === turn) { view.classList.remove('busy'); shown = asked; view.classList.toggle('stale', now() !== shown); } }
  };
  for (const f of fields) {
    fit(f);
    f.addEventListener('input', () => { fit(f); if (shown) view.classList.toggle('stale', now() !== shown); });
    if (f.tagName === 'SELECT') f.addEventListener('change', go); else f.addEventListener('focus', () => f.select());
  }
  form.addEventListener('submit', e => { e.preventDefault(); go(); });
  return go;
}

/* ---------- routes ---------- */
const DIALS = [
  { k: 'wet', name: 'Rain', min: 0, max: 30, step: 0.5, now: p => Math.max(...p.map(q => q.rain)), raw: v => v, say: v => `${num(v)} mm/h`,
    more: (v, from) => (from === 0 && v <= 0.5 ? 'any rain at all' : `rain of ${num(v)} mm/h or more`), less: 'the rain stopped', boss: 'The rain' },
  { k: 'wind', name: 'Wind', min: 0, max: 90, step: 1, now: p => kmh(Math.max(...p.map(q => q.wind))), raw: v => v / 3.6, say: v => `${num(v, 0)} km/h`,
    more: v => `wind of ${v} km/h or more`, less: 'the wind dropped', boss: 'The wind' },
  { k: 'heat', name: 'Feels like', min: 10, max: 50, step: 1, now: p => Math.max(...p.map(q => q.feels_like)), raw: v => v, say: v => `${num(v, 0)} °C`,
    more: v => `heat that feels like ${v} °C or more`, less: 'it cooled down', boss: 'The heat' },
  { k: 'visibility', name: 'Visibility', min: 0, max: 10, step: 0.1, down: true, now: p => Math.min(...p.map(q => q.visibility)) / 1000, raw: v => v * 1000, say: v => `${v.toFixed(1)} km`,
    more: v => `visibility of ${num(v)} km or less`, less: 'the air cleared', boss: 'Poor visibility' },
];
const steps = d => { const n = Math.round((d.max - d.min) / d.step), a = Array.from({ length: n + 1 }, (_, i) => +(d.min + i * d.step).toFixed(1)); return d.down ? a.reverse() : a; };
let live;   // the last route the server scored

const main = answer($('route-answer'), ROUTE);
const check = sentence($('route-form'), $('view-routes'), $('route-more'), {
  ask: () => ask('/api/lane-risk', { origin: query($('origin')), destination: query($('destination')), cargo_type: $('cargo').value }),
  fail: main.fail,
  show(d) {
    const cargo = d.cargo_type, towns = [$('origin'), $('destination')].map(f => f.value.split(',')[0].trim()), raw = worst(d.readings);
    live = { d, cargo, raw, towns, start: {}, points: d.readings, level: level(ROUTE, d.overall_score) };
    const parts = Object.fromEntries(d.factors.map(f => [f.key, f.score * WEIGHTS[f.key]]));
    main.show(d, parts, because, details(d));
    todo($('route-todo'), d.recommendations);
    weather(d); dials(); loads(); board();
  },
});

const ends = d => [d.origin, d.destination];
const worse = k => { const [a, b] = live.points.map(RAW[k]); return b > a ? 1 : 0; };   // which end is worse for this
function details(d) {
  const at = k => { const i = worse(k); return [ends(d)[i], live.points[i], live.towns[i]]; }, [r, rp, rt] = at('wet'), [w, , wt] = at('wind'), [h, , ht] = at('heat'), [v, vp, vt] = at('visibility');
  return {
    wet: RAW.wet(rp) === 0 ? 'Dry at both ends' : `${sky(r)}${r.rain_1h ? `, ${num(r.rain_1h)} mm/h` : ''} in ${rt}`,
    wind: `${kmh(w.wind_speed)} km/h in ${wt}`,
    heat: `Feels like ${num(h.feels_like, 0)} °C in ${ht}`,
    visibility: RAW.visibility(vp) === 0 ? 'Clear enough at both ends' : `${num(v.visibility / 1000)} km in ${vt}`,
  };
}
function because(rows) {
  const top = rows[0], i = worse(top.k), w = ends(live.d)[i], town = live.towns[i], share = top.v / rows.reduce((a, r) => a + r.v, 0);
  if (!top.n) return 'The weather adds almost nothing at either end.';
  const seen = sky(w).toLowerCase().replace(/^thunder/, 'a thunder'), hazy = live.points[i].code >= 700 && live.points[i].code < 800;
  const what = {
    wet: `${seen} in ${town}`,
    wind: `wind of ${kmh(w.wind_speed)} km/h in ${town}`,
    heat: `heat in ${town}, where it feels like ${num(w.feels_like, 0)} °C`,
    visibility: `${hazy ? seen : 'poor visibility'} in ${town}, where you can see ${num(w.visibility / 1000)} km`,
  }[top.k];
  return `${share > 0.995 ? 'All' : share > 0.5 ? 'Most' : 'The biggest part'} of it is ${what}.`;
}
const todo = (ul, recs) => ul.replaceChildren(...(recs.length ? recs.map(tidy) : ['Nothing special. Normal checks are enough.']).map(t => el('li', { textContent: t.replace(/([^.])$/, '$1.') })));

function weather(d) {
  const e = ends(d), row = (name, f) => el('tr', {}, el('th', { scope: 'row', textContent: name }), ...e.map(w => el('td', { textContent: f(w) })));
  const head = e.map(w => { const [town, rest] = place(w.place); return el('th', { scope: 'col' }, town, el('small', { textContent: rest })); });
  $('weather').replaceChildren(el('thead', {}, el('tr', {}, el('td'), ...head)), el('tbody', {}, row('Sky', sky), row('Rain', w => `${num(w.rain_1h)} mm/h`), row('Wind', w => `${kmh(w.wind_speed)} km/h`), row('Feels like', w => `${num(w.feels_like, 0)} °C`), row('Humidity', w => `${w.humidity}%`), row('Visibility', w => `${num(w.visibility / 1000)} km`)));
}

/* What would change the answer, and sliders to try it. A slider left alone uses the real reading. */
let set = [];
function dials() {
  if (!set.length) {
    set = DIALS.map(d => {
      const input = el('input', { type: 'range', min: d.min, max: d.max, step: d.step }), out = el('span'), track = el('span', { className: 'track' }, input);
      if (d.down) input.dir = 'rtl';   // right is always worse
      input.oninput = tried;
      $('dials').append(el('label', { className: 'dial' }, el('span', { textContent: d.name }), track, out));
      return { ...d, input, out, track, all: steps(d) };
    });
    $('undo').onclick = () => { reset(); set[0].input.focus(); };
    new ResizeObserver(() => live && tried()).observe($('dials'));
  }
  changes(); reset();
}
function reset() { for (const s of set) { s.input.value = s.now(live.points); s.from = +s.input.value; } tried(); }
const rawAt = (s, v) => (v === s.from ? live.raw[s.k] : WHAT_IF[s.k](s.raw(v), s.raw(s.from), live.points));
// Where along one slider the answer gets worse, with everything else as given.
function tips(s, raw) {
  const out = []; let last = null;
  for (const v of s.all) { const l = score(live.cargo, { ...raw, [s.k]: rawAt(s, v) }).level; if (last !== null && l > last) out.push({ v, l }); last = l; }
  return out;
}
function tried() {
  const raw = Object.fromEntries(set.map(s => [s.k, rawAt(s, +s.input.value)])), a = score(live.cargo, raw), moved = set.some(s => +s.input.value !== s.from), was = live.d.overall_score, up = Math.round(a.score * 100) - Math.round(was * 100);
  $('trial-word').textContent = ROUTE.words[a.level]; $('trial-word').dataset.level = a.level;
  $('trial-score').textContent = `${points(ROUTE, a.score)} out of 100` + (!moved ? ' in the real weather' : up ? `, ${up > 0 ? 'up' : 'down'} from ${points(ROUTE, was)}` : ', the same as now');
  if (!moved && document.activeElement === $('undo')) set[0].input.focus();
  $('undo').hidden = !moved;
  for (const s of set) {
    const v = +s.input.value, at = x => (s.down ? s.max - x : x - s.min) / (s.max - s.min), said = v === s.from ? s.say(s.now(live.points)) : s.say(v), wide = s.track.clientWidth;
    s.out.textContent = said; s.input.setAttribute('aria-valuetext', `${said}. ${ROUTE.words[a.level]}, ${points(ROUTE, a.score)}`); s.input.style.setProperty('--at', at(v));
    s.track.querySelectorAll('em').forEach(e => e.remove());
    const marks = tips(s, raw);
    marks.forEach((t, i) => {
      const x = at(t.v), next = marks[i + 1], label = el('span', { textContent: ROUTE.marks[t.l] }), e = el('em', { ariaHidden: 'true' }, label); e.style.setProperty('--x', x);
      if ((1 - x) * wide < 84) e.className = 'end';
      if (next && (at(next.v) - x) * wide < 84) label.textContent = '';   // no room before the next mark
      s.track.append(e);
    });
  }
}
function changes() {
  for (const s of set) s.from = s.now(live.points);
  const start = Object.fromEntries(set.map(s => { s.input.value = s.now(live.points); s.from = +s.input.value; return [s.k, s.from]; })), l = live.level;
  const group = (items, end) => [...groups(items, i => i.l)].map(([lvl, a]) => `${cap(list(a.map(i => i.text), 'or'))}${end}“${ROUTE.words[lvl]}”.`);
  const up = set.flatMap(s => { const t = tips(s, live.raw).find(t => t.l > l); return t ? [{ s, l: t.l, text: s.more(t.v, start[s.k]) }] : []; });
  const down = set.flatMap(s => { const to = score(live.cargo, { ...live.raw, [s.k]: 0 }).level; return to < l ? [{ s, l: to, text: s.less, pts: live.raw[s.k] * CARGO[live.cargo][s.k] * WEIGHTS[s.k] }] : []; }).sort((a, b) => b.pts - a.pts);
  const better = [...groups(down, i => i.l)].map(([lvl, a]) => `If ${list(a.map(i => i.text), 'or')}, the answer would be “${ROUTE.words[lvl]}”.`);
  $('change-title').textContent = l ? (down.length ? `${down[0].s.boss} is deciding this` : 'No single thing is deciding this') : up.length ? `${cap(list(up.map(i => ({ wet: 'rain', wind: 'wind', heat: 'heat', visibility: 'fog' })[i.s.k]), 'or'))} could change this` : 'No single change would tip this';
  const text = [];
  if (l) text.push(...(better.length ? better : ['At least two things would have to get better before the answer does.']));
  if (up.length) text.push(...group(up, ' would make it '));
  else if (l < 3) text.push('Nothing on its own could make the answer worse.');
  $('change-text').textContent = text.join(' ') + ' Drag a slider to try other weather.';
}

const row = (title, note, right, go) => { const b = el('button', { type: 'button' }, el('b', { textContent: title }), ...right, ...(note ? [el('small', { textContent: note })] : [])); b.onclick = go; return el('li', {}, b); };
const mark = (s, l) => el('span', {}, el('b', { textContent: points(ROUTE, s) }), ' ' + ROUTE.words[l]);
const top = e => scrollTo({ top: 0, behavior: calm.matches ? 'instant' : 'smooth' });

function loads() {
  $('loads').replaceChildren(...Object.keys(CARGO).filter(c => c !== live.cargo).map(c => {
    const a = score(c, live.raw), [k] = Object.entries(a.parts).sort((x, y) => y[1] - x[1])[0];
    return row(cap(cargoName(c)), a.score < 0.005 ? 'Nothing to worry about' : `Mostly ${ROUTE.names[k].toLowerCase()}`, [mark(a.score, a.level)], () => { $('cargo').value = c; fit($('cargo')); top(); $('cargo').focus({ preventScroll: true }); check(); });
  }));
}

/* ---------- the seven regular routes ---------- */
let lanes = [], boardCargo;
const short = q => q.replace(/, IN$/, '');
const open = l => () => { for (const f of ['origin', 'destination']) { $(f).value = short(l[f]); fit($(f)); } top(); $('origin').focus({ preventScroll: true }); check(); };
const title = l => tidy(l.name).replace(' → ', ' to ');
function board(force) {
  if (!lanes.length || (boardCargo === $('cargo').value && !force)) return;   // scores for another cargo no longer apply
  boardCargo = null; $('board').hidden = false; $('board-go').textContent = 'Check all seven';
  $('board-text').textContent = 'Pick one to check it, or score them all and see the worst first.';
  $('lanes').replaceChildren(...lanes.map(l => row(title(l), '', [el('small', { textContent: `Weather from ${short(l.origin)} and ${short(l.destination)}` })], open(l))));
}
$('board-go').onclick = async () => {
  const b = $('board-go'), cargo = $('cargo').value;
  if (b.ariaDisabled === 'true') return;
  b.ariaDisabled = 'true'; b.textContent = 'Checking all seven';
  try {
    const { rows, demo_mode } = await ask('/api/lane-board?cargo_type=' + encodeURIComponent(cargo)), bad = rows.filter(r => r.error).length;
    if (cargo !== $('cargo').value) return board(true);
    if (bad === rows.length) throw new Failure('', 'The weather service didn’t answer, so there are no scores. Try again in a minute.');
    boardCargo = cargo; b.textContent = 'Check again';
    $('board-text').textContent = `For ${cargoName(cargo)}, worst first.` + (demo_mode ? ' These use made-up weather.' : '') + (bad ? ` ${bad} of ${rows.length} couldn’t be checked.` : '');
    $('lanes').replaceChildren(...rows.map(r => {
      const l = lanes.find(x => x.name === r.name);
      if (r.error) return row(title(l), 'Couldn’t read the weather', [el('span', { textContent: 'No score' })], open(l));
      return row(title(l), r.top_factor_score ? `Mostly ${{ Rain: 'rain', Cros: 'wind', Heat: 'heat', Visi: 'visibility' }[r.top_factor.match(/[A-Z][a-z]{3}/)[0]]}` : 'Nothing to worry about', [mark(r.score, level(ROUTE, r.score))], open(l));
    }));
  } catch (e) { if (!(e instanceof Failure)) throw e; b.textContent = 'Try again'; $('board-text').textContent = e.text; }
  finally { b.ariaDisabled = 'false'; }
};
ask('/api/lanes').then(d => {
  lanes = d.lanes;
  for (const q of lanes.flatMap(l => [l.origin, l.destination])) known.set(short(q).toLowerCase(), q);
  $('towns').replaceChildren(...[...new Set(lanes.flatMap(l => [l.origin, l.destination]).map(short))].sort().map(value => el('option', { value })));
  board();
}).catch(() => {});   // the page works without the list

/* ---------- buildings ---------- */
const second = answer($('building-answer'), BUILDING);
const checkBuilding = sentence($('building-form'), $('view-buildings'), $('building-more'), {
  ask: () => ask('/api/climate-risk', { location: query($('location')), property_type: $('property').value }),
  fail: second.fail,
  show(d) {
    const w = d.weather, wet = `${num(w.rain_1h)} mm/h of rain, ${w.humidity}% humidity`, parts = Object.fromEntries(d.factors.map(f => [f.key, f.score * BUILDING.weights[f.key]]));
    second.show(d, parts, rows => (rows[0].n ? `${rows[0].v > d.overall_score / 2 ? 'Most' : 'The biggest part'} of it is ${BUILDING.names[rows[0].k].toLowerCase()} risk.` : 'The weather adds almost nothing.') + ` The weather was read in ${[...new Set(place(w.place).filter(Boolean))].join(', ')}: ${sky(w).toLowerCase()}.`, {
      flood: wet, fire: `${num(w.temperature, 0)} °C, ${w.humidity}% humidity, ${kmh(w.wind_speed)} km/h wind`, wind: `${kmh(w.wind_speed)} km/h`, heat: `Feels like ${num(w.feels_like, 0)} °C`, drought: `${w.humidity}% humidity, ${num(w.temperature, 0)} °C`,
    });
    todo($('building-todo'), d.recommendations);
  },
});

/* ---------- pages and the rules table ---------- */
const started = {};
function page() {
  const name = location.hash === '#how' ? null : location.hash === '#buildings' ? 'buildings' : 'routes';
  const now = name ?? started.now ?? 'routes', changed = started.now && started.now !== now;
  started.now = now;
  for (const v of ['routes', 'buildings']) $('view-' + v).hidden = v !== now;
  document.querySelectorAll('.bar nav a').forEach(a => (a.hash === '#' + now ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  if (changed) scrollTo({ top: 0, behavior: 'instant' });
  if (!started[now]) { started[now] = true; (now === 'routes' ? check : checkBuilding)(); }
}
addEventListener('hashchange', page);
$('mults').append(el('thead', {}, el('tr', {}, el('td'), ...Object.values(ROUTE.names).map(n => el('th', { scope: 'col', textContent: n })))), el('tbody', {}, ...Object.entries(CARGO).map(([c, m]) => el('tr', {}, el('th', { scope: 'row', textContent: cap(cargoName(c)) }), ...Object.keys(WEIGHTS).map(k => el('td', { textContent: m[k].toFixed(1) }))))));
page();
