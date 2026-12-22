// Интерфейс собственника. Работает в двух режимах с одним контрактом API:
//  - server: локальный Node-сервер (npm start);
//  - demo:   без сервера, ядро и SQLite в браузере (GitHub Pages).

const REPO_URL = 'https://github.com/Blogofy/expim';

// ---------- Утилиты --------------------------------------------------------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rub = (kop) => `${(kop / 100).toLocaleString('ru-RU', { minimumFractionDigits: kop % 100 ? 2 : 0, maximumFractionDigits: 2 })} ₽`;
const signedRub = (kop) => `${kop > 0 ? '+' : kop < 0 ? '−' : ''}${rub(Math.abs(kop))}`;
const pct = (v) => (v == null ? '—' : `${v.toLocaleString('ru-RU', { maximumFractionDigits: 1 })} %`);
const share = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);
const dmy = (iso) => (iso ? iso.split('-').reverse().join('.') : '');
const dm = (iso) => dmy(iso).slice(0, 5);
const isoDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const MP = { ozon: 'Ozon', wb: 'Wildberries' };
const EXP = { commission: 'Комиссия', logistics: 'Логистика', advertising: 'Реклама', other: 'Прочее' };
const SRC = { manual: 'вручную', ozon: 'API Ozon', wb: 'API WB', purchases: 'учётная система' };
const cls = (kop) => (kop < 0 ? 'neg' : '');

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
  const handle = await startDemo();
  call = async (method, path, body) => {
    const [p, qs] = path.split('?');
    const r = handle(method, p, Object.fromEntries(new URLSearchParams(qs || '')), body || {});
    if (r.status !== 200) throw new Error(r.body.error);
    return r.body;
  };
}

// ---------- Состояние ------------------------------------------------------
const state = { from: '', to: '', dash: null, sales: [], receipts: [], expenses: [], products: [], log: [], tab: 'sales' };

async function load() {
  const q = `?from=${state.from}&to=${state.to}`;
  [state.dash, state.sales, state.receipts, state.expenses, state.products, state.log] = await Promise.all([
    call('GET', `dashboard${q}`), call('GET', `sales${q}`), call('GET', `receipts${q}`),
    call('GET', `expenses${q}`), call('GET', 'products'), call('GET', 'import-log'),
  ]);
  render();
}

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
function render() {
  const d = state.dash;
  const periodText = d.period.from === '0001-01-01' && d.period.to === '9999-12-31'
    ? 'весь период'
    : `${d.period.from === '0001-01-01' ? 'начала учёта' : dmy(d.period.from)} — ${d.period.to === '9999-12-31' ? 'сегодня' : dmy(d.period.to)}`;
  const stockAt = d.period.to === '9999-12-31' ? 'сейчас' : `на ${dmy(d.period.to)}`;

  $('#main').innerHTML = `
    ${d.warnings.length ? `<section class="warn">${d.warnings.map((w) => `<div>⚠ ${esc(w.text)}</div>`).join('')}</section>` : ''}
    <section class="summary card">
      <div class="summary-head"><h2>Главное за ${esc(periodText)}</h2><span class="hint">нажмите на любую цифру — откроется, из каких операций она сложилась</span></div>
      <ol class="insights">${insights(d, stockAt).map((i) => `<li>${i}</li>`).join('')}</ol>
    </section>
    <section class="kpis">${kpis(d, stockAt)}</section>
    <div class="grid2">
      <section class="card"><h3>Прибыль по товарам</h3>${productsTable(d)}</section>
      <section class="card"><h3>Маркетплейсы</h3>${marketplaces(d)}</section>
    </div>
    <div class="grid2">
      <section class="card"><h3>Где расходы</h3>${expenseMatrix(d)}</section>
      <section class="card"><h3>Деньги в остатках <span class="muted">${esc(stockAt)}</span></h3>${stockTable(d)}</section>
    </div>
    <section class="card ops">
      <div class="tabs">
        ${[['sales', `Продажи (${state.sales.length})`], ['receipts', `Поступления (${state.receipts.length})`], ['api', 'Загрузки из API']]
    .map(([k, t]) => `<button class="tab ${state.tab === k ? 'active' : ''}" data-tab="${k}">${t}</button>`).join('')}
      </div>
      <div id="opsBody">${opsBody()}</div>
    </section>`;
}

