// Чтение SQL-файлов и mock-ответов API с диска (для сервера, тестов и скриптов).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DATASETS, DATASET_FILES } from '../src/core/app.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const text = (...p) => readFileSync(join(ROOT, ...p), 'utf8');

export function loadSql() {
  return {
    schema: text('sql', 'schema.sql'),
    report: text('sql', 'report_pnl.sql'),
    stock: text('sql', 'stock_fifo.sql'),
    daily: text('sql', 'report_daily.sql'),
  };
}

export function loadDataset(id, dir = join(ROOT, 'data', 'mock', id)) {
  return Object.fromEntries(Object.entries(DATASET_FILES)
    .map(([key, file]) => [key, JSON.parse(readFileSync(join(dir, file), 'utf8'))]));
}

export function loadFeeds() {
  return Object.fromEntries(DATASETS.map((id) => [id, loadDataset(id)]));
}
