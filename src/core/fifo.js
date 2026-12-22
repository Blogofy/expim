/**
 * FIFO-движок. Чистая функция без доступа к БД: одинаково работает
 * на сервере (Node) и в браузерном демо, легко покрывается тестами.
 *
 * Операции сортируются по дате; в один день поступление обрабатывается
 * раньше продажи (товар, пришедший утром, можно продать в тот же день),
 * при равенстве — по id (порядок ввода).
 *
 * @param {{id:number, productId:number, date:string, qty:number, unitCostKop:number}[]} receipts
 * @param {{id:number, productId:number, date:string, qty:number}[]} sales
 * @returns {{
 *   allocations: {saleId:number, receiptId:number, qty:number, unitCostKop:number}[],
 *   remaining: Map<number, number>,
 *   shortages: {saleId:number, productId:number, date:string, missingQty:number}[]
 * }}
 */
export function runFifo(receipts, sales) {
  const events = [
    ...receipts.map((op) => ({ kind: 0, op })),
    ...sales.map((op) => ({ kind: 1, op })),
  ].sort((a, b) =>
    a.op.date < b.op.date ? -1
      : a.op.date > b.op.date ? 1
        : a.kind - b.kind || a.op.id - b.op.id);

  const lotsByProduct = new Map();   // productId -> очередь партий (старые впереди)
  const remaining = new Map();       // receiptId -> остаток в партии
  const allocations = [];
  const shortages = [];

  for (const { kind, op } of events) {
    if (!lotsByProduct.has(op.productId)) lotsByProduct.set(op.productId, []);
    const lots = lotsByProduct.get(op.productId);

    if (kind === 0) {
      remaining.set(op.id, op.qty);
      lots.push(op);
      continue;
    }

    let need = op.qty;
    while (need > 0 && lots.length > 0) {
      const lot = lots[0];
      const take = Math.min(remaining.get(lot.id), need);
      allocations.push({ saleId: op.id, receiptId: lot.id, qty: take, unitCostKop: lot.unitCostKop });
      remaining.set(lot.id, remaining.get(lot.id) - take);
      need -= take;
      if (remaining.get(lot.id) === 0) lots.shift();
    }
    if (need > 0) {
      shortages.push({ saleId: op.id, productId: op.productId, date: op.date, missingQty: need });
    }
  }
  return { allocations, remaining, shortages };
}
