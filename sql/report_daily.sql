-- =====================================================================
-- Динамика по дням за период: выручка, себестоимость, расходы, прибыль.
-- Те же правила признания, что и в report_pnl.sql, поэтому сумма по дням
-- равна итогу P&L за период (это проверяется автотестом).
-- Параметры: :date_from, :date_to
-- =====================================================================
WITH parts AS (
    SELECT s.sale_date AS day, s.qty * s.unit_price_kop AS gross_kop, 0 AS returns_kop, 0 AS cogs_kop, 0 AS expenses_kop
    FROM sales s
    WHERE s.sale_date BETWEEN :date_from AND :date_to
    UNION ALL
    SELECT s.sale_date, 0, 0, fa.qty * fa.unit_cost_kop, 0
    FROM fifo_allocations fa
    JOIN sales s ON s.id = fa.sale_id
    WHERE s.sale_date BETWEEN :date_from AND :date_to
    UNION ALL
    SELECT r.return_date, 0, r.qty * s.unit_price_kop, 0, 0
    FROM sale_returns r
    JOIN sales s ON s.id = r.sale_id
    WHERE r.return_date BETWEEN :date_from AND :date_to
    UNION ALL
    SELECT r.return_date, 0, 0, -(rr.qty * rr.unit_cost_kop), 0
    FROM return_reversals rr
    JOIN sale_returns r ON r.id = rr.return_id
    WHERE rr.restocked = 1 AND r.return_date BETWEEN :date_from AND :date_to
    UNION ALL
    SELECT e.expense_date, 0, 0, 0, e.amount_kop
    FROM expenses e
    WHERE e.expense_date BETWEEN :date_from AND :date_to
)
SELECT day,
       SUM(gross_kop) - SUM(returns_kop)                                    AS revenue_kop,
       SUM(returns_kop)                                                     AS returns_kop,
       SUM(cogs_kop)                                                        AS cogs_kop,
       SUM(expenses_kop)                                                    AS expenses_kop,
       SUM(gross_kop) - SUM(returns_kop) - SUM(cogs_kop) - SUM(expenses_kop) AS profit_kop
FROM parts
GROUP BY day
ORDER BY day;
