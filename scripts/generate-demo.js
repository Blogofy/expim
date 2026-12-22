// Генератор расширенного демо-набора «Демо-магазин».
// Детерминированный (фиксированный seed): при каждом запуске получаются одни и те же файлы.
// Данные СИНТЕТИЧЕСКИЕ: товары, цены и операции придуманы для демонстрации, это не выгрузка реального магазина.
//
//   node scripts/generate-demo.js   ->  data/mock/extended/*.json
//
// Модель: ежедневная симуляция склада. Поставки приходят утром, затем продажи (Ozon и WB),
// вечером — возвраты. Повторный заказ, когда запаса меньше чем на 14 дней. Продажа без остатка не происходит,
// поэтому FIFO в системе не должен находить недостач.
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../server/load.js';

const OUT = join(ROOT, 'data', 'mock', 'extended');
const START = '2026-10-01';
const END = '2026-12-21';

// ---------- PRNG -----------------------------------------------------------
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261222);
const between = (a, b) => a + (b - a) * rnd();
const int = (a, b) => Math.floor(between(a, b + 1));
const poisson = (l) => { let k = 0; let p = Math.exp(-l); let s = p; const u = rnd(); while (u > s) { k++; p *= l / k; s += p; } return k; };
const hex = (n) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join('');
const round10 = (x) => Math.max(10, Math.round(x / 10) * 10);

// ---------- Даты -----------------------------------------------------------
const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay(); // 0 — вс
const days = []; for (let d = START; d <= END; d = addDays(d, 1)) days.push(d);
const time = () => `T${String(int(6, 17)).padStart(2, '0')}:${String(int(0, 59)).padStart(2, '0')}:00Z`;

// Сезонность: распродажа 11.11 и предновогодний рост в декабре, выходные чуть выше.
function season(d) {
  let f = 1;
  if (d >= '2026-11-09' && d <= '2026-11-12') f *= 2.2;
  if (d >= '2026-12-01') f *= 1 + (Number(d.slice(8, 10)) / 31) * 0.5;
  if ([0, 6].includes(weekday(d))) f *= 1.15;
  return f;
}
const saleDiscount = (d) => (d >= '2026-11-09' && d <= '2026-11-12' ? 0.15 : 0);

