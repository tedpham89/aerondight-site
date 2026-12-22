'use strict';
// Reads the two data files below. Works from the local server or as plain static files.
const $ = (id) => document.getElementById(id);
const NS = 'http://www.w3.org/2000/svg';
const MODES = { intraday: 'Intraday', eod: 'End of day' };
const SITE = $('gex').dataset;  // the website sets its own data addresses here
const FILES = { intraday: SITE.intraday || 'data/gex.json', eod: SITE.eod || 'data/eod.json' };
const TICKERS = ['SPX', 'SPY', 'NDX', 'QQQ'];
const PRESETS = { all: 'All dates', next: 'Next', week: '7 days', month: '30 days', monthly: 'Monthly' };
const ZOOMS = [0.5, 1, 1.5, 2, 3, 4, 5, 7.5, 10];  // percent shown on each side of the price
const BAR = { SPX: 5, SPY: 1, NDX: 10, QQQ: 1 };    // points per bar, the same at every zoom
const VIEWS = { net: 'Net', split: 'Calls and puts' };
const state = { mode: 'intraday', ticker: 'SPY', preset: 'all', dates: new Set(), range: 5, view: 'split' };  // the opening view
const pages = {};  // the loaded file for each mode
let page = null;   // the one on screen

/* ---------- formatting ---------- */
const money = (m, sign = true) => {
  const a = Math.abs(m);
  const text = a >= 1000 ? `$${(a / 1000).toFixed(a >= 1e5 ? 0 : a >= 1e4 ? 1 : 2)}B`
    : a >= 1 ? `$${a.toFixed(a >= 100 ? 0 : 1)}M` : a >= 0.0005 ? `$${(a * 1000).toFixed(0)}K` : '$0';
  return text === '$0' ? text : (m < 0 ? '−' : sign ? '+' : '') + text;
};
const axisMoney = (m) => (m === 0 ? '0' : (m < 0 ? '−' : '') + (Math.abs(m) >= 1000 ? `$${+(Math.abs(m) / 1000).toFixed(2)}B` : `$${+Math.abs(m).toFixed(2)}M`));
const price = (x) => x.toLocaleString('en-US', x >= 2000 ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const strike = (x) => x.toLocaleString('en-US', { maximumFractionDigits: 2 });
const whole = (x) => Math.round(x).toLocaleString('en-US');
const day = (iso, extra = {}) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...extra });
const longDay = (iso) => day(iso, { weekday: 'short', year: 'numeric' });

/* ---------- small DOM helpers (text always goes in as text, never as HTML) ---------- */
function node(tag, attrs = {}, parent, text) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  if (parent) parent.append(e);
  return e;
}
function svg(tag, attrs, parent, text) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  if (parent) parent.append(e);
  return e;
}

/* ---------- numbers ---------- */
const symbol = () => page.symbols[state.ticker];
const chosen = () => symbol().expiries.filter((e) => state.dates.has(e.d));
const sum = (a) => a.reduce((x, y) => x + y, 0);

