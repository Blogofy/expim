-- =====================================================================
-- Отчёт о прибыли (P&L) в разрезе «товар × маркетплейс» за период.
-- Используется в API /api/dashboard: из этих строк собираются итоги,
-- показатели по товарам и по площадкам.
--
-- Параметры: :date_from, :date_to  (YYYY-MM-DD, включительно)
--   Выручка       = продажи (по дате продажи) − возвраты (по дате возврата);
--   Себестоимость = списания FIFO по продажам − сторно по возвратам, вернувшимся в продажу;
--   Расходы       = по дате расхода, с разбивкой по статьям;
--   Прибыль       = выручка − себестоимость − расходы.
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
           SUM(ps.revenue_kop)             AS gross_revenue_kop,
           SUM(COALESCE(sc.cogs_kop, 0))   AS sales_cogs_kop
    FROM period_sales ps
    LEFT JOIN sale_cogs sc ON sc.sale_id = ps.id
    GROUP BY ps.product_id, ps.marketplace
),
period_returns AS (
    SELECT r.id, s.product_id, s.marketplace, r.qty,
           r.qty * s.unit_price_kop AS returns_kop
    FROM sale_returns r
    JOIN sales s ON s.id = r.sale_id
    WHERE r.return_date BETWEEN :date_from AND :date_to
),
returns_agg AS (
    SELECT pr.product_id, pr.marketplace,
           SUM(pr.qty)          AS returns_qty,
           SUM(pr.returns_kop)  AS returns_kop,
           SUM(COALESCE((SELECT SUM(rr.qty * rr.unit_cost_kop)
                         FROM return_reversals rr
                         WHERE rr.return_id = pr.id AND rr.restocked = 1), 0)) AS cogs_reversal_kop
    FROM period_returns pr
    GROUP BY pr.product_id, pr.marketplace
),
exp_agg AS (
    SELECT e.product_id, e.marketplace,
           SUM(CASE WHEN e.type = 'commission'  THEN e.amount_kop ELSE 0 END) AS commission_kop,
           SUM(CASE WHEN e.type = 'logistics'   THEN e.amount_kop ELSE 0 END) AS logistics_kop,
           SUM(CASE WHEN e.type = 'advertising' THEN e.amount_kop ELSE 0 END) AS advertising_kop,
           SUM(CASE WHEN e.type = 'storage'     THEN e.amount_kop ELSE 0 END) AS storage_kop,
           SUM(CASE WHEN e.type = 'other'       THEN e.amount_kop ELSE 0 END) AS other_kop,
           SUM(e.amount_kop)                                                   AS expenses_kop
    FROM expenses e
    WHERE e.expense_date BETWEEN :date_from AND :date_to
    GROUP BY e.product_id, e.marketplace
),
dims AS (
    SELECT product_id, marketplace FROM sales_agg
    UNION
    SELECT product_id, marketplace FROM returns_agg
    UNION
    SELECT product_id, marketplace FROM exp_agg
),
base AS (
    SELECT
        d.product_id,
        COALESCE(p.name, 'Без привязки к товару')     AS product_name,
        d.marketplace,
        m.name                                         AS marketplace_name,
        COALESCE(sa.sales_count, 0)                    AS sales_count,
        COALESCE(sa.qty, 0)                            AS qty,
        COALESCE(ra.returns_qty, 0)                    AS returns_qty,
        COALESCE(sa.gross_revenue_kop, 0)              AS gross_revenue_kop,
        COALESCE(ra.returns_kop, 0)                    AS returns_kop,
        COALESCE(sa.gross_revenue_kop, 0) - COALESCE(ra.returns_kop, 0)       AS revenue_kop,
        COALESCE(sa.sales_cogs_kop, 0) - COALESCE(ra.cogs_reversal_kop, 0)    AS cogs_kop,
        COALESCE(ea.commission_kop, 0)                 AS commission_kop,
        COALESCE(ea.logistics_kop, 0)                  AS logistics_kop,
        COALESCE(ea.advertising_kop, 0)                AS advertising_kop,
        COALESCE(ea.storage_kop, 0)                    AS storage_kop,
        COALESCE(ea.other_kop, 0)                      AS other_kop,
        COALESCE(ea.expenses_kop, 0)                   AS expenses_kop
    FROM dims d
    JOIN marketplaces m       ON m.code = d.marketplace
    LEFT JOIN products p      ON p.id = d.product_id
    LEFT JOIN sales_agg sa    ON sa.product_id IS d.product_id AND sa.marketplace = d.marketplace
    LEFT JOIN returns_agg ra  ON ra.product_id IS d.product_id AND ra.marketplace = d.marketplace
    LEFT JOIN exp_agg ea      ON ea.product_id IS d.product_id AND ea.marketplace = d.marketplace
)
SELECT base.*,
       revenue_kop - cogs_kop                 AS gross_profit_kop,
       revenue_kop - cogs_kop - expenses_kop  AS profit_kop
FROM base
ORDER BY profit_kop DESC;
