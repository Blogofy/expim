-- =====================================================================
-- Остатки по партиям FIFO на дату :as_of (YYYY-MM-DD).
-- Партия — поступление или вернувшийся в продажу товар (по исходной себестоимости).
-- Остаток партии = количество − списано продажами до даты :as_of.
-- Стоимость остатка = остаток × себестоимость партии.
-- =====================================================================
SELECT
    l.id             AS lot_id,
    l.product_id,
    p.name           AS product_name,
    l.lot_date,
    l.qty            AS received_qty,
    l.unit_cost_kop,
    l.receipt_id,
    l.return_id,
    l.qty - COALESCE((
        SELECT SUM(fa.qty)
        FROM fifo_allocations fa
        JOIN sales s ON s.id = fa.sale_id
        WHERE fa.lot_id = l.id
          AND s.sale_date <= :as_of
    ), 0)            AS remaining_qty
FROM fifo_lots l
JOIN products p ON p.id = l.product_id
WHERE l.lot_date <= :as_of
ORDER BY p.name, l.lot_date, l.id;
