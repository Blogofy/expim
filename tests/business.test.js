// Автотесты ключевой бизнес-логики: npm test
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
const FEEDS = loadFeeds();

function freshApp(feeds = FEEDS, defaultDataset = 'task') {
  return createApp({ db: openNodeDb(':memory:'), sql: loadSql(), feeds, mode: 'test', defaultDataset });
}
const salesOf = (app, from, to) => app.ledger.operations(from, to).sales;
const saleBy = (app, marketplace, productName) =>
  salesOf(app).find((s) => s.marketplace === marketplace && s.product_name === productName);
const lineSum = (ops, key) => [...ops.sales, ...ops.returns, ...ops.other].reduce((a, x) => a + x[key], 0);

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
    const { allocations, lots, shortages } = runFifo(receipts, sales);
    const cogs = (id) => allocations.filter((a) => a.saleId === id).reduce((s, a) => s + a.qty * a.unitCostKop, 0);
    assert.equal(cogs(10), 180000);
    assert.equal(cogs(11), 100000);
    assert.deepEqual(lots.map((l) => l.remaining), [0, 1]);
    assert.deepEqual(shortages, []);
  });

  test('продажа раньше поступления не берёт будущую партию', () => {
    const { shortages } = runFifo(
      [{ id: 1, productId: 1, date: '2026-12-10', qty: 5, unitCostKop: 100 }],
      [{ id: 2, productId: 1, date: '2026-12-09', qty: 1 }]);
    assert.deepEqual(shortages, [{ saleId: 2, productId: 1, date: '2026-12-09', missingQty: 1 }]);
  });

  test('возврат в продажу создаёт партию по исходной себестоимости в конце очереди', () => {
    const { lots, allocations, reversals } = runFifo(
      [{ id: 1, productId: 1, date: '2026-12-01', qty: 1, unitCostKop: 800 },
        { id: 2, productId: 1, date: '2026-12-02', qty: 1, unitCostKop: 1000 }],
      [{ id: 10, productId: 1, date: '2026-12-03', qty: 1 }, { id: 11, productId: 1, date: '2026-12-08', qty: 2 }],
      [{ id: 20, saleId: 10, productId: 1, date: '2026-12-05', qty: 1, restockable: true }]);
    assert.deepEqual(reversals.map((r) => [r.returnId, r.qty, r.unitCostKop, r.restocked]), [[20, 1, 800, 1]]);
    assert.equal(lots[2].unitCostKop, 800); // вернувшийся товар — по 800
    // продажа 08.12: сначала партия от 02.12 (1000), затем вернувшаяся от 05.12 (800)
    assert.deepEqual(allocations.filter((a) => a.saleId === 11).map((a) => a.unitCostKop), [1000, 800]);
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

  test('детализация по операциям и динамика по дням сходятся с итогом SQL-отчёта', () => {
    const app = freshApp();
    const d = app.ledger.dashboard();
    const ops = app.ledger.operations();
    const days = app.ledger.timeseries();
    for (const key of ['revenue_kop', 'cogs_kop', 'expenses_kop', 'profit_kop']) {
      assert.equal(lineSum(ops, key), d.totals[key], `операции: ${key}`);
      assert.equal(days.reduce((a, x) => a + x[key], 0), d.totals[key], `по дням: ${key}`);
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

describe('Возвраты', () => {
  test('возврат в продажу: минус выручка, сторно себестоимости, товар снова в остатке', () => {
    const app = freshApp();
    const ozonA = saleBy(app, 'ozon', 'Товар А'); // 2 шт: 1×800 + 1×1000
    app.ledger.addReturn({ sale_id: ozonA.id, date: '2026-12-09', qty: 1, restockable: true, logistics: 70 });
    const d = app.ledger.dashboard();
    assert.equal(rub(d.totals.revenue_kop), 6900 - 1500);
    assert.equal(rub(d.totals.cogs_kop), 4000 - 1000);   // сторно последней списанной единицы (1000)
    assert.equal(rub(d.totals.expenses_kop), 1290 + 70);
    assert.equal(rub(d.totals.profit_kop), 1610 - 1500 + 1000 - 70);
    assert.equal(rub(d.stock.value_kop), 2800 + 1000);
    // в периоде до возврата отчёт не меняется
    assert.equal(rub(app.ledger.dashboard('2026-12-01', '2026-12-08').totals.profit_kop), 1610);
  });

  test('брак: выручка уменьшается, себестоимость не восстанавливается, остаток прежний', () => {
    const app = freshApp();
    app.ledger.addReturn({ sale_id: saleBy(app, 'wb', 'Товар А').id, date: '2026-12-10', qty: 1, restockable: false });
    const d = app.ledger.dashboard();
    assert.equal(rub(d.totals.revenue_kop), 5400);
    assert.equal(rub(d.totals.cogs_kop), 4000);
    assert.equal(rub(d.stock.value_kop), 2800);
  });

  test('нельзя вернуть больше проданного или раньше даты продажи', () => {
    const app = freshApp();
    const s = saleBy(app, 'wb', 'Товар А');
    assert.throws(() => app.ledger.addReturn({ sale_id: s.id, date: '2026-12-10', qty: 2, restockable: true }), /не больше 1 шт/);
    assert.throws(() => app.ledger.addReturn({ sale_id: s.id, date: '2026-12-01', qty: 1, restockable: true }), /раньше даты продажи/);
  });
});

describe('Интеграция с площадками (mock API)', () => {
  test('повторная загрузка тех же операций не создаёт дублей', () => {
    const app = freshApp();
    const res = app.handle('POST', '/api/sync', {}, {});
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.stats.ozon, { received: 2, inserted: 0, updated: 0, skipped: 2, unmapped: 0 });
    assert.equal(salesOf(app).length, 3);
    assert.equal(rub(app.ledger.dashboard().totals.profit_kop), 1610);
  });

  test('корректировка WB задним числом обновляет продажу и прибыль', () => {
    const app = freshApp();
    const res = app.handle('POST', '/api/simulate/wb-correction', {}, {});
    assert.deepEqual(res.body.stats.wb, { received: 1, inserted: 0, updated: 1, skipped: 0, unmapped: 0 });
    assert.equal(rub(saleBy(app, 'wb', 'Товар А').expenses.logistics), 90);
    assert.equal(rub(app.ledger.dashboard().totals.profit_kop), 1570);
    assert.equal(salesOf(app).length, 3);
  });

  test('операция с неизвестным ID товара не теряется, а попадает в предупреждения', () => {
    const task = FEEDS.task;
    const feeds = { ...FEEDS, task: { ...task, wb: [...task.wb, { ...task.wb[0], rrd_id: 1, srid: 'unknown-1', nm_id: 99999999 }] } };
    const d = freshApp(feeds).ledger.dashboard();
    assert.equal(rub(d.totals.profit_kop), 1610);
    assert.ok(d.warnings.some((w) => w.type === 'unmapped'));
  });
});

describe('Демо-магазин (12 товаров, 3 месяца)', () => {
  const app = freshApp(FEEDS, 'extended');
  const d = app.ledger.dashboard();
  const ops = app.ledger.operations();

  test('загружается без недостач и с возвратами, хранением и обеими площадками', () => {
    assert.deepEqual(d.warnings, []);
    assert.equal(d.byProduct.length, 12);
    assert.ok(ops.sales.length > 1000);
    assert.ok(ops.returns.length > 20);
    assert.ok(ops.other.some((e) => e.type === 'storage'));
    assert.deepEqual(d.byMarketplace.map((m) => m.marketplace).sort(), ['ozon', 'wb']);
  });

  test('сумма всех операций и всех дней равна итогу SQL-отчёта', () => {
    const days = app.ledger.timeseries();
    for (const key of ['revenue_kop', 'cogs_kop', 'expenses_kop', 'profit_kop']) {
      assert.equal(lineSum(ops, key), d.totals[key], `операции: ${key}`);
      assert.equal(days.reduce((a, x) => a + x[key], 0), d.totals[key], `по дням: ${key}`);
    }
  });

  test('остатки по FIFO совпадают с симуляцией склада генератора', () => {
    const left = Object.fromEntries(d.stock.products.map((p) => [p.product_name, p.qty]));
    assert.equal(left['Сумка-шоппер льняная'], 284);
    assert.equal(left['Чехол для ноутбука 15,6″'], undefined); // распродан
  });
});