function byStrike(expiries) {
  const map = new Map();
  for (const e of expiries) e.k.forEach((k, i) => {
    let r = map.get(k);
    if (!r) map.set(k, r = { k, call: 0, put: 0, co: 0, po: 0, cv: 0, pv: 0 });
    r.call += e.cg[i]; r.put += e.pg[i]; r.co += e.co[i]; r.po += e.po[i]; r.cv += e.cv[i]; r.pv += e.pv[i];
  });
  return [...map.values()].map((r) => ({ ...r, net: r.call + r.put })).sort((a, b) => a.k - b.k);
}
function profileOf(expiries) {
  const spot = symbol().spot;
  return page.grid.map((g, i) => ({ x: spot * (1 + g), y: sum(expiries.map((e) => e.prof[i])) }));
}
/* Prices where net GEX changes sign. Two crossings less than 0.5% apart are a brief dip, usually from options about to expire: skip both. */
const MIN_STRIP = 0.005;
function crossings(profile) {
  const out = [];
  for (let i = 1; i < profile.length; i++) {
    const a = profile[i - 1], b = profile[i];
    if ((a.y < 0) !== (b.y < 0)) out.push(a.x + (b.x - a.x) * (a.y / (a.y - b.y)));
  }
  while (out.length > 1) {
    const gaps = out.slice(1).map((x, i) => x - out[i]), i = gaps.indexOf(Math.min(...gaps));
    if (gaps[i] >= MIN_STRIP * symbol().spot) break;
    out.splice(i, 2);
  }
  return out;
}
/* The crossing closest to the current price. */
function zeroGamma(profile) {
  const spot = symbol().spot;
  return crossings(profile).reduce((best, x) => (best === null || Math.abs(x - spot) < Math.abs(best - spot) ? x : best), null);
}
/* One bar per fixed step. A strike between two steps joins the nearest bar. */
function toBars(rows, step, lo, hi) {
  const map = new Map();
  for (const r of rows) {
    const k = Math.round(r.k / step) * step, b = map.get(k);
    if (!b) map.set(k, { ...r, k, from: r.k, to: r.k });
    else { for (const f of ['call', 'put', 'co', 'po', 'cv', 'pv', 'net']) b[f] += r[f]; b.to = r.k; }
  }
  return [...map.values()].filter((b) => b.k >= lo && b.k <= hi);
}
function ticks(lo, hi, n) {
  const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}

/* ---------- tooltip ---------- */
function showTip(x, y, head, rows) {
  const tip = $('tip');
  tip.replaceChildren();
  node('div', { class: 'head' }, tip, head);
  for (const [value, label, color] of rows) {
    const r = node('div', { class: 'row' }, tip);
    if (color) node('i', { class: 'key', style: `background:${color}` }, r);
    node('b', {}, r, value);
    node('span', {}, r, label);
  }
  tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = `${Math.max(8, x + 16 + w > innerWidth ? x - w - 16 : x + 16)}px`;
  tip.style.top = `${Math.min(innerHeight - h - 8, Math.max(8, y - h / 2))}px`;
}
const hideTip = () => { $('tip').hidden = true; };
const tone = (v) => (v < 0 ? 'var(--neg)' : 'var(--pos)');

/* ---------- charts ---------- */
const M = { left: 62, right: 18, top: 28, bottom: 26 };

