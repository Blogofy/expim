// Демо-режим без сервера: то же ядро (src/core) и те же SQL-файлы,
// SQLite работает в браузере через sql.js (WebAssembly).
// База сохраняется в IndexedDB посетителя.
import { createApp, DATASETS, DATASET_FILES } from './core/app.js';
import { makeTransaction } from './core/db.js';

const SQLJS = 'https://cdn.jsdelivr.net/npm/sql.js@1.12.0/dist/';
const IDB_NAME = 'expim-demo';
const IDB_KEY = 'db-v2';

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`Не удалось загрузить ${src}`));
    document.head.appendChild(s);
  });
}

// ---------- IndexedDB: сохранение файла базы ------------------------------
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbGet(key) {
  const db = await idb();
  return new Promise((resolve) => {
    const req = db.transaction('files').objectStore('files').get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => resolve(null);
  });
}
async function idbSet(key, value) {
  const db = await idb();
  return new Promise((resolve) => {
    const tx = db.transaction('files', 'readwrite');
    tx.objectStore('files').put(value, key);
    tx.oncomplete = resolve;
    tx.onerror = resolve;
  });
}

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

export async function startDemo(defaultDataset) {
  await loadScript(`${SQLJS}sql-wasm.js`);
  const SQL = await window.initSqlJs({ locateFile: (f) => SQLJS + f });

  const get = async (path, asJson) => {
    const r = await fetch(path);
    if (!r.ok) throw new Error(`Не удалось загрузить ${path}`);
    return asJson ? r.json() : r.text();
  };
  const [schema, report, stock, daily] = await Promise.all(
    ['schema', 'report_pnl', 'stock_fifo', 'report_daily'].map((f) => get(`sql/${f}.sql`)));
  const feeds = {};
  await Promise.all(DATASETS.map(async (id) => {
    const entries = await Promise.all(Object.entries(DATASET_FILES)
      .map(async ([key, file]) => [key, await get(`data/mock/${id}/${file}`, true)]));
    feeds[id] = Object.fromEntries(entries);
  }));

  let raw;
  try {
    const saved = await idbGet(IDB_KEY);
    raw = saved ? new SQL.Database(saved) : new SQL.Database();
  } catch {
    raw = new SQL.Database();
  }
  raw.exec('PRAGMA foreign_keys = ON');

  const app = createApp({ db: wrapSqlJs(raw), sql: { schema, report, stock, daily }, feeds, mode: 'demo', defaultDataset });

  const persist = () => {
    const bytes = raw.export();
    raw.exec('PRAGMA foreign_keys = ON'); // export() переоткрывает базу и сбрасывает PRAGMA
    idbSet(IDB_KEY, bytes).catch(() => { /* приватный режим — работаем без сохранения */ });
  };
  persist();

  return (method, path, query, body) => {
    const res = app.handle(method, path, query, body);
    if (method !== 'GET' && res.status === 200) persist();
    return res;
  };
}
