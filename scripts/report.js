// Отчёт в консоли теми же SQL-запросами, что и в интерфейсе.
//   npm run report                       — весь период
//   npm run report -- 2026-12-06 2026-12-07
import { openNodeDb } from '../server/db-node.js';
import { loadSql, loadFeeds } from '../server/load.js';
import { createApp } from '../src/core/app.js';

const [from, to] = process.argv.slice(2);
const app = createApp({ db: openNodeDb(':memory:'), sql: loadSql(), feeds: loadFeeds(), mode: 'cli' });
const d = app.ledger.dashboard(from, to);
const r = (kop) => (kop / 100).toLocaleString('ru-RU') + ' ₽';

console.log(`Период: ${from || 'начало'} — ${to || 'конец'} (тестовые данные задания)\n`);
console.table(d.rows.map((x) => ({
  Товар: x.product_name, Площадка: x.marketplace_name, 'Шт.': x.qty, Выручка: r(x.revenue_kop),
  Себестоимость: r(x.cogs_kop), Расходы: r(x.expenses_kop), Прибыль: r(x.profit_kop), Маржа: `${x.margin_pct} %`,
})));
const t = d.totals;
console.log(`Итого: выручка ${r(t.revenue_kop)}, себестоимость ${r(t.cogs_kop)}, расходы ${r(t.expenses_kop)}, ` +
  `прибыль ${r(t.profit_kop)}, маржа ${t.margin_pct} %, остатки ${r(d.stock.value_kop)} (${d.stock.qty} шт.)`);