function frame(box, height, label) {
  box.replaceChildren();
  const W = Math.max(320, box.clientWidth);
  box.setAttribute('aria-label', label);
  return { W, H: height, s: svg('svg', { viewBox: `0 0 ${W} ${height}`, width: W, height }, box), x0: M.left, x1: W - M.right, y0: M.top, y1: height - M.bottom };
}
/* Zero sits in the middle, with the same scale above and below it. */
function yAxis(f, values) {
  const hi = Math.max(0.001, ...values.map(Math.abs)) * 1.08, lo = -hi;
  const y = (v) => f.y1 - ((v - lo) / (hi - lo)) * (f.y1 - f.y0);
  for (const t of ticks(lo, hi, Math.max(4, Math.round((f.y1 - f.y0) / 50)))) {
    svg('line', { x1: f.x0, x2: f.x1, y1: y(t), y2: y(t), stroke: t === 0 ? 'var(--axis)' : 'var(--grid)' }, f.s);
    svg('text', { x: f.x0 - 8, y: y(t) + 4, 'text-anchor': 'end', class: 'tick' }, f.s, axisMoney(t));
  }
  return y;
}
function xPrices(f, lo, hi) {
  const x = (v) => f.x0 + ((v - lo) / (hi - lo)) * (f.x1 - f.x0);
  for (const t of ticks(lo, hi, Math.max(3, Math.floor((f.x1 - f.x0) / 90)))) {
    svg('text', { x: x(t), y: f.H - 8, 'text-anchor': 'middle', class: 'tick' }, f.s, strike(t));
  }
  return x;
}
/* Tints the background red where net GEX is negative and blue where it is positive; the colour changes at zero gamma. */
function shade(f, x, lo, hi, profile) {
  let sign = profile[0].y < 0 ? -1 : 1, from = -Infinity;
  for (const to of [...crossings(profile), Infinity]) {
    const a = Math.max(from, lo), b = Math.min(to, hi);
    if (b > a) f.s.prepend(svg('rect', { x: x(a), y: f.y0, width: x(b) - x(a), height: f.y1 - f.y0, fill: tone(sign), opacity: 0.11 }));
    sign = -sign; from = to;
  }
}
/* The left line is labelled on its left and the right line on its right, so the labels never cross a line. */
function references(f, x, lo, hi, zero) {
  const marks = [[symbol().spot, 'Price'], [zero, 'Zero gamma']].filter(([v]) => v !== null && v >= lo && v <= hi).sort((a, b) => a[0] - b[0]);
  marks.forEach(([v, name], i) => {
    svg('line', { x1: Math.round(x(v)), x2: Math.round(x(v)), y1: 4, y2: f.y1, stroke: name === 'Price' ? 'var(--price)' : 'var(--ink-2)', 'stroke-width': 2, 'stroke-dasharray': '6 4', 'pointer-events': 'none' }, f.s);
    const left = marks.length === 2 ? i === 0 : x(v) > f.x1 - 150;
    svg('text', { x: x(v) + (left ? -6 : 6), y: 15, 'text-anchor': left ? 'end' : 'start', class: 'ref' }, f.s, `${name} ${price(v)}`);
  });
}
function bar(parent, x, w, y, base, fill, extra = {}) {
  const h = Math.abs(y - base);
  if (h < 0.3) return null;
  const r = Math.min(4, w / 2, h), up = y < base ? 1 : -1;
  return svg('path', { d: `M${x},${base}V${y + up * r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + up * r}V${base}Z`, fill, ...extra }, parent);
}
/* Pointer and arrow keys both move through the same list of points. */
function explore(box, f, points, show) {
  let at = -1;
  const mark = svg('line', { y1: f.y0, y2: f.y1, stroke: 'var(--ink)', 'stroke-width': 1, opacity: 0, 'pointer-events': 'none' }, f.s);
  const go = (i, cx, cy) => {
    at = i;
    const r = box.getBoundingClientRect(), k = r.width / f.W;
    mark.setAttribute('x1', points[i].px); mark.setAttribute('x2', points[i].px); mark.setAttribute('opacity', 0.55);
    show(points[i], cx ?? r.left + points[i].px * k, cy ?? r.top + r.height / 2);
  };
  const leave = () => { mark.setAttribute('opacity', 0); hideTip(); };
  box.onpointermove = (e) => {
    if (!points.length) return;
    const r = box.getBoundingClientRect(), px = (e.clientX - r.left) * (f.W / r.width);
    if (px < f.x0 - 10 || px > f.x1 + 10) return leave();
    let best = 0;
    points.forEach((p, i) => { if (Math.abs(p.px - px) < Math.abs(points[best].px - px)) best = i; });
    go(best, e.clientX, e.clientY);
  };
  box.onpointerleave = leave; box.onblur = leave;
  box.onkeydown = (e) => {
    const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!d || !points.length) return;
    e.preventDefault();
    go(at < 0 ? Math.floor(points.length / 2) : Math.min(points.length - 1, Math.max(0, at + d)));
  };
}

