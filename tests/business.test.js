// Автотесты ключевой бизнес-логики: node --test
// Эталонные значения посчитаны вручную по тестовым данным задания:
//   Товар А: 1×800 + 3×1000; продажи 2 шт (Ozon) и 1 шт (WB)
//     FIFO: Ozon = 800 + 1000 = 1800 ₽, WB = 1000 ₽
//   Товар Б: 5×600; продажа 2 шт (Ozon) -> 1200 ₽
//   Выручка 6900, себестоимость 4000, расходы 1290, прибыль 1610, остатки 1×1000 + 3×600 = 2800.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { runFifo } from '../src/core/fifo.js';
import { createApp } from '../src/core/app.js';
import { BusinessError } from '../src/core/ledger.js';
import { openNodeDb } from '../server/db-node.js';
import { loadSql, loadFeeds } from '../server/load.js';

const rub = (kop) => kop / 100;

function freshApp(feeds = loadFeeds()) {
  return createApp({ db: openNodeDb(':memory:'), sql: loadSql(), feeds, mode: 'test' });
}
const saleBy = (app, marketplace, productName) =>
  app.ledger.salesDetail().find((s) => s.marketplace === marketplace && s.product_name === productName);

describe('FIFO-движок', () => {
  test('списывает сначала самые старые партии', () => {
    const receipts = [
      { id: 1, productId: 1, date: '2026-12-01', qty: 1, unitCostKop: 80000 },
      { id: 2, productId: 1, date: '2026-12-03', qty: 3, unitCostKop: 100000 },
    ];
    const sales = [
      { id: 10, productId: 1, date: '2026-12-05', qty: 2 },
      { id: 11, productId: 1, date: '2026-12-06', qty: 1 },
    ];
    const { allocations, remaining, shortages } = runFifo(receipts, sales);
    const cogs = (id) => allocations.filter((a) => a.saleId === id).reduce((s, a) => s + a.qty * a.unitCostKop, 0);
    assert.equal(cogs(10), 180000);
    assert.equal(cogs(11), 100000);
    assert.equal(remaining.get(1), 0);
    assert.equal(remaining.get(2), 1);
    assert.deepEqual(shortages, []);
  });

  test('продажа раньше поступления не берёт будущую партию', () => {
    const { shortages } = runFifo(
      [{ id: 1, productId: 1, date: '2026-12-10', qty: 5, unitCostKop: 100 }],
      [{ id: 2, productId: 1, date: '2026-12-09', qty: 1 }]);
    assert.deepEqual(shortages, [{ saleId: 2, productId: 1, date: '2026-12-09', missingQty: 1 }]);
  });
});

describe('Отчёт на тестовых данных задания', () => {
  test('себестоимость каждой продажи по FIFO', () => {
    const app = freshApp();
    assert.equal(rub(saleBy(app, 'ozon', 'Товар А').cogs_kop), 1800);
    assert.equal(rub(saleBy(app, 'wb', 'Товар А').cogs_kop), 1000);
    assert.equal(rub(saleBy(app, 'ozon', 'Товар Б').cogs_kop), 1200);
  });

  test('итоги, разрезы и остатки совпадают с ручным расчётом', () => {
    const d = freshApp().ledger.dashboard();
    assert.equal(rub(d.totals.revenue_kop), 6900);
    assert.equal(rub(d.totals.cogs_kop), 4000);
    assert.equal(rub(d.totals.expenses_kop), 1290);
    assert.equal(rub(d.totals.profit_kop), 1610);
    assert.equal(d.totals.margin_pct, 23.3);

    const prod = Object.fromEntries(d.byProduct.map((p) => [p.product_name, rub(p.profit_kop)]));
    assert.deepEqual(prod, { 'Товар А': 850, 'Товар Б': 760 });
    const mp = Object.fromEntries(d.byMarketplace.map((m) => [m.marketplace, rub(m.profit_kop)]));
    assert.deepEqual(mp, { ozon: 1410, wb: 200 });

    assert.equal(rub(d.stock.value_kop), 2800);
    assert.equal(d.stock.qty, 4);
  });

  test('детализация по продажам сходится с итогом SQL-отчёта', () => {
    const app = freshApp();
    const d = app.ledger.dashboard();
    const sales = app.ledger.salesDetail();
    for (const key of ['revenue_kop', 'cogs_kop', 'expenses_kop', 'profit_kop']) {
      assert.equal(sales.reduce((s, x) => s + x[key], 0), d.totals[key], key);
    }
  });

  test('фильтр по периоду: только 06.12', () => {
    const d = freshApp().ledger.dashboard('2026-12-06', '2026-12-06');
    assert.equal(rub(d.totals.revenue_kop), 1500);
    assert.equal(rub(d.totals.cogs_kop), 1000);
    assert.equal(rub(d.totals.expenses_kop), 300);
    assert.equal(rub(d.totals.profit_kop), 200);
    // остатки на конец 06.12: А — 1×1000, Б — 5×600 (продажа Б была 07.12)
    assert.equal(rub(d.stock.value_kop), 4000);
  });
});

