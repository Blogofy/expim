// Демо-режим без сервера: то же ядро (src/core) и те же SQL-файлы,
// SQLite работает в браузере через sql.js (WebAssembly).
// База сохраняется в localStorage посетителя.
import { createApp } from './core/app.js';
import { makeTransaction } from './core/db.js';

const SQLJS = 'https://cdn.jsdelivr.net/npm/sql.js@1.12.0/dist/';
const STORAGE_KEY = 'expim-demo-db-v1';

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`Не удалось загрузить ${src}`));
    document.head.appendChild(s);
  });
}

const toB64 = (bytes) => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const fromB64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/** Адаптер sql.js с тем же контрактом, что и server/db-node.js. */
export function wrapSqlJs(raw) {
  const bind = (p) => {
    if (p == null) return undefined;
    if (Array.isArray(p)) return p;
    return Object.fromEntries(Object.entries(p).map(([k, v]) => [k.startsWith(':') ? k : `:${k}`, v]));
  };
  const all = (sql, p) => {
    const st = raw.prepare(sql);
    try {
      const b = bind(p);
      if (b) st.bind(b);
      const rows = [];
      while (st.step()) rows.push(st.getAsObject());
      return rows;
    } finally {
      st.free();
    }
  };
  const exec = (sql) => raw.exec(sql);
  return {
    exec,
    all,
    get: (sql, p) => all(sql, p)[0] ?? null,
    run: (sql, p) => {
      raw.run(sql, bind(p));
      return { changes: raw.getRowsModified(), lastInsertRowid: raw.exec('SELECT last_insert_rowid()')[0].values[0][0] };
    },
    transaction: makeTransaction(exec),
  };
}

export async function startDemo() {
  await loadScript(`${SQLJS}sql-wasm.js`);
  const SQL = await window.initSqlJs({ locateFile: (f) => SQLJS + f });

  const get = async (path, asJson) => {
    const r = await fetch(path);
    if (!r.ok) throw new Error(`Не удалось загрузить ${path}`);
    return asJson ? r.json() : r.text();
  };
  const [schema, report, stock, products, purchases, ozon, wb1, wb2] = await Promise.all([
    get('sql/schema.sql'), get('sql/report_pnl.sql'), get('sql/stock_fifo.sql'),
    get('data/mock/products.json', true), get('data/mock/purchases.json', true),
    get('data/mock/ozon_postings.json', true), get('data/mock/wb_report_v1.json', true), get('data/mock/wb_report_v2.json', true),
  ]);

  let raw;
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    raw = saved ? new SQL.Database(fromB64(saved)) : new SQL.Database();
  } catch {
    raw = new SQL.Database();
  }
  raw.exec('PRAGMA foreign_keys = ON');

  const app = createApp({
    db: wrapSqlJs(raw),
    sql: { schema, report, stock },
    feeds: { products, purchases, ozon, wb_v1: wb1, wb_v2: wb2 },
    mode: 'demo',
  });

  const persist = () => {
    try { localStorage.setItem(STORAGE_KEY, toB64(raw.export())); } catch { /* приватный режим — работаем без сохранения */ }
    raw.exec('PRAGMA foreign_keys = ON'); // export() переоткрывает базу и сбрасывает PRAGMA
  };
  persist();

  return (method, path, query, body) => {
    const res = app.handle(method, path, query, body);
    if (method !== 'GET' && res.status === 200) persist();
    return res;
  };
}
