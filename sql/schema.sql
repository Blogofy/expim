-- =====================================================================
-- EXPIM: структура БД ядра товарного учёта и финансовой аналитики.
-- Прототип: SQLite. Целевая СУБД: PostgreSQL (типы и ограничения
-- переносятся 1-в-1, TEXT-даты -> DATE, INTEGER-копейки -> BIGINT).
-- Все суммы хранятся в копейках (INTEGER), чтобы исключить ошибки
-- округления float в финансовых расчётах.
--
-- Слои:  справочники -> операции (факты) -> расчёт FIFO -> отчёты (sql/report_*.sql)
--        + интеграционный слой (сырые ответы API, журнал загрузок)
-- =====================================================================
PRAGMA foreign_keys = ON;

-- ---------- Справочники --------------------------------------------------

-- Единая карточка товара (внутренний артикул компании).
CREATE TABLE IF NOT EXISTS products (
    id          INTEGER PRIMARY KEY,
    sku         TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS marketplaces (
    code  TEXT PRIMARY KEY,                    -- 'ozon', 'wb'
    name  TEXT NOT NULL
);
INSERT OR IGNORE INTO marketplaces (code, name) VALUES ('ozon', 'Ozon'), ('wb', 'Wildberries');

-- Один товар -> разные идентификаторы на площадках (Ozon SKU, WB nmID).
CREATE TABLE IF NOT EXISTS marketplace_listings (
    id           INTEGER PRIMARY KEY,
    product_id   INTEGER NOT NULL REFERENCES products(id),
    marketplace  TEXT    NOT NULL REFERENCES marketplaces(code),
    external_id  TEXT    NOT NULL,
    UNIQUE (marketplace, external_id)
);

-- ---------- Операции (факты) ---------------------------------------------

-- Поступление = партия товара со своей ценой закупки.
CREATE TABLE IF NOT EXISTS receipts (
    id             INTEGER PRIMARY KEY,
    product_id     INTEGER NOT NULL REFERENCES products(id),
    receipt_date   TEXT    NOT NULL,                       -- YYYY-MM-DD
    qty            INTEGER NOT NULL CHECK (qty > 0),
    unit_cost_kop  INTEGER NOT NULL CHECK (unit_cost_kop >= 0),
    source         TEXT    NOT NULL DEFAULT 'manual',      -- manual | purchases
    external_id    TEXT,                                   -- строка документа в источнике
    created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE (source, external_id)
);

-- Продажа на маркетплейсе.
CREATE TABLE IF NOT EXISTS sales (
    id              INTEGER PRIMARY KEY,
    marketplace     TEXT    NOT NULL REFERENCES marketplaces(code),
    product_id      INTEGER NOT NULL REFERENCES products(id),
    sale_date       TEXT    NOT NULL,
    qty             INTEGER NOT NULL CHECK (qty > 0),
    unit_price_kop  INTEGER NOT NULL CHECK (unit_price_kop >= 0),
    source          TEXT    NOT NULL DEFAULT 'manual',     -- manual | ozon | wb
    external_id     TEXT,                                  -- posting_number / srid
    created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT,                                  -- площадка изменила данные задним числом
    UNIQUE (source, external_id)
);

-- Возврат покупателя по конкретной продаже.
-- restockable = 1: товар вернулся в продажу (снова доступен по исходной себестоимости FIFO);
-- restockable = 0: брак/утилизация (себестоимость остаётся в расходах периода продажи).
CREATE TABLE IF NOT EXISTS sale_returns (
    id           INTEGER PRIMARY KEY,
    sale_id      INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    return_date  TEXT    NOT NULL,
    qty          INTEGER NOT NULL CHECK (qty > 0),
    restockable  INTEGER NOT NULL DEFAULT 1 CHECK (restockable IN (0, 1)),
    source       TEXT    NOT NULL DEFAULT 'manual',
    external_id  TEXT,
    created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE (source, external_id)
);

-- Расходы. Привязка (по приоритету):
--   return_id — расход по возврату (обратная логистика);
--   sale_id   — расход по продаже (комиссия, логистика, реклама);
--   иначе     — расход товара/площадки без продажи (платное хранение, общая реклама).
CREATE TABLE IF NOT EXISTS expenses (
    id            INTEGER PRIMARY KEY,
    sale_id       INTEGER REFERENCES sales(id) ON DELETE CASCADE,
    return_id     INTEGER REFERENCES sale_returns(id) ON DELETE CASCADE,
    product_id    INTEGER REFERENCES products(id),
    marketplace   TEXT    NOT NULL REFERENCES marketplaces(code),
    expense_date  TEXT    NOT NULL,
    type          TEXT    NOT NULL CHECK (type IN ('commission', 'logistics', 'advertising', 'storage', 'other')),
    amount_kop    INTEGER NOT NULL,
    source        TEXT    NOT NULL DEFAULT 'manual',
    external_id   TEXT,
    UNIQUE (source, external_id)
);

-- ---------- Расчётный слой (полностью воспроизводится из фактов) ---------

-- Партии FIFO: поступления и вернувшийся в продажу товар (по исходной себестоимости).
CREATE TABLE IF NOT EXISTS fifo_lots (
    id             INTEGER PRIMARY KEY,
    product_id     INTEGER NOT NULL REFERENCES products(id),
    lot_date       TEXT    NOT NULL,
    qty            INTEGER NOT NULL CHECK (qty > 0),
    unit_cost_kop  INTEGER NOT NULL,
    receipt_id     INTEGER REFERENCES receipts(id) ON DELETE CASCADE,
    return_id      INTEGER REFERENCES sale_returns(id) ON DELETE CASCADE,
    CHECK ((receipt_id IS NULL) <> (return_id IS NULL))
);

-- Какая продажа из какой партии сколько списала и по какой цене.
CREATE TABLE IF NOT EXISTS fifo_allocations (
    id             INTEGER PRIMARY KEY,
    sale_id        INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    lot_id         INTEGER NOT NULL REFERENCES fifo_lots(id) ON DELETE CASCADE,
    qty            INTEGER NOT NULL CHECK (qty > 0),
    unit_cost_kop  INTEGER NOT NULL
);

-- Сторно себестоимости по возврату: какие списания продажи отменены.
-- restocked = 1 уменьшает себестоимость периода возврата; 0 — брак, себестоимость не восстанавливается.
CREATE TABLE IF NOT EXISTS return_reversals (
    id             INTEGER PRIMARY KEY,
    return_id      INTEGER NOT NULL REFERENCES sale_returns(id) ON DELETE CASCADE,
    lot_id         INTEGER NOT NULL REFERENCES fifo_lots(id) ON DELETE CASCADE,
    qty            INTEGER NOT NULL CHECK (qty > 0),
    unit_cost_kop  INTEGER NOT NULL,
    restocked      INTEGER NOT NULL
);

-- ---------- Интеграционный слой ------------------------------------------

-- Сырые ответы API площадок: идемпотентность и аудит.
-- Та же операция с тем же содержимым пропускается, с другим — обновляет учёт.
CREATE TABLE IF NOT EXISTS raw_events (
    source        TEXT NOT NULL,                 -- ozon | wb | purchases
    external_id   TEXT NOT NULL,
    payload_hash  TEXT NOT NULL,
    payload       TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'ok',    -- ok | unmapped
    fetched_at    TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (source, external_id)
);

-- Журнал запусков синхронизации (контроль полноты).
CREATE TABLE IF NOT EXISTS import_runs (
    id          INTEGER PRIMARY KEY,
    source      TEXT    NOT NULL,
    started_at  TEXT    NOT NULL DEFAULT (datetime('now')),
    received    INTEGER NOT NULL DEFAULT 0,
    inserted    INTEGER NOT NULL DEFAULT 0,
    updated     INTEGER NOT NULL DEFAULT 0,
    skipped     INTEGER NOT NULL DEFAULT 0,
    unmapped    INTEGER NOT NULL DEFAULT 0
);

-- Служебные настройки прототипа (выбранный набор данных, версия mock-выгрузки).
CREATE TABLE IF NOT EXISTS app_settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
);

