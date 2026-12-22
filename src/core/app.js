/**
 * Приложение = ядро + HTTP-подобный роутер с единым контрактом.
 * Node-сервер вызывает handle() из HTTP-обработчика, браузерное демо —
 * напрямую. Поэтому интерфейс работает одинаково в обоих режимах.
 */
import { createLedger, BusinessError } from './ledger.js';
import { createSync } from './connectors.js';
import { dropAllTables } from './db.js';

/**
 * @param db    адаптер БД
 * @param sql   { schema, report, stock }
 * @param feeds { products, purchases, ozon, wb_v1, wb_v2 } — mock-ответы «API площадок»
 * @param mode  'server' | 'demo'
 */
export function createApp({ db, sql, feeds, mode }) {
  const ledger = createLedger(db, sql);
  const sync = createSync(db, ledger);

  const getSetting = (key, def) => db.get('SELECT value FROM app_settings WHERE key = ?', [key])?.value ?? def;
  const setSetting = (key, value) => db.run(
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);

  /** Что «сейчас отдаёт API площадок». WB может прислать корректировку прошлого периода. */
  const currentFeeds = () => ({
    products: feeds.products,
    purchases: feeds.purchases,
    ozon: feeds.ozon,
    wb: getSetting('wb_feed', 'v1') === 'v2' ? feeds.wb_v2 : feeds.wb_v1,
  });

  function bootstrap() {
    ledger.init();
    if (ledger.isEmpty()) sync.syncAll(currentFeeds());
  }

  function reset() {
    dropAllTables(db);
    bootstrap();
    return { ok: true };
  }

  const routes = [
    ['GET', /^health$/, () => ({ ok: true, mode })],
    ['GET', /^dashboard$/, (q) => ledger.dashboard(q.from, q.to)],
    ['GET', /^sales$/, (q) => ledger.salesDetail(q.from, q.to)],
    ['GET', /^receipts$/, (q) => ledger.receiptsList(q.from, q.to)],
    ['GET', /^expenses$/, (q) => ledger.expensesList(q.from, q.to)],
    ['GET', /^products$/, () => ledger.products()],
    ['GET', /^import-log$/, () => ledger.importLog()],
    ['POST', /^receipts$/, (q, body) => ledger.addReceipt(body)],
    ['POST', /^sales$/, (q, body) => ledger.addSale(body)],
    ['DELETE', /^receipts\/(\d+)$/, (q, body, m) => ledger.deleteOperation('receipt', m[1])],
    ['DELETE', /^sales\/(\d+)$/, (q, body, m) => ledger.deleteOperation('sale', m[1])],
    ['POST', /^sync$/, (q, body) => sync.syncAll(currentFeeds(), body?.sources || ['purchases', 'ozon', 'wb'])],
    ['POST', /^simulate\/wb-correction$/, () => db.transaction(() => {
      setSetting('wb_feed', 'v2');
      return sync.syncAll(currentFeeds(), ['wb']);
    })],
    ['POST', /^reset$/, () => reset()],
  ];

  /** @returns {{status:number, body:any}} */
  function handle(method, path, query = {}, body = {}) {
    const clean = path.replace(/^\/?(api\/)?/, '').replace(/\/$/, '');
    for (const [m, re, fn] of routes) {
      const match = m === method && clean.match(re);
      if (!match) continue;
      try {
        return { status: 200, body: fn(query, body, match) };
      } catch (err) {
        if (err instanceof BusinessError) return { status: 400, body: { error: err.message } };
        console.error(err);
        return { status: 500, body: { error: 'Внутренняя ошибка: ' + err.message } };
      }
    }
    return { status: 404, body: { error: 'Не найдено' } };
  }

  bootstrap();
  return { handle, ledger, sync, reset };
}
