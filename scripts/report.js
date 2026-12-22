// Отчёт в консоли теми же SQL-запросами, что и в интерфейсе.
//   npm run report                                   — данные задания, весь период
//   npm run report -- 2026-12-06 2026-12-07          — за период
//   npm run report -- --dataset=extended             — демо-магазин
import { openNodeDb } from '../server/db-node.js';
import { loadSql, loadFeeds } from '../server/load.js';
import { createApp } from '../src/core/app.js';

const args = process.argv.slice(2);
const dataset = (args.find((a) => a.startsWith('--dataset=')) || '--dataset=task').split('=')[1];
const [from, to] = args.filter((a) => !a.startsWith('--'));
const app = createApp({ db: openNodeDb(':memory:'), sql: loadSql(), feeds: loadFeeds(), mode: 'cli', defaultDataset: dataset });
const d = app.ledger.dashboard(from, to);
const r = (kop) => `${(kop / 100).toLocaleString('ru-RU')} ₽`;

console.log(`Набор: ${dataset}. Период: ${from || 'начало'} — ${to || 'конец'}\n`);
console.table(d.byProduct.map((x) => ({
  Товар: x.product_name, 'Шт.': x.qty, 'Возвр.%': x.returns_rate_pct, Выручка: r(x.revenue_kop),
  Себестоимость: r(x.cogs_kop), Расходы: r(x.expenses_kop), Прибыль: r(x.profit_kop), 'Маржа %': x.margin_pct,
  Остаток: x.stock_qty, 'Дней запаса': x.days_of_stock, Метки: x.flags.join(','),
})));
console.table(d.rows.filter((x) => x.margin_pct != null && x.margin_pct < 10).map((x) => ({ Товар: x.product_name, Площадка: x.marketplace_name, 'Маржа %': x.margin_pct, Прибыль: r(x.profit_kop) })));
const t = d.totals;
console.log(`Итого: выручка ${r(t.revenue_kop)} (возвраты ${r(t.returns_kop)}), себестоимость ${r(t.cogs_kop)}, расходы ${r(t.expenses_kop)}, ` +
  `прибыль ${r(t.profit_kop)}, маржа ${t.margin_pct} %, остатки ${r(d.stock.value_kop)} (${d.stock.qty} шт.)`);