-- ---------- Индексы для отчётов ------------------------------------------
CREATE INDEX IF NOT EXISTS ix_receipts_product_date ON receipts (product_id, receipt_date);
CREATE INDEX IF NOT EXISTS ix_sales_date            ON sales (sale_date);
CREATE INDEX IF NOT EXISTS ix_sales_product_date    ON sales (product_id, sale_date);
CREATE INDEX IF NOT EXISTS ix_returns_sale          ON sale_returns (sale_id);
CREATE INDEX IF NOT EXISTS ix_returns_date          ON sale_returns (return_date);
CREATE INDEX IF NOT EXISTS ix_expenses_date         ON expenses (expense_date);
CREATE INDEX IF NOT EXISTS ix_expenses_sale         ON expenses (sale_id);
CREATE INDEX IF NOT EXISTS ix_expenses_return       ON expenses (return_id);
CREATE INDEX IF NOT EXISTS ix_lots_receipt          ON fifo_lots (receipt_id);
CREATE INDEX IF NOT EXISTS ix_fifo_sale             ON fifo_allocations (sale_id);
CREATE INDEX IF NOT EXISTS ix_fifo_lot              ON fifo_allocations (lot_id);
CREATE INDEX IF NOT EXISTS ix_reversals_return      ON return_reversals (return_id);
