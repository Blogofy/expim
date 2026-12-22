-- =====================================================================
-- Отчёт о прибыли (P&L) в разрезе «товар × маркетплейс» за период.
-- Используется в API /api/dashboard — из этих строк собираются
-- итоги, показатели по товарам и по площадкам.
--
-- Параметры: :date_from, :date_to  (YYYY-MM-DD, включительно)
-- Выручка       — по дате продажи;
-- Себестоимость — из fifo_allocations (результат FIFO-расчёта);
-- Расходы       — по дате расхода, с разбивкой по статьям.
-- =====================================================================
WITH period_sales AS (
    SELECT s.id, s.product_id, s.marketplace, s.qty,
           s.qty * s.unit_price_kop AS revenue_kop
    FROM sales s
    WHERE s.sale_date BETWEEN :date_from AND :date_to
),
sale_cogs AS (
    SELECT fa.sale_id, SUM(fa.qty * fa.unit_cost_kop) AS cogs_kop
    FROM fifo_allocations fa
    JOIN period_sales ps ON ps.id = fa.sale_id
    GROUP BY fa.sale_id
),
sales_agg AS (
    SELECT ps.product_id, ps.marketplace,
           COUNT(*)                        AS sales_count,
           SUM(ps.qty)                     AS qty,
           SUM(ps.revenue_kop)             AS revenue_kop,
           SUM(COALESCE(sc.cogs_kop, 0))   AS cogs_kop
    FROM period_sales ps
    LEFT JOIN sale_cogs sc ON sc.sale_id = ps.id
    GROUP BY ps.product_id, ps.marketplace
),
exp_agg AS (
    SELECT e.product_id, e.marketplace,
           SUM(CASE WHEN e.type = 'commission'  THEN e.amount_kop ELSE 0 END) AS commission_kop,
           SUM(CASE WHEN e.type = 'logistics'   THEN e.amount_kop ELSE 0 END) AS logistics_kop,
           SUM(CASE WHEN e.type = 'advertising' THEN e.amount_kop ELSE 0 END) AS advertising_kop,
           SUM(CASE WHEN e.type = 'other'       THEN e.amount_kop ELSE 0 END) AS other_kop,
           SUM(e.amount_kop)                                                   AS expenses_kop
    FROM expenses e
    WHERE e.expense_date BETWEEN :date_from AND :date_to
    GROUP BY e.product_id, e.marketplace
),
dims AS (
    SELECT product_id, marketplace FROM sales_agg
    UNION
    SELECT product_id, marketplace FROM exp_agg
)
SELECT
    d.product_id,
    COALESCE(p.name, 'Без привязки к товару')                   AS product_name,
    d.marketplace,
    m.name                                                       AS marketplace_name,
    COALESCE(sa.sales_count, 0)                                  AS sales_count,
    COALESCE(sa.qty, 0)                                          AS qty,
    COALESCE(sa.revenue_kop, 0)                                  AS revenue_kop,
    COALESCE(sa.cogs_kop, 0)                                     AS cogs_kop,
    COALESCE(ea.commission_kop, 0)                               AS commission_kop,
    COALESCE(ea.logistics_kop, 0)                                AS logistics_kop,
    COALESCE(ea.advertising_kop, 0)                              AS advertising_kop,
    COALESCE(ea.other_kop, 0)                                    AS other_kop,
    COALESCE(ea.expenses_kop, 0)                                 AS expenses_kop,
    COALESCE(sa.revenue_kop, 0) - COALESCE(sa.cogs_kop, 0)       AS gross_profit_kop,
    COALESCE(sa.revenue_kop, 0) - COALESCE(sa.cogs_kop, 0)
        - COALESCE(ea.expenses_kop, 0)                           AS profit_kop
FROM dims d
JOIN marketplaces m       ON m.code = d.marketplace
LEFT JOIN products p      ON p.id = d.product_id
LEFT JOIN sales_agg sa    ON sa.product_id IS d.product_id AND sa.marketplace = d.marketplace
LEFT JOIN exp_agg ea      ON ea.product_id IS d.product_id AND ea.marketplace = d.marketplace
ORDER BY profit_kop DESC;