function drawStrikes(rows, profile, zero, lo, hi) {
  const box = $('strikes'), f = frame(box, 608, `GEX by strike for ${state.ticker}. Use the arrow keys to read each strike; the same numbers are in the tables below.`);
  const step = BAR[state.ticker], bars = toBars(rows, step, lo, hi), split = state.view === 'split';
  const y = yAxis(f, bars.flatMap((r) => (split ? [r.call, r.put] : [r.net]))), x = xPrices(f, lo, hi);
  const slot = x(lo + step) - x(lo), w = Math.min(40, Math.max(1.6, slot - 2, slot * 0.7));
  const layer = svg('g', {}, f.s);
  for (const r of bars) {
    const at = x(r.k) - w / 2;
    if (at < f.x0 - 1 || at + w > f.x1 + 1) continue;
    if (split) { bar(layer, at, w, y(r.call), y(0), 'var(--pos)'); bar(layer, at, w, y(r.put), y(0), 'var(--neg)'); } else bar(layer, at, w, y(r.net), y(0), tone(r.net));
  }
  shade(f, x, lo, hi, profile);
  references(f, x, lo, hi, zero);
  explore(box, f, bars.map((r) => ({ ...r, px: x(r.k) })), (r, cx, cy) => showTip(cx, cy, r.from === r.to ? `Strike ${strike(r.k)}` : `Strikes ${strike(r.from)} to ${strike(r.to)}`, [
    [money(r.net), 'net GEX', tone(r.net)], [money(r.call), 'calls'], [money(r.put), 'puts'],
    [whole(r.co), 'call open interest'], [whole(r.po), 'put open interest'], [whole(r.cv + r.pv), 'contracts traded']]));
  $('strikeSub').textContent = `${state.ticker}, dollars per 1% move. One bar every ${step === 1 ? '$1' : `${step} points`}. Background: red where net GEX would be negative at that price, blue where it would be positive.`;
  const legend = $('legend');
  legend.replaceChildren();
  for (const [c, t] of [['var(--pos)', split ? 'Calls' : 'Positive (calls outweigh puts)'], ['var(--neg)', split ? 'Puts' : 'Negative (puts outweigh calls)']]) {
    const s = node('span', {}, legend);
    node('i', { style: `background:${c}` }, s);
    s.append(t);
  }
}

function drawProfile(profile, zero, lo, hi) {
  const box = $('profile'), f = frame(box, 270, `Net GEX for ${state.ticker} at different prices. Use the arrow keys to read each price.`);
  const shown = profile.filter((p) => p.x >= lo - 1e-6 && p.x <= hi + 1e-6);
  const y = yAxis(f, shown.map((p) => p.y)), x = xPrices(f, lo, hi);
  const line = shown.map((p, i) => `${i ? 'L' : 'M'}${x(p.x).toFixed(1)},${y(p.y).toFixed(1)}`).join('');
  const area = `${line}L${x(shown.at(-1).x)},${y(0)}L${x(shown[0].x)},${y(0)}Z`;
  for (const [id, top, h, color] of [['above', 0, y(0), 'var(--pos)'], ['below', y(0), f.H - y(0), 'var(--neg)']]) {
    svg('rect', { x: 0, y: top, width: f.W, height: Math.max(0, h) }, svg('clipPath', { id }, f.s));
    svg('path', { d: area, fill: color, opacity: 0.14, 'clip-path': `url(#${id})` }, f.s);
    svg('path', { d: line, fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'clip-path': `url(#${id})` }, f.s);
  }
  shade(f, x, lo, hi, profile);
  references(f, x, lo, hi, zero);
  const spot = symbol().spot;
  explore(box, f, shown.map((p) => ({ ...p, px: x(p.x) })), (p, cx, cy) => {
    const move = (p.x / spot - 1) * 100;
    showTip(cx, cy, `${state.ticker} at ${price(p.x)}`, [[money(p.y), 'net GEX', tone(p.y)], [`${move < -0.005 ? '−' : move > 0.005 ? '+' : ''}${Math.abs(move).toFixed(2)}%`, 'from the current price']]);
  });
}

