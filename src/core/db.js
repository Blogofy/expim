/**
 * Общий контракт адаптера БД. Реализации:
 *  - server/db-node.js  — node:sqlite (локальный сервер, тесты);
 *  - web/db-browser.js  — sql.js / WebAssembly (демо в браузере).
 *
 * adapter = {
 *   exec(sql)                — выполнить скрипт из нескольких операторов;
 *   all(sql, params) -> rows — params: массив (?) или объект (:name без двоеточия в ключах);
 *   get(sql, params) -> row | null;
 *   run(sql, params) -> { changes, lastInsertRowid };
 *   transaction(fn)          — атомарно, допускается вложенность (SAVEPOINT).
 * }
 */

/** Вложенные транзакции на SAVEPOINT: при ошибке откатывается только свой уровень. */
export function makeTransaction(exec) {
  let depth = 0;
  return function transaction(fn) {
    const name = `sp_${depth++}`;
    exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      exec(`RELEASE ${name}`);
      return result;
    } catch (err) {
      exec(`ROLLBACK TO ${name}`);
      exec(`RELEASE ${name}`);
      throw err;
    } finally {
      depth--;
    }
  };
}

/** Удалить все таблицы (сброс демо к тестовым данным). */
export function dropAllTables(db) {
  const tables = db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  db.exec('PRAGMA foreign_keys = OFF');
  for (const { name } of tables) db.exec(`DROP TABLE IF EXISTS "${name}"`);
  db.exec('PRAGMA foreign_keys = ON');
}