function insights(d, stockAt) {
  const t = d.totals;
  if (!t.sales_count && !d.stock.qty) return ['За выбранный период операций нет. Выберите другой период или добавьте операцию.'];
  const out = [];
  out.push(`Компания заработала <a data-drill="profit" class="${t.profit_kop < 0 ? 'neg' : 'pos'}"><b>${rub(t.profit_kop)}</b></a> чистой прибыли
    с выручки <a data-drill="revenue">${rub(t.revenue_kop)}</a> — маржа <b>${pct(t.margin_pct)}</b>.`);

  const prods = d.byProduct.filter((p) => p.revenue_kop > 0);
  if (prods.length) {
    const best = prods[0];
    const bestMargin = [...prods].sort((a, b) => b.margin_pct - a.margin_pct)[0];
    out.push(`Больше всего прибыли приносит <a data-drill="product:${best.product_id}"><b>${esc(best.product_name)}</b></a> — ${rub(best.profit_kop)}${bestMargin !== best ? `; самая высокая маржа у <a data-drill="product:${bestMargin.product_id}"><b>${esc(bestMargin.product_name)}</b></a> — ${pct(bestMargin.margin_pct)}` : ` при марже ${pct(best.margin_pct)}`}.`);
  }

  const combos = d.rows.filter((r) => r.revenue_kop > 0);
  if (combos.length > 1) {
    const weak = [...combos].sort((a, b) => a.margin_pct - b.margin_pct)[0];
    out.push(`Слабое место: <a data-drill="combo:${weak.product_id}:${weak.marketplace}"><b>${esc(weak.product_name)} на ${esc(weak.marketplace_name)}</b></a> —
      маржа ${pct(weak.margin_pct)}, расходы площадки забирают ${pct(share(weak.expenses_kop, weak.revenue_kop))} выручки.`);
  }

  if (t.expenses_kop) {
    const [type, amount] = Object.keys(EXP).map((k) => [k, t[`${k}_kop`]]).sort((a, b) => b[1] - a[1])[0];
    const mpTop = [...d.byMarketplace].filter((m) => m.revenue_kop).sort((a, b) => share(b.expenses_kop, b.revenue_kop) - share(a.expenses_kop, a.revenue_kop))[0];
    out.push(`Крупнейшая статья расходов — <a data-drill="expenses:${type}"><b>${EXP[type].toLowerCase()}</b></a>: ${rub(amount)}
      (${pct(share(amount, t.expenses_kop))} всех расходов).${mpTop ? ` Дороже всего продавать на <a data-drill="mp:${mpTop.marketplace}"><b>${esc(mpTop.marketplace_name)}</b></a>: расходы — ${pct(share(mpTop.expenses_kop, mpTop.revenue_kop))} выручки.` : ''}`);
  }

  if (d.stock.qty) {
    out.push(`В товарных остатках ${esc(stockAt)} — <a data-drill="stock"><b>${rub(d.stock.value_kop)}</b></a> (${d.stock.qty} шт.):
      ${d.stock.products.map((p) => `${esc(p.product_name)} — ${rub(p.value_kop)}`).join(', ')}.`);
  }
  return out;
}

function kpis(d, stockAt) {
  const t = d.totals;
  const card = (drill, label, value, sub, extra = '') =>
    `<button class="kpi ${extra}" data-drill="${drill}"><span class="kpi-label">${label}</span><span class="kpi-value">${value}</span><span class="kpi-sub">${sub}</span></button>`;
  return [
    card('revenue', 'Выручка', rub(t.revenue_kop), `${t.sales_count} продаж · ${t.qty} шт.`),
    card('cogs', 'Себестоимость (FIFO)', rub(t.cogs_kop), `${pct(share(t.cogs_kop, t.revenue_kop))} выручки`),
    card('expenses', 'Расходы площадок', rub(t.expenses_kop), `${pct(share(t.expenses_kop, t.revenue_kop))} выручки`),
    card('profit', 'Чистая прибыль', rub(t.profit_kop), 'выручка − себестоимость − расходы', t.profit_kop < 0 ? 'bad' : 'good'),
    card('profit', 'Маржинальность', pct(t.margin_pct), 'прибыль / выручка'),
    card('stock', 'Деньги в остатках', rub(d.stock.value_kop), `${d.stock.qty} шт. ${stockAt}`),
  ].join('');
}

function bar(value, max, neg) {
  const w = max ? Math.max(2, Math.round((Math.abs(value) / max) * 100)) : 0;
  return `<span class="bar ${neg ? 'neg' : ''}"><i style="width:${w}%"></i></span>`;
}