describe('Изменение данных и пересчёт', () => {
  test('поступление задним числом меняет себестоимость уже прошедших продаж', () => {
    const app = freshApp();
    app.ledger.addReceipt({ product_name: 'Товар А', date: '2026-11-30', qty: 2, unit_cost: 500 });
    assert.equal(rub(saleBy(app, 'ozon', 'Товар А').cogs_kop), 1000); // 2×500
    assert.equal(rub(saleBy(app, 'wb', 'Товар А').cogs_kop), 800);    // 1×800
    const d = app.ledger.dashboard();
    assert.equal(rub(d.totals.cogs_kop), 3000);
    assert.equal(rub(d.stock.value_kop), 4800); // А: 3×1000, Б: 3×600
  });

  test('продажа сверх остатка отклоняется, данные не меняются', () => {
    const app = freshApp();
    const before = app.ledger.dashboard();
    assert.throws(
      () => app.ledger.addSale({ product_id: 2, marketplace: 'wb', date: '2026-12-08', qty: 10, unit_price: 1200 }),
      (err) => err instanceof BusinessError && /Недостаточно остатка/.test(err.message));
    assert.deepEqual(app.ledger.dashboard(), before);
  });

  test('новая продажа с расходами пересчитывает показатели', () => {
    const app = freshApp();
    app.ledger.addSale({ product_id: 2, marketplace: 'wb', date: '2026-12-08', qty: 1, unit_price: 1300, commission: 130, logistics: 60 });
    const d = app.ledger.dashboard();
    assert.equal(rub(d.totals.revenue_kop), 8200);
    assert.equal(rub(d.totals.profit_kop), 1610 + 1300 - 600 - 190);
    assert.equal(rub(d.stock.value_kop), 2200);
  });
});

describe('Интеграция с площадками (mock API)', () => {
  test('повторная загрузка тех же операций не создаёт дублей', () => {
    const app = freshApp();
    const res = app.handle('POST', '/api/sync', {}, {});
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.stats.ozon, { received: 2, inserted: 0, updated: 0, skipped: 2, unmapped: 0 });
    assert.equal(app.ledger.salesDetail().length, 3);
    assert.equal(rub(app.ledger.dashboard().totals.profit_kop), 1610);
  });

  test('корректировка WB задним числом обновляет продажу и прибыль', () => {
    const app = freshApp();
    const res = app.handle('POST', '/api/simulate/wb-correction', {}, {});
    assert.deepEqual(res.body.stats.wb, { received: 1, inserted: 0, updated: 1, skipped: 0, unmapped: 0 });
    const wb = saleBy(app, 'wb', 'Товар А');
    assert.equal(rub(wb.expenses.logistics), 90);
    assert.equal(rub(app.ledger.dashboard().totals.profit_kop), 1570);
    assert.equal(app.ledger.salesDetail().length, 3);
  });

  test('операция с неизвестным ID товара не теряется, а попадает в предупреждения', () => {
    const feeds = loadFeeds();
    feeds.wb_v1 = [...feeds.wb_v1, { ...feeds.wb_v1[0], srid: 'unknown-1', nm_id: 99999999 }];
    const app = freshApp(feeds);
    const d = app.ledger.dashboard();
    assert.equal(rub(d.totals.profit_kop), 1610);
    assert.ok(d.warnings.some((w) => w.type === 'unmapped'));
  });
});
