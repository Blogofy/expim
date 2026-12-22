/**
 * Учётное ядро: ввод операций, пересчёт FIFO, отчёты.
 * Не зависит от среды выполнения: получает адаптер БД и тексты SQL-файлов.
 */
import { runFifo } from './fifo.js';

export class BusinessError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BusinessError';
  }
}

export const MARKETPLACES = { ozon: 'Ozon', wb: 'Wildberries' };
export const EXPENSE_TYPES = { commission: 'Комиссия', logistics: 'Логистика', advertising: 'Реклама', storage: 'Хранение', other: 'Прочее' };
export const MIN_DATE = '0001-01-01';
export const MAX_DATE = '9999-12-31';

// ---------- Валидация ввода ----------------------------------------------

export function parseDate(value, field = 'Дата') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new BusinessError(`${field}: укажите дату в формате ГГГГ-ММ-ДД`);
  }
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw new BusinessError(`${field}: такой даты не существует`);
  }
  return value;
}

/** Рубли (число или строка "1 499,90") -> целые копейки без потерь float. */
export function toKop(value, field, { allowZero = true } = {}) {
  const s = String(value ?? '').replace(/[\s\u00a0]/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) {
    throw new BusinessError(`${field}: укажите сумму в рублях, например 1500 или 1499.90`);
  }
  const [rub, frac = ''] = s.split('.');
  const kop = Number(rub) * 100 + Number(`${frac}00`.slice(0, 2));
  if (!Number.isSafeInteger(kop)) throw new BusinessError(`${field}: слишком большая сумма`);
  if (!allowZero && kop === 0) throw new BusinessError(`${field}: должна быть больше нуля`);
  return kop;
}

export function toQty(value, field = 'Количество') {
  const s = String(value ?? '').trim();
  if (!/^\d+$/.test(s) || Number(s) <= 0 || Number(s) > 1_000_000) {
    throw new BusinessError(`${field}: укажите целое число больше нуля`);
  }
  return Number(s);
}

const toBool = (v) => v === true || v === 1 || v === '1' || v === 'on' || v === 'true';

export function resolvePeriod(from, to) {
  const f = from ? parseDate(from, 'Начало периода') : MIN_DATE;
  const t = to ? parseDate(to, 'Конец периода') : MAX_DATE;
  if (f > t) throw new BusinessError('Начало периода позже его окончания');
  return { from: f, to: t };
}

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const fmtDate = (iso) => iso.split('-').reverse().join('.');
export const marginPct = (profit, revenue) => (revenue > 0 ? Math.round((profit / revenue) * 1000) / 10 : null);

const SUM_KEYS = ['sales_count', 'qty', 'returns_qty', 'gross_revenue_kop', 'returns_kop', 'revenue_kop', 'cogs_kop',
  'commission_kop', 'logistics_kop', 'advertising_kop', 'storage_kop', 'other_kop', 'expenses_kop', 'gross_profit_kop', 'profit_kop'];

function aggregate(rows, extra = {}) {
  const out = { ...extra };
  for (const k of SUM_KEYS) out[k] = rows.reduce((acc, r) => acc + Number(r[k] || 0), 0);
  out.margin_pct = marginPct(out.profit_kop, out.revenue_kop);
  out.returns_rate_pct = out.qty ? Math.round((out.returns_qty / out.qty) * 1000) / 10 : null;
  return out;
}

function groupBy(rows, keyFn) {
  const map = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  return map;
}

// ---------- Ядро ---------------------------------------------------------

/**
 * @param db  адаптер БД (см. db.js)
 * @param sql { schema, report, stock, daily } — тексты файлов из папки sql/
 */
