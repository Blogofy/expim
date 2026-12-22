// Адаптер БД для Node.js на встроенном модуле node:sqlite (без внешних зависимостей).
import { DatabaseSync } from 'node:sqlite';
import { makeTransaction } from '../src/core/db.js';

const args = (p) => (p == null ? [] : Array.isArray(p) ? p : [p]);

export function openNodeDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  const exec = (sql) => db.exec(sql);
  return {
    exec,
    all: (sql, p) => db.prepare(sql).all(...args(p)),
    get: (sql, p) => db.prepare(sql).get(...args(p)) ?? null,
    run: (sql, p) => {
      const r = db.prepare(sql).run(...args(p));
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
    },
    transaction: makeTransaction(exec),
    close: () => db.close(),
  };
}
