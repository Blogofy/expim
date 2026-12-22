-- =====================================================================
-- EXPIM: структура БД ядра товарного учёта и финансовой аналитики.
-- Прототип: SQLite. Целевая СУБД: PostgreSQL (типы и ограничения
-- переносятся 1-в-1, TEXT-даты -> DATE, INTEGER-копейки -> BIGINT).
-- Все суммы хранятся в копейках (INTEGER), чтобы исключить ошибки
-- округления float в финансовых расчётах.
-- =====================================================================
PRAGMA foreign_keys = ON;

-- ---------- Справочники --------------------------------------------------

-- Единая карточка товара (внутренний артикул компании).
CREATE TABLE IF NOT EXISTS products (
    id          INTEGER PRIMARY KEY,
    sku         TEXT NOT NULL UNIQUE,          -- внутренний артикул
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

-- Поступление = партия товара со своей ценой закупки (основа FIFO).
CREATE TABLE IF NOT EXISTS receipts (
    id             INTEGER PRIMARY KEY,
    product_id     INTEGER NOT NULL REFERENCES products(id),
    receipt_date   TEXT    NOT NULL,                       -- YYYY-MM-DD
    qty            INTEGER NOT NULL CHECK (qty > 0),
    unit_cost_kop  INTEGER NOT NULL CHECK (unit_cost_kop >= 0),
    source         TEXT    NOT NULL DEFAULT 'manual',      -- manual | purchases | ...
    external_id    TEXT,                                   -- id строки документа в источнике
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
    updated_at      TEXT,
    UNIQUE (source, external_id)
);

-- Возвраты покупателей (в прототипе заложены в схему, в расчётах пока не участвуют).
CREATE TABLE IF NOT EXISTS sale_returns (
    id           INTEGER PRIMARY KEY,
    sale_id      INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    return_date  TEXT    NOT NULL,
    qty          INTEGER NOT NULL CHECK (qty > 0),
    restockable  INTEGER NOT NULL DEFAULT 1,               -- вернулся ли товар в сток
    source       TEXT    NOT NULL DEFAULT 'manual',
    external_id  TEXT,
    UNIQUE (source, external_id)
);

-- Расходы: комиссия, логистика, реклама, прочее.
-- sale_id заполнен, если расход относится к конкретной продаже;
-- product_id/marketplace позволяют хранить и расходы без привязки к продаже.
CREATE TABLE IF NOT EXISTS expenses (
    id            INTEGER PRIMARY KEY,
    sale_id       INTEGER REFERENCES sales(id) ON DELETE CASCADE,
    product_id    INTEGER REFERENCES products(id),
    marketplace   TEXT    NOT NULL REFERENCES marketplaces(code),
    expense_date  TEXT    NOT NULL,
    type          TEXT    NOT NULL CHECK (type IN ('commission', 'logistics', 'advertising', 'other')),
    amount_kop    INTEGER NOT NULL,
    source        TEXT    NOT NULL DEFAULT 'manual'
);

-- ---------- Расчётный слой -----------------------------------------------

-- Результат FIFO: какая продажа из какой партии списала сколько штук и по какой цене.
-- Таблица полностью пересчитывается детерминированной функцией из receipts + sales,
-- поэтому изменение данных "задним числом" автоматически даёт верную себестоимость.
CREATE TABLE IF NOT EXISTS fifo_allocations (
    id             INTEGER PRIMARY KEY,
    sale_id        INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    receipt_id     INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
    qty            INTEGER NOT NULL CHECK (qty > 0),
    unit_cost_kop  INTEGER NOT NULL
);

-- ---------- Интеграционный слой ------------------------------------------

-- Сырые данные из API площадок: идемпотентность и аудит.
-- Повторно полученная операция с тем же хэшем пропускается,
-- с другим хэшем — обновляет нормализованные данные (изменение задним числом).
CREATE TABLE IF NOT EXISTS raw_events (
    source        TEXT NOT NULL,                 -- ozon | wb | purchases
    external_id   TEXT NOT NULL,
    payload_hash  TEXT NOT NULL,
    payload       TEXT NOT NULL,                 -- исходный JSON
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

-- Служебные настройки прототипа (например, какая версия mock-выгрузки WB «на стороне площадки»).
CREATE TABLE IF NOT EXISTS app_settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
);

-- ---------- Индексы для отчётов ------------------------------------------
CREATE INDEX IF NOT EXISTS ix_receipts_product_date ON receipts (product_id, receipt_date);
CREATE INDEX IF NOT EXISTS ix_sales_date            ON sales (sale_date);
CREATE INDEX IF NOT EXISTS ix_sales_product_date    ON sales (product_id, sale_date);
CREATE INDEX IF NOT EXISTS ix_expenses_date         ON expenses (expense_date);
CREATE INDEX IF NOT EXISTS ix_expenses_sale         ON expenses (sale_id);
CREATE INDEX IF NOT EXISTS ix_fifo_sale             ON fifo_allocations (sale_id);
CREATE INDEX IF NOT EXISTS ix_fifo_receipt          ON fifo_allocations (receipt_id);
