const { app, BrowserWindow, shell } = require('electron');
const path = require('path');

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
      // Страница открыта из file://, а API Ranvik может не отдавать CORS-заголовки
      // для такого origin. Отключаем проверку CORS только для этого окна;
      // внешнего контента приложение не показывает, весь вывод модели экранируется.
      webSecurity: false,
    },
  });

  win.loadFile(path.join(__dirname, '..', 'www', 'index.html'));

  // Ссылки открываем в отдельном окне приложения (без доступа к файлам и Node)
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) openInAppWindow(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event) => event.preventDefault());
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

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