function drawExpiries() {
  const box = $('expiries'), all = symbol().expiries, f = frame(box, 250, `Net GEX by expiration for ${state.ticker}`);
  f.y0 = 12;
  const nets = all.map((e) => sum(e.cg) + sum(e.pg));
  const y = yAxis(f, nets);
  const slot = (f.x1 - f.x0) / all.length, w = Math.min(24, Math.max(2, slot - 2)), every = Math.ceil(74 / slot);
  all.forEach((e, i) => {
    const cx = f.x0 + slot * (i + 0.5), on = state.dates.has(e.d);
    bar(f.s, cx - w / 2, w, y(nets[i]), y(0), tone(nets[i]), { opacity: on ? 1 : 0.28 });
    if (i % every === 0) svg('text', { x: cx, y: f.H - 8, 'text-anchor': 'middle', class: 'tick' }, f.s, day(e.d, e.dte > 300 ? { day: undefined, year: 'numeric' } : {}));
    const hit = svg('rect', { x: f.x0 + slot * i, y: 0, width: slot, height: f.y1, fill: 'transparent', style: 'cursor:pointer' }, f.s);
    hit.onpointermove = (ev) => showTip(ev.clientX, ev.clientY, `${longDay(e.d)}, ${e.dte === 0 ? 'today' : `${e.dte} ${e.dte === 1 ? 'day' : 'days'}`}`, [
      [money(nets[i]), 'net GEX', tone(nets[i])], [money(sum(e.cg)), 'calls'], [money(sum(e.pg)), 'puts'], [whole(sum(e.co) + sum(e.po)), 'open interest']]);
    hit.onpointerleave = hideTip;
    hit.onclick = () => toggleDate(e.d);
  });
}

/* ---------- tiles, sentence, tables ---------- */
function drawTiles(rows, net, zero) {
  const spot = symbol().spot, box = $('tiles');
  box.replaceChildren();
  const tile = (label, value, sub, cls = '') => {
    const t = node('div', { class: `tile ${cls}` }, box);
    node('div', { class: 'label' }, t, label); node('div', { class: 'value' }, t, value); node('div', { class: 'sub' }, t, sub);
  };
  const away = (x) => `${Math.abs((x / spot - 1) * 100).toFixed(1)}% ${x >= spot ? 'above' : 'below'} price`;
  const most = rows.reduce((a, r) => (r.net > (a?.net ?? 0) ? r : a), null), least = rows.reduce((a, r) => (r.net < (a?.net ?? 0) ? r : a), null);
  tile(`${state.ticker} net GEX per 1% move`, money(net), state.dates.size === symbol().expiries.length ? 'all expirations' : `${state.dates.size} of ${symbol().expiries.length} expirations`, 'hero');
  tile(state.mode === 'eod' ? 'Closing price' : 'Price', price(spot), state.ticker);
  tile('Zero gamma', zero === null ? 'None' : price(zero), zero === null ? 'no crossing within 10%' : away(zero));
  tile('Largest positive strike', most ? strike(most.k) : 'None', most ? `${money(most.net)}, ${away(most.k)}` : '');
  tile('Largest negative strike', least ? strike(least.k) : 'None', least ? `${money(least.net)}, ${away(least.k)}` : '');
  $('reading').textContent = net < 0
    ? 'Net GEX is negative. In this model dealers trade in the same direction as the market, which tends to make moves larger.'
    : 'Net GEX is positive. In this model dealers trade against the market, which tends to make moves smaller.';
}
function table(box, heads, rows) {
  box.replaceChildren();
  const t = node('table', {}, box), h = node('tr', {}, node('thead', {}, t)), b = node('tbody', {}, t);
  heads.forEach((x) => node('th', { scope: 'col' }, h, x));
  for (const r of rows) { const tr = node('tr', {}, b); r.forEach((x) => node('td', {}, tr, x)); }
}
function drawTables(rows, lo, hi) {
  table($('strikeTable'), ['Strike', 'Net GEX', 'Calls', 'Puts', 'Call open interest', 'Put open interest', 'Call volume', 'Put volume'],
    rows.filter((r) => r.k >= lo && r.k <= hi).reverse().map((r) => [strike(r.k), money(r.net), money(r.call), money(r.put), whole(r.co), whole(r.po), whole(r.cv), whole(r.pv)]));
  table($('expiryTable'), ['Expiration', 'Days', 'Net GEX', 'Calls', 'Puts', 'Open interest'],
    symbol().expiries.map((e) => [longDay(e.d), e.dte, money(sum(e.cg) + sum(e.pg)), money(sum(e.cg)), money(sum(e.pg)), whole(sum(e.co) + sum(e.po))]));
}

