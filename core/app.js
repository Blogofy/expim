/**
 * Приложение = ядро + HTTP-подобный роутер с единым контрактом.
 * Node-сервер вызывает handle() из HTTP-обработчика, браузерное демо —
 * напрямую. Поэтому интерфейс работает одинаково в обоих режимах.
 */
import { createLedger, BusinessError } from './ledger.js';
import { createSync, applyWbCorrections } from './connectors.js';
import { dropAllTables } from './db.js';

export const DATASETS = ['task', 'extended'];
export const DATASET_FILES = {
  meta: 'meta.json',
  products: 'products.json',
  purchases: 'purchases.json',
  ozon: 'ozon_postings.json',
  ozonReturns: 'ozon_returns.json',
  wb: 'wb_report.json',
  wbCorrection: 'wb_correction.json',
};

/**
 * @param db    адаптер БД
 * @param sql   { schema, report, stock, daily }
 * @param feeds { task: {...}, extended: {...} } — mock-ответы «API площадок» по наборам данных
 * @param mode  'server' | 'demo' | 'test'
 * @param defaultDataset набор, который загружается в пустую базу
 */
export function createApp({ db, sql, feeds, mode, defaultDataset = 'task' }) {
  const ledger = createLedger(db, sql);
  const sync = createSync(db, ledger);

  const getSetting = (key, def) => db.get('SELECT value FROM app_settings WHERE key = ?', [key])?.value ?? def;
  const setSetting = (key, value) => db.run(
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);

  const dataset = () => getSetting('dataset', defaultDataset);

  /** Что «сейчас отдаёт API площадок» для выбранного набора. WB может прислать корректировку прошлого периода. */
  function currentFeeds() {
    const f = feeds[dataset()];
    return {
      products: f.products,
      purchases: f.purchases,
      ozon: f.ozon,
      ozonReturns: f.ozonReturns,
      wb: getSetting('wb_corrected', '0') === '1' ? applyWbCorrections(f.wb, f.wbCorrection) : f.wb,
    };
  }

  function info() {
    const id = dataset();
    return {
      ok: true,
      mode,
      dataset: id,
      datasets: DATASETS.filter((d) => feeds[d]).map((d) => ({ id: d, ...feeds[d].meta })),
      corrected: getSetting('wb_corrected', '0') === '1',
      last_date: ledger.lastOpDate(),
    };
  }

  function load(id) {
    if (!feeds[id]) throw new BusinessError('Неизвестный набор данных');
    ledger.init();
    setSetting('dataset', id);
    sync.syncAll(currentFeeds());
  }

  function bootstrap() {
    ledger.init();
    if (ledger.isEmpty()) load(defaultDataset);
  }

  function reset(id = dataset()) {
    if (!feeds[id]) throw new BusinessError('Неизвестный набор данных');
    dropAllTables(db);
    load(id);
    return info();
  }

  const routes = [
    ['GET', /^health$/, () => info()],
    ['GET', /^dashboard$/, (q) => ledger.dashboard(q.from, q.to)],
    ['GET', /^operations$/, (q) => ledger.operations(q.from, q.to)],
    ['GET', /^timeseries$/, (q) => ledger.timeseries(q.from, q.to)],
    ['GET', /^receipts$/, (q) => ledger.receiptsList(q.from, q.to)],
    ['GET', /^products$/, () => ledger.products()],
    ['GET', /^import-log$/, () => ledger.importLog()],
    ['POST', /^receipts$/, (q, body) => ledger.addReceipt(body)],
    ['POST', /^sales$/, (q, body) => ledger.addSale(body)],
    ['POST', /^returns$/, (q, body) => ledger.addReturn(body)],
    ['DELETE', /^receipts\/(\d+)$/, (q, body, m) => ledger.deleteOperation('receipt', m[1])],
    ['DELETE', /^sales\/(\d+)$/, (q, body, m) => ledger.deleteOperation('sale', m[1])],
    ['DELETE', /^returns\/(\d+)$/, (q, body, m) => ledger.deleteOperation('return', m[1])],
    ['POST', /^sync$/, (q, body) => sync.syncAll(currentFeeds(), body?.sources || ['purchases', 'ozon', 'wb'])],
    ['POST', /^simulate\/wb-correction$/, () => db.transaction(() => {
      setSetting('wb_corrected', '1');
      return sync.syncAll(currentFeeds(), ['wb']);
    })],
    ['POST', /^reset$/, (q, body) => reset(body?.dataset)],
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
        return { status: 500, body: { error: `Внутренняя ошибка: ${err.message}` } };
      }
    }
    return { status: 404, body: { error: 'Не найдено' } };
  }

  bootstrap();
  return { handle, ledger, sync, reset, info };
}
