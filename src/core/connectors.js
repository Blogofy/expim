/**
 * Интеграционный слой: приводит выгрузки площадок к единому формату
 * и идемпотентно записывает их в учёт.
 *
 * Поток данных: ответ API -> raw_events (сырой слой, хэш содержимого)
 *   -> нормализация и сопоставление товара по ID площадки
 *   -> sales / expenses / receipts -> полный пересчёт FIFO.
 *
 * Правила:
 *  - та же операция с тем же содержимым — пропускается (повторная загрузка не создаёт дублей);
 *  - та же операция с другим содержимым — обновляется (площадка изменила данные задним числом);
 *  - операция с неизвестным ID товара — помечается unmapped и видна в предупреждениях.
 *
 * Форматы mock-файлов упрощены по мотивам Ozon Seller API (postings + financial_data)
 * и WB Statistics API (reportDetailByPeriod).
 */
import { toKop } from './ledger.js';

/** JSON с отсортированными ключами — одинаковое содержимое даёт одинаковую строку. */
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** FNV-1a 32 бит: короткий синхронный хэш (работает и в Node, и в браузере). */
export function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

// ---------- Нормализация -------------------------------------------------

export function normalizeOzon(doc) {
  const out = [];
  for (const posting of doc.result.postings) {
    if (posting.status === 'cancelled') continue;
    const fin = posting.financial_data?.products || [];
    for (const item of posting.products) {
      const f = fin.find((x) => String(x.product_id) === String(item.sku)) || {};
      out.push({
        source: 'ozon',
        externalId: `${posting.posting_number}/${item.sku}`,
        marketplace: 'ozon',
        listingId: String(item.sku),
        date: posting.in_process_at.slice(0, 10),
        qty: Number(item.quantity),
        unitPriceKop: toKop(item.price, 'Ozon price'),
        expenses: {
          commission: toKop(f.commission_amount ?? 0, 'Ozon commission'),
          logistics: toKop(f.logistics ?? 0, 'Ozon logistics'),
          advertising: toKop(f.advertising ?? 0, 'Ozon advertising'),
        },
        payload: { posting_number: posting.posting_number, status: posting.status, in_process_at: posting.in_process_at, item, financial: f },
      });
    }
  }
  return out;
}

export function normalizeWb(rows) {
  return rows
    .filter((r) => r.doc_type_name === 'Продажа')
    .map((r) => ({
      source: 'wb',
      externalId: r.srid,
      marketplace: 'wb',
      listingId: String(r.nm_id),
      date: r.sale_dt.slice(0, 10),
      qty: Number(r.quantity),
      unitPriceKop: toKop(r.retail_price_withdisc_rub, 'WB price'),
      expenses: {
        commission: toKop(r.ppvz_sales_commission ?? 0, 'WB commission'),
        logistics: toKop(r.delivery_rub ?? 0, 'WB logistics'),
        advertising: toKop(r.advert_rub ?? 0, 'WB advertising'),
      },
      payload: r,
    }));
}

export function normalizePurchases(rows) {
  return rows.map((r) => ({
    source: 'purchases',
    externalId: `${r.doc_number}/${r.line}`,
    sku: r.sku,
    date: r.date,
    qty: Number(r.qty),
    unitCostKop: toKop(r.price, 'Purchase price'),
    payload: r,
  }));
}

// ---------- Запись в учёт ------------------------------------------------