// ---------- Ассортимент (вымышленный) -------------------------------------
// size: логистика за единицу; ads: доля выручки на рекламу; ret: доля возвратов; defect: доля брака среди возвратов.
const LOGISTICS = { S: { ozon: 55, wb: 65 }, M: { ozon: 95, wb: 110 }, L: { ozon: 260, wb: 290 } };
const RETURN_LOGISTICS = { S: { ozon: 60, wb: 50 }, M: { ozon: 90, wb: 80 }, L: { ozon: 220, wb: 200 } };
const CATALOG = [
  { sku: 'TM-450', name: 'Термокружка стальная 450 мл', size: 'S', cost: 380, price: { ozon: 990, wb: 1050 }, demand: 3.0, ozonShare: 0.55, com: { ozon: 0.17, wb: 0.21 }, ads: { ozon: 0.05, wb: 0.06 }, ret: { ozon: 0.03, wb: 0.05 }, defect: 0.3, initial: 220, storage: 45 },
  { sku: 'YM-6', name: 'Коврик для йоги 6 мм', size: 'M', cost: 650, price: { ozon: 1490, wb: 1550 }, demand: 2.0, ozonShare: 0.5, com: { ozon: 0.18, wb: 0.22 }, ads: { ozon: 0.06, wb: 0.07 }, ret: { ozon: 0.04, wb: 0.06 }, defect: 0.2, initial: 150, storage: 70 },
  { sku: 'OC-12', name: 'Органайзер для косметики', size: 'M', cost: 420, price: { ozon: 1190, wb: 1190 }, demand: 1.6, ozonShare: 0.45, com: { ozon: 0.18, wb: 0.22 }, ads: { ozon: 0.04, wb: 0.05 }, ret: { ozon: 0.03, wb: 0.04 }, defect: 0.3, initial: 120, storage: 55 },
  { sku: 'WC-15', name: 'Беспроводная зарядка 15 Вт', size: 'S', cost: 890, price: { ozon: 1690, wb: 1690 }, demand: 1.4, ozonShare: 0.6, com: { ozon: 0.16, wb: 0.2 }, ads: { ozon: 0.17, wb: 0.19 }, ret: { ozon: 0.05, wb: 0.07 }, defect: 0.5, initial: 100, storage: 30 },
  { sku: 'KT-3', name: 'Набор кухонных полотенец, 3 шт.', size: 'S', cost: 240, price: { ozon: 590, wb: 620 }, demand: 2.6, ozonShare: 0.4, com: { ozon: 0.18, wb: 0.22 }, ads: { ozon: 0.04, wb: 0.05 }, ret: { ozon: 0.02, wb: 0.03 }, defect: 0.2, initial: 200, storage: 35 },
  { sku: 'LL-08', name: 'Настольная LED-лампа', size: 'M', cost: 1450, price: { ozon: 2990, wb: 2990 }, demand: 1.0, ozonShare: 0.55, com: { ozon: 0.16, wb: 0.2 }, ads: { ozon: 0.05, wb: 0.06 }, ret: { ozon: 0.04, wb: 0.05 }, defect: 0.4, initial: 80, storage: 60 },
  { sku: 'WB-750', name: 'Бутылка для воды 750 мл', size: 'S', cost: 310, price: { ozon: 790, wb: 820 }, demand: 2.8, ozonShare: 0.5, com: { ozon: 0.17, wb: 0.21 }, ads: { ozon: 0.05, wb: 0.05 }, ret: { ozon: 0.02, wb: 0.03 }, defect: 0.3, initial: 220, storage: 40 },
  { sku: 'MR-33', name: 'Массажный ролик для спины', size: 'M', cost: 520, price: { ozon: 1290, wb: 1290 }, demand: 0.8, ozonShare: 0.5, com: { ozon: 0.18, wb: 0.22 }, ads: { ozon: 0.06, wb: 0.07 }, ret: { ozon: 0.03, wb: 0.04 }, defect: 0.2, initial: 70, storage: 50 },
  { sku: 'OP-60', name: 'Ортопедическая подушка', size: 'L', cost: 1250, price: { ozon: 2690, wb: 2790 }, demand: 1.0, ozonShare: 0.4, com: { ozon: 0.17, wb: 0.21 }, ads: { ozon: 0.06, wb: 0.07 }, ret: { ozon: 0.08, wb: 0.16 }, defect: 0.25, initial: 80, storage: 110 },
  { sku: 'SB-40', name: 'Сумка-шоппер льняная', size: 'S', cost: 280, price: { ozon: 690, wb: 690 }, demand: 0.22, ozonShare: 0.5, com: { ozon: 0.18, wb: 0.22 }, ads: { ozon: 0.03, wb: 0.03 }, ret: { ozon: 0.03, wb: 0.04 }, defect: 0.2, initial: 300, storage: 160, noReorder: true },
  { sku: 'HM-2L', name: 'Увлажнитель воздуха 2 л', size: 'L', cost: 2150, price: { ozon: 3490, wb: 3490 }, demand: 0.7, ozonShare: 0.45, com: { ozon: 0.19, wb: 0.24 }, ads: { ozon: 0.06, wb: 0.1 }, ret: { ozon: 0.06, wb: 0.12 }, defect: 0.4, initial: 60, storage: 120 },
  { sku: 'LC-156', name: 'Чехол для ноутбука 15,6″', size: 'S', cost: 560, price: { ozon: 1390, wb: 1390 }, demand: 1.2, ozonShare: 0.55, com: { ozon: 0.17, wb: 0.21 }, ads: { ozon: 0.05, wb: 0.05 }, ret: { ozon: 0.03, wb: 0.04 }, defect: 0.2, initial: 85, storage: 35, noReorder: true },
];
CATALOG.forEach((p, i) => { p.ozonSku = 1590001 + i * 7; p.nmId = 31840011 + i * 13; });

