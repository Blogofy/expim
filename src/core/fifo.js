/**
 * FIFO-движок. Чистая функция без доступа к БД: одинаково работает
 * на сервере (Node) и в браузерном демо, легко покрывается тестами.
 *
 * Порядок событий: по дате; в один день — поступления, затем продажи, затем возвраты
 * (вернувшийся вечером товар доступен для следующих продаж), при равенстве — по id.
 *
 * Возврат:
 *  - сторнирует списания своей продажи, начиная с последних (самых свежих по себестоимости);
 *  - если товар вернулся в продажу (restockable), создаёт новую партию с исходной себестоимостью
 *    и датой возврата — она встаёт в конец очереди FIFO;
 *  - если брак — партия не создаётся, себестоимость остаётся в расходах.
 *
 * @param {{id, productId, date, qty, unitCostKop}[]} receipts
 * @param {{id, productId, date, qty}[]} sales
 * @param {{id, saleId, productId, date, qty, restockable}[]} [returns]
 */
export function runFifo(receipts, sales, returns = []) {
  const events = [
    ...receipts.map((op) => ({ kind: 0, op })),
    ...sales.map((op) => ({ kind: 1, op })),
    ...returns.map((op) => ({ kind: 2, op })),
  ].sort((a, b) =>
    a.op.date < b.op.date ? -1
      : a.op.date > b.op.date ? 1
        : a.kind - b.kind || a.op.id - b.op.id);

  const lots = [];             // {id, productId, date, qty, unitCostKop, receiptId, returnId, remaining}
  const queues = new Map();    // productId -> партии с остатком, старые впереди
  const allocations = [];      // {saleId, lotId, qty, unitCostKop}
  const slicesBySale = new Map();
  const reversals = [];        // {returnId, saleId, lotId, qty, unitCostKop, restocked}
  const shortages = [];        // продажа не покрыта партиями
  const returnErrors = [];     // возврат больше, чем было продано

  const queue = (productId) => {
    if (!queues.has(productId)) queues.set(productId, []);
    return queues.get(productId);
  };
  const addLot = (productId, date, qty, unitCostKop, receiptId, returnId) => {
    const lot = { id: lots.length + 1, productId, date, qty, unitCostKop, receiptId, returnId, remaining: qty };
    lots.push(lot);
    queue(productId).push(lot);
  };

  for (const { kind, op } of events) {
    if (kind === 0) {
      addLot(op.productId, op.date, op.qty, op.unitCostKop, op.id, null);
    } else if (kind === 1) {
      const q = queue(op.productId);
      const slices = [];
      let need = op.qty;
      while (need > 0 && q.length > 0) {
        const lot = q[0];
        const take = Math.min(lot.remaining, need);
        allocations.push({ saleId: op.id, lotId: lot.id, qty: take, unitCostKop: lot.unitCostKop });
        slices.push({ lotId: lot.id, unitCostKop: lot.unitCostKop, qty: take, returned: 0 });
        lot.remaining -= take;
        need -= take;
        if (lot.remaining === 0) q.shift();
      }
      slicesBySale.set(op.id, slices);
      if (need > 0) shortages.push({ saleId: op.id, productId: op.productId, date: op.date, missingQty: need });
    } else {
      const slices = slicesBySale.get(op.saleId) || [];
      let need = op.qty;
      for (let i = slices.length - 1; i >= 0 && need > 0; i--) {
        const s = slices[i];
        const take = Math.min(s.qty - s.returned, need);
        if (take <= 0) continue;
        s.returned += take;
        need -= take;
        reversals.push({ returnId: op.id, saleId: op.saleId, lotId: s.lotId, qty: take, unitCostKop: s.unitCostKop, restocked: op.restockable ? 1 : 0 });
        if (op.restockable) addLot(op.productId, op.date, take, s.unitCostKop, null, op.id);
      }
      if (need > 0) returnErrors.push({ returnId: op.id, saleId: op.saleId, productId: op.productId, date: op.date, excessQty: need });
    }
  }
  return { lots, allocations, reversals, shortages, returnErrors };
}