export function createSync(db, ledger) {
  /** @returns 'new' | 'changed' | 'same' */
  function upsertRaw(source, externalId, payload) {
    const text = stableStringify(payload);
    const row = db.get('SELECT payload, status FROM raw_events WHERE source = ? AND external_id = ?', [source, externalId]);
    if (!row) {
      db.run('INSERT INTO raw_events (source, external_id, payload_hash, payload) VALUES (?, ?, ?, ?)',
        [source, externalId, fnv1a(text), text]);
      return 'new';
    }
    if (row.payload === text && row.status === 'ok') return 'same';
    db.run("UPDATE raw_events SET payload_hash = ?, payload = ?, status = 'ok', fetched_at = datetime('now') WHERE source = ? AND external_id = ?",
      [fnv1a(text), text, source, externalId]);
    return 'changed';
  }

  const markUnmapped = (source, externalId) =>
    db.run("UPDATE raw_events SET status = 'unmapped' WHERE source = ? AND external_id = ?", [source, externalId]);

  function upsertProducts(products) {
    for (const p of products) {
      db.run('INSERT INTO products (sku, name) VALUES (?, ?) ON CONFLICT(sku) DO UPDATE SET name = excluded.name', [p.sku, p.name]);
      const { id } = db.get('SELECT id FROM products WHERE sku = ?', [p.sku]);
      for (const [marketplace, externalId] of Object.entries(p.listings || {})) {
        db.run(`INSERT INTO marketplace_listings (product_id, marketplace, external_id) VALUES (?, ?, ?)
                ON CONFLICT(marketplace, external_id) DO UPDATE SET product_id = excluded.product_id`,
          [id, marketplace, String(externalId)]);
      }
    }
  }

  function syncSales(records) {
    const st = { received: records.length, inserted: 0, updated: 0, skipped: 0, unmapped: 0 };
    for (const r of records) {
      if (upsertRaw(r.source, r.externalId, r.payload) === 'same') { st.skipped++; continue; }
      const listing = db.get('SELECT product_id FROM marketplace_listings WHERE marketplace = ? AND external_id = ?', [r.marketplace, r.listingId]);
      if (!listing) { markUnmapped(r.source, r.externalId); st.unmapped++; continue; }

      const existing = db.get('SELECT id FROM sales WHERE source = ? AND external_id = ?', [r.source, r.externalId]);
      let saleId;
      if (existing) {
        saleId = existing.id;
        db.run(`UPDATE sales SET marketplace = ?, product_id = ?, sale_date = ?, qty = ?, unit_price_kop = ?, updated_at = datetime('now')
                WHERE id = ?`, [r.marketplace, listing.product_id, r.date, r.qty, r.unitPriceKop, saleId]);
        db.run('DELETE FROM expenses WHERE sale_id = ?', [saleId]);
        st.updated++;
      } else {
        saleId = db.run('INSERT INTO sales (marketplace, product_id, sale_date, qty, unit_price_kop, source, external_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [r.marketplace, listing.product_id, r.date, r.qty, r.unitPriceKop, r.source, r.externalId]).lastInsertRowid;
        st.inserted++;
      }
      for (const [type, amount] of Object.entries(r.expenses)) {
        if (amount > 0) {
          db.run('INSERT INTO expenses (sale_id, product_id, marketplace, expense_date, type, amount_kop, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [saleId, listing.product_id, r.marketplace, r.date, type, amount, r.source]);
        }
      }
    }
    return st;
  }

  function syncReceipts(records) {
    const st = { received: records.length, inserted: 0, updated: 0, skipped: 0, unmapped: 0 };
    for (const r of records) {
      if (upsertRaw(r.source, r.externalId, r.payload) === 'same') { st.skipped++; continue; }
      const product = db.get('SELECT id FROM products WHERE sku = ?', [r.sku]);
      if (!product) { markUnmapped(r.source, r.externalId); st.unmapped++; continue; }
      const existing = db.get('SELECT id FROM receipts WHERE source = ? AND external_id = ?', [r.source, r.externalId]);
      if (existing) {
        db.run('UPDATE receipts SET product_id = ?, receipt_date = ?, qty = ?, unit_cost_kop = ? WHERE id = ?',
          [product.id, r.date, r.qty, r.unitCostKop, existing.id]);
        st.updated++;
      } else {
        db.run('INSERT INTO receipts (product_id, receipt_date, qty, unit_cost_kop, source, external_id) VALUES (?, ?, ?, ?, ?, ?)',
          [product.id, r.date, r.qty, r.unitCostKop, r.source, r.externalId]);
        st.inserted++;
      }
    }
    return st;
  }

  /**
   * Синхронизация источников одной транзакцией + пересчёт FIFO.
   * feeds = { products, purchases, ozon, wb } — уже полученные ответы «API».
   */
  function syncAll(feeds, sources = ['purchases', 'ozon', 'wb']) {
    return db.transaction(() => {
      upsertProducts(feeds.products);
      const stats = {};
      if (sources.includes('purchases')) stats.purchases = syncReceipts(normalizePurchases(feeds.purchases));
      if (sources.includes('ozon')) stats.ozon = syncSales(normalizeOzon(feeds.ozon));
      if (sources.includes('wb')) stats.wb = syncSales(normalizeWb(feeds.wb));
      for (const [source, s] of Object.entries(stats)) {
        db.run('INSERT INTO import_runs (source, received, inserted, updated, skipped, unmapped) VALUES (?, ?, ?, ?, ?, ?)',
          [source, s.received, s.inserted, s.updated, s.skipped, s.unmapped]);
      }
      const result = ledger.recalculate(null); // данные площадки не отклоняем: недостачи показываем как предупреждения
      return { stats, shortages: result.shortages.length };
    });
  }

  return { syncAll };
}
