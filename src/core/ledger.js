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
export const EXPENSE_TYPES = { commission: 'Комиссия', logistics: 'Логистика', advertising: 'Реклама', other: 'Прочее' };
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

export function resolvePeriod(from, to) {
  const f = from ? parseDate(from, 'Начало периода') : MIN_DATE;
  const t = to ? parseDate(to, 'Конец периода') : MAX_DATE;
  if (f > t) throw new BusinessError('Начало периода позже его окончания');
  return { from: f, to: t };
}

const marginPct = (profit, revenue) => (revenue ? Math.round((profit / revenue) * 1000) / 10 : null);

const SUM_KEYS = ['sales_count', 'qty', 'revenue_kop', 'cogs_kop', 'commission_kop', 'logistics_kop',
  'advertising_kop', 'other_kop', 'expenses_kop', 'gross_profit_kop', 'profit_kop'];

function aggregate(rows, extra = {}) {
  const out = { ...extra };
  for (const k of SUM_KEYS) out[k] = rows.reduce((acc, r) => acc + Number(r[k] || 0), 0);
  out.margin_pct = marginPct(out.profit_kop, out.revenue_kop);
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
 * @param sql { schema, report, stock } — тексты файлов из папки sql/
 */
export function createLedger(db, sql) {
  function loadOps() {
    const receipts = db.all('SELECT id, product_id, receipt_date, qty, unit_cost_kop FROM receipts')
      .map((r) => ({ id: r.id, productId: r.product_id, date: r.receipt_date, qty: r.qty, unitCostKop: r.unit_cost_kop }));
    const sales = db.all('SELECT id, product_id, sale_date, qty FROM sales')
      .map((s) => ({ id: s.id, productId: s.product_id, date: s.sale_date, qty: s.qty }));
    return [receipts, sales];
  }

  /** Текущие недостачи: saleId -> сколько штук не покрыто партиями. */
  function shortageMap() {
    const { shortages } = runFifo(...loadOps());
    return new Map(shortages.map((s) => [s.saleId, s.missingQty]));
  }

  /**
   * Полный детерминированный пересчёт FIFO и перезапись fifo_allocations.
   * baseline — недостачи до изменения: если изменение создаёт новую недостачу
   * (продажа сверх остатка, удаление уже списанной партии), бросаем ошибку,
   * и транзакция вызывающего кода откатывается.
   */
  function recalculate(baseline = null) {
    const result = runFifo(...loadOps());
    if (baseline) {
      const fresh = result.shortages.find((s) => s.missingQty > (baseline.get(s.saleId) || 0));
      if (fresh) {
        const p = db.get('SELECT name FROM products WHERE id = ?', [fresh.productId]);
        throw new BusinessError(
          `Недостаточно остатка «${p ? p.name : fresh.productId}» на ${fresh.date.split('-').reverse().join('.')}: ` +
          `не хватает ${fresh.missingQty} шт. Себестоимость такой продажи нельзя рассчитать по FIFO.`);
      }
    }
    db.run('DELETE FROM fifo_allocations');
    for (const a of result.allocations) {
      db.run('INSERT INTO fifo_allocations (sale_id, receipt_id, qty, unit_cost_kop) VALUES (?, ?, ?, ?)',
        [a.saleId, a.receiptId, a.qty, a.unitCostKop]);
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

  const ledger = {
    init() {
      db.exec(sql.schema);
    },

    isEmpty() {
      return !db.get('SELECT 1 AS x FROM products LIMIT 1');
    },

    recalculate,

    addReceipt(data) {
      const date = parseDate(data.date);
      const qty = toQty(data.qty);
      const unitCostKop = toKop(data.unit_cost, 'Цена закупки');
      return db.transaction(() => {
        const baseline = shortageMap();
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
        const baseline = shortageMap();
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

    /** Удаление операции. Для данных из API удаляется и сырой слой: повторная загрузка восстановит запись. */
    deleteOperation(kind, id) {
      const table = kind === 'receipt' ? 'receipts' : kind === 'sale' ? 'sales' : null;
      if (!table) throw new BusinessError('Неизвестный тип операции');
      return db.transaction(() => {
        const baseline = shortageMap();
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

      const byProduct = [...groupBy(rows, (r) => r.product_id ?? 0).values()]
        .map((g) => aggregate(g, { product_id: g[0].product_id, product_name: g[0].product_name }))
        .sort((a, b) => b.profit_kop - a.profit_kop);
      const byMarketplace = [...groupBy(rows, (r) => r.marketplace).values()]
        .map((g) => aggregate(g, { marketplace: g[0].marketplace, marketplace_name: g[0].marketplace_name }))
        .sort((a, b) => b.revenue_kop - a.revenue_kop);

      const warnings = db.all(`
        SELECT s.id AS sale_id, s.sale_date, p.name AS product_name, s.qty,
               COALESCE(SUM(fa.qty), 0) AS allocated_qty
        FROM sales s
        JOIN products p ON p.id = s.product_id
        LEFT JOIN fifo_allocations fa ON fa.sale_id = s.id
        WHERE s.sale_date BETWEEN ? AND ?
        GROUP BY s.id
        HAVING allocated_qty < s.qty`, [period.from, period.to])
        .map((w) => ({
          type: 'shortage',
          text: `Продажа №${w.sale_id} (${w.product_name}, ${w.sale_date}): не хватает ${w.qty - w.allocated_qty} шт. в партиях — себестоимость занижена.`,
        }));
      const unmapped = db.get("SELECT COUNT(*) AS n FROM raw_events WHERE status = 'unmapped'").n;
      if (unmapped) {
        warnings.push({ type: 'unmapped', text: `${unmapped} операций из API не сопоставлены с товарами (нет карточки с таким ID площадки).` });
      }

      return {
        period,
        totals: aggregate(rows),
        byProduct,
        byMarketplace,
        rows,
        stock: ledger.stock(period.to),
        warnings,
      };
    },

    stock(asOf = MAX_DATE) {
      const batches = db.all(sql.stock, { as_of: asOf }).filter((b) => b.remaining_qty > 0);
      const products = [...groupBy(batches, (b) => b.product_id).values()].map((g) => ({
        product_id: g[0].product_id,
        product_name: g[0].product_name,
        qty: g.reduce((a, b) => a + b.remaining_qty, 0),
        value_kop: g.reduce((a, b) => a + b.remaining_qty * b.unit_cost_kop, 0),
        batches: g.map((b) => ({
          receipt_id: b.receipt_id, receipt_date: b.receipt_date, received_qty: b.received_qty,
          remaining_qty: b.remaining_qty, unit_cost_kop: b.unit_cost_kop, value_kop: b.remaining_qty * b.unit_cost_kop,
        })),
      })).sort((a, b) => b.value_kop - a.value_kop);
      return {
        as_of: asOf,
        qty: products.reduce((a, p) => a + p.qty, 0),
        value_kop: products.reduce((a, p) => a + p.value_kop, 0),
        products,
      };
    },

    /** Продажи с раскладкой FIFO по партиям и расходами — детализация любого показателя. */
    salesDetail(from, to) {
      const period = resolvePeriod(from, to);
      const p = [period.from, period.to];
      const sales = db.all(`
        SELECT s.id, s.sale_date, s.marketplace, m.name AS marketplace_name, s.product_id, p.name AS product_name,
               s.qty, s.unit_price_kop, s.source, s.external_id, s.updated_at
        FROM sales s
        JOIN products p ON p.id = s.product_id
        JOIN marketplaces m ON m.code = s.marketplace
        WHERE s.sale_date BETWEEN ? AND ?
        ORDER BY s.sale_date, s.id`, p);
      const allocs = groupBy(db.all(`
        SELECT fa.sale_id, fa.receipt_id, fa.qty, fa.unit_cost_kop, r.receipt_date
        FROM fifo_allocations fa
        JOIN receipts r ON r.id = fa.receipt_id
        JOIN sales s ON s.id = fa.sale_id
        WHERE s.sale_date BETWEEN ? AND ?
        ORDER BY r.receipt_date, r.id`, p), (a) => a.sale_id);
      const exps = groupBy(db.all(`
        SELECT e.sale_id, e.type, SUM(e.amount_kop) AS amount_kop
        FROM expenses e
        JOIN sales s ON s.id = e.sale_id
        WHERE s.sale_date BETWEEN ? AND ?
        GROUP BY e.sale_id, e.type`, p), (e) => e.sale_id);

      return sales.map((s) => {
        const allocations = (allocs.get(s.id) || []).map((a) => ({
          receipt_id: a.receipt_id, receipt_date: a.receipt_date, qty: a.qty,
          unit_cost_kop: a.unit_cost_kop, cost_kop: a.qty * a.unit_cost_kop,
        }));
        const expenses = { commission: 0, logistics: 0, advertising: 0, other: 0 };
        for (const e of exps.get(s.id) || []) expenses[e.type] = e.amount_kop;
        const revenue_kop = s.qty * s.unit_price_kop;
        const cogs_kop = allocations.reduce((a, x) => a + x.cost_kop, 0);
        const expenses_kop = Object.values(expenses).reduce((a, x) => a + x, 0);
        const profit_kop = revenue_kop - cogs_kop - expenses_kop;
        return {
          ...s, revenue_kop, cogs_kop, expenses, expenses_kop, profit_kop,
          margin_pct: marginPct(profit_kop, revenue_kop),
          allocated_qty: allocations.reduce((a, x) => a + x.qty, 0),
          allocations,
        };
      });
    },

    expensesList(from, to) {
      const period = resolvePeriod(from, to);
      return db.all(`
        SELECT e.id, e.sale_id, e.expense_date, e.marketplace, m.name AS marketplace_name, e.product_id,
               COALESCE(p.name, 'Без привязки к товару') AS product_name, e.type, e.amount_kop, e.source
        FROM expenses e
        JOIN marketplaces m ON m.code = e.marketplace
        LEFT JOIN products p ON p.id = e.product_id
        WHERE e.expense_date BETWEEN ? AND ?
        ORDER BY e.expense_date, e.id`, [period.from, period.to]);
    },

    receiptsList(from, to) {
      const period = resolvePeriod(from, to);
      return db.all(`
        SELECT r.id, r.receipt_date, r.product_id, p.name AS product_name, r.qty, r.unit_cost_kop,
               r.qty * r.unit_cost_kop AS total_kop, r.source, r.external_id,
               COALESCE((SELECT SUM(fa.qty) FROM fifo_allocations fa WHERE fa.receipt_id = r.id), 0) AS sold_qty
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
