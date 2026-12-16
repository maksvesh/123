'use strict';
// Сервер Ranvik Chat: регистрация, вход и синхронизация чатов между устройствами.
// Без внешних зависимостей. Запуск: node server/server.js
// Переменные окружения: PORT (по умолчанию 8787), DATA_FILE (путь к файлу данных).

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 8787;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');
const MAX_BODY = 60 * 1024 * 1024; // чаты могут содержать фото
const SESSION_DAYS = 90;
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_ATTEMPTS = 30;

// ---------- хранилище (один JSON-файл, запись атомарная) ----------
let db = { users: {}, sessions: {}, blobs: {} };
try {
  db = { users: {}, sessions: {}, blobs: {}, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) };
} catch {
  // файла ещё нет — начинаем с пустой базы
}

let writeChain = Promise.resolve();
function save() {
  writeChain = writeChain
    .then(() => {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, DATA_FILE);
    })
    .catch((e) => console.error('Не удалось сохранить данные:', e.message));
  return writeChain;
}

// ---------- криптография ----------
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const hashPassword = (password, salt) => crypto.scryptSync(password, salt, 64).toString('hex');

function newSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.sessions[sha256(token)] = {
    userId,
    expires: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000,
  };
  return token;
}

function userFromRequest(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  const key = sha256(h.slice(7).trim());
  const s = db.sessions[key];
  if (!s) return null;
  if (s.expires < Date.now()) {
    delete db.sessions[key];
    save();
    return null;
  }
  return db.users[s.userId] || null;
}

// ---------- ограничение частоты попыток входа ----------
const attempts = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  const rec = attempts.get(ip);
  if (!rec || rec.resetAt < now) {
    attempts.set(ip, { count: 1, resetAt: now + AUTH_WINDOW_MS });
    return false;
  }
  rec.count += 1;
  return rec.count > AUTH_MAX_ATTEMPTS;
}

// ---------- HTTP ----------
function send(res, status, obj) {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  };
  if (status === 204) {
    res.writeHead(204, headers);
    return res.end();
  }
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('слишком большой запрос'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('некорректный JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const USERNAME_RE = /^[\p{L}\p{N}_.-]{3,32}$/u;

async function handleAuth(req, res, action) {
  const ip = req.socket.remoteAddress || 'unknown';
  if (tooManyAttempts(ip)) return send(res, 429, { error: 'Слишком много попыток. Подождите 15 минут.' });
  const body = await readJson(req);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!USERNAME_RE.test(username)) {
    return send(res, 400, { error: 'Логин: 3–32 символа, буквы, цифры, «_», «.», «-»' });
  }
  const key = username.toLowerCase();

  if (action === 'register') {
    if (password.length < 8) return send(res, 400, { error: 'Пароль должен быть не короче 8 символов' });
    if (Object.values(db.users).some((u) => u.key === key)) {
      return send(res, 409, { error: 'Такой логин уже занят' });
    }
    const id = crypto.randomUUID();
    const salt = crypto.randomBytes(16).toString('hex');
    db.users[id] = { id, key, username, salt, passHash: hashPassword(password, salt), createdAt: Date.now() };
    const token = newSession(id);
    save();
    return send(res, 200, { token, username });
  }

  // вход
  const user = Object.values(db.users).find((u) => u.key === key);
  const given = Buffer.from(hashPassword(password, user ? user.salt : 'x'.repeat(32)), 'hex');
  const real = Buffer.from(user ? user.passHash : '00'.repeat(64), 'hex');
  const ok = !!user && given.length === real.length && crypto.timingSafeEqual(given, real);
  if (!ok) return send(res, 401, { error: 'Неверный логин или пароль' });
  const token = newSession(user.id);
  save();
  return send(res, 200, { token, username: user.username });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') return send(res, 204, {});

  if (url.pathname === '/api/health') return send(res, 200, { ok: true });

  if (url.pathname === '/api/register' && req.method === 'POST') return handleAuth(req, res, 'register');
  if (url.pathname === '/api/login' && req.method === 'POST') return handleAuth(req, res, 'login');

  const user = userFromRequest(req);
  if (!user) return send(res, 401, { error: 'Нужен вход в аккаунт' });

  if (url.pathname === '/api/logout' && req.method === 'POST') {
    const h = req.headers.authorization || '';
    delete db.sessions[sha256(h.slice(7).trim())];
    save();
    return send(res, 200, { ok: true });
  }

  if (url.pathname === '/api/me' && req.method === 'GET') {
    return send(res, 200, { username: user.username });
  }

  if (url.pathname === '/api/data' && req.method === 'GET') {
    const blob = db.blobs[user.id];
    return send(res, 200, blob ? blob : { updatedAt: 0, payload: null });
  }

  if (url.pathname === '/api/data' && req.method === 'PUT') {
    const body = await readJson(req);
    if (!body || typeof body.payload !== 'object' || body.payload === null) {
      return send(res, 400, { error: 'нет данных для сохранения' });
    }
    const updatedAt = Date.now();
    db.blobs[user.id] = { updatedAt, payload: body.payload };
    save();
    return send(res, 200, { updatedAt });
  }

  return send(res, 404, { error: 'не найдено' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (res.headersSent) return;
    send(res, e.status || 500, { error: e.status ? e.message : 'внутренняя ошибка сервера' });
    if (!e.status) console.error(e);
  });
});

server.listen(PORT, () => {
  console.log(`Ranvik Chat: сервер на порту ${PORT}, данные в ${DATA_FILE}`);
});
