// Чтение SQL-файлов и mock-ответов API с диска (для сервера и тестов).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const text = (...p) => readFileSync(join(ROOT, ...p), 'utf8');

export function loadSql() {
  return {
    schema: text('sql', 'schema.sql'),
    report: text('sql', 'report_pnl.sql'),
    stock: text('sql', 'stock_fifo.sql'),
  };
}

export function loadFeeds(dir = join(ROOT, 'data', 'mock')) {
  const read = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
  return {
    products: read('products.json'),
    purchases: read('purchases.json'),
    ozon: read('ozon_postings.json'),
    wb_v1: read('wb_report_v1.json'),
    wb_v2: read('wb_report_v2.json'),
  };
}