function productsTable(d) {
  if (!d.byProduct.length) return '<p class="empty">Нет продаж за период</p>';
  const max = Math.max(...d.byProduct.map((p) => Math.abs(p.profit_kop)), 1);
  const rows = d.byProduct.map((p) => {
    const subs = d.rows.filter((r) => r.product_id === p.product_id)
      .map((r) => `<tr class="sub" data-drill="combo:${r.product_id}:${r.marketplace}">
        <td>└ ${esc(r.marketplace_name)}</td><td class="num">${r.qty}</td><td class="num">${rub(r.revenue_kop)}</td>
        <td class="num">${rub(r.cogs_kop)}</td><td class="num">${rub(r.expenses_kop)}</td>
        <td class="num ${cls(r.profit_kop)}">${rub(r.profit_kop)}</td><td class="num">${pct(r.margin_pct)}</td><td></td></tr>`).join('');
    return `<tr data-drill="product:${p.product_id}">
      <td><b>${esc(p.product_name)}</b></td><td class="num">${p.qty}</td><td class="num">${rub(p.revenue_kop)}</td>
      <td class="num">${rub(p.cogs_kop)}</td><td class="num">${rub(p.expenses_kop)}</td>
      <td class="num ${cls(p.profit_kop)}"><b>${rub(p.profit_kop)}</b></td><td class="num"><b>${pct(p.margin_pct)}</b></td>
      <td class="barcell">${bar(p.profit_kop, max, p.profit_kop < 0)}</td></tr>${subs}`;
  }).join('');
  return `<div class="scroll"><table class="tbl click">
    <thead><tr><th>Товар</th><th class="num">Шт.</th><th class="num">Выручка</th><th class="num">Себест.</th><th class="num">Расходы</th><th class="num">Прибыль</th><th class="num">Маржа</th><th></th></tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

function marketplaces(d) {
  if (!d.byMarketplace.length) return '<p class="empty">Нет продаж за период</p>';
  return `<div class="mps">${d.byMarketplace.map((m) => {
    const parts = Object.keys(EXP).filter((k) => m[`${k}_kop`]);
    return `<button class="mp" data-drill="mp:${m.marketplace}">
      <div class="mp-head"><b>${esc(m.marketplace_name)}</b><span class="${cls(m.profit_kop)}">${rub(m.profit_kop)} прибыли</span></div>
      <dl>
        <dt>Выручка</dt><dd>${rub(m.revenue_kop)}</dd>
        <dt>Маржа</dt><dd>${pct(m.margin_pct)}</dd>
        <dt>Расходы площадки</dt><dd>${rub(m.expenses_kop)} · ${pct(share(m.expenses_kop, m.revenue_kop))} выручки</dd>
      </dl>
      <div class="stack" title="Структура выручки">
        <i class="s-cogs" style="flex:${m.cogs_kop}"></i>
        ${parts.map((k) => `<i class="s-${k}" style="flex:${m[`${k}_kop`]}"></i>`).join('')}
        <i class="s-profit" style="flex:${Math.max(m.profit_kop, 0)}"></i>
      </div>
    </button>`;
  }).join('')}</div>
  <div class="legend"><span><i class="s-cogs"></i>себестоимость</span><span><i class="s-commission"></i>комиссия</span><span><i class="s-logistics"></i>логистика</span><span><i class="s-advertising"></i>реклама</span><span><i class="s-profit"></i>прибыль</span></div>`;
}

function expenseMatrix(d) {
  if (!d.totals.expenses_kop) return '<p class="empty">Нет расходов за период</p>';
  const mps = d.byMarketplace;
  const types = Object.keys(EXP).filter((k) => d.totals[`${k}_kop`]);
  const max = Math.max(...mps.flatMap((m) => types.map((k) => m[`${k}_kop`])));
  const cell = (amount, revenue, drill) => `<td class="num ${amount === max ? 'hot' : ''}" data-drill="${drill}">
    ${rub(amount)}<small>${revenue ? `${pct(share(amount, revenue))} выручки` : ''}</small></td>`;
  return `<div class="scroll"><table class="tbl click matrix">
    <thead><tr><th>Статья</th>${mps.map((m) => `<th class="num">${esc(m.marketplace_name)}</th>`).join('')}<th class="num">Итого</th></tr></thead>
    <tbody>
      ${types.map((k) => `<tr><td>${EXP[k]}</td>${mps.map((m) => cell(m[`${k}_kop`], m.revenue_kop, `expenses:${k}:${m.marketplace}`)).join('')}
        ${cell(d.totals[`${k}_kop`], d.totals.revenue_kop, `expenses:${k}`)}</tr>`).join('')}
      <tr class="total"><td>Всего</td>${mps.map((m) => cell(m.expenses_kop, m.revenue_kop, `expenses::${m.marketplace}`)).join('')}
        ${cell(d.totals.expenses_kop, d.totals.revenue_kop, 'expenses')}</tr>
    </tbody></table></div>`;
}

function stockTable(d) {
  if (!d.stock.products.length) return '<p class="empty">Остатков нет</p>';
  return `<div class="scroll"><table class="tbl click">
    <thead><tr><th>Товар</th><th class="num">Остаток</th><th class="num">Стоимость</th><th>Партии (FIFO)</th></tr></thead>
    <tbody>${d.stock.products.map((p) => `<tr data-drill="stock">
      <td><b>${esc(p.product_name)}</b></td><td class="num">${p.qty} шт.</td><td class="num"><b>${rub(p.value_kop)}</b></td>
      <td>${p.batches.map((b) => `<span class="chip">${b.remaining_qty} × ${rub(b.unit_cost_kop)} <small>от ${dm(b.receipt_date)}</small></span>`).join(' ')}</td></tr>`).join('')}
      <tr class="total"><td>Итого</td><td class="num">${d.stock.qty} шт.</td><td class="num">${rub(d.stock.value_kop)}</td><td></td></tr>
    </tbody></table></div>`;
}

function delBtn(kind, id) {
  return `<button class="del" data-del="${kind}:${id}" title="Удалить операцию">✕</button>`;
}

function opsBody() {
  if (state.tab === 'sales') {
    if (!state.sales.length) return '<p class="empty">Нет продаж за период</p>';
    return `<div class="scroll"><table class="tbl click">
      <thead><tr><th>Дата</th><th>Площадка</th><th>Товар</th><th class="num">Шт.</th><th class="num">Цена</th><th class="num">Выручка</th><th class="num">Себест. FIFO</th><th class="num">Расходы</th><th class="num">Прибыль</th><th>Источник</th><th></th></tr></thead>
      <tbody>${state.sales.map((s) => `<tr data-drill="sale:${s.id}">
        <td>${dmy(s.sale_date)}</td><td>${esc(s.marketplace_name)}</td><td>${esc(s.product_name)}</td><td class="num">${s.qty}</td>
        <td class="num">${rub(s.unit_price_kop)}</td><td class="num">${rub(s.revenue_kop)}</td><td class="num">${rub(s.cogs_kop)}</td>
        <td class="num">${rub(s.expenses_kop)}</td><td class="num ${cls(s.profit_kop)}"><b>${rub(s.profit_kop)}</b></td>
        <td><span class="src">${esc(SRC[s.source] || s.source)}</span>${s.updated_at ? ' <span class="src upd" title="Площадка изменила данные задним числом">обновлено</span>' : ''}</td>
        <td>${delBtn('sales', s.id)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  if (state.tab === 'receipts') {
    if (!state.receipts.length) return '<p class="empty">Нет поступлений за период</p>';
    return `<div class="scroll"><table class="tbl">
      <thead><tr><th>Дата</th><th>Товар</th><th class="num">Шт.</th><th class="num">Цена закупки</th><th class="num">Сумма</th><th class="num">Списано</th><th class="num">Остаток партии</th><th>Источник</th><th></th></tr></thead>
      <tbody>${state.receipts.map((r) => `<tr>
        <td>${dmy(r.receipt_date)}</td><td>${esc(r.product_name)}</td><td class="num">${r.qty}</td><td class="num">${rub(r.unit_cost_kop)}</td>
        <td class="num">${rub(r.total_kop)}</td><td class="num">${r.sold_qty}</td><td class="num"><b>${r.remaining_qty}</b></td>
        <td><span class="src">${esc(SRC[r.source] || r.source)}</span></td><td>${delBtn('receipts', r.id)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  return `<div class="api-box">
      <p>Продажи и расходы загружаются из имитации API Ozon и Wildberries (<code>data/mock</code>), поступления — из выгрузки учётной системы.
      Каждая операция сначала сохраняется в сыром слое с хэшем содержимого: повтор той же операции пропускается, изменённая — обновляется, после чего FIFO пересчитывается.</p>
      <div class="api-actions">
        <button class="btn" data-action="resync">Повторить загрузку Ozon и WB</button>
        <button class="btn" data-action="wb-correction">WB прислал корректировку за 06.12</button>
      </div>
      <p class="muted">Первая кнопка проверяет защиту от дублей. Вторая имитирует изменение данных площадкой задним числом: логистика по продаже WB от 06.12 стала 90 ₽ вместо 50 ₽.</p>
    </div>
    <div class="scroll"><table class="tbl">
      <thead><tr><th>Время (UTC)</th><th>Источник</th><th class="num">Получено</th><th class="num">Новых</th><th class="num">Обновлено</th><th class="num">Пропущено (дубли)</th><th class="num">Не сопоставлено</th></tr></thead>
      <tbody>${state.log.map((l) => `<tr><td>${esc(l.started_at)}</td><td>${esc(SRC[l.source] || l.source)}</td><td class="num">${l.received}</td>
        <td class="num">${l.inserted}</td><td class="num">${l.updated}</td><td class="num">${l.skipped}</td><td class="num">${l.unmapped}</td></tr>`).join('')}</tbody>
    </table></div>`;
}

// ---------- Детализация ----------------------------------------------------
function check(rowsSum, reportSum) {
  const ok = rowsSum === reportSum;
  return `<div class="check ${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✕'} Сверка: сумма строк ${rub(rowsSum)} ${ok ? '=' : '≠'} итог SQL-отчёта ${rub(reportSum)}</div>`;
}

function salesProfitTable(sales, unlinkedKop = 0) {
  return `<table class="tbl click">
    <thead><tr><th>Продажа</th><th class="num">Выручка</th><th class="num">Себест.</th><th class="num">Расходы</th><th class="num">Прибыль</th><th class="num">Маржа</th></tr></thead>
    <tbody>${sales.map((s) => `<tr data-drill="sale:${s.id}">
      <td>${dm(s.sale_date)} · ${esc(s.marketplace_name)} · ${esc(s.product_name)}<small>${s.qty} × ${rub(s.unit_price_kop)}</small></td>
      <td class="num">${rub(s.revenue_kop)}</td><td class="num">−${rub(s.cogs_kop)}</td><td class="num">−${rub(s.expenses_kop)}</td>
      <td class="num ${cls(s.profit_kop)}"><b>${rub(s.profit_kop)}</b></td><td class="num">${pct(s.margin_pct)}</td></tr>`).join('')}
      ${unlinkedKop ? `<tr><td>Расходы без привязки к продаже</td><td></td><td></td><td class="num">−${rub(unlinkedKop)}</td><td class="num">−${rub(unlinkedKop)}</td><td></td></tr>` : ''}
    </tbody></table>`;
}

const sum = (arr, key) => arr.reduce((a, x) => a + x[key], 0);

function drillContent(kind, args) {
  const d = state.dash;
  const t = d.totals;
  const unlinked = state.expenses.filter((e) => e.sale_id == null);

  if (kind === 'revenue') {
    return ['Выручка', `<p class="formula">Выручка = Σ (количество × цена продажи) = <b>${rub(t.revenue_kop)}</b></p>
      <table class="tbl click"><thead><tr><th>Продажа</th><th class="num">Кол-во × цена</th><th class="num">Выручка</th></tr></thead>
      <tbody>${state.sales.map((s) => `<tr data-drill="sale:${s.id}"><td>${dm(s.sale_date)} · ${esc(s.marketplace_name)} · ${esc(s.product_name)}</td>
      <td class="num">${s.qty} × ${rub(s.unit_price_kop)}</td><td class="num">${rub(s.revenue_kop)}</td></tr>`).join('')}</tbody></table>
      ${check(sum(state.sales, 'revenue_kop'), t.revenue_kop)}`];
  }
  if (kind === 'cogs') {
    return ['Себестоимость по FIFO', `<p class="formula">Каждая продажа списывает товар из самых ранних партий. Себестоимость = Σ (списано × цена закупки партии) = <b>${rub(t.cogs_kop)}</b></p>
      ${state.sales.map((s) => `<div class="fifo" data-drill="sale:${s.id}"><div class="fifo-head"><span>${dm(s.sale_date)} · ${esc(s.marketplace_name)} · ${esc(s.product_name)} · ${s.qty} шт.</span><b>${rub(s.cogs_kop)}</b></div>
        ${s.allocations.map((a) => `<div class="fifo-line">партия от ${dmy(a.receipt_date)}: ${a.qty} × ${rub(a.unit_cost_kop)} = ${rub(a.cost_kop)}</div>`).join('')}
        ${s.allocated_qty < s.qty ? `<div class="fifo-line neg">не хватает ${s.qty - s.allocated_qty} шт. в партиях</div>` : ''}</div>`).join('')}
      ${check(sum(state.sales, 'cogs_kop'), t.cogs_kop)}`];
  }
  if (kind === 'expenses') {
    const [type, mp] = args;
    let list = state.expenses;
    if (type) list = list.filter((e) => e.type === type);
    if (mp) list = list.filter((e) => e.marketplace === mp);
    const report = d.rows.filter((r) => !mp || r.marketplace === mp).reduce((a, r) => a + (type ? r[`${type}_kop`] : r.expenses_kop), 0);
    const title = `Расходы${type ? ` · ${EXP[type].toLowerCase()}` : ''}${mp ? ` · ${MP[mp]}` : ''}`;
    return [title, `<p class="formula">Сумма = <b>${rub(report)}</b>${t.revenue_kop ? ` · ${pct(share(report, t.revenue_kop))} общей выручки` : ''}</p>
      <table class="tbl click"><thead><tr><th>Дата</th><th>Площадка</th><th>Товар</th><th>Статья</th><th class="num">Сумма</th></tr></thead>
      <tbody>${list.map((e) => `<tr ${e.sale_id ? `data-drill="sale:${e.sale_id}"` : ''}><td>${dm(e.expense_date)}</td><td>${esc(e.marketplace_name)}</td><td>${esc(e.product_name)}</td>
      <td>${EXP[e.type]}</td><td class="num">${rub(e.amount_kop)}</td></tr>`).join('')}</tbody></table>
      ${check(sum(list, 'amount_kop'), report)}`];
  }
  if (kind === 'profit') {
    const u = sum(unlinked, 'amount_kop');
    return ['Чистая прибыль', `<p class="formula">Прибыль = выручка ${rub(t.revenue_kop)} − себестоимость ${rub(t.cogs_kop)} − расходы ${rub(t.expenses_kop)} = <b>${rub(t.profit_kop)}</b> · маржа ${pct(t.margin_pct)}</p>
      ${salesProfitTable(state.sales, u)}
      ${check(sum(state.sales, 'profit_kop') - u, t.profit_kop)}`];
  }
  if (kind === 'product' || kind === 'mp' || kind === 'combo') {
    let sales = state.sales;
    let rows = d.rows;
    let title;
    if (kind === 'product') {
      const id = Number(args[0]);
      sales = sales.filter((s) => s.product_id === id);
      rows = rows.filter((r) => r.product_id === id);
      title = rows[0]?.product_name || 'Товар';
    } else if (kind === 'mp') {
      sales = sales.filter((s) => s.marketplace === args[0]);
      rows = rows.filter((r) => r.marketplace === args[0]);
      title = MP[args[0]];
    } else {
      const id = Number(args[0]);
      sales = sales.filter((s) => s.product_id === id && s.marketplace === args[1]);
      rows = rows.filter((r) => r.product_id === id && r.marketplace === args[1]);
      title = `${rows[0]?.product_name || 'Товар'} на ${MP[args[1]]}`;
    }
    const r = { revenue: sum(rows, 'revenue_kop'), cogs: sum(rows, 'cogs_kop'), exp: sum(rows, 'expenses_kop'), profit: sum(rows, 'profit_kop') };
    const parts = Object.keys(EXP).map((k) => [k, sum(rows, `${k}_kop`)]).filter(([, v]) => v);
    return [title, `<p class="formula">Прибыль = ${rub(r.revenue)} − ${rub(r.cogs)} − ${rub(r.exp)} = <b>${rub(r.profit)}</b> · маржа ${pct(share(r.profit, r.revenue))}</p>
      ${parts.length ? `<p class="muted">Расходы: ${parts.map(([k, v]) => `${EXP[k].toLowerCase()} ${rub(v)} (${pct(share(v, r.revenue))} выручки)`).join(', ')}.</p>` : ''}
      ${salesProfitTable(sales)}
      ${check(sum(sales, 'profit_kop'), r.profit)}`];
  }
  if (kind === 'stock') {
    const s = d.stock;
    const batches = s.products.flatMap((p) => p.batches.map((b) => ({ ...b, product_name: p.product_name })));
    return [`Деньги в остатках`, `<p class="formula">Остаток партии = поступило − списано продажами по FIFO. Стоимость = Σ (остаток × цена закупки партии) = <b>${rub(s.value_kop)}</b></p>
      <table class="tbl"><thead><tr><th>Товар</th><th>Партия</th><th class="num">Поступило</th><th class="num">Осталось</th><th class="num">Цена</th><th class="num">Стоимость</th></tr></thead>
      <tbody>${batches.map((b) => `<tr><td>${esc(b.product_name)}</td><td>от ${dmy(b.receipt_date)}</td><td class="num">${b.received_qty}</td>
      <td class="num">${b.remaining_qty}</td><td class="num">${rub(b.unit_cost_kop)}</td><td class="num">${rub(b.value_kop)}</td></tr>`).join('')}</tbody></table>
      ${check(sum(batches, 'value_kop'), s.value_kop)}`];
  }
  if (kind === 'sale') {
    const s = state.sales.find((x) => x.id === Number(args[0]));
    if (!s) return ['Продажа', '<p class="empty">Продажа вне выбранного периода</p>'];
    const exps = Object.entries(s.expenses).filter(([, v]) => v);
    return [`Продажа №${s.id} · ${s.marketplace_name}`, `
      <dl class="sale">
        <dt>Дата</dt><dd>${dmy(s.sale_date)}</dd>
        <dt>Товар</dt><dd>${esc(s.product_name)}</dd>
        <dt>Источник</dt><dd>${esc(SRC[s.source] || s.source)}${s.external_id ? ` · <code>${esc(s.external_id)}</code>` : ''}${s.updated_at ? ` · обновлено площадкой ${esc(s.updated_at)}` : ''}</dd>
      </dl>
      <table class="tbl calc">
        <tr><td>Выручка: ${s.qty} × ${rub(s.unit_price_kop)}</td><td class="num">${rub(s.revenue_kop)}</td></tr>
        <tr class="grp"><td colspan="2">Себестоимость по FIFO</td></tr>
        ${s.allocations.map((a) => `<tr><td class="ind">партия от ${dmy(a.receipt_date)}: ${a.qty} × ${rub(a.unit_cost_kop)}</td><td class="num">−${rub(a.cost_kop)}</td></tr>`).join('')}
        ${s.allocated_qty < s.qty ? `<tr><td class="ind neg">не хватает ${s.qty - s.allocated_qty} шт. в партиях</td><td></td></tr>` : ''}
        <tr class="grp"><td colspan="2">Расходы площадки</td></tr>
        ${exps.length ? exps.map(([k, v]) => `<tr><td class="ind">${EXP[k]}</td><td class="num">−${rub(v)}</td></tr>`).join('') : '<tr><td class="ind muted">нет</td><td></td></tr>'}
        <tr class="total"><td>Прибыль · маржа ${pct(s.margin_pct)}</td><td class="num ${cls(s.profit_kop)}">${rub(s.profit_kop)}</td></tr>
      </table>`];
  }
  return ['', ''];
}

function openDrill(spec) {
  const [kind, ...args] = spec.split(':');
  const [title, html] = drillContent(kind, args);
  $('#drawerTitle').textContent = title;
  $('#drawerBody').innerHTML = html;
  document.body.classList.add('drawer-open');
}
const closeDrill = () => document.body.classList.remove('drawer-open');

// ---------- Баннер «было → стало» -----------------------------------------
function showBanner(title, before, after, undo, result) {
  const labels = [['revenue', 'Выручка'], ['cogs', 'Себестоимость'], ['expenses', 'Расходы'], ['profit', 'Прибыль'], ['margin', 'Маржа'], ['stock', 'Остатки']];
  const changed = labels.filter(([k]) => before[k] !== after[k]);
  const fmt = (k, v) => (k === 'margin' ? pct(v) : rub(v));
  const stats = result?.stats ? Object.entries(result.stats).map(([src, s]) =>
    `${SRC[src] || src}: новых ${s.inserted}, обновлено ${s.updated}, дублей пропущено ${s.skipped}${s.unmapped ? `, не сопоставлено ${s.unmapped}` : ''}`).join(' · ') : '';
  const el = $('#banner');
  el.hidden = false;
  el.innerHTML = `<div class="banner-in">
    <div><b>${esc(title)}</b>${stats ? `<div class="muted">${esc(stats)}</div>` : ''}
      <div class="diff">${changed.length ? changed.map(([k, l]) => {
    const delta = after[k] - before[k];
    // рост затрат — плохо, рост выручки/прибыли — хорошо, остатки — нейтрально
    const tone = k === 'stock' ? '' : (k === 'cogs' || k === 'expenses' ? delta < 0 : delta > 0) ? 'pos' : 'neg';
    const d = k === 'margin'
      ? `${delta > 0 ? '+' : delta < 0 ? '−' : ''}${Math.abs(Math.round(delta * 10) / 10).toLocaleString('ru-RU')} п.п.`
      : signedRub(delta);
    return `<span>${l}: ${fmt(k, before[k])} → <b>${fmt(k, after[k])}</b> <i class="${tone}">${d}</i></span>`;
  }).join('') : '<span class="muted">Показатели выбранного периода не изменились.</span>'}</div></div>
    <div class="banner-actions">${undo ? '<button class="btn" id="undoBtn">Отменить</button>' : ''}<button class="icon" id="bannerClose" aria-label="Скрыть">✕</button></div>
  </div>`;
  if (undo) {
    $('#undoBtn').onclick = async () => {
      try {
        await undo();
        el.hidden = true;
        await load();
        toast('Операция отменена');
      } catch (e) { toast(e.message, true); }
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
function openForm(kind) {
  const today = isoDate(new Date());
  const form = $('#opForm');
  const productOptions = state.products.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  form.innerHTML = kind === 'receipt' ? `
    <h3>Новое поступление</h3>
    <label>Товар<input name="product_name" list="productList" required placeholder="Товар А или новое название">
      <datalist id="productList">${state.products.map((p) => `<option value="${esc(p.name)}">`).join('')}</datalist></label>
    <div class="row">
      <label>Дата<input type="date" name="date" value="${today}" required></label>
      <label>Количество, шт.<input name="qty" inputmode="numeric" value="1" required></label>
    </div>
    <label>Цена закупки за 1 шт., ₽<input name="unit_cost" inputmode="decimal" required placeholder="1000"></label>
    <p class="muted">Новое название создаст карточку товара. Поступление более ранней датой пересчитает себестоимость уже прошедших продаж.</p>
    <div class="form-error" id="formError"></div>
    <div class="form-actions"><button type="button" class="btn" data-close-form>Отмена</button><button class="btn primary" type="submit">Добавить и пересчитать</button></div>`
    : `
    <h3>Новая продажа</h3>
    <div class="row">
      <label>Товар<select name="product_id" required>${productOptions}</select></label>
      <label>Площадка<select name="marketplace"><option value="ozon">Ozon</option><option value="wb">Wildberries</option></select></label>
    </div>
    <div class="row">
      <label>Дата<input type="date" name="date" value="${today}" required></label>
      <label>Количество, шт.<input name="qty" inputmode="numeric" value="1" required></label>
      <label>Цена за 1 шт., ₽<input name="unit_price" inputmode="decimal" required placeholder="1500"></label>
    </div>
    <fieldset><legend>Расходы площадки по этой продаже, ₽</legend>
      <div class="row">
        <label>Комиссия<input name="commission" inputmode="decimal" placeholder="0"></label>
        <label>Логистика<input name="logistics" inputmode="decimal" placeholder="0"></label>
        <label>Реклама<input name="advertising" inputmode="decimal" placeholder="0"></label>
      </div>
    </fieldset>
    <p class="muted">Себестоимость рассчитается автоматически по FIFO. Продажа сверх остатка на дату будет отклонена.</p>
    <div class="form-error" id="formError"></div>
    <div class="form-actions"><button type="button" class="btn" data-close-form>Отмена</button><button class="btn primary" type="submit">Добавить и пересчитать</button></div>`;
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    try {
      const path = kind === 'receipt' ? 'receipts' : 'sales';
      await mutate(kind === 'receipt' ? 'Поступление добавлено, FIFO пересчитан' : 'Продажа добавлена, FIFO пересчитан',
        () => call('POST', path, data),
        (res) => call('DELETE', `${path}/${res.id}`));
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
  $('#from').value = from;
  $('#to').value = to;
  document.querySelectorAll('#presets button').forEach((b) => b.classList.toggle('active', b.dataset.preset === presetOf(from, to)));
  load().catch((e) => toast(e.message, true));
}
function presetRange(p) {
  const now = new Date();
  if (p === 'month') return [isoDate(new Date(now.getFullYear(), now.getMonth(), 1)), isoDate(new Date(now.getFullYear(), now.getMonth() + 1, 0))];
  if (p === 'prev') return [isoDate(new Date(now.getFullYear(), now.getMonth() - 1, 1)), isoDate(new Date(now.getFullYear(), now.getMonth(), 0))];
  return ['', ''];
}
function presetOf(from, to) {
  return ['all', 'month', 'prev'].find((p) => { const [f, t] = presetRange(p); return f === from && t === to; }) || '';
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
  const drill = t.closest('[data-drill]');
  if (drill) { openDrill(drill.dataset.drill); return; }
  const tab = t.closest('[data-tab]');
  if (tab) { state.tab = tab.dataset.tab; render(); return; }
  const preset = t.closest('[data-preset]');
  if (preset) { setPeriod(...presetRange(preset.dataset.preset)); return; }
  if (t.closest('[data-open-form]')) { openForm(t.closest('[data-open-form]').dataset.openForm); return; }
  if (t.closest('[data-close-form]')) { $('#formDialog').close(); return; }
  const action = t.closest('[data-action]')?.dataset.action;
  try {
    if (action === 'resync') await mutate('Повторная загрузка из API', () => call('POST', 'sync', {}));
    if (action === 'wb-correction') await mutate('WB изменил данные за 06.12 — продажа обновлена, отчёт пересчитан', () => call('POST', 'simulate/wb-correction', {}));
    if (action === 'reset') {
      await call('POST', 'reset', {});
      $('#banner').hidden = true;
      await load();
      toast('Данные возвращены к тестовым из задания');
    }
  } catch (e) { toast(e.message, true); }
});

$('#from').addEventListener('change', (e) => setPeriod(e.target.value, state.to));
$('#to').addEventListener('change', (e) => setPeriod(state.from, e.target.value));
$('#drawerClose').onclick = closeDrill;
$('#scrim').onclick = closeDrill;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrill(); });

// ---------- Старт ----------------------------------------------------------
(async () => {
  try {
    await initTransport();
    $('#modebar').innerHTML = MODE === 'demo'
      ? `<span><b>Демо в браузере:</b> то же ядро и те же SQL-запросы, что и на сервере; SQLite работает через WebAssembly, изменения хранятся только у вас.</span>
         <button class="link" data-action="reset">Сбросить к тестовым данным</button>`
      : `<span><b>Локальный сервер</b> · SQLite: <code>data/expim.sqlite</code></span><button class="link" data-action="reset">Сбросить к тестовым данным</button>`;
    $('#foot').innerHTML = `<a href="${REPO_URL}" target="_blank" rel="noopener">Исходный код</a> ·
      <a href="${REPO_URL}/blob/main/docs/architecture.md" target="_blank" rel="noopener">Архитектура и БД (задание 1)</a> ·
      <a href="${REPO_URL}/blob/main/docs/answers.md" target="_blank" rel="noopener">Развитие и эксплуатация (задание 3)</a> ·
      <a href="${REPO_URL}/blob/main/sql/report_pnl.sql" target="_blank" rel="noopener">SQL-отчёт</a>`;
    setPeriod('', '');
  } catch (e) {
    $('#main').innerHTML = `<div class="loading bad">Не удалось запустить: ${esc(e.message)}</div>`;
  }
})();