export function createLedger(db, sql) {
  function loadOps() {
    const receipts = db.all('SELECT id, product_id, receipt_date, qty, unit_cost_kop FROM receipts')
      .map((r) => ({ id: r.id, productId: r.product_id, date: r.receipt_date, qty: r.qty, unitCostKop: r.unit_cost_kop }));
    const sales = db.all('SELECT id, product_id, sale_date, qty FROM sales')
      .map((s) => ({ id: s.id, productId: s.product_id, date: s.sale_date, qty: s.qty }));
    const returns = db.all(`SELECT r.id, r.sale_id, s.product_id, r.return_date, r.qty, r.restockable
                            FROM sale_returns r JOIN sales s ON s.id = r.sale_id`)
      .map((r) => ({ id: r.id, saleId: r.sale_id, productId: r.product_id, date: r.return_date, qty: r.qty, restockable: r.restockable === 1 }));
    return [receipts, sales, returns];
  }

  /** Проблемы расчёта: недостача по продаже или возврат больше проданного. Ключ -> количество. */
  function problemsOf(result) {
    const m = new Map();
    for (const s of result.shortages) m.set(`s${s.saleId}`, s.missingQty);
    for (const r of result.returnErrors) m.set(`r${r.returnId}`, r.excessQty);
    return m;
  }
  const currentProblems = () => problemsOf(runFifo(...loadOps()));

  /**
   * Полный детерминированный пересчёт FIFO и перезапись расчётных таблиц.
   * baseline — проблемы до изменения: если изменение создаёт новую (продажа сверх остатка,
   * удаление уже списанной партии), бросаем ошибку, и транзакция вызывающего кода откатывается.
   */
  function recalculate(baseline = null) {
    const result = runFifo(...loadOps());
    if (baseline) {
      const fresh = result.shortages.find((s) => s.missingQty > (baseline.get(`s${s.saleId}`) || 0));
      if (fresh) {
        const p = db.get('SELECT name FROM products WHERE id = ?', [fresh.productId]);
        throw new BusinessError(
          `Недостаточно остатка «${p ? p.name : fresh.productId}» на ${fmtDate(fresh.date)}: не хватает ${fresh.missingQty} шт. ` +
          'Себестоимость такой продажи нельзя рассчитать по FIFO.');
      }
      const badReturn = result.returnErrors.find((r) => r.excessQty > (baseline.get(`r${r.returnId}`) || 0));
      if (badReturn) throw new BusinessError('Возврат больше, чем было продано по этой продаже.');
    }
    db.run('DELETE FROM return_reversals');
    db.run('DELETE FROM fifo_allocations');
    db.run('DELETE FROM fifo_lots');
    for (const l of result.lots) {
      db.run('INSERT INTO fifo_lots (id, product_id, lot_date, qty, unit_cost_kop, receipt_id, return_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [l.id, l.productId, l.date, l.qty, l.unitCostKop, l.receiptId, l.returnId]);
    }
    for (const a of result.allocations) {
      db.run('INSERT INTO fifo_allocations (sale_id, lot_id, qty, unit_cost_kop) VALUES (?, ?, ?, ?)',
        [a.saleId, a.lotId, a.qty, a.unitCostKop]);
    }
    for (const r of result.reversals) {
      db.run('INSERT INTO return_reversals (return_id, lot_id, qty, unit_cost_kop, restocked) VALUES (?, ?, ?, ?, ?)',
        [r.returnId, r.lotId, r.qty, r.unitCostKop, r.restocked]);
    }
    return result;
  }

  function resolveProduct(data, { create }) {
    if (data.product_id != null && data.product_id !== '') {
      const p = db.get('SELECT id FROM products WHERE id = ?', [Number(data.product_id)]);
      if (!p) throw new BusinessError('Товар не найден');
      return p.id;
    }
    const name = String(data.product_name ?? '').trim();
    if (!name) throw new BusinessError('Укажите товар');
    const found = db.get('SELECT id FROM products WHERE lower(name) = lower(?)', [name]);
    if (found) return found.id;
    if (!create) throw new BusinessError(`Товар «${name}» не найден`);
    const next = db.get('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM products').n;
    return db.run('INSERT INTO products (sku, name) VALUES (?, ?)', [`NEW-${String(next).padStart(3, '0')}`, name]).lastInsertRowid;
  }

  /** Последняя дата, на которой есть операции (опорная дата для «сейчас»). */
  const lastOpDate = () => db.get(`SELECT MAX(d) AS d FROM (
      SELECT MAX(sale_date) AS d FROM sales UNION ALL SELECT MAX(receipt_date) FROM receipts UNION ALL SELECT MAX(return_date) FROM sale_returns)`).d;

  const ledger = {
    init() {
      db.exec(sql.schema);
    },

    isEmpty() {
      return !db.get('SELECT 1 AS x FROM products LIMIT 1');
    },

    recalculate,
    lastOpDate,

    addReceipt(data) {
      const date = parseDate(data.date);
      const qty = toQty(data.qty);
      const unitCostKop = toKop(data.unit_cost, 'Цена закупки');
      return db.transaction(() => {
        const baseline = currentProblems();
        const productId = resolveProduct(data, { create: true });
        const id = db.run(
          "INSERT INTO receipts (product_id, receipt_date, qty, unit_cost_kop, source) VALUES (?, ?, ?, ?, 'manual')",
          [productId, date, qty, unitCostKop]).lastInsertRowid;
        recalculate(baseline);
        return { id, kind: 'receipt' };
      });
    },

    addSale(data) {
      const date = parseDate(data.date);
      const qty = toQty(data.qty);
      const unitPriceKop = toKop(data.unit_price, 'Цена продажи', { allowZero: false });
      const marketplace = String(data.marketplace ?? '');
      if (!MARKETPLACES[marketplace]) throw new BusinessError('Выберите маркетплейс');
      const expenses = {
        commission: toKop(data.commission || 0, 'Комиссия'),
        logistics: toKop(data.logistics || 0, 'Логистика'),
        advertising: toKop(data.advertising || 0, 'Реклама'),
      };
      return db.transaction(() => {
        const baseline = currentProblems();
        const productId = resolveProduct(data, { create: false });
        const id = db.run(
          "INSERT INTO sales (marketplace, product_id, sale_date, qty, unit_price_kop, source) VALUES (?, ?, ?, ?, ?, 'manual')",
          [marketplace, productId, date, qty, unitPriceKop]).lastInsertRowid;
        for (const [type, amount] of Object.entries(expenses)) {
          if (amount > 0) {
            db.run(
              "INSERT INTO expenses (sale_id, product_id, marketplace, expense_date, type, amount_kop, source) VALUES (?, ?, ?, ?, ?, ?, 'manual')",
              [id, productId, marketplace, date, type, amount]);
          }
        }
        recalculate(baseline);
        return { id, kind: 'sale' };
      });
    },

    /** Возврат по продаже: уменьшает выручку; товар возвращается в остаток или списывается как брак. */
    addReturn(data) {
      const date = parseDate(data.date, 'Дата возврата');
      const qty = toQty(data.qty);
      const restockable = toBool(data.restockable);
      const logisticsKop = toKop(data.logistics || 0, 'Обратная логистика');
      return db.transaction(() => {
        const sale = db.get(`SELECT s.id, s.sale_date, s.qty, s.product_id, s.marketplace,
                                    COALESCE((SELECT SUM(qty) FROM sale_returns WHERE sale_id = s.id), 0) AS returned
                             FROM sales s WHERE s.id = ?`, [Number(data.sale_id)]);
        if (!sale) throw new BusinessError('Продажа не найдена');
        if (date < sale.sale_date) throw new BusinessError(`Дата возврата раньше даты продажи (${fmtDate(sale.sale_date)})`);
        if (qty > sale.qty - sale.returned) {
          throw new BusinessError(`Можно вернуть не больше ${sale.qty - sale.returned} шт.: продано ${sale.qty}, уже возвращено ${sale.returned}`);
        }
        const baseline = currentProblems();
        const id = db.run("INSERT INTO sale_returns (sale_id, return_date, qty, restockable, source) VALUES (?, ?, ?, ?, 'manual')",
          [sale.id, date, qty, restockable ? 1 : 0]).lastInsertRowid;
        if (logisticsKop > 0) {
          db.run("INSERT INTO expenses (return_id, product_id, marketplace, expense_date, type, amount_kop, source) VALUES (?, ?, ?, ?, 'logistics', ?, 'manual')",
            [id, sale.product_id, sale.marketplace, date, logisticsKop]);
        }
        recalculate(baseline);
        return { id, kind: 'return' };
      });
    },

    /** Удаление операции. Для данных из API удаляется и сырой слой: повторная загрузка восстановит запись. */
    deleteOperation(kind, id) {
      const table = { receipt: 'receipts', sale: 'sales', return: 'sale_returns' }[kind];
      if (!table) throw new BusinessError('Неизвестный тип операции');
      return db.transaction(() => {
        const baseline = currentProblems();
        const row = db.get(`SELECT source, external_id FROM ${table} WHERE id = ?`, [Number(id)]);
        if (!row) throw new BusinessError('Операция не найдена');
        db.run(`DELETE FROM ${table} WHERE id = ?`, [Number(id)]);
        if (row.external_id) {
          db.run('DELETE FROM raw_events WHERE source = ? AND external_id = ?', [row.source, row.external_id]);
        }
        recalculate(baseline);
        return { deleted: Number(id), kind };
      });
    },

    // ---------- Отчёты ----------

    dashboard(from, to) {
      const period = resolvePeriod(from, to);
      const rows = db.all(sql.report, { date_from: period.from, date_to: period.to }).map((r) => ({
        ...r, margin_pct: marginPct(r.profit_kop, r.revenue_kop),
      }));
      const stock = ledger.stock(period.to);
      const stockBy = new Map(stock.products.map((p) => [p.product_id, p]));

      const byProduct = [...groupBy(rows, (r) => r.product_id ?? 0).values()]
        .map((g) => {
          const p = aggregate(g, { product_id: g[0].product_id, product_name: g[0].product_name });
          const s = stockBy.get(p.product_id);
          p.stock_qty = s?.qty || 0;
          p.stock_value_kop = s?.value_kop || 0;
          p.days_of_stock = s?.days_of_stock ?? null;
          p.flags = productFlags(p);
          return p;
        })
        .sort((a, b) => b.profit_kop - a.profit_kop);
      // товары с остатком, но без движения в периоде — тоже показываем (неликвид виден сразу)
      for (const s of stock.products) {
        if (!byProduct.some((p) => p.product_id === s.product_id)) {
          const p = aggregate([], { product_id: s.product_id, product_name: s.product_name });
          Object.assign(p, { stock_qty: s.qty, stock_value_kop: s.value_kop, days_of_stock: s.days_of_stock });
          p.flags = productFlags(p);
          byProduct.push(p);
        }
      }
      const byMarketplace = [...groupBy(rows, (r) => r.marketplace).values()]
        .map((g) => aggregate(g, { marketplace: g[0].marketplace, marketplace_name: g[0].marketplace_name }))
        .sort((a, b) => b.revenue_kop - a.revenue_kop);

      const result = runFifo(...loadOps());
      const warnings = [];
      for (const s of result.shortages.filter((x) => x.date >= period.from && x.date <= period.to)) {
        const p = db.get('SELECT name FROM products WHERE id = ?', [s.productId]);
        warnings.push({ type: 'shortage', text: `Продажа №${s.saleId} (${p?.name}, ${fmtDate(s.date)}): не хватает ${s.missingQty} шт. в партиях — себестоимость занижена.` });
      }
      for (const r of result.returnErrors.filter((x) => x.date >= period.from && x.date <= period.to)) {
        warnings.push({ type: 'return', text: `Возврат №${r.returnId} от ${fmtDate(r.date)} больше проданного на ${r.excessQty} шт.` });
      }
      const unmapped = db.get("SELECT COUNT(*) AS n FROM raw_events WHERE status = 'unmapped'").n;
      if (unmapped) {
        warnings.push({ type: 'unmapped', text: `${unmapped} операций из API не сопоставлены с товарами (нет карточки с таким ID площадки).` });
      }

      return { period, totals: aggregate(rows), byProduct, byMarketplace, rows, stock, warnings };
    },

    /**
     * Остатки по партиям на дату + скорость продаж за последние 30 дней
     * и на сколько дней хватит остатка.
     */
    stock(asOf = MAX_DATE) {
      const ref = asOf === MAX_DATE ? (lastOpDate() || asOf) : asOf;
      const velocity = new Map(db.all(`SELECT product_id, SUM(qty) AS q FROM sales WHERE sale_date BETWEEN ? AND ? GROUP BY product_id`,
        [addDays(ref, -29), ref]).map((r) => [r.product_id, r.q / 30]));
      const batches = db.all(sql.stock, { as_of: asOf }).filter((b) => b.remaining_qty > 0);
      const products = [...groupBy(batches, (b) => b.product_id).values()].map((g) => {
        const qty = g.reduce((a, b) => a + b.remaining_qty, 0);
        const v = velocity.get(g[0].product_id) || 0;
        return {
          product_id: g[0].product_id,
          product_name: g[0].product_name,
          qty,
          value_kop: g.reduce((a, b) => a + b.remaining_qty * b.unit_cost_kop, 0),
          per_day: Math.round(v * 10) / 10,
          days_of_stock: v > 0 ? Math.round(qty / v) : null,
          batches: g.map((b) => ({
            lot_id: b.lot_id, lot_date: b.lot_date, kind: b.return_id ? 'return' : 'receipt',
            received_qty: b.received_qty, remaining_qty: b.remaining_qty, unit_cost_kop: b.unit_cost_kop,
            value_kop: b.remaining_qty * b.unit_cost_kop,
          })),
        };
      }).sort((a, b) => b.value_kop - a.value_kop);
      return {
        as_of: asOf,
        ref_date: ref,
        qty: products.reduce((a, p) => a + p.qty, 0),
        value_kop: products.reduce((a, p) => a + p.value_kop, 0),
        products,
      };
    },

    /**
     * Все операции, из которых складывается P&L периода (детализация любой цифры):
     *  - продажи (по дате продажи) с раскладкой FIFO и расходами продажи;
     *  - возвраты (по дате возврата): минус выручка, сторно себестоимости, обратная логистика;
     *  - расходы без привязки к продаже (хранение и т. п.).
     * Сумма строк равна итогу SQL-отчёта — это проверяют тесты и интерфейс.
     */
    operations(from, to) {
      const period = resolvePeriod(from, to);
      const p = [period.from, period.to];

      const sales = db.all(`
        SELECT s.id, s.sale_date, s.marketplace, m.name AS marketplace_name, s.product_id, pr.name AS product_name,
               s.qty, s.unit_price_kop, s.source, s.external_id, s.updated_at,
               COALESCE((SELECT SUM(r.qty) FROM sale_returns r WHERE r.sale_id = s.id), 0) AS returned_qty
        FROM sales s
        JOIN products pr ON pr.id = s.product_id
        JOIN marketplaces m ON m.code = s.marketplace
        WHERE s.sale_date BETWEEN ? AND ?
        ORDER BY s.sale_date, s.id`, p);
      const allocs = groupBy(db.all(`
        SELECT fa.sale_id, fa.lot_id, fa.qty, fa.unit_cost_kop, l.lot_date, l.receipt_id, l.return_id
        FROM fifo_allocations fa
        JOIN fifo_lots l ON l.id = fa.lot_id
        JOIN sales s ON s.id = fa.sale_id
        WHERE s.sale_date BETWEEN ? AND ?
        ORDER BY l.lot_date, l.id`, p), (a) => a.sale_id);
      const saleExp = groupBy(db.all(`
        SELECT e.sale_id, e.type, SUM(e.amount_kop) AS amount_kop
        FROM expenses e
        JOIN sales s ON s.id = e.sale_id
        WHERE e.return_id IS NULL AND s.sale_date BETWEEN ? AND ?
        GROUP BY e.sale_id, e.type`, p), (e) => e.sale_id);

      const expObj = (list) => {
        const o = Object.fromEntries(Object.keys(EXPENSE_TYPES).map((k) => [k, 0]));
        for (const e of list || []) o[e.type] += e.amount_kop;
        return o;
      };
      const sum = (o) => Object.values(o).reduce((a, x) => a + x, 0);

      const saleLines = sales.map((s) => {
        const allocations = (allocs.get(s.id) || []).map((a) => ({
          lot_id: a.lot_id, lot_date: a.lot_date, kind: a.return_id ? 'return' : 'receipt',
          qty: a.qty, unit_cost_kop: a.unit_cost_kop, cost_kop: a.qty * a.unit_cost_kop,
        }));
        const expenses = expObj(saleExp.get(s.id));
        const revenue_kop = s.qty * s.unit_price_kop;
        const cogs_kop = allocations.reduce((a, x) => a + x.cost_kop, 0);
        const expenses_kop = sum(expenses);
        const profit_kop = revenue_kop - cogs_kop - expenses_kop;
        return {
          kind: 'sale', date: s.sale_date, ...s, revenue_kop, cogs_kop, expenses, expenses_kop, profit_kop,
          margin_pct: marginPct(profit_kop, revenue_kop),
          allocated_qty: allocations.reduce((a, x) => a + x.qty, 0),
          allocations,
        };
      });

      const returns = db.all(`
        SELECT r.id, r.return_date, r.sale_id, s.sale_date, s.product_id, pr.name AS product_name,
               s.marketplace, m.name AS marketplace_name, r.qty, r.restockable, s.unit_price_kop, r.source, r.external_id,
               COALESCE((SELECT SUM(rr.qty * rr.unit_cost_kop) FROM return_reversals rr WHERE rr.return_id = r.id AND rr.restocked = 1), 0) AS reversal_kop,
               COALESCE((SELECT SUM(rr.qty * rr.unit_cost_kop) FROM return_reversals rr WHERE rr.return_id = r.id AND rr.restocked = 0), 0) AS writeoff_kop
        FROM sale_returns r
        JOIN sales s ON s.id = r.sale_id
        JOIN products pr ON pr.id = s.product_id
        JOIN marketplaces m ON m.code = s.marketplace
        WHERE r.return_date BETWEEN ? AND ?
        ORDER BY r.return_date, r.id`, p);
      const retExp = groupBy(db.all(`
        SELECT e.return_id, e.type, SUM(e.amount_kop) AS amount_kop
        FROM expenses e
        JOIN sale_returns r ON r.id = e.return_id
        WHERE r.return_date BETWEEN ? AND ?
        GROUP BY e.return_id, e.type`, p), (e) => e.return_id);
      const returnLines = returns.map((r) => {
        const expenses = expObj(retExp.get(r.id));
        const revenue_kop = -(r.qty * r.unit_price_kop);
        const cogs_kop = -r.reversal_kop;
        const expenses_kop = sum(expenses);
        return {
          kind: 'return', date: r.return_date, ...r, restockable: r.restockable === 1,
          revenue_kop, cogs_kop, expenses, expenses_kop, profit_kop: revenue_kop - cogs_kop - expenses_kop,
        };
      });

      const other = db.all(`
        SELECT e.id, e.expense_date, e.marketplace, m.name AS marketplace_name, e.product_id,
               COALESCE(pr.name, 'Без привязки к товару') AS product_name, e.type, e.amount_kop, e.source
        FROM expenses e
        JOIN marketplaces m ON m.code = e.marketplace
        LEFT JOIN products pr ON pr.id = e.product_id
        WHERE e.sale_id IS NULL AND e.return_id IS NULL AND e.expense_date BETWEEN ? AND ?
        ORDER BY e.expense_date, e.id`, p).map((e) => {
        const expenses = expObj([e]);
        return { kind: 'expense', date: e.expense_date, ...e, revenue_kop: 0, cogs_kop: 0, expenses, expenses_kop: e.amount_kop, profit_kop: -e.amount_kop };
      });

      return { sales: saleLines, returns: returnLines, other };
    },

    timeseries(from, to) {
      const period = resolvePeriod(from, to);
      return db.all(sql.daily, { date_from: period.from, date_to: period.to });
    },

    receiptsList(from, to) {
      const period = resolvePeriod(from, to);
      return db.all(`
        SELECT r.id, r.receipt_date, r.product_id, p.name AS product_name, r.qty, r.unit_cost_kop,
               r.qty * r.unit_cost_kop AS total_kop, r.source, r.external_id,
               COALESCE((SELECT SUM(fa.qty) FROM fifo_allocations fa JOIN fifo_lots l ON l.id = fa.lot_id
                         WHERE l.receipt_id = r.id), 0) AS sold_qty
        FROM receipts r
        JOIN products p ON p.id = r.product_id
        WHERE r.receipt_date BETWEEN ? AND ?
        ORDER BY r.receipt_date, r.id`, [period.from, period.to])
        .map((r) => ({ ...r, remaining_qty: r.qty - r.sold_qty }));
    },

    products() {
      return db.all(`
        SELECT p.id, p.sku, p.name,
               (SELECT group_concat(l.marketplace || ':' || l.external_id, ', ')
                FROM marketplace_listings l WHERE l.product_id = p.id) AS listings
        FROM products p ORDER BY p.name`);
    },

    importLog(limit = 20) {
      return db.all('SELECT * FROM import_runs ORDER BY id DESC LIMIT ?', [limit]);
    },
  };
  return ledger;
}

/** Метки для собственника: на что обратить внимание по товару. */
export function productFlags(p) {
  const flags = [];
  if (p.revenue_kop > 0 && p.profit_kop < 0) flags.push('loss');
  else if (p.margin_pct != null && p.margin_pct < 10) flags.push('low_margin');
  if (p.returns_rate_pct != null && p.qty >= 5 && p.returns_rate_pct >= 10) flags.push('returns');
  if (p.stock_qty > 0 && p.days_of_stock != null && p.days_of_stock < 14) flags.push('ending');
  if (p.stock_qty > 0 && (p.days_of_stock == null || p.days_of_stock > 120)) flags.push('dead');
  if (!p.stock_qty && p.qty > 0) flags.push('out');
  return flags;
}
