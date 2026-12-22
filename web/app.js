// Интерфейс собственника. Работает в двух режимах с одним контрактом API:
//  - server: локальный Node-сервер (npm start);
//  - demo:   без сервера, ядро и SQLite в браузере (GitHub Pages).

const REPO_URL = 'https://github.com/Blogofy/expim';
const DEFAULT_DATASET = 'extended';
const PAGE = 25;

// ---------- Утилиты --------------------------------------------------------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rub = (kop) => `${(Math.round(kop) / 100).toLocaleString('ru-RU', { minimumFractionDigits: kop % 100 ? 2 : 0, maximumFractionDigits: 2 })} ₽`;
const rub0 = (kop) => `${Math.round(kop / 100).toLocaleString('ru-RU')} ₽`; // для крупных сумм в карточках
const signedRub = (kop) => `${kop > 0 ? '+' : kop < 0 ? '−' : ''}${rub(Math.abs(kop))}`;
const minus = (kop) => (kop ? `−${rub(Math.abs(kop))}` : rub(0));
const num = (n) => Number(n).toLocaleString('ru-RU');
const pct = (v) => (v == null ? '—' : `${v.toLocaleString('ru-RU', { maximumFractionDigits: 1 })} %`);
const share = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);
const dmy = (iso) => (iso ? iso.split('-').reverse().join('.') : '');
const dm = (iso) => dmy(iso).slice(0, 5);
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 864e5);
const cls = (kop) => (kop < 0 ? 'neg' : '');
const MP = { ozon: 'Ozon', wb: 'Wildberries' };
const EXP = { commission: 'Комиссия', logistics: 'Логистика', advertising: 'Реклама', storage: 'Хранение', other: 'Прочее' };
const SRC = { manual: 'вручную', ozon: 'API Ozon', wb: 'API WB', purchases: 'учётная система' };
const FLAGS = {
  loss: ['Убыток', 'bad'], low_margin: ['Низкая маржа', 'warn'], returns: ['Много возвратов', 'warn'],
  ending: ['Заканчивается', 'warn'], dead: ['Неликвид', 'muted'], out: ['Нет в наличии', 'bad'],
};
const flagChips = (flags) => (flags || []).map((f) => `<span class="flag ${FLAGS[f][1]}">${FLAGS[f][0]}</span>`).join('');
const MIN = '0001-01-01';
const MAX = '9999-12-31';

// ---------- Транспорт: сервер или демо в браузере -------------------------
let call;
let MODE;

