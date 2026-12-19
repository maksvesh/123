const { app, BrowserWindow, shell, protocol, session, net, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');

const WWW = path.join(__dirname, '..', 'www');

// Страница открывается по собственной схеме app://, а не через file://.
// Так работает обычная защита браузера (same-origin), а CORS для запросов к API
// разрешаем только для запросов самого приложения (см. onHeadersReceived ниже).
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

// CORS-заголовки для ответов на запросы из окна приложения (app://)
const CORS_ALLOW_HEADERS = 'Authorization, Content-Type, Accept, Prefer, RqUID, X-GitHub-Api-Version, X-Title, HTTP-Referer, X-Requested-With, Cache-Control, Pragma';
function allowAppCors() {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (!(details.referrer || '').startsWith('app://')) return callback({});
    const headers = { ...details.responseHeaders };
    for (const k of Object.keys(headers)) {
      if (/^access-control-/i.test(k)) delete headers[k];
    }
    headers['Access-Control-Allow-Origin'] = ['*'];
    headers['Access-Control-Allow-Methods'] = ['GET, POST, PUT, PATCH, DELETE, OPTIONS'];
    headers['Access-Control-Allow-Headers'] = [CORS_ALLOW_HEADERS];
    callback({ responseHeaders: headers });
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 720,
    minHeight: 540,
    title: 'Ranvik Chat',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  win.loadURL('app://ranvik/index.html');

  // Ссылки открываем в отдельном окне приложения (без доступа к файлам и Node)
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) openInAppWindow(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('app://')) event.preventDefault();
  });
}

// Файлы (обновления, архивы) скачиваем во внешнем браузере, а не открываем в окне приложения
const FILE_URL = /\.(exe|msi|apk|zip|7z|rar|tar|gz|tgz)(\?|#|$)/i;

function openInAppWindow(url) {
  if (FILE_URL.test(url)) {
    shell.openExternal(url);
    return;
  }
  const w = new BrowserWindow({
    width: 1000,
    height: 800,
    title: 'Ranvik Chat',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // Ссылки внутри этого окна открываются в браузере системы
  w.webContents.setWindowOpenHandler(({ url: inner }) => {
    if (/^https?:\/\//i.test(inner)) shell.openExternal(inner);
    return { action: 'deny' };
  });
  w.loadURL(url);
}

// ============ обновление внутри приложения (portable-версия) ============
let pendingUpdate = null; // путь к скачанному файлу

const UPDATE_HOSTS = (host) => host === 'github.com' || host.endsWith('.githubusercontent.com');

// Скачивание с переходами по редиректам (GitHub отдаёт файлы через свои CDN)
function downloadFile(url, dest, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error('Неверная ссылка обновления')); }
    if (u.protocol !== 'https:' || !UPDATE_HOSTS(u.hostname)) return reject(new Error('Обновление можно скачать только с GitHub по https'));
    https.get(u, { headers: { 'User-Agent': 'Ranvik-Chat' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects > 5) return reject(new Error('Слишком много переадресаций'));
        return resolve(downloadFile(new URL(res.headers.location, u).toString(), dest, onProgress, redirects + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('Сервер ответил ' + res.statusCode)); }
      const total = Number(res.headers['content-length']) || 0;
      let got = 0;
      const out = fs.createWriteStream(dest);
      res.on('data', (chunk) => {
        got += chunk.length;
        if (total) onProgress(Math.floor((got / total) * 100));
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve(dest)));
      out.on('error', reject);
      res.on('error', reject);
    }).on('error', reject);
  });
}

ipcMain.handle('update:download', async (event, { url, build }) => {
  const num = Number(build);
  if (!num) throw new Error('Неизвестный номер сборки');
  const dir = path.join(os.tmpdir(), 'ranvik-update');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `ranvik-chat-${num}.exe`);
  await downloadFile(url, dest, (pct) => {
    if (!event.sender.isDestroyed()) event.sender.send('update:progress', pct);
  });
  pendingUpdate = dest;
  return { ok: true };
});

// Заменяем текущий portable-файл после выхода и запускаем новую версию.
// Скрипт ждёт, пока это приложение закроется, копирует новый .exe поверх старого и запускает его.
let applying = false; // повторное нажатие не запускает второй скрипт
ipcMain.handle('update:apply', () => {
  const target = process.env.PORTABLE_EXECUTABLE_FILE;
  if (!pendingUpdate) return { ok: false, error: 'Сначала скачайте обновление' };
  if (applying) return { ok: true };
  if (!target) return { ok: false, error: 'Эта копия запущена не из portable-файла. Запустите скачанный файл вручную' };
  const q = (p) => `"${p.replace(/"/g, '')}"`;
  const script = [
    '@echo off',
    'chcp 65001 >nul',
    `set "PID=${process.pid}"`,
    // portable-файл запускает основной процесс через загрузчик: ждём и его, иначе исходный .exe занят
    `set "PPID=${process.ppid}"`,
    `set "NEW=${pendingUpdate}"`,
    `set "OLD=${target}"`,
    'set /a waited=0',
    ':wait',
    // даём программе ~10 секунд закрыться сама
    'set /a waited+=1',
    'if %waited% GEQ 10 goto kill',
    'tasklist /FI "PID eq %PID%" 2>nul | find "%PID%" >nul',
    'if not errorlevel 1 (ping -n 2 127.0.0.1 >nul & goto wait)',
    'tasklist /FI "PID eq %PPID%" 2>nul | find "%PPID%" >nul',
    'if not errorlevel 1 (ping -n 2 127.0.0.1 >nul & goto wait)',
    'goto copy',
    ':kill',
    // не закрылась сама: закрываем принудительно, чтобы заменить файл
    `taskkill /PID %PID% /T /F >nul 2>&1`,
    `taskkill /PID %PPID% /T /F >nul 2>&1`,
    'ping -n 3 127.0.0.1 >nul',
    'set /a tries=0',
    ':copy',
    'move /Y "%NEW%" "%OLD%" >nul 2>&1',
    'if errorlevel 1 (',
    '  set /a tries+=1',
    '  if %tries% GEQ 30 goto fail',
    '  ping -n 2 127.0.0.1 >nul',
    '  goto copy',
    ')',
    `start "" ${q(target)}`,
    'del "%~f0"',
    'exit /b 0',
    ':fail',
    `start "" ${q(pendingUpdate)}`,
    'exit /b 1',
    '',
  ].join('\r\n');
  const scriptPath = path.join(os.tmpdir(), `ranvik-update-${process.pid}.cmd`);
  fs.writeFileSync(scriptPath, script, 'utf8');
  // без окна консоли; скрипт продолжает работать после закрытия программы
  applying = true;
  spawn('cmd.exe', ['/c', scriptPath], { detached: false, stdio: 'ignore', windowsHide: true }).unref();
  setTimeout(() => app.quit(), 300);
  return { ok: true };
});

app.whenReady().then(() => {
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.resolve(WWW, rel);
    if (!file.startsWith(WWW + path.sep) && file !== WWW) return new Response('Нет доступа', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
  allowAppCors();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
