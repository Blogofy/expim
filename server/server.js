// Локальный сервер: node server/server.js  ->  http://localhost:8080
// Переменные окружения: PORT (по умолчанию 8080), DB_PATH (по умолчанию data/expim.sqlite),
// DATASET — набор для пустой базы: extended (демо-магазин, по умолчанию) или task (данные задания).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname, sep } from 'node:path';
import { openNodeDb } from './db-node.js';
import { loadSql, loadFeeds, ROOT } from './load.js';
import { createApp } from '../src/core/app.js';

const PORT = Number(process.env.PORT || 8080);
const DB_PATH = process.env.DB_PATH || join(ROOT, 'data', 'expim.sqlite');

const app = createApp({ db: openNodeDb(DB_PATH), sql: loadSql(), feeds: loadFeeds(), mode: 'server', defaultDataset: process.env.DATASET || 'extended' });

// URL -> папка на диске (та же раскладка, что и в сборке для GitHub Pages).
const STATIC = [
  ['/core/', join(ROOT, 'src', 'core')],
  ['/sql/', join(ROOT, 'sql')],
  ['/data/mock/', join(ROOT, 'data', 'mock')],
  ['/', join(ROOT, 'web')],
];
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.sql': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
};

async function serveStatic(pathname, res) {
  for (const [prefix, dir] of STATIC) {
    if (!pathname.startsWith(prefix)) continue;
    const rel = decodeURIComponent(pathname.slice(prefix.length)) || 'index.html';
    const file = normalize(join(dir, rel));
    if (!file.startsWith(dir + sep) && file !== dir) break; // защита от ../
    try {
      const data = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      return res.end(data);
    } catch {
      break;
    }
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1e6) reject(new Error('Слишком большой запрос'));
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('Некорректный JSON')); }
    });
  });
}

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/api/')) return serveStatic(url.pathname, res);
  let body = {};
  try {
    if (req.method === 'POST') body = await readBody(req);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: err.message }));
  }
  const { status, body: out } = app.handle(req.method, url.pathname, Object.fromEntries(url.searchParams), body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(out));
}).listen(PORT, () => {
  console.log(`EXPIM: http://localhost:${PORT}   (БД: ${DB_PATH})`);
});