async function initTransport() {
  const forceDemo = new URLSearchParams(location.search).has('demo');
  if (!forceDemo) {
    try {
      const r = await fetch('api/health');
      if (r.ok && (r.headers.get('content-type') || '').includes('json')) {
        MODE = 'server';
        call = async (method, path, body) => {
          const res = await fetch(`api/${path}`, {
            method,
            headers: body ? { 'Content-Type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined,
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || res.statusText);
          return data;
        };
        return;
      }
    } catch { /* сервера нет — демо */ }
  }
  MODE = 'demo';
  const { startDemo } = await import('./db-browser.js');
  const handle = await startDemo(DEFAULT_DATASET);
  call = async (method, path, body) => {
    const [p, qs] = path.split('?');
    const r = handle(method, p, Object.fromEntries(new URLSearchParams(qs || '')), body || {});
    if (r.status !== 200) throw new Error(r.body.error);
    return r.body;
  };
}

// ---------- Состояние ------------------------------------------------------
const state = {
  info: null, from: '', to: '', dash: null, prev: null, ops: null, series: [], receipts: [], products: [], log: [],
  tab: 'sales', page: 0, q: '', mp: '', sort: { key: 'profit_kop', dir: -1 }, expanded: new Set(), drill: null,
};

function previousRange(from, to) {
  if (!from || !to) return null;
  const len = daysBetween(from, to) + 1;
  const prevTo = addDays(from, -1);
  return [addDays(prevTo, -(len - 1)), prevTo];
}

async function load() {
  const q = `?from=${state.from}&to=${state.to}`;
  const prevRange = previousRange(state.from, state.to);
  [state.dash, state.ops, state.series, state.receipts, state.products, state.log, state.prev] = await Promise.all([
    call('GET', `dashboard${q}`), call('GET', `operations${q}`), call('GET', `timeseries${q}`), call('GET', `receipts${q}`),
    call('GET', 'products'), call('GET', 'import-log'),
    prevRange ? call('GET', `dashboard?from=${prevRange[0]}&to=${prevRange[1]}`) : null,
  ]);
  render();
  if (state.drill && document.body.classList.contains('drawer-open')) openDrill(state.drill);
}

const allLines = () => [...state.ops.sales, ...state.ops.returns, ...state.ops.other].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

const snapshot = (d) => ({
  revenue: d.totals.revenue_kop, cogs: d.totals.cogs_kop, expenses: d.totals.expenses_kop,
  profit: d.totals.profit_kop, margin: d.totals.margin_pct, stock: d.stock.value_kop,
});

/** Выполнить изменение, перезагрузить данные и показать «было → стало». */
async function mutate(title, action, undo) {
  const before = snapshot(state.dash);
  const result = await action();
  await load();
  showBanner(title, before, snapshot(state.dash), undo ? () => undo(result) : null, result);
  return result;
}

// ---------- Рендер ---------------------------------------------------------
function periodText(p) {
  if (p.from === MIN && p.to === MAX) return 'весь период';
  return `${p.from === MIN ? 'начала учёта' : dmy(p.from)} — ${p.to === MAX ? 'сегодня' : dmy(p.to)}`;
}

function render() {
  const d = state.dash;
  const stockAt = d.period.to === MAX ? 'сейчас' : `на ${dmy(d.period.to)}`;
  renderHeader();
  buildBuckets();
  $('#main').innerHTML = `
    ${d.warnings.length ? `<section class="warn">${d.warnings.map((w) => `<div>⚠ ${esc(w.text)}</div>`).join('')}</section>` : ''}
    <section class="card summary">
      <div class="card-head">
        <div><h2>Главное за ${esc(periodText(d.period))}</h2>
        <p class="sub">${state.prev ? `Сравнение с предыдущим периодом ${dmy(previousRange(state.from, state.to)[0])} — ${dmy(previousRange(state.from, state.to)[1])}` : 'Нажмите на любую подчёркнутую цифру — откроется, из каких операций она сложилась'}</p></div>
      </div>
      <ul class="insights">${insights(d, stockAt).map(([tone, html]) => `<li class="i-${tone || 'info'}"><span class="dot"></span><div>${html}</div></li>`).join('')}</ul>
    </section>
    <section class="kpis">${kpis(d, stockAt)}</section>
    <section class="card">
      <div class="card-head"><div><h3>Динамика</h3><p class="sub">${chartSubtitle()}</p></div>
        <div class="legend"><span><i class="lg-rev"></i>выручка</span><span><i class="lg-profit"></i>прибыль</span></div></div>
      <div id="chart">${chart()}</div>
    </section>
    <section class="card">
      <div class="card-head">
        <div><h3>Товары</h3><p class="sub">Кто зарабатывает, а кто съедает прибыль. Нажмите на товар — откроется полная расшифровка, ▸ — разбивка по площадкам</p></div>
        <input class="search" id="prodSearch" placeholder="Поиск товара" value="${esc(state.prodQuery || '')}">
      </div>
      <div id="productsTable">${productsTable(d)}</div>
    </section>
    <div class="grid2">
      <section class="card"><div class="card-head"><div><h3>Маркетплейсы</h3><p class="sub">Куда уходит каждый рубль выручки</p></div></div>${marketplaces(d)}</section>
      <section class="card"><div class="card-head"><div><h3>Расходы площадок</h3><p class="sub">Статьи расходов и их доля в выручке площадки</p></div></div>${expenseMatrix(d)}</section>
    </div>
    <section class="card">
      <div class="card-head"><div><h3>Деньги в остатках <span class="muted">${esc(stockAt)}</span></h3>
        <p class="sub">Себестоимость товара на складах по партиям FIFO. Запас в днях — по средним продажам за 30 дней до ${dmy(d.stock.ref_date)}</p></div></div>
      ${stockTable(d)}
    </section>
    <section class="card ops" id="opsCard">${opsCard()}</section>`;
  bindChart();
}

function renderHeader() {
  const info = state.info;
  $('#datasets').innerHTML = info.datasets.map((ds) =>
    `<button data-dataset="${ds.id}" class="${ds.id === info.dataset ? 'active' : ''}" title="${esc(ds.description)}">${esc(ds.label)}</button>`).join('');
  const ds = info.datasets.find((x) => x.id === info.dataset);
  $('#modebar').innerHTML = `
    <span>${MODE === 'demo'
    ? '<b>Демо в браузере</b> — то же ядро и те же SQL-запросы, что и на сервере; SQLite работает через WebAssembly, изменения видны только вам.'
    : '<b>Локальный сервер</b> · SQLite <code>data/expim.sqlite</code>.'}
    <span class="muted">Набор: ${esc(ds?.description || '')}.</span></span>
    <button class="link" data-action="reset">Сбросить изменения</button>`;
  document.querySelectorAll('#presets button').forEach((b) => b.classList.toggle('active', b.dataset.preset === presetOf(state.from, state.to)));
  $('#anchorHint').textContent = info.last_date ? `данные по ${dmy(info.last_date)}` : '';
}

function delta(cur, prev, { inverse = false, pp = false } = {}) {
  if (prev == null || cur == null) return '';
  if (pp) {
    const dlt = Math.round((cur - prev) * 10) / 10;
    if (!dlt) return '<span class="delta">0 п.п.</span>';
    const good = inverse ? dlt < 0 : dlt > 0;
    return `<span class="delta ${good ? 'up' : 'down'}">${dlt > 0 ? '▲' : '▼'} ${Math.abs(dlt).toLocaleString('ru-RU')} п.п.</span>`;
  }
  if (!prev) return cur ? '<span class="delta">новое</span>' : '';
  const p = Math.round(((cur - prev) / Math.abs(prev)) * 1000) / 10;
  if (!p) return '<span class="delta">0 %</span>';
  const good = inverse ? p < 0 : p > 0;
  return `<span class="delta ${good ? 'up' : 'down'}">${p > 0 ? '▲' : '▼'} ${Math.abs(p).toLocaleString('ru-RU')} %</span>`;
}

function insights(d, stockAt) {
  const t = d.totals;
  const out = [];
  if (!t.sales_count && !t.returns_qty && !d.stock.qty) return [['', 'За выбранный период операций нет. Выберите другой период или добавьте операцию.']];

  const prevT = state.prev?.totals;
  const trend = prevT && prevT.profit_kop
    ? ` По сравнению с прошлым периодом прибыль ${t.profit_kop >= prevT.profit_kop ? 'выросла' : 'снизилась'} на ${pct(Math.abs(share(t.profit_kop - prevT.profit_kop, Math.abs(prevT.profit_kop))))}.`
    : '';
  out.push([t.profit_kop >= 0 ? 'good' : 'bad', `Компания заработала <a data-drill="profit"><b>${rub(t.profit_kop)}</b></a> чистой прибыли с выручки
    <a data-drill="revenue">${rub(t.revenue_kop)}</a> — маржа <b>${pct(t.margin_pct)}</b>.${trend}`]);

  const prods = d.byProduct.filter((p) => p.revenue_kop > 0);
  if (prods.length) {
    const best = prods[0];
    out.push(['good', `Больше всего прибыли приносит <a data-drill="product:${best.product_id}"><b>${esc(best.product_name)}</b></a> — ${rub(best.profit_kop)}
      (маржа ${pct(best.margin_pct)}, ${pct(share(best.profit_kop, t.profit_kop))} всей прибыли).`]);
  }

  const losers = d.rows.filter((r) => r.revenue_kop > 0 && r.profit_kop < 0).sort((a, b) => a.profit_kop - b.profit_kop);
  if (losers.length) {
    out.push(['bad', `Убыточные позиции: ${losers.slice(0, 3).map((r) => `<a data-drill="combo:${r.product_id}:${r.marketplace}"><b>${esc(r.product_name)} на ${esc(r.marketplace_name)}</b></a> (${rub(r.profit_kop)})`).join(', ')}${losers.length > 3 ? ` и ещё ${losers.length - 3}` : ''}.
      Себестоимость и расходы площадки больше выручки — стоит пересмотреть цену, рекламу или снять с продажи.`]);
  } else {
    const combos = d.rows.filter((r) => r.revenue_kop > 0);
    if (combos.length > 1) {
      const weak = [...combos].sort((a, b) => a.margin_pct - b.margin_pct)[0];
      out.push(['warn', `Самая низкая маржа — <a data-drill="combo:${weak.product_id}:${weak.marketplace}"><b>${esc(weak.product_name)} на ${esc(weak.marketplace_name)}</b></a>:
        ${pct(weak.margin_pct)}, расходы площадки забирают ${pct(share(weak.expenses_kop, weak.revenue_kop))} выручки.`]);
    }
  }

  if (t.expenses_kop) {
    const [type, amount] = Object.keys(EXP).map((k) => [k, t[`${k}_kop`]]).sort((a, b) => b[1] - a[1])[0];
    const mps = d.byMarketplace.filter((m) => m.revenue_kop > 0).map((m) => [m, share(m.expenses_kop, m.revenue_kop)]).sort((a, b) => b[1] - a[1]);
    const cmp = mps.length > 1 ? ` Дороже продавать на <a data-drill="mp:${mps[0][0].marketplace}"><b>${esc(mps[0][0].marketplace_name)}</b></a>: ${pct(mps[0][1])} выручки против ${pct(mps[1][1])} на ${esc(mps[1][0].marketplace_name)}.` : '';
    out.push(['warn', `Расходы площадок — <a data-drill="expenses">${rub(t.expenses_kop)}</a> (${pct(share(t.expenses_kop, t.revenue_kop))} выручки), больше всего — <a data-drill="expenses:${type}"><b>${EXP[type].toLowerCase()}</b></a>: ${rub(amount)}.${cmp}`]);
  }

  if (t.returns_qty) {
    const worst = d.byProduct.filter((p) => p.qty >= 5 && p.returns_rate_pct).sort((a, b) => b.returns_rate_pct - a.returns_rate_pct)[0];
    out.push([t.returns_kop > t.gross_revenue_kop * 0.05 ? 'warn' : '', `Возвраты: ${num(t.returns_qty)} шт. на <a data-drill="returns">${rub(t.returns_kop)}</a> (${pct(share(t.returns_kop, t.gross_revenue_kop))} продаж).
      ${worst ? `Чаще всего возвращают <a data-drill="product:${worst.product_id}"><b>${esc(worst.product_name)}</b></a> — ${pct(worst.returns_rate_pct)}.` : ''}`]);
  }

  if (d.stock.qty) {
    const dead = d.byProduct.filter((p) => p.flags.includes('dead'));
    const ending = d.byProduct.filter((p) => p.flags.includes('ending'));
    const out_ = d.byProduct.filter((p) => p.flags.includes('out'));
    const parts = [];
    if (dead.length) parts.push(`без движения лежит ${dead.map((p) => `<a data-drill="stock:${p.product_id}"><b>${esc(p.product_name)}</b></a> на ${rub(p.stock_value_kop)}`).join(', ')}`);
    if (ending.length) parts.push(`скоро закончатся: ${ending.map((p) => `<a data-drill="stock:${p.product_id}">${esc(p.product_name)}</a> (${p.days_of_stock} дн.)`).join(', ')}`);
    if (out_.length) parts.push(`нет в наличии: ${out_.map((p) => esc(p.product_name)).join(', ')}`);
    out.push([parts.length ? 'warn' : '', `В товарных остатках ${esc(stockAt)} — <a data-drill="stock"><b>${rub(d.stock.value_kop)}</b></a> (${num(d.stock.qty)} шт.)${parts.length ? `; ${parts.join('; ')}` : ''}.`]);
  }
  return out;
}

function kpis(d, stockAt) {
  const t = d.totals;
  const p = state.prev?.totals;
  const card = (drill, label, value, sub, dl = '', extra = '') =>
    `<button class="kpi ${extra}" data-drill="${drill}"><span class="kpi-label">${label}</span><span class="kpi-value">${value}</span><span class="kpi-sub">${dl}${sub}</span></button>`;
  return [
    card('revenue', 'Выручка', rub0(t.revenue_kop), `${num(t.sales_count)} продаж${t.returns_kop ? ` · возвраты −${rub0(t.returns_kop)}` : ''}`, delta(t.revenue_kop, p?.revenue_kop)),
    card('cogs', 'Себестоимость (FIFO)', rub0(t.cogs_kop), `${pct(share(t.cogs_kop, t.revenue_kop))} выручки`, delta(t.cogs_kop, p?.cogs_kop, { inverse: true })),
    card('expenses', 'Расходы площадок', rub0(t.expenses_kop), `${pct(share(t.expenses_kop, t.revenue_kop))} выручки`, delta(t.expenses_kop, p?.expenses_kop, { inverse: true })),
    card('profit', 'Чистая прибыль', rub0(t.profit_kop), 'выручка − себестоимость − расходы', delta(t.profit_kop, p?.profit_kop), t.profit_kop < 0 ? 'bad' : 'good'),
    card('profit', 'Маржинальность', pct(t.margin_pct), 'прибыль / выручка', delta(t.margin_pct, p?.margin_pct, { pp: true })),
    card('stock', 'Деньги в остатках', rub0(d.stock.value_kop), `${num(d.stock.qty)} шт. ${stockAt}`),
  ].join('');
}

// ---------- График динамики -----------------------------------------------
let buckets = [];

function chartSubtitle() {
  if (!buckets.length) return '';
  return buckets[0].week ? 'По неделям · нажмите на столбец, чтобы открыть неделю' : 'По дням · нажмите на столбец, чтобы открыть день';
}

function buildBuckets() {
  const s = state.series;
  if (!s.length) { buckets = []; return; }
  const p = state.dash.period;
  const from = p.from === MIN ? s[0].day : p.from;
  const to = p.to === MAX ? s[s.length - 1].day : p.to;
  const byDay = new Map(s.map((x) => [x.day, x]));
  const total = daysBetween(from, to) + 1;
  const week = total > 62;
  buckets = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const x = byDay.get(d) || { revenue_kop: 0, profit_kop: 0, returns_kop: 0 };
    if (week) {
      const dow = (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7; // пн = 0
      const start = addDays(d, -dow);
      let b = buckets[buckets.length - 1];
      if (!b || b.from !== (start < from ? from : start)) { b = { from: start < from ? from : start, to: d, revenue_kop: 0, profit_kop: 0, week: true }; buckets.push(b); }
      b.to = d; b.revenue_kop += x.revenue_kop; b.profit_kop += x.profit_kop;
    } else {
      buckets.push({ from: d, to: d, revenue_kop: x.revenue_kop, profit_kop: x.profit_kop, week: false });
    }
  }
}

function chart() {
  if (!buckets.length) return '<p class="empty">Нет данных за период</p>';
  const W = 1000; const H = 230; const L = 64; const R = 12; const T = 12; const B = 28;
  const max = Math.max(...buckets.map((b) => Math.max(b.revenue_kop, b.profit_kop)), 1);
  const min = Math.min(0, ...buckets.map((b) => Math.min(b.revenue_kop, b.profit_kop)));
  const y = (v) => T + ((max - v) / (max - min)) * (H - T - B);
  const step = (W - L - R) / buckets.length;
  const bw = Math.max(2, Math.min(36, step * 0.62));
  const ticks = [max, max / 2, 0, ...(min < 0 ? [min] : [])];
  const short = (kop) => { const v = kop / 100; return Math.abs(v) >= 1e6 ? `${(v / 1e6).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} млн` : Math.abs(v) >= 1e3 ? `${Math.round(v / 1e3).toLocaleString('ru-RU')} тыс` : `${Math.round(v)}`; };
  const labelEvery = Math.ceil(buckets.length / 12);
  const line = buckets.map((b, i) => `${(L + step * i + step / 2).toFixed(1)},${y(b.profit_kop).toFixed(1)}`).join(' ');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Выручка и прибыль по периодам">
    ${ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid ${v === 0 ? 'zero' : ''}"/><text x="${L - 8}" y="${y(v) + 4}" class="tick" text-anchor="end">${short(v)}</text>`).join('')}
    ${buckets.map((b, i) => `<rect data-i="${i}" class="cbar" x="${(L + step * i + (step - bw) / 2).toFixed(1)}" y="${y(Math.max(b.revenue_kop, 0)).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0, y(0) - y(Math.max(b.revenue_kop, 0))).toFixed(1)}" rx="2"/>`).join('')}
    <polyline points="${line}" class="pline"/>
    ${buckets.map((b, i) => `<circle cx="${(L + step * i + step / 2).toFixed(1)}" cy="${y(b.profit_kop).toFixed(1)}" r="${buckets.length > 40 ? 2 : 3}" class="pdot ${b.profit_kop < 0 ? 'neg' : ''}"/>`).join('')}
    ${buckets.map((b, i) => (i % labelEvery === 0 ? `<text x="${(L + step * i + step / 2).toFixed(1)}" y="${H - 8}" class="tick" text-anchor="middle">${dm(b.from)}</text>` : '')).join('')}
    ${buckets.map((b, i) => `<rect data-i="${i}" class="hit" x="${(L + step * i).toFixed(1)}" y="${T}" width="${step.toFixed(1)}" height="${H - T - B}"/>`).join('')}
  </svg><div class="tip" id="tip" hidden></div>`;
}

function bindChart() {
  const svg = $('#chart svg');
  if (!svg) return;
  const tip = $('#tip');
  svg.addEventListener('mousemove', (e) => {
    const i = e.target.dataset?.i;
    if (i == null) { tip.hidden = true; return; }
    const b = buckets[i];
    tip.hidden = false;
    tip.innerHTML = `<b>${b.week ? `${dmy(b.from)} — ${dmy(b.to)}` : dmy(b.from)}</b><br>Выручка: ${rub(b.revenue_kop)}<br>Прибыль: <span class="${cls(b.profit_kop)}">${rub(b.profit_kop)}</span>${b.revenue_kop ? ` · ${pct(share(b.profit_kop, b.revenue_kop))}` : ''}`;
    const box = $('#chart').getBoundingClientRect();
    const x = Math.min(e.clientX - box.left + 14, box.width - 190);
    tip.style.left = `${x}px`;
    tip.style.top = `${e.clientY - box.top - 10}px`;
    svg.querySelectorAll('.cbar').forEach((r) => r.classList.toggle('on', r.dataset.i === i));
  });
  svg.addEventListener('mouseleave', () => { tip.hidden = true; svg.querySelectorAll('.cbar.on').forEach((r) => r.classList.remove('on')); });
  svg.addEventListener('click', (e) => {
    const i = e.target.dataset?.i;
    if (i != null) setPeriod(buckets[i].from, buckets[i].to);
  });
}

// ---------- Таблицы ----------------------------------------------------------
function bar(value, max, tone = '') {
  const w = max ? Math.max(2, Math.round((Math.abs(value) / max) * 100)) : 0;
  return `<span class="bar ${tone}"><i style="width:${w}%"></i></span>`;
}

const SORTS = [
  ['product_name', 'Товар', ''], ['qty', 'Продано', 'num'], ['returns_rate_pct', 'Возвраты', 'num'], ['revenue_kop', 'Выручка', 'num'],
  ['profit_kop', 'Прибыль', 'num'], ['margin_pct', 'Маржа', 'num'], ['stock_value_kop', 'В остатках', 'num'], ['days_of_stock', 'Запас', 'num'],
];

function productsTable(d) {
  const q = (state.prodQuery || '').trim().toLowerCase();
  let list = d.byProduct.filter((p) => !q || p.product_name.toLowerCase().includes(q));
  if (!list.length) return '<p class="empty">Нет товаров</p>';
  const { key, dir } = state.sort;
  list = [...list].sort((a, b) => {
    const av = a[key]; const bv = b[key];
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    return (typeof av === 'string' ? av.localeCompare(bv, 'ru') : av - bv) * dir;
  });
  const max = Math.max(...list.map((p) => Math.abs(p.profit_kop)), 1);
  const rows = list.map((p) => {
    const open = state.expanded.has(p.product_id);
    const subs = open ? d.rows.filter((r) => r.product_id === p.product_id).map((r) => `<tr class="sub" data-drill="combo:${r.product_id}:${r.marketplace}">
        <td>${esc(r.marketplace_name)}</td><td class="num">${num(r.qty)}</td><td class="num">${r.qty ? pct(share(r.returns_qty, r.qty)) : '—'}</td>
        <td class="num">${rub(r.revenue_kop)}</td><td class="num ${cls(r.profit_kop)}">${rub(r.profit_kop)}</td><td class="num">${pct(r.margin_pct)}</td><td></td><td></td></tr>`).join('') : '';
    return `<tr class="${p.profit_kop < 0 ? 'row-bad' : ''}">
      <td><button class="exp" data-expand="${p.product_id}" aria-label="По площадкам">${open ? '▾' : '▸'}</button>
        <a data-drill="product:${p.product_id}" class="pname">${esc(p.product_name)}</a> ${flagChips(p.flags)}</td>
      <td class="num">${num(p.qty)}</td>
      <td class="num">${p.returns_qty ? `${pct(p.returns_rate_pct)}` : '—'}</td>
      <td class="num">${rub(p.revenue_kop)}</td>
      <td class="num ${cls(p.profit_kop)}"><b>${rub(p.profit_kop)}</b>${bar(p.profit_kop, max, p.profit_kop < 0 ? 'neg' : '')}</td>
      <td class="num">${pct(p.margin_pct)}</td>
      <td class="num">${p.stock_qty ? `${rub(p.stock_value_kop)}<small>${num(p.stock_qty)} шт.</small>` : '—'}</td>
      <td class="num">${p.days_of_stock != null ? `${num(p.days_of_stock)} дн.` : '—'}</td></tr>${subs}`;
  }).join('');
  return `<div class="scroll"><table class="tbl products">
    <thead><tr>${SORTS.map(([k, label, c]) => `<th class="${c} sortable ${key === k ? 'sorted' : ''}" data-sort="${k}">${label}${key === k ? (dir > 0 ? ' ↑' : ' ↓') : ''}</th>`).join('')}</tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

const SEGMENTS = [['cogs', 'себестоимость'], ['commission', 'комиссия'], ['logistics', 'логистика'], ['advertising', 'реклама'], ['storage', 'хранение'], ['other', 'прочее'], ['profit', 'прибыль']];

function structureBar(x) {
  const parts = SEGMENTS.map(([k, label]) => [k, label, k === 'cogs' ? x.cogs_kop : k === 'profit' ? Math.max(x.profit_kop, 0) : x[`${k}_kop`]]).filter(([, , v]) => v > 0);
  const base = Math.max(x.revenue_kop, parts.reduce((a, [, , v]) => a + v, 0), 1);
  return `<div class="stack">${parts.map(([k, label, v]) => `<i class="s-${k}" style="width:${(v / base) * 100}%" title="${label}: ${rub(v)} (${pct(share(v, x.revenue_kop))} выручки)"></i>`).join('')}</div>`;
}

function marketplaces(d) {
  if (!d.byMarketplace.length) return '<p class="empty">Нет продаж за период</p>';
  const all = { ...d.totals, marketplace_name: 'Всего' };
  return `<div class="mps">${[...d.byMarketplace, all].map((m) => `
    <button class="mp ${m.marketplace ? '' : 'total'}" ${m.marketplace ? `data-drill="mp:${m.marketplace}"` : 'data-drill="profit"'}>
      <div class="mp-head"><b>${esc(m.marketplace_name)}</b><span class="${cls(m.profit_kop)}">${rub(m.profit_kop)} прибыли · ${pct(m.margin_pct)}</span></div>
      <div class="mp-meta">Выручка ${rub(m.revenue_kop)} · расходы площадки ${pct(share(m.expenses_kop, m.revenue_kop))}${m.returns_kop ? ` · возвраты ${pct(share(m.returns_kop, m.gross_revenue_kop))}` : ''}</div>
      ${structureBar(m)}
    </button>`).join('')}</div>
  <div class="legend">${SEGMENTS.filter(([k]) => k === 'cogs' || k === 'profit' || d.totals[`${k}_kop`]).map(([k, label]) => `<span><i class="s-${k}"></i>${label}</span>`).join('')}</div>`;
}

function expenseMatrix(d) {
  if (!d.totals.expenses_kop) return '<p class="empty">Нет расходов за период</p>';
  const mps = d.byMarketplace;
  const types = Object.keys(EXP).filter((k) => d.totals[`${k}_kop`]);
  const shares = mps.flatMap((m) => types.map((k) => share(m[`${k}_kop`], m.revenue_kop) || 0));
  const maxShare = Math.max(...shares);
  const cell = (amount, revenue, drill) => {
    const s = share(amount, revenue);
    return `<td class="num ${s === maxShare && drill.split(':').length > 2 ? 'hot' : ''}" data-drill="${drill}">${rub(amount)}<small>${revenue ? `${pct(s)} выручки` : ''}</small></td>`;
  };
  return `<div class="scroll"><table class="tbl click matrix">
    <thead><tr><th>Статья</th>${mps.map((m) => `<th class="num">${esc(m.marketplace_name)}</th>`).join('')}<th class="num">Итого</th></tr></thead>
    <tbody>
      ${types.map((k) => `<tr><td>${EXP[k]}</td>${mps.map((m) => cell(m[`${k}_kop`], m.revenue_kop, `expenses:${k}:${m.marketplace}`)).join('')}
        ${cell(d.totals[`${k}_kop`], d.totals.revenue_kop, `expenses:${k}`)}</tr>`).join('')}
      <tr class="total"><td>Всего</td>${mps.map((m) => cell(m.expenses_kop, m.revenue_kop, `expenses::${m.marketplace}`)).join('')}
        ${cell(d.totals.expenses_kop, d.totals.revenue_kop, 'expenses')}</tr>
    </tbody></table></div>
    <p class="note">Подсвечена статья с наибольшей долей в выручке площадки.</p>`;
}

function stockTable(d) {
  if (!d.stock.products.length) return '<p class="empty">Остатков нет</p>';
  const flagsBy = new Map(d.byProduct.map((p) => [p.product_id, p.flags]));
  const maxV = Math.max(...d.stock.products.map((p) => p.value_kop));
  return `<div class="scroll"><table class="tbl click">
    <thead><tr><th>Товар</th><th class="num">Остаток</th><th class="num">Стоимость</th><th></th><th class="num">Продаж в день</th><th class="num">Хватит на</th><th>Партии FIFO</th></tr></thead>
    <tbody>${d.stock.products.map((p) => {
    const f = (flagsBy.get(p.product_id) || []).filter((x) => x === 'dead' || x === 'ending');
    const batches = p.batches.slice(0, 3).map((b) => `<span class="chip">${num(b.remaining_qty)} × ${rub(b.unit_cost_kop)}${b.kind === 'return' ? ' ↩' : ''}</span>`).join(' ');
    return `<tr data-drill="stock:${p.product_id}">
      <td><b>${esc(p.product_name)}</b> ${flagChips(f)}</td><td class="num">${num(p.qty)} шт.</td><td class="num"><b>${rub(p.value_kop)}</b></td>
      <td class="barcell">${bar(p.value_kop, maxV, 'stockbar')}</td>
      <td class="num">${p.per_day ? p.per_day.toLocaleString('ru-RU') : '—'}</td>
      <td class="num">${p.days_of_stock != null ? `${num(p.days_of_stock)} дн.` : '—'}</td>
      <td>${batches}${p.batches.length > 3 ? ` <span class="muted">+${p.batches.length - 3}</span>` : ''}</td></tr>`;
  }).join('')}
      <tr class="total"><td>Итого</td><td class="num">${num(d.stock.qty)} шт.</td><td class="num">${rub(d.stock.value_kop)}</td><td colspan="4"></td></tr>
    </tbody></table></div>`;
}

// ---------- Операции ---------------------------------------------------------
const TABS = [['sales', 'Продажи'], ['returns', 'Возвраты'], ['receipts', 'Поступления'], ['other', 'Прочие расходы'], ['api', 'Загрузки из API']];

function opsList() {
  const q = state.q.trim().toLowerCase();
  const match = (x) => (!q || x.product_name.toLowerCase().includes(q) || String(x.id) === q) && (!state.mp || !x.marketplace || x.marketplace === state.mp);
  if (state.tab === 'sales') return state.ops.sales.filter(match).reverse();
  if (state.tab === 'returns') return state.ops.returns.filter(match).reverse();
  if (state.tab === 'receipts') return state.receipts.filter(match).reverse();
  if (state.tab === 'other') return state.ops.other.filter(match).reverse();
  return [];
}

function opsCard() {
  const counts = { sales: state.ops.sales.length, returns: state.ops.returns.length, receipts: state.receipts.length, other: state.ops.other.length };
  const head = `<div class="tabs">${TABS.map(([k, t]) => `<button class="tab ${state.tab === k ? 'active' : ''}" data-tab="${k}">${t}${counts[k] != null ? ` <span class="count">${num(counts[k])}</span>` : ''}</button>`).join('')}</div>`;
  if (state.tab === 'api') return head + apiBox();
  const list = opsList();
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  state.page = Math.min(state.page, pages - 1);
  const pageRows = list.slice(state.page * PAGE, (state.page + 1) * PAGE);
  const filters = `<div class="filters">
    <input class="search" id="opsSearch" placeholder="Товар или № операции" value="${esc(state.q)}">
    ${state.tab !== 'receipts' ? `<select id="opsMp"><option value="">Все площадки</option>${Object.entries(MP).map(([k, v]) => `<option value="${k}" ${state.mp === k ? 'selected' : ''}>${v}</option>`).join('')}</select>` : ''}
    <span class="muted">${num(list.length)} записей · новые сверху</span></div>`;
  const pager = pages > 1 ? `<div class="pager"><button class="btn" data-page="-1" ${state.page ? '' : 'disabled'}>←</button><span>${state.page + 1} из ${pages}</span><button class="btn" data-page="1" ${state.page < pages - 1 ? '' : 'disabled'}>→</button></div>` : '';
  return head + filters + (pageRows.length ? opsTable(pageRows) : '<p class="empty">Нет записей</p>') + pager;
}

const srcCell = (x) => `<span class="src">${esc(SRC[x.source] || x.source)}</span>${x.updated_at ? ' <span class="src upd" title="Площадка изменила данные задним числом">обновлено</span>' : ''}`;
const delBtn = (kind, id) => `<button class="del" data-del="${kind}:${id}" title="Удалить операцию">✕</button>`;

function opsTable(rows) {
  if (state.tab === 'sales') {
    return `<div class="scroll"><table class="tbl click">
      <thead><tr><th>№</th><th>Дата</th><th>Площадка</th><th>Товар</th><th class="num">Шт.</th><th class="num">Цена</th><th class="num">Выручка</th><th class="num">Себест. FIFO</th><th class="num">Расходы</th><th class="num">Прибыль</th><th>Источник</th><th></th></tr></thead>
      <tbody>${rows.map((s) => `<tr data-drill="sale:${s.id}">
        <td class="muted">${s.id}</td><td>${dmy(s.sale_date)}</td><td>${esc(s.marketplace_name)}</td><td>${esc(s.product_name)}${s.returned_qty ? ` <span class="flag warn">↩ ${s.returned_qty}</span>` : ''}</td>
        <td class="num">${s.qty}</td><td class="num">${rub(s.unit_price_kop)}</td><td class="num">${rub(s.revenue_kop)}</td><td class="num">${rub(s.cogs_kop)}</td>
        <td class="num">${rub(s.expenses_kop)}</td><td class="num ${cls(s.profit_kop)}"><b>${rub(s.profit_kop)}</b></td>
        <td>${srcCell(s)}</td><td>${delBtn('sales', s.id)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  if (state.tab === 'returns') {
    return `<div class="scroll"><table class="tbl click">
      <thead><tr><th>№</th><th>Дата</th><th>Продажа</th><th>Площадка</th><th>Товар</th><th class="num">Шт.</th><th>Состояние</th><th class="num">Выручка</th><th class="num">Себест.</th><th class="num">Логистика</th><th class="num">Влияние на прибыль</th><th>Источник</th><th></th></tr></thead>
      <tbody>${rows.map((r) => `<tr data-drill="return:${r.id}">
        <td class="muted">${r.id}</td><td>${dmy(r.return_date)}</td><td>№${r.sale_id} от ${dm(r.sale_date)}</td><td>${esc(r.marketplace_name)}</td><td>${esc(r.product_name)}</td>
        <td class="num">${r.qty}</td><td>${r.restockable ? '<span class="flag ok">в продажу</span>' : '<span class="flag bad">брак</span>'}</td>
        <td class="num">${minus(-r.revenue_kop)}</td><td class="num">${r.cogs_kop ? `+${rub(-r.cogs_kop)}` : '—'}</td><td class="num">${rub(r.expenses_kop)}</td>
        <td class="num neg"><b>${rub(r.profit_kop)}</b></td><td>${srcCell(r)}</td><td>${delBtn('returns', r.id)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  if (state.tab === 'receipts') {
    return `<div class="scroll"><table class="tbl">
      <thead><tr><th>№</th><th>Дата</th><th>Товар</th><th class="num">Шт.</th><th class="num">Цена закупки</th><th class="num">Сумма</th><th class="num">Продано из партии</th><th class="num">Осталось</th><th>Источник</th><th></th></tr></thead>
      <tbody>${rows.map((r) => `<tr>
        <td class="muted">${r.id}</td><td>${dmy(r.receipt_date)}</td><td>${esc(r.product_name)}</td><td class="num">${num(r.qty)}</td><td class="num">${rub(r.unit_cost_kop)}</td>
        <td class="num">${rub(r.total_kop)}</td><td class="num">${num(r.sold_qty)}</td><td class="num"><b>${num(r.remaining_qty)}</b></td>
        <td>${srcCell(r)}</td><td>${delBtn('receipts', r.id)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  return `<div class="scroll"><table class="tbl">
    <thead><tr><th>Дата</th><th>Площадка</th><th>Товар</th><th>Статья</th><th class="num">Сумма</th><th>Источник</th></tr></thead>
    <tbody>${rows.map((e) => `<tr><td>${dmy(e.expense_date)}</td><td>${esc(e.marketplace_name)}</td><td>${esc(e.product_name)}</td>
      <td>${EXP[e.type]}</td><td class="num">${rub(e.amount_kop)}</td><td>${srcCell(e)}</td></tr>`).join('')}</tbody></table></div>`;
}

function apiBox() {
  const ds = state.info.datasets.find((x) => x.id === state.info.dataset);
  return `<div class="api-box">
      <p>Продажи, возвраты и расходы загружаются из имитации API Ozon и Wildberries (<code>data/mock</code>), поступления — из выгрузки учётной системы.
      Каждая операция сначала сохраняется в сыром слое с хэшем содержимого: повтор той же операции пропускается, изменённая — обновляется, после чего FIFO пересчитывается.</p>
      <div class="api-actions">
        <button class="btn" data-action="resync">Повторить загрузку Ozon и WB</button>
        <button class="btn" data-action="wb-correction" ${state.info.corrected ? 'disabled' : ''}>Площадка прислала корректировку задним числом</button>
      </div>
      <p class="muted">Первая кнопка проверяет защиту от дублей. Вторая имитирует изменение данных площадкой: ${esc(ds?.correction_note || '')}.${state.info.corrected ? ' <b>Корректировка уже загружена.</b>' : ''}</p>
    </div>
    <div class="scroll"><table class="tbl">
      <thead><tr><th>Время (UTC)</th><th>Источник</th><th class="num">Получено</th><th class="num">Новых</th><th class="num">Обновлено</th><th class="num">Пропущено (дубли)</th><th class="num">Не сопоставлено</th></tr></thead>
      <tbody>${state.log.map((l) => `<tr><td>${esc(l.started_at)}</td><td>${esc(SRC[l.source] || l.source)}</td><td class="num">${num(l.received)}</td>
        <td class="num">${num(l.inserted)}</td><td class="num">${num(l.updated)}</td><td class="num">${num(l.skipped)}</td><td class="num">${num(l.unmapped)}</td></tr>`).join('')}</tbody>
    </table></div>`;
}

// ---------- Детализация ----------------------------------------------------
const sum = (arr, fn) => arr.reduce((a, x) => a + fn(x), 0);

function check(rowsSum, reportSum, what = 'итог SQL-отчёта') {
  const ok = rowsSum === reportSum;
  return `<div class="check ${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✕'} Сверка: сумма операций ${rub(rowsSum)} ${ok ? '=' : '≠'} ${what} ${rub(reportSum)}</div>`;
}

const lineLabel = (x) => (x.kind === 'sale' ? `Продажа №${x.id}` : x.kind === 'return' ? `Возврат №${x.id}${x.restockable ? '' : ' (брак)'}` : EXP[x.type]);
const lineDrill = (x) => (x.kind === 'sale' ? `data-drill="sale:${x.id}"` : x.kind === 'return' ? `data-drill="return:${x.id}"` : '');

/** Таблица «по товарам» + список операций. value(x) — вклад строки в показатель. */
function linesDrill(lines, value, columns, reportSum, limit = 60) {
  const byP = new Map();
  for (const x of lines) {
    const v = value(x);
    if (!v) continue;
    const key = x.product_id ?? 0;
    if (!byP.has(key)) byP.set(key, { id: key, name: x.product_name, n: 0, v: 0 });
    const g = byP.get(key); g.n++; g.v += v;
  }
  const groups = [...byP.values()].sort((a, b) => Math.abs(b.v) - Math.abs(a.v));
  const used = lines.filter((x) => value(x));
  const total = sum(used, value);
  return `
    ${groups.length > 1 ? `<h4>По товарам</h4>
    <table class="tbl click"><thead><tr><th>Товар</th><th class="num">Операций</th><th class="num">Сумма</th><th class="num">Доля</th></tr></thead>
    <tbody>${groups.map((g) => `<tr data-drill="product:${g.id}"><td>${esc(g.name)}</td><td class="num">${num(g.n)}</td><td class="num ${cls(g.v)}">${rub(g.v)}</td><td class="num">${pct(share(Math.abs(g.v), sum(groups, (x) => Math.abs(x.v))))}</td></tr>`).join('')}</tbody></table>` : ''}
    ${check(total, reportSum)}
    <h4>Операции <span class="muted">${num(used.length)}${used.length > limit ? `, показаны последние ${limit}` : ''}</span></h4>
    <table class="tbl click"><thead><tr><th>Дата</th><th>Операция</th>${columns.map(([h]) => `<th class="num">${h}</th>`).join('')}</tr></thead>
    <tbody>${used.slice(-limit).reverse().map((x) => `<tr ${lineDrill(x)}><td>${dm(x.date)}</td><td>${lineLabel(x)}<small>${esc(x.product_name)} · ${esc(x.marketplace_name || '')}</small></td>
      ${columns.map(([, f]) => `<td class="num">${f(x)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

function reportSumOf(filter, key) {
  return sum(state.dash.rows.filter(filter), (r) => r[key]);
}

function drillContent(kind, args) {
  const d = state.dash;
  const t = d.totals;
  const lines = allLines();

  if (kind === 'revenue') {
    return ['Выручка', `<p class="formula">Выручка = продажи ${rub(t.gross_revenue_kop)} − возвраты ${rub(t.returns_kop)} = <b>${rub(t.revenue_kop)}</b></p>
      ${linesDrill(lines, (x) => x.revenue_kop, [['Выручка', (x) => `<span class="${cls(x.revenue_kop)}">${rub(x.revenue_kop)}</span>`]], t.revenue_kop)}`];
  }
  if (kind === 'returns') {
    return ['Возвраты', `<p class="formula">Возвраты уменьшают выручку в день возврата: <b>${rub(t.returns_kop)}</b> (${num(t.returns_qty)} шт.). Вернувшийся в продажу товар восстанавливает себестоимость и снова попадает в остатки, брак — нет.</p>
      ${linesDrill(state.ops.returns, (x) => -x.revenue_kop, [['Сумма', (x) => rub(-x.revenue_kop)], ['Себест.', (x) => (x.cogs_kop ? `+${rub(-x.cogs_kop)}` : 'брак')]], t.returns_kop)}`];
  }
  if (kind === 'cogs') {
    return ['Себестоимость по FIFO', `<p class="formula">Каждая продажа списывает товар из самых ранних партий. Себестоимость = списания ${rub(t.cogs_kop + sum(state.ops.returns, (x) => -x.cogs_kop))} − сторно по возвратам ${rub(sum(state.ops.returns, (x) => -x.cogs_kop))} = <b>${rub(t.cogs_kop)}</b></p>
      ${linesDrill(lines, (x) => x.cogs_kop, [['Себестоимость', (x) => rub(x.cogs_kop)]], t.cogs_kop)}`];
  }
  if (kind === 'expenses') {
    const [type, mp] = args;
    const value = (x) => (!mp || x.marketplace === mp ? (type ? x.expenses[type] : x.expenses_kop) : 0);
    const report = reportSumOf((r) => !mp || r.marketplace === mp, type ? `${type}_kop` : 'expenses_kop');
    const title = `Расходы${type ? ` · ${EXP[type].toLowerCase()}` : ''}${mp ? ` · ${MP[mp]}` : ''}`;
    const rev = mp ? reportSumOf((r) => r.marketplace === mp, 'revenue_kop') : t.revenue_kop;
    return [title, `<p class="formula">Сумма = <b>${rub(report)}</b>${rev ? ` · ${pct(share(report, rev))} выручки${mp ? ` ${MP[mp]}` : ''}` : ''}</p>
      ${linesDrill(lines, value, [['Сумма', (x) => rub(value(x))]], report)}`];
  }
  if (kind === 'profit') {
    return ['Чистая прибыль', `<p class="formula">Прибыль = выручка ${rub(t.revenue_kop)} − себестоимость ${rub(t.cogs_kop)} − расходы ${rub(t.expenses_kop)} = <b>${rub(t.profit_kop)}</b> · маржа ${pct(t.margin_pct)}</p>
      ${linesDrill(lines, (x) => x.profit_kop, [['Выручка', (x) => rub(x.revenue_kop)], ['Себест.', (x) => rub(x.cogs_kop)], ['Расходы', (x) => rub(x.expenses_kop)], ['Прибыль', (x) => `<b class="${cls(x.profit_kop)}">${rub(x.profit_kop)}</b>`]], t.profit_kop)}`];
  }
  if (kind === 'product' || kind === 'mp' || kind === 'combo') {
    const id = kind === 'mp' ? null : Number(args[0]);
    const mp = kind === 'mp' ? args[0] : kind === 'combo' ? args[1] : null;
    const f = (x) => (id == null || (x.product_id ?? 0) === id) && (!mp || x.marketplace === mp);
    const rows = d.rows.filter(f);
    const sel = lines.filter(f);
    const prod = id != null ? d.byProduct.find((p) => p.product_id === id) : null;
    const title = kind === 'mp' ? MP[mp] : kind === 'combo' ? `${prod?.product_name || ''} · ${MP[mp]}` : prod?.product_name || 'Товар';
    const r = { revenue: sum(rows, (x) => x.revenue_kop), cogs: sum(rows, (x) => x.cogs_kop), exp: sum(rows, (x) => x.expenses_kop), profit: sum(rows, (x) => x.profit_kop) };
    const parts = Object.keys(EXP).map((k) => [k, sum(rows, (x) => x[`${k}_kop`])]).filter(([, v]) => v);
    const qty = sum(rows, (x) => x.qty);
    const stock = id != null ? d.stock.products.find((p) => p.product_id === id) : null;
    const split = kind === 'product' && rows.length > 1 ? `<table class="tbl click"><thead><tr><th>Площадка</th><th class="num">Шт.</th><th class="num">Выручка</th><th class="num">Прибыль</th><th class="num">Маржа</th></tr></thead>
      <tbody>${rows.map((x) => `<tr data-drill="combo:${x.product_id}:${x.marketplace}"><td>${esc(x.marketplace_name)}</td><td class="num">${num(x.qty)}</td><td class="num">${rub(x.revenue_kop)}</td><td class="num ${cls(x.profit_kop)}">${rub(x.profit_kop)}</td><td class="num">${pct(x.margin_pct)}</td></tr>`).join('')}</tbody></table>` : '';
    return [title, `
      ${prod?.flags?.length && kind === 'product' ? `<p>${flagChips(prod.flags)}</p>` : ''}
      <p class="formula">Прибыль = ${rub(r.revenue)} − ${rub(r.cogs)} − ${rub(r.exp)} = <b class="${cls(r.profit)}">${rub(r.profit)}</b> · маржа ${pct(share(r.profit, r.revenue))}</p>
      ${qty ? `<div class="unit"><div><span>Продано</span><b>${num(qty)} шт.</b></div><div><span>Прибыль с единицы</span><b class="${cls(r.profit)}">${rub(Math.round(r.profit / qty))}</b></div>
        <div><span>Себестоимость с единицы</span><b>${rub(Math.round(r.cogs / qty))}</b></div><div><span>Расходы площадок с единицы</span><b>${rub(Math.round(r.exp / qty))}</b></div></div>` : ''}
      ${parts.length ? `<p class="muted">Расходы: ${parts.map(([k, v]) => `${EXP[k].toLowerCase()} ${rub(v)} (${pct(share(v, r.revenue))} выручки)`).join(', ')}.</p>` : ''}
      ${stock ? `<p class="muted">В остатке ${stock.qty} шт. на ${rub(stock.value_kop)}${stock.days_of_stock != null ? `, хватит примерно на ${stock.days_of_stock} дн.` : ''} <a data-drill="stock:${id}">партии →</a></p>` : ''}
      ${split}
      ${linesDrill(sel, (x) => x.profit_kop, [['Выручка', (x) => rub(x.revenue_kop)], ['Прибыль', (x) => `<b class="${cls(x.profit_kop)}">${rub(x.profit_kop)}</b>`]], r.profit)}`];
  }
  if (kind === 'stock') {
    const id = args[0] ? Number(args[0]) : null;
    const prods = d.stock.products.filter((p) => id == null || p.product_id === id);
    const batches = prods.flatMap((p) => p.batches.map((b) => ({ ...b, product_name: p.product_name })));
    const total = id == null ? d.stock.value_kop : prods[0]?.value_kop || 0;
    return [id == null ? 'Деньги в остатках' : `Остатки · ${prods[0]?.product_name || ''}`, `<p class="formula">Остаток партии = поступило − списано продажами по FIFO. Стоимость = Σ (остаток × себестоимость партии) = <b>${rub(total)}</b></p>
      <table class="tbl"><thead><tr><th>Товар</th><th>Партия</th><th class="num">Было</th><th class="num">Осталось</th><th class="num">Цена</th><th class="num">Стоимость</th></tr></thead>
      <tbody>${batches.map((b) => `<tr><td>${esc(b.product_name)}</td><td>${b.kind === 'return' ? '↩ возврат' : 'поступление'} от ${dmy(b.lot_date)}</td><td class="num">${num(b.received_qty)}</td>
      <td class="num">${num(b.remaining_qty)}</td><td class="num">${rub(b.unit_cost_kop)}</td><td class="num">${rub(b.value_kop)}</td></tr>`).join('')}</tbody></table>
      ${check(sum(batches, (b) => b.value_kop), total, 'итог отчёта по остаткам')}`];
  }
  if (kind === 'sale') {
    const s = state.ops.sales.find((x) => x.id === Number(args[0]));
    if (!s) return ['Продажа', '<p class="empty">Продажа вне выбранного периода</p>'];
    const exps = Object.entries(s.expenses).filter(([, v]) => v);
    const rets = state.ops.returns.filter((r) => r.sale_id === s.id);
    return [`Продажа №${s.id} · ${s.marketplace_name}`, `
      <dl class="kv">
        <dt>Дата</dt><dd>${dmy(s.sale_date)}</dd>
        <dt>Товар</dt><dd><a data-drill="product:${s.product_id}">${esc(s.product_name)}</a></dd>
        <dt>Источник</dt><dd>${esc(SRC[s.source] || s.source)}${s.external_id ? ` · <code>${esc(s.external_id)}</code>` : ''}${s.updated_at ? ` · обновлено площадкой ${esc(s.updated_at)}` : ''}</dd>
      </dl>
      <table class="tbl calc">
        <tr><td>Выручка: ${s.qty} × ${rub(s.unit_price_kop)}</td><td class="num">${rub(s.revenue_kop)}</td></tr>
        <tr class="grp"><td colspan="2">Себестоимость по FIFO</td></tr>
        ${s.allocations.map((a) => `<tr><td class="ind">${a.kind === 'return' ? '↩ вернувшийся товар' : 'партия'} от ${dmy(a.lot_date)}: ${a.qty} × ${rub(a.unit_cost_kop)}</td><td class="num">−${rub(a.cost_kop)}</td></tr>`).join('')}
        ${s.allocated_qty < s.qty ? `<tr><td class="ind neg">не хватает ${s.qty - s.allocated_qty} шт. в партиях</td><td></td></tr>` : ''}
        <tr class="grp"><td colspan="2">Расходы площадки</td></tr>
        ${exps.length ? exps.map(([k, v]) => `<tr><td class="ind">${EXP[k]}</td><td class="num">−${rub(v)}</td></tr>`).join('') : '<tr><td class="ind muted">нет</td><td></td></tr>'}
        <tr class="total"><td>Прибыль · маржа ${pct(s.margin_pct)}</td><td class="num ${cls(s.profit_kop)}">${rub(s.profit_kop)}</td></tr>
      </table>
      ${s.returned_qty ? `<p class="muted">По продаже оформлено возвратов: ${s.returned_qty} шт. ${rets.map((r) => `<a data-drill="return:${r.id}">№${r.id}</a>`).join(', ')} — они учитываются в дату возврата.</p>` : ''}
      ${s.returned_qty < s.qty ? `<button class="btn" data-return-sale="${s.id}">↩ Оформить возврат</button>` : ''}`];
  }
  if (kind === 'return') {
    const r = state.ops.returns.find((x) => x.id === Number(args[0]));
    if (!r) return ['Возврат', '<p class="empty">Возврат вне выбранного периода</p>'];
    return [`Возврат №${r.id} · ${r.marketplace_name}`, `
      <dl class="kv">
        <dt>Дата возврата</dt><dd>${dmy(r.return_date)}</dd>
        <dt>Продажа</dt><dd><a data-drill="sale:${r.sale_id}">№${r.sale_id} от ${dmy(r.sale_date)}</a></dd>
        <dt>Товар</dt><dd>${esc(r.product_name)}</dd>
        <dt>Состояние</dt><dd>${r.restockable ? 'вернулся в продажу — снова в остатках по исходной себестоимости' : 'брак — списан, себестоимость не восстанавливается'}</dd>
        <dt>Источник</dt><dd>${esc(SRC[r.source] || r.source)}${r.external_id ? ` · <code>${esc(r.external_id)}</code>` : ''}</dd>
      </dl>
      <table class="tbl calc">
        <tr><td>Минус выручка: ${r.qty} × ${rub(r.unit_price_kop)}</td><td class="num">${rub(r.revenue_kop)}</td></tr>
        <tr><td>${r.restockable ? 'Сторно себестоимости (товар вернулся)' : `Себестоимость брака ${rub(r.writeoff_kop)} остаётся в расходах`}</td><td class="num">${r.cogs_kop ? `+${rub(-r.cogs_kop)}` : '0 ₽'}</td></tr>
        <tr><td>Обратная логистика</td><td class="num">−${rub(r.expenses_kop)}</td></tr>
        <tr class="total"><td>Влияние на прибыль</td><td class="num neg">${rub(r.profit_kop)}</td></tr>
      </table>`];
  }
  return ['', ''];
}

function openDrill(spec) {
  state.drill = spec;
  const [kind, ...args] = spec.split(':');
  const [title, html] = drillContent(kind, args);
  $('#drawerTitle').textContent = title;
  $('#drawerBody').innerHTML = html;
  $('#drawerBody').scrollTop = 0;
  document.body.classList.add('drawer-open');
}
const closeDrill = () => { document.body.classList.remove('drawer-open'); state.drill = null; };

// ---------- Баннер «было → стало» -----------------------------------------
function showBanner(title, before, after, undo, result) {
  const labels = [['revenue', 'Выручка'], ['cogs', 'Себестоимость'], ['expenses', 'Расходы'], ['profit', 'Прибыль'], ['margin', 'Маржа'], ['stock', 'Остатки']];
  const changed = labels.filter(([k]) => before[k] !== after[k]);
  const fmt = (k, v) => (k === 'margin' ? pct(v) : rub(v));
  const stats = result?.stats ? Object.entries(result.stats).map(([src, s]) =>
    `${SRC[src] || src}: новых ${num(s.inserted)}, обновлено ${num(s.updated)}, дублей пропущено ${num(s.skipped)}${s.unmapped ? `, не сопоставлено ${s.unmapped}` : ''}`).join(' · ') : '';
  const el = $('#banner');
  el.hidden = false;
  el.innerHTML = `<div class="banner-in">
    <div><b>${esc(title)}</b>${stats ? `<div class="muted">${esc(stats)}</div>` : ''}
      <div class="diff">${changed.length ? changed.map(([k, l]) => {
    const dl = after[k] - before[k];
    // рост затрат — плохо, рост выручки/прибыли — хорошо, остатки — нейтрально
    const tone = k === 'stock' ? '' : (k === 'cogs' || k === 'expenses' ? dl < 0 : dl > 0) ? 'pos' : 'neg';
    const txt = k === 'margin' ? `${dl > 0 ? '+' : dl < 0 ? '−' : ''}${Math.abs(Math.round(dl * 10) / 10).toLocaleString('ru-RU')} п.п.` : signedRub(dl);
    return `<span>${l}: ${fmt(k, before[k])} → <b>${fmt(k, after[k])}</b> <i class="${tone}">${txt}</i></span>`;
  }).join('') : '<span class="muted">Показатели выбранного периода не изменились.</span>'}</div></div>
    <div class="banner-actions">${undo ? '<button class="btn" id="undoBtn">Отменить</button>' : ''}<button class="icon" id="bannerClose" aria-label="Скрыть">✕</button></div>
  </div>`;
  if (undo) {
    $('#undoBtn').onclick = async () => {
      try { await undo(); el.hidden = true; await load(); toast('Операция отменена'); } catch (e) { toast(e.message, true); }
    };
  }
  $('#bannerClose').onclick = () => { el.hidden = true; };
}

function toast(text, bad = false) {
  const t = document.createElement('div');
  t.className = `toast ${bad ? 'bad' : ''}`;
  t.textContent = text;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), bad ? 6000 : 3000);
}

// ---------- Формы ----------------------------------------------------------
const anchorDate = () => state.info.last_date || new Date().toISOString().slice(0, 10);

function openForm(kind, ctx = {}) {
  const form = $('#opForm');
  const date = anchorDate();
  const productOptions = state.products.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  const actions = '<div class="form-error" id="formError"></div><div class="form-actions"><button type="button" class="btn" data-close-form>Отмена</button><button class="btn primary" type="submit">Добавить и пересчитать</button></div>';
  if (kind === 'receipt') {
    form.innerHTML = `<h3>Новое поступление</h3>
      <label>Товар<input name="product_name" list="productList" required placeholder="Начните вводить название">
        <datalist id="productList">${state.products.map((p) => `<option value="${esc(p.name)}">`).join('')}</datalist></label>
      <div class="row"><label>Дата<input type="date" name="date" value="${date}" required></label>
        <label>Количество, шт.<input name="qty" inputmode="numeric" value="10" required></label></div>
      <label>Цена закупки за 1 шт., ₽<input name="unit_cost" inputmode="decimal" required placeholder="1000"></label>
      <p class="muted">Новое название создаст карточку товара. Поступление более ранней датой пересчитает себестоимость уже прошедших продаж.</p>${actions}`;
  } else if (kind === 'sale') {
    form.innerHTML = `<h3>Новая продажа</h3>
      <div class="row"><label>Товар<select name="product_id" required>${productOptions}</select></label>
        <label>Площадка<select name="marketplace"><option value="ozon">Ozon</option><option value="wb">Wildberries</option></select></label></div>
      <div class="row"><label>Дата<input type="date" name="date" value="${date}" required></label>
        <label>Количество, шт.<input name="qty" inputmode="numeric" value="1" required></label>
        <label>Цена за 1 шт., ₽<input name="unit_price" inputmode="decimal" required placeholder="1500"></label></div>
      <fieldset><legend>Расходы площадки по этой продаже, ₽</legend>
        <div class="row"><label>Комиссия<input name="commission" inputmode="decimal" placeholder="0"></label>
          <label>Логистика<input name="logistics" inputmode="decimal" placeholder="0"></label>
          <label>Реклама<input name="advertising" inputmode="decimal" placeholder="0"></label></div></fieldset>
      <p class="muted" id="salePreview">Себестоимость рассчитается автоматически по FIFO. Продажа сверх остатка на дату будет отклонена.</p>${actions}`;
  } else {
    const s = ctx.sale;
    const left = s.qty - s.returned_qty;
    form.innerHTML = `<h3>Возврат по продаже №${s.id}</h3>
      <p class="muted">${esc(s.product_name)} · ${esc(s.marketplace_name)} · продано ${s.qty} шт. по ${rub(s.unit_price_kop)} ${dmy(s.sale_date)}</p>
      <input type="hidden" name="sale_id" value="${s.id}">
      <div class="row"><label>Дата возврата<input type="date" name="date" value="${anchorDate() < s.sale_date ? s.sale_date : anchorDate()}" min="${s.sale_date}" required></label>
        <label>Количество, шт.<input name="qty" inputmode="numeric" value="${left}" required></label></div>
      <label>Состояние товара<select name="restockable"><option value="1">Вернулся в продажу — снова в остатках</option><option value="0">Брак — списать</option></select></label>
      <label>Обратная логистика, ₽<input name="logistics" inputmode="decimal" placeholder="0"></label>
      <p class="muted">Выручка уменьшится в дату возврата. Если товар вернулся в продажу, себестоимость восстановится по исходным партиям FIFO.</p>${actions}`;
  }
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const path = { receipt: 'receipts', sale: 'sales', return: 'returns' }[kind];
    const title = { receipt: 'Поступление добавлено, FIFO пересчитан', sale: 'Продажа добавлена, FIFO пересчитан', return: 'Возврат оформлен, показатели пересчитаны' }[kind];
    try {
      await mutate(title, () => call('POST', path, data), (res) => call('DELETE', `${path}/${res.id}`));
      $('#formDialog').close();
    } catch (e) {
      $('#formError').textContent = e.message;
    }
  };
  $('#formDialog').showModal();
}

// ---------- Период ---------------------------------------------------------
function setPeriod(from, to) {
  state.from = from;
  state.to = to;
  state.page = 0;
  $('#from').value = from;
  $('#to').value = to;
  load().catch((e) => toast(e.message, true));
}
function presetRange(p) {
  const a = anchorDate();
  const [y, m] = a.split('-').map(Number);
  const iso = (yy, mm, dd) => new Date(Date.UTC(yy, mm - 1, dd)).toISOString().slice(0, 10);
  if (p === '7d') return [addDays(a, -6), a];
  if (p === '30d') return [addDays(a, -29), a];
  if (p === 'month') return [iso(y, m, 1), a];
  if (p === 'prev') return [iso(y, m - 1, 1), iso(y, m, 0)];
  return ['', ''];
}
function presetOf(from, to) {
  return ['all', '7d', '30d', 'month', 'prev'].find((p) => { const [f, t] = presetRange(p); return f === from && t === to; }) || '';
}

// ---------- События --------------------------------------------------------
document.addEventListener('click', async (ev) => {
  const t = ev.target;
  const del = t.closest('[data-del]');
  if (del) {
    ev.stopPropagation();
    if (!del.dataset.armed) {
      del.dataset.armed = '1';
      del.textContent = 'Удалить?';
      del.classList.add('armed');
      setTimeout(() => { if (del.isConnected) { delete del.dataset.armed; del.textContent = '✕'; del.classList.remove('armed'); } }, 3000);
      return;
    }
    const [path, id] = del.dataset.del.split(':');
    try { await mutate('Операция удалена, FIFO пересчитан', () => call('DELETE', `${path}/${id}`)); } catch (e) { toast(e.message, true); }
    return;
  }
  const exp = t.closest('[data-expand]');
  if (exp) {
    const id = Number(exp.dataset.expand);
    if (state.expanded.has(id)) state.expanded.delete(id); else state.expanded.add(id);
    $('#productsTable').innerHTML = productsTable(state.dash);
    return;
  }
  const sortBy = t.closest('[data-sort]');
  if (sortBy) {
    const k = sortBy.dataset.sort;
    state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : (k === 'product_name' ? 1 : -1) };
    $('#productsTable').innerHTML = productsTable(state.dash);
    return;
  }
  const ret = t.closest('[data-return-sale]');
  if (ret) { openForm('return', { sale: state.ops.sales.find((s) => s.id === Number(ret.dataset.returnSale)) }); return; }
  const drill = t.closest('[data-drill]');
  if (drill) { openDrill(drill.dataset.drill); return; }
  const tab = t.closest('[data-tab]');
  if (tab) { state.tab = tab.dataset.tab; state.page = 0; $('#opsCard').innerHTML = opsCard(); return; }
  const pg = t.closest('[data-page]');
  if (pg) { state.page += Number(pg.dataset.page); $('#opsCard').innerHTML = opsCard(); return; }
  const preset = t.closest('[data-preset]');
  if (preset) { setPeriod(...presetRange(preset.dataset.preset)); return; }
  const dsBtn = t.closest('[data-dataset]');
  if (dsBtn && dsBtn.dataset.dataset !== state.info.dataset) { await switchDataset(dsBtn.dataset.dataset); return; }
  if (t.closest('[data-open-form]')) { openForm(t.closest('[data-open-form]').dataset.openForm); return; }
  if (t.closest('[data-close-form]')) { $('#formDialog').close(); return; }
  const action = t.closest('[data-action]')?.dataset.action;
  try {
    if (action === 'resync') await mutate('Повторная загрузка из API', () => call('POST', 'sync', {}));
    if (action === 'wb-correction') {
      const note = state.info.datasets.find((x) => x.id === state.info.dataset)?.correction_note || '';
      await mutate(`Корректировка задним числом загружена. ${note}`, () => call('POST', 'simulate/wb-correction', {}));
      state.info = await call('GET', 'health');
      $('#opsCard').innerHTML = opsCard();
    }
    if (action === 'reset') {
      state.info = await call('POST', 'reset', { dataset: state.info.dataset });
      $('#banner').hidden = true;
      await load();
      toast('Изменения сброшены, данные набора загружены заново');
    }
  } catch (e) { toast(e.message, true); }
});

document.addEventListener('input', (ev) => {
  if (ev.target.id === 'prodSearch') {
    state.prodQuery = ev.target.value;
    $('#productsTable').innerHTML = productsTable(state.dash);
  }
  if (ev.target.id === 'opsSearch') {
    state.q = ev.target.value;
    state.page = 0;
    const pos = ev.target.selectionStart;
    $('#opsCard').innerHTML = opsCard();
    const inp = $('#opsSearch');
    inp.focus();
    inp.setSelectionRange(pos, pos);
  }
});
document.addEventListener('change', (ev) => {
  if (ev.target.id === 'opsMp') { state.mp = ev.target.value; state.page = 0; $('#opsCard').innerHTML = opsCard(); }
});

async function switchDataset(id) {
  $('#main').classList.add('busy');
  try {
    state.info = await call('POST', 'reset', { dataset: id });
    const url = new URL(location.href);
    url.searchParams.set('dataset', id);
    history.replaceState(null, '', url);
    $('#banner').hidden = true;
    closeDrill();
    state.expanded.clear();
    setPeriod('', '');
    toast(`Загружен набор «${state.info.datasets.find((x) => x.id === id).label}»`);
  } catch (e) { toast(e.message, true); } finally { $('#main').classList.remove('busy'); }
}

$('#from').addEventListener('change', (e) => setPeriod(e.target.value, state.to));
$('#to').addEventListener('change', (e) => setPeriod(state.from, e.target.value));
$('#drawerClose').onclick = closeDrill;
$('#scrim').onclick = closeDrill;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrill(); });

// ---------- Старт ----------------------------------------------------------
(async () => {
  try {
    await initTransport();
    state.info = await call('GET', 'health');
    const wanted = new URLSearchParams(location.search).get('dataset');
    if (wanted && wanted !== state.info.dataset && state.info.datasets.some((x) => x.id === wanted)) {
      state.info = await call('POST', 'reset', { dataset: wanted });
    }
    $('#foot').innerHTML = `<a href="${REPO_URL}" target="_blank" rel="noopener">Исходный код</a> ·
      <a href="${REPO_URL}/blob/main/docs/architecture.md" target="_blank" rel="noopener">Архитектура и БД</a> ·
      <a href="${REPO_URL}/blob/main/docs/answers.md" target="_blank" rel="noopener">Развитие и эксплуатация</a> ·
      <a href="${REPO_URL}/blob/main/sql/report_pnl.sql" target="_blank" rel="noopener">SQL-отчёт</a>
      <span class="muted">· Демо-магазин содержит синтетические данные, сгенерированные для демонстрации.</span>`;
    setPeriod('', '');
  } catch (e) {
    $('#main').innerHTML = `<div class="loading bad">Не удалось запустить: ${esc(e.message)}</div>`;
  }
})();