/* ---------- controls ---------- */
function presetDates(name) {
  const all = symbol().expiries;
  const pick = { all: () => all, next: () => all.slice(0, 1), week: () => all.filter((e) => e.dte <= 7), month: () => all.filter((e) => e.dte <= 30), monthly: () => all.filter((e) => e.monthly) }[name];
  return new Set((pick ? pick() : all).map((e) => e.d));
}
function toggleDate(d) {
  const next = new Set(state.dates);
  if (!next.delete(d)) next.add(d);
  if (!next.size) return;
  state.dates = next; state.preset = 'custom';
  draw();
}
function segment(id, options, current, pick) {
  const box = $(id);
  box.replaceChildren();
  for (const [value, label] of options) {
    const b = node('button', { type: 'button', 'aria-pressed': String(value === current) }, box, label);
    b.onclick = () => { pick(value); draw(); [...box.children].find((c) => c.textContent === label)?.focus(); };
  }
}
function drawControls() {
  const next = symbol().expiries[0];
  segment('mode', Object.entries(MODES), state.mode, setMode);
  segment('ticker', TICKERS.filter((t) => page.symbols[t]).map((t) => [t, t]), state.ticker, (t) => {
    const keep = state.dates, custom = state.preset === 'custom';
    state.ticker = t;
    if (custom) state.dates = new Set(symbol().expiries.map((e) => e.d).filter((d) => keep.has(d)));
    if (!custom || !state.dates.size) { if (custom) state.preset = 'all'; state.dates = presetDates(state.preset); }
  });
  segment('preset', Object.entries(PRESETS).map(([k, v]) => [k, k === 'next' ? (next.dte === 0 ? 'Today' : `Next (${day(next.d)})`) : v]), state.preset, (p) => { state.preset = p; state.dates = presetDates(p); });
  $('zoomLevel').textContent = `±${state.range}%`;
  $('zoomIn').disabled = state.range === ZOOMS[0];
  $('zoomOut').disabled = state.range === ZOOMS.at(-1);
  segment('view', Object.entries(VIEWS), state.view, (v) => { state.view = v; });
  const list = $('dateList'), scroll = list.scrollTop;
  list.replaceChildren();
  for (const e of symbol().expiries) {
    const l = node('label', {}, list), i = node('input', { type: 'checkbox' }, l);
    i.checked = state.dates.has(e.d);
    i.onchange = () => { toggleDate(e.d); [...list.querySelectorAll('input')][symbol().expiries.indexOf(e)].focus(); };
    node('span', {}, l, day(e.d, { year: 'numeric' })); node('span', {}, l, e.dte === 0 ? 'today' : `${e.dte}d`);
  }
  list.scrollTop = scroll;
}

