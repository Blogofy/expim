-- =====================================================================
-- Остатки по партиям на дату :as_of (YYYY-MM-DD).
-- Остаток партии = поступило − списано по FIFO продажами до даты :as_of.
-- Стоимость остатка = остаток × цена закупки партии.
-- =====================================================================
SELECT
    r.id             AS receipt_id,
    r.product_id,
    p.name           AS product_name,
    r.receipt_date,
    r.qty            AS received_qty,
    r.unit_cost_kop,
    r.qty - COALESCE((
        SELECT SUM(fa.qty)
        FROM fifo_allocations fa
        JOIN sales s ON s.id = fa.sale_id
        WHERE fa.receipt_id = r.id
          AND s.sale_date <= :as_of
    ), 0)            AS remaining_qty
FROM receipts r
JOIN products p ON p.id = r.product_id
WHERE r.receipt_date <= :as_of
ORDER BY p.name, r.receipt_date, r.id;