// ---------- Симуляция ------------------------------------------------------
const purchases = [];
const postings = [];
const ozonReturns = [];
const wbRows = [];
let docNo = 0; let postingNo = 0; let rrdId = 410000000; let ozonReturnId = 9100000;

const state = new Map(CATALOG.map((p) => [p.sku, { stock: 0, cost: p.cost, pending: null }]));
const arrivals = new Map();   // дата -> [{sku, qty, cost}]
const returnsByDay = new Map(); // дата -> [{...}]
const push = (map, key, v) => { if (!map.has(key)) map.set(key, []); map.get(key).push(v); };

function order(p, date, qty, cost) {
  docNo++;
  purchases.push({ doc_number: `ПТ-${String(docNo).padStart(4, '0')}`, line: 1, date, sku: p.sku, qty, price: cost });
  push(arrivals, date, { sku: p.sku, qty });
}
for (const p of CATALOG) order(p, START, p.initial, p.cost);

for (const d of days) {
  // 1) утро: поставки
  for (const a of arrivals.get(d) || []) { const s = state.get(a.sku); s.stock += a.qty; if (s.pending === d) s.pending = null; }

  // 2) день: продажи
  for (const p of CATALOG) {
    const s = state.get(p.sku);
    for (const mp of ['ozon', 'wb']) {
      const share = mp === 'ozon' ? p.ozonShare : 1 - p.ozonShare;
      const orders = poisson(p.demand * share * season(d));
      for (let i = 0; i < orders; i++) {
        const qty = rnd() < 0.1 ? 2 : 1;
        if (s.stock < qty) continue; // нет остатка — продажа не состоялась
        s.stock -= qty;
        const promo = rnd() < 0.2 ? 0.05 : 0;
        const price = round10(p.price[mp] * (1 - saleDiscount(d) - promo));
        const revenue = price * qty;
        const commission = Math.round(revenue * p.com[mp]);
        const logistics = LOGISTICS[p.size][mp] * qty;
        const advertising = Math.round(revenue * p.ads[mp] * between(0.5, 1.5));
        let saleRef;
        if (mp === 'ozon') {
          postingNo++;
          const number = `${87500000 + postingNo * 37}-${String(postingNo).padStart(4, '0')}-1`;
          postings.push({
            posting_number: number, status: 'delivered', in_process_at: `${d}${time()}`,
            products: [{ sku: p.ozonSku, name: p.name, quantity: qty, price: `${price}.00` }],
            financial_data: { products: [{ product_id: p.ozonSku, commission_amount: commission, logistics, advertising }] },
          });
          saleRef = { posting_number: number };
        } else {
          const srid = hex(16);
          wbRows.push({
            rrd_id: ++rrdId, srid, doc_type_name: 'Продажа', sale_dt: `${d}${time().slice(0, -1)}`, nm_id: p.nmId, sa_name: p.sku,
            quantity: qty, retail_price_withdisc_rub: price, ppvz_sales_commission: commission, delivery_rub: logistics, advert_rub: advertising,
          });
          saleRef = { srid };
        }
        // возврат через 4–15 дней
        if (rnd() < p.ret[mp]) {
          const rd = addDays(d, int(4, 15));
          if (rd <= END) push(returnsByDay, rd, { p, mp, qty, saleRef, restockable: rnd() >= p.defect });
        }
      }
    }
  }

  // 3) вечер: возвраты (вернувшийся товар доступен со следующих операций)
  for (const r of returnsByDay.get(d) || []) {
    if (r.restockable) state.get(r.p.sku).stock += r.qty;
    const cost = RETURN_LOGISTICS[r.p.size][r.mp] * r.qty;
    if (r.mp === 'ozon') {
      ozonReturns.push({
        id: ++ozonReturnId, posting_number: r.saleRef.posting_number, sku: r.p.ozonSku, quantity: r.qty,
        returned_at: `${d}T18:30:00Z`, status: r.restockable ? 'returned_to_stock' : 'utilized', return_logistics: cost,
      });
    } else {
      wbRows.push({
        rrd_id: ++rrdId, srid: r.saleRef.srid, doc_type_name: 'Возврат', sale_dt: `${d}T19:10:00`, nm_id: r.p.nmId, sa_name: r.p.sku,
        quantity: r.qty, return_condition: r.restockable ? 'good' : 'defect', delivery_rub: cost,
      });
    }
  }

  // 4) платное хранение WB раз в неделю (понедельник)
  if (weekday(d) === 1) {
    for (const p of CATALOG) {
      const s = state.get(p.sku);
      if (s.stock > 0) {
        const fee = Math.round(p.storage * Math.min(2, 0.5 + s.stock / 100) * between(0.9, 1.1));
        wbRows.push({ rrd_id: ++rrdId, doc_type_name: 'Хранение', sale_dt: `${d}T03:00:00`, nm_id: p.nmId, sa_name: p.sku, storage_fee: fee });
      }
    }
  }

  // 5) дозаказ: запаса меньше чем на 14 дней — поставка через 5–9 дней на ~45 дней продаж, цена закупки дрейфует
  for (const p of CATALOG) {
    const s = state.get(p.sku);
    if (p.noReorder || s.pending) continue;
    if (s.stock < p.demand * 14) {
      const arrive = addDays(d, int(5, 9));
      if (arrive > END) continue;
      s.cost = Math.round(s.cost * between(0.97, 1.08));
      s.pending = arrive;
      order(p, arrive, round10(p.demand * 45), s.cost);
    }
  }
}