/* ---------- main ---------- */
function draw() {
  if (!page) return;
  const s = symbol(), picked = chosen(), rows = byStrike(picked), profile = profileOf(picked), zero = zeroGamma(profile);
  const lo = s.spot * (1 - state.range / 100), hi = s.spot * (1 + state.range / 100), net = sum(rows.map((r) => r.net));
  hideTip();
  drawControls(); drawTiles(rows, net, zero); drawStrikes(rows, profile, zero, lo, hi); drawProfile(profile, zero, lo, hi); drawExpiries(); drawTables(rows, lo, hi);
  $('asof').textContent = state.mode === 'eod'
    ? `As of the close on ${day(page.session, { weekday: 'short' })}. Updates by itself after each market close.`
    : `As of ${new Date(s.asof).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' })} ET${s.delayed ? ' (delayed)' : ''}. Updates by itself every 15 minutes while the market is open.`;
  const c = s.count;
  $('quality').textContent = `Options data from Schwab: ${whole(c.with_oi)} ${state.ticker} contracts with open interest. Gamma is calculated here from Schwab's implied volatility. ${c.iv_filled ? `${whole(c.iv_filled)} missing volatilities were estimated from neighbouring strikes. ` : ''}${c.skipped ? `${whole(c.skipped)} contracts were left out.` : ''}`;
  history.replaceState(null, '', `#${new URLSearchParams({ m: state.mode, t: state.ticker, e: state.preset === 'custom' ? [...state.dates].join(',') : state.preset, r: state.range, v: state.view })}`);
}
function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  if (page.symbols[h.get('t')]) state.ticker = h.get('t');
  if (ZOOMS.includes(+h.get('r'))) state.range = +h.get('r');
  if (VIEWS[h.get('v')]) state.view = h.get('v');
  const e = h.get('e') || 'all', known = e.split(',').filter((d) => symbol().expiries.some((x) => x.d === d));
  state.preset = PRESETS[e] ? e : known.length ? 'custom' : 'all';
  state.dates = state.preset === 'custom' ? new Set(known) : presetDates(state.preset);
}
function say(text) { $('message').textContent = text || ''; $('message').hidden = !text; }
/* Loads one mode's file and redraws when it is the mode on screen and the data is new. */
async function load(mode) {
  let r = null;
  for (let attempt = 0; attempt < 3 && !r?.ok; attempt++) {  // the website gets two quick retries
    if (attempt && !SITE.intraday) break;
    if (attempt) await new Promise((done) => setTimeout(done, 1000));
    r = await fetch(FILES[mode], { cache: 'no-cache' }).catch(() => null);  // downloads again only when the data changed
  }
  if (!r?.ok) throw new Error('no data yet');
  const next = await r.json();
  if (next.asof !== pages[mode]?.asof) pages[mode] = next;
  if (mode === state.mode && page !== pages[mode]) show(mode);
}
function show(mode) {
  state.mode = mode; page = pages[mode];
  readHash();
  draw();
}
async function setMode(mode) {
  if (mode === state.mode) return say(shownError);
  try { if (!pages[mode]) await load(mode); } catch {
    if (SITE.intraday) return say('That view could not be loaded. Please try again in a moment.');
    return say(mode === 'eod' ? 'No end-of-day data yet. The first is saved after the market closes.' : 'No intraday data yet.');
  }
  say(shownError);
  show(mode);
  $('mode').querySelector('[aria-pressed="true"]').focus();
  check(true);
}
/* Only the local server answers this; on a website it returns null. */
async function status() {
  if (SITE.intraday) return null;
  try {
    const r = await fetch('api/status', { cache: 'no-store' });
    return r.ok && r.headers.get('content-type')?.includes('json') ? await r.json() : null;
  } catch { return null; }
}
/* Shows new data by itself, keeping the reader's filters. */
let local = false, checks = 0, shownError = '';
async function check(now) {
  if (document.hidden) return;
  checks++;
  if (!local) { if (now || checks % 5 === 0) await load(state.mode).catch(() => {}); return; }
  const s = await status();
  if (!s) return;
  if (s[state.mode] && s[state.mode] !== page?.asof) await load(state.mode).catch(() => {});
  if (s.error || shownError) say(s.error);
  shownError = s.error;
}
for (const [id, by] of [['zoomIn', -1], ['zoomOut', 1]]) $(id).onclick = () => { state.range = ZOOMS[ZOOMS.indexOf(state.range) + by] ?? state.range; draw(); };
document.addEventListener('click', (e) => { if (!$('dates').contains(e.target) && e.target.isConnected) $('dates').open = false; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('dates').open = false; hideTip(); } });
let timer; addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(draw, 150); });
(async () => {
  local = Boolean(await status());
  const asked = new URLSearchParams(location.hash.slice(1)).get('m');
  if (MODES[asked]) state.mode = asked;
  const start = async () => {
    for (const mode of [state.mode, ...Object.keys(MODES).filter((m) => m !== state.mode)]) {
      try { await load(mode); if (!page) show(mode); return true; } catch {}
    }
    return false;
  };
  if (!await start()) {
    if (!local) { $('asof').textContent = ''; return say('The data could not be loaded. Please try again in a few minutes.'); }
    $('asof').textContent = 'Getting the first data (about 15 seconds)';
    const first = setInterval(async () => { if (page || await start()) clearInterval(first); }, 3000);
  }
  check(true);
  setInterval(() => check(false), 60000);
  document.addEventListener('visibilitychange', () => check(true));
})();