// ---------- Корректировка задним числом: WB пересчитал логистику по одной продаже ----
const target = wbRows.filter((r) => r.doc_type_name === 'Продажа' && r.sale_dt.startsWith('2026-11-1'))[3];
const corrected = { ...target, delivery_rub: target.delivery_rub + 45 };
const fmt = (iso) => iso.slice(0, 10).split('-').reverse().join('.');
const product = CATALOG.find((p) => p.nmId === target.nm_id);

// ---------- Запись ----------------------------------------------------------
mkdirSync(OUT, { recursive: true });
const write = (f, data) => writeFileSync(join(OUT, f), `${JSON.stringify(data, null, 1)}\n`);
write('meta.json', {
  label: 'Демо-магазин',
  description: `Синтетический набор: ${CATALOG.length} товаров, ${fmt(START)}–${fmt(END)}, продажи на Ozon и WB, возвраты, реклама, платное хранение`,
  correction_note: `WB пересчитал логистику по продаже «${product.name}» от ${fmt(target.sale_dt)}: ${target.delivery_rub} ₽ → ${corrected.delivery_rub} ₽`,
});
write('products.json', CATALOG.map((p) => ({ sku: p.sku, name: p.name, listings: { ozon: String(p.ozonSku), wb: String(p.nmId) } })));
write('purchases.json', purchases);
write('ozon_postings.json', { result: { postings } });
write('ozon_returns.json', { returns: ozonReturns });
write('wb_report.json', wbRows);
write('wb_correction.json', [corrected]);

const wbSales = wbRows.filter((r) => r.doc_type_name === 'Продажа').length;
const wbRet = wbRows.filter((r) => r.doc_type_name === 'Возврат').length;
console.log(`Готово: ${purchases.length} поставок, Ozon ${postings.length} продаж / ${ozonReturns.length} возвратов, WB ${wbSales} продаж / ${wbRet} возвратов`);
console.log('Остатки на конец:', Object.fromEntries([...state].map(([k, v]) => [k, v.stock])));
