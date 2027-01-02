(() => {
  'use strict';

  // ============ константы ============
  const RANVIK_DEFAULT_URL = 'https://api.ranvik.ru/v1';
  const GIGA_OAUTH_URL = 'https://ngw.devices.sberbank.ru:9443/api/v2/oauth';
  // Адрес запросов из спецификации GigaChat API (все модели, включая GigaChat 3 Ultra)
  const GIGA_API_URL = 'https://api.giga.chat/v1';

  const DEFAULT_SETTINGS = {
    provider: 'ranvik',
    baseUrl: RANVIK_DEFAULT_URL,
    apiKey: '',
    gigaClientId: '',
    gigaSecret: '',
    gigaScope: 'GIGACHAT_API_PERS',
    model: 'claude-haiku-5-5',
    system: 'Ты полезный ассистент. Отвечай на языке пользователя.',
    temperature: 0.7,
    stream: true,
    useMemory: true,
    allowFiles: true,
    allowQuestions: true,
    autoInstructions: true, // подключать инструкции по тексту последнего сообщения
    allowGithub: true,      // давать модели инструкцию по работе с GitHub
    hideSensitive: true,
    hideList: '',
    ghRepos: '',
    defaultModels: {}, // модель, которую пользователь выбрал по умолчанию для каждого провайдера
    ghBranch: 'main', // ветка GitHub по умолчанию для записи файлов
    localKeys: {}, // ключи Groq, OpenRouter, Cloudflare, Replicate — только на этом устройстве
    modelLists: {
      ranvik: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'deepseek-v4-pro', 'deepseek-flash'],
      gigachat: ['GigaChat-2', 'GigaChat-2-Pro', 'GigaChat-2-Max', 'GigaChat-3-Ultra'],
      groq: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'],
      openrouter: ['openai/gpt-oss-120b'],
      cloudflare: ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/mistralai/mistral-small-3.1-24b-instruct'],
      replicate: [],
    },
  };
  // Провайдеры, для которых ключ обязателен на этом устройстве (ключи нигде, кроме устройства, не хранятся)
  const KEY_PROVIDERS = ['groq', 'openrouter', 'cloudflare', 'replicate'];
  // OpenAI-совместимые провайдеры: запрос идёт прямо с устройства, если задан локальный ключ
  const LOCAL_OPENAI = {
    groq: { url: () => 'https://api.groq.com/openai/v1', key: (k) => k.groq },
    openrouter: { url: () => 'https://openrouter.ai/api/v1', key: (k) => k.openrouter },
    cloudflare: {
      url: (k) => `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(k.cloudflareAccount || '')}/ai/v1`,
      key: (k) => k.cloudflare,
    },
  };
  const localKeysOf = (cfg = settings) => cfg.localKeys || {};
  // Локальный ключ текущего провайдера (пусто, если ключа на устройстве нет)
  const localKeyFor = (cfg = settings) => {
    const k = localKeysOf(cfg);
    let v = '';
    if (cfg.provider === 'groq') v = k.groq;
    else if (cfg.provider === 'openrouter') v = k.openrouter;
    else if (cfg.provider === 'cloudflare') v = k.cloudflare && k.cloudflareAccount ? k.cloudflare : '';
    else if (cfg.provider === 'replicate') v = k.replicate;
    return (v || '').trim();
  };
  const FILE_INSTRUCTION =
    'Если пользователю нужен файл (код, документ, данные), ты можешь отправить его. ' +
    'Для этого оформи содержимое файла блоком кода, в первой строке которого после ``` указано имя файла через двоеточие, ' +
    'например: ```file:report.md  — и закрой блок тремя обратными кавычками. Используй это только когда файл действительно нужен.';

  // Слова, по которым подключаются инструкции автоматически
  const FILE_WORDS = /(файл|документ|сохрани|скачат|скачай|отчёт|отчет|скрипт|таблиц|\bкод\b|\.(py|js|html|md|txt|json|csv|docx|pdf)\b)/i;
  const ASK_WORDS = /(уточни|спроси меня|какой (вариант|из)|выбери|помоги выбрать|что лучше|вопрос)/i;
  const GH_WORDS = /(github|гитхаб|гит\b|репозитор|ветк|branch|\bpr\b|pull|коммит|commit|issue|папк|удали|переименуй|перемести|отправ|загруз|upload|push|запиш|в\s+\d{3,})/i;
  const APP_HINT =
    'Ты работаешь в приложении Ranvik Chat. Прикреплять файлы к ответу здесь нельзя, и не проси пользователя ' +
    'создавать файлы вручную. Если нужна страница, сайт, скрипт или другой файл, выведи его полностью одним блоком кода ' +
    'с языком (например ```html или ```python). Блок HTML/CSS/JS приложение откроет кнопкой «Открыть», Python — кнопкой «Запустить». ' +
    'Если к репозиторию GitHub подключён и пользователь просит сохранить файл туда, используй блок gh.';
  // Подключается, когда речь о Django: в песочнице Python проект должен быть одним файлом
  const DJANGO_WORDS = /(django|джанго)/i;
  const DJANGO_INSTRUCTION =
    'Если просят сайт на Django, пиши ОДИН файл Python, без manage.py, отдельных папок и runserver. ' +
    'В начале настрой Django и подключи маршруты текущего модуля: ' +
    'import django\nfrom django.conf import settings\n' +
    'settings.configure(DEBUG=True, SECRET_KEY="dev", ROOT_URLCONF=__name__, ALLOWED_HOSTS=["*"], ' +
    'INSTALLED_APPS=["django.contrib.contenttypes", "django.contrib.auth"], ' +
    'DATABASES={"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}}, MIDDLEWARE=[])\n' +
    'django.setup()\n' +
    'Дальше определи urlpatterns (путь, view) и функции-представления, возвращающие HttpResponse. ' +
    'Для проверки выполни: from django.test import Client; print(Client().get("/").content.decode()). ' +
    'Не используй сеть, внешние API и отдельные шаблоны-файлы: HTML пиши строкой в коде.';
  const ASK_INSTRUCTION =
    'Если запрос неоднозначен и без уточнения нельзя дать точный ответ, задай один вопрос пользователю. ' +
    'Оформи вопрос блоком кода, первая строка которого: ```ask, а содержимое — JSON вида ' +
    '{"question":"текст вопроса","options":["вариант 1","вариант 2"]}. ' +
    'Если нужно уточнить несколько вещей, передай JSON-массив таких объектов: пользователь ответит на них по очереди. ' +
    'Поле options необязательно, если указано — от 2 до 4 коротких вариантов. ' +
    'Не спрашивай без необходимости: если можно разумно выбрать самому, сделай это и скажи, что выбрал.';

  const PII_INSTRUCTION =
    'В сообщениях пользователя личные данные и ключи заменены заглушками вида [[PII_1]]. ' +
    'Используй заглушки как есть: копируй их точно, не угадывай и не пытайся восстановить значение. ' +
    'Заглушки будут заменены на настоящие значения у пользователя.';

  const COMPACT_TOKENS = 25000;   // порог, после которого старые сообщения сжимаются в паспорт сюжета
  const SUMMARY_MAX = 30000;      // паспорт не длиннее этого числа символов
  const KEEP_TOKENS = 6000;       // последние сообщения, которые остаются без сжатия (не меньше двух)
  const CHARS_PER_TOKEN = 3;      // грубая оценка для русского и смешанного текста

  const MAX_TEXT_CHARS = 200000;
  const MAX_IMAGE_SIDE = 1600;
  const MAX_FILE_BYTES = 50 * 1024 * 1024; // больше этого файл в чат не берём
  // Файлы с точкой в начале (.env, .gitignore) и служебные имена без расширения — тоже текст
  const TEXT_NAME = /(^|\/)(\.[a-z0-9_.-]+|dockerfile|makefile|procfile|license|readme)$/i;
  const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|yaml|yml|ini|toml|log|html?|css|js|mjs|ts|jsx|tsx|py|java|kt|c|h|cpp|hpp|cs|go|rs|rb|php|sql|sh|bat|ps1|dart|swift|vue)$/i;
  const LS_SETTINGS = 'rc.settings';
  const LS_ACTIVE = 'rc.active';
  const LS_AUTH = 'rc.auth';       // { server, token, username }
  const LS_SYNCED = 'rc.syncedAt'; // время последней синхронизации (по часам сервера)
  const LS_SKIP = 'rc.skipAuth';   // пользователь решил работать без аккаунта
  const LS_SERVER = 'rc.server';   // адрес сервера, который использовали в последний раз
  const SYNC_DEFAULT_URL = 'https://maksvesh.pythonanywhere.com'; // сервер синхронизации по умолчанию

  // ============ утилиты ============
  const $ = (sel) => document.querySelector(sel);
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
  const trunc = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
  const fmtDate = (t) => new Date(t).toLocaleString('ru-RU', {
    day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
  });

  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  // ============ файлы от модели: просмотр и сохранение ============
  const dataUrlParts = (href) => /^data:([^;,]*)(?:;charset=[^;,]*)?;base64,(.*)$/.exec(href || '');

  // Сохранение: на Android нативно (в «Загрузки»), в браузере/ПК — обычная ссылка
  async function saveFileLink(name, href) {
    const m = dataUrlParts(href);
    if (!m) { toast('Файл повреждён'); return; }
    if (!BT) {
      const a = document.createElement('a');
      a.href = href;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    try {
      const res = await BT.saveFile({ name, mime: m[1] || 'text/plain', base64: m[2] });
      toast(res && res.saved ? 'Файл сохранён в «Загрузки»' : 'Выберите, куда сохранить файл');
    } catch (err) {
      toast('Не удалось сохранить: ' + errText(err));
    }
  }

  // Просмотр картинки: масштаб от 1 до 3 (колесо, кнопки, щипок), перетаскивание при увеличении
  const IMG_MAX_ZOOM = 3;
  const imgView = { s: 1, x: 0, y: 0 };
  const imgPointers = new Map();
  let imgDrag = null;
  let imgPinch = 0;
  const imgDist = () => {
    const [a, b] = [...imgPointers.values()];
    return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  };
  function applyImgView() {
    const img = $('#fileImage');
    const box = $('#fileImageBox');
    const maxX = Math.max(0, (img.clientWidth * imgView.s - box.clientWidth) / 2);
    const maxY = Math.max(0, (img.clientHeight * imgView.s - box.clientHeight) / 2);
    imgView.x = Math.min(maxX, Math.max(-maxX, imgView.x));
    imgView.y = Math.min(maxY, Math.max(-maxY, imgView.y));
    img.style.transform = `translate(${imgView.x}px, ${imgView.y}px) scale(${imgView.s})`;
  }
  function setImgZoom(s) {
    imgView.s = Math.min(IMG_MAX_ZOOM, Math.max(1, s));
    if (imgView.s === 1) { imgView.x = 0; imgView.y = 0; }
    applyImgView();
  }
  function resetImgView() {
    imgView.s = 1;
    imgView.x = 0;
    imgView.y = 0;
    $('#fileImage').style.transform = '';
  }

  let openedFile = null;
  // Ссылка открывается внутри приложения: на Android — в Custom Tabs, в ПК — в отдельном окне
  function openLink(url) {
    const plugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.RanvikBluetooth;
    if (NATIVE && plugin && plugin.openUrl) {
      plugin.openUrl({ url }).catch(() => window.open(url, '_blank', 'noopener'));
      return;
    }
    window.open(url, '_blank', 'noopener');
  }

  function openFile(name, href, lang) {
    const m = dataUrlParts(href);
    if (!m) { toast('Файл повреждён'); return; }
    const ext = ((/\.([a-z0-9]+)$/i.exec(name) || [])[1] || '').toLowerCase();
    const langKey = (lang || ext || '').toLowerCase();
    const isPy = /^(python|py)$/.test(langKey);
    const isWeb = /^(html?|css|js|javascript|svg)$/.test(langKey);
    openedFile = { name, href, lang: langKey, text: '' };
    $('#fileRun').hidden = !(isPy || isWeb);
    $('#fileRun').textContent = isPy ? '▶ Запустить' : '▶ Открыть';
    $('#fileRunWrap').hidden = true;
    $('#fileRunText').textContent = '';
    $('#fileRunImgs').innerHTML = '';
    const isImg = /^image\//.test(m[1] || '');
    const img = $('#fileImage');
    $('#fileTitle').textContent = name;
    $('#fileText').hidden = isImg;
    $('#fileCopy').hidden = isImg;
    $('#fileImageBox').hidden = !isImg;
    resetImgView();
    if (isImg) {
      img.src = href;
      img.alt = name;
    } else {
      const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
      openedFile.text = new TextDecoder().decode(bytes);
      $('#fileText').textContent = openedFile.text;
    }
    $('#fileFolder').hidden = !BT;
    $('#fileDialog').showModal();
  }

  function utf8ToB64(s) {
    const bytes = new TextEncoder().encode(s);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    if (typeof placeUpdateBar === 'function') placeUpdateBar(); // поверх открытых окон
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('Скопировано');
  }

  // Скачивание текстового файла. В Android WebView ссылка с blob: не срабатывает,
  // поэтому файл отдаём через saveFileLink (нативное сохранение в «Загрузки»).
  function download(name, text) {
    const blob = new Blob([text], { type: 'application/json' });
    const reader = new FileReader();
    reader.onload = () => saveFileLink(name, reader.result);
    reader.onerror = () => toast('Не удалось подготовить файл');
    reader.readAsDataURL(blob);
  }

  // ============ хранилище ============
  // Чаты и память — в IndexedDB (в localStorage мало места под картинки). Настройки — в localStorage.
  const dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open('ranvik-chat', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  async function kvGet(key) {
    const db = await dbPromise;
    return new Promise((resolve, reject) => {
      const q = db.transaction('kv').objectStore('kv').get(key);
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => reject(q.error);
    });
  }

  async function kvSet(key, value) {
    const db = await dbPromise;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // ============ состояние ============
  let settings = structuredClone(DEFAULT_SETTINGS);
  let chats = [];
  let memory = [];
  let activeId = null;
  let pending = [];        // вложения, ещё не отправленные
  let busy = false;
  let abortCtrl = null;
  let renderQueued = false;
  let replyDrafts = [];    // [{ id, role, quote }] — фрагменты, на которые отвечаем (без ограничения числа)
  let editingId = null;    // id сообщения пользователя, которое редактируем
  let selectedQuote = '';  // выделенный фрагмент
  let selectedMsgId = null;
  const tokenCache = new Map();

  function persistChats() {
    kvSet('chats', chats).catch(() => toast('Не удалось сохранить историю. Проверьте место на устройстве.'));
    scheduleSync();
  }
  function persistMemory() {
    kvSet('memory', memory).catch(() => toast('Не удалось сохранить память.'));
    scheduleSync();
  }
  function persistSettings({ sync = true } = {}) {
    try {
      localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
    } catch {
      toast('Не удалось сохранить настройки.');
    }
    if (sync) scheduleSync();
  }

  // ============ провайдеры ============
  const isGiga = (cfg = settings) => cfg.provider === 'gigachat';
  const apiBase = (cfg = settings, model = '') => (isGiga(cfg)
    ? GIGA_API_URL
    : (cfg.baseUrl || RANVIK_DEFAULT_URL).trim().replace(/\/+$/, ''));
  // Для GigaChat список фиксированный: только модели из документации Сбера
  // Список моделей выбранного провайдера (для GigaChat — фиксированный набор из документации)
  // Список моделей провайдера: сохранённый (после «Загрузить список»), а если его нет — стандартный для этого провайдера
  // Для новых провайдеров (Groq, OpenRouter, Cloudflare, Replicate) список задан в приложении и не заменяется каталогом провайдера
  const providerModels = (p) => {
    // GigaChat и новые провайдеры: только модели, которые заданы в приложении
    if (KEY_PROVIDERS.includes(p) || p === 'gigachat') return [...DEFAULT_SETTINGS.modelLists[p]];
    const own = (settings.modelLists || {})[p];
    return [...(own && own.length ? own : (DEFAULT_SETTINGS.modelLists[p] || []))];
  };
  const modelList = () => providerModels(settings.provider);

  // Показываем поля только выбранного провайдера
  function showLocalKeyFields(provider) {
    document.querySelectorAll('.local-keys [data-prov]').forEach((el) => {
      el.hidden = el.dataset.prov !== provider;
    });
  }

  function hasCredentials() {
    if (KEY_PROVIDERS.includes(settings.provider)) return !!localKeyFor(settings);
    return isGiga() ? !!(settings.gigaClientId && settings.gigaSecret) : !!settings.apiKey.trim();
  }

  // Токен GigaChat: OAuth с Basic-авторизацией, живёт около 30 минут.
  async function gigaToken(cfg) {
    const id = (cfg.gigaClientId || '').trim();
    const secret = (cfg.gigaSecret || '').trim();
    if (!id || !secret) throw new Error('Укажите Client ID и Client Secret для GigaChat в настройках');
    const scope = cfg.gigaScope || 'GIGACHAT_API_PERS';
    const key = [id, secret, scope].join('|');
    const cached = tokenCache.get(key);
    if (cached && Date.now() < cached.exp - 60000) return cached.token;

    const res = await fetch(GIGA_OAUTH_URL, {
      signal: AbortSignal.timeout(20000),
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + btoa(id + ':' + secret),
        RqUID: uuid(),
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({ scope }).toString(),
    });
    if (!res.ok) throw await httpError(res);
    const j = await res.json();
    if (!j.access_token) throw new Error('GigaChat не вернул токен');
    const exp = j.expires_at ? Number(j.expires_at) : Date.now() + 25 * 60000;
    tokenCache.set(key, { token: j.access_token, exp });
    return j.access_token;
  }

  async function authHeaders(cfg = settings) {
    if (isGiga(cfg)) return { Authorization: 'Bearer ' + (await gigaToken(cfg)) };
    return { Authorization: 'Bearer ' + (cfg.apiKey || '').trim() };
  }

  async function listModels(cfg) {
    let url;
    let headers;
    if (KEY_PROVIDERS.includes(cfg.provider) || cfg.provider === 'gigachat') return providerModels(cfg.provider);
    if (cfg.provider === 'replicate') throw new Error('для Replicate список моделей задаётся вручную');
    if (LOCAL_OPENAI[cfg.provider]) {
      // Groq, OpenRouter, Cloudflare: свой адрес и свой ключ (локальный, с устройства)
      const lo = LOCAL_OPENAI[cfg.provider];
      if (KEY_PROVIDERS.includes(cfg.provider) && !localKeyFor(cfg)) throw new Error('сначала введите ключ провайдера');
      url = lo.url(localKeysOf(cfg)) + '/models';
      headers = { Authorization: 'Bearer ' + (lo.key(localKeysOf(cfg)) || '').trim() };
    } else {
      url = apiBase(cfg) + '/models';
      headers = await authHeaders(cfg);
    }
    // без таймаута запрос может висеть бесконечно и статус так и остаётся «Загрузка…»
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw await httpError(res);
    const j = await res.json();
    const ids = (j.data || []).map((m) => m.id).filter(Boolean);
    if (!ids.length) throw new Error('список пуст');
    return ids.sort();
  }

  // ============ чаты ============
  const activeChat = () => chats.find((c) => c.id === activeId) || null;

  function setActive(id) {
    activeId = id;
    replyDrafts = [];
    editingId = null;
    if (id) localStorage.setItem(LS_ACTIVE, id);
    else localStorage.removeItem(LS_ACTIVE);
  }

  function currentModel() {
    return activeChat()?.model || settings.model;
  }

  // Выбор модели: сохраняем в настройки и в текущий чат
  function setModel(v) {
    const value = (v || '').trim() || DEFAULT_SETTINGS.model;
    settings.model = value;
    settings.defaultModels = { ...(settings.defaultModels || {}), [settings.provider]: value };
    persistSettings();
    const c = activeChat();
    if (c) {
      c.model = value;
      persistChats();
    }
    renderHeader();
  }

  const newAssistant = (chat) => ({
    id: uid(), role: 'assistant', content: '', model: chat.model, ts: Date.now(),
  });

  function newChat() {
    const c = {
      id: uid(),
      title: 'Новый чат',
      model: currentModel(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    };
    chats.unshift(c);
    setActive(c.id);
    persistChats();
    renderAll(true);
    return c;
  }

  // Пустой экран нового чата: сам чат создаётся при первом сообщении
  function startNewChat() {
    setActive(null);
    renderAll(true);
  }

  function deleteChat(id) {
    if (!confirm('Удалить этот чат вместе с историей?')) return;
    chats = chats.filter((c) => c.id !== id);
    if (activeId === id) setActive(chats[0]?.id || null);
    persistChats();
    renderAll(true);
  }

  function addMemory(text) {
    if (!text) return;
    memory.push({ id: uid(), text, createdAt: Date.now() });
    persistMemory();
    renderMemory();
    toast('Сохранено в памяти');
  }

  // ============ рендер ============
  function renderAll(force) {
    renderSidebar();
    renderHeader();
    renderMessages(force);
    renderReplyBar();
  }

  function renderHeader() {
    const c = activeChat();
    $('#chatTitle').textContent = c ? c.title : '';
    $('#modelBtn').textContent = currentModel();
  }

  function renderSidebar() {
    const list = $('#chatList');
    const q = (($('#chatSearch') && $('#chatSearch').value) || '').trim().toLowerCase();
    // поиск: по названию и по тексту сообщений; закреплённые — выше остальных
    let sorted = [...chats].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt);
    const snip = new Map();
    if (q) {
      sorted = sorted.filter((c) => {
        if ((c.title || '').toLowerCase().includes(q)) return true;
        const m = (c.messages || []).find((x) => (x.content || '').toLowerCase().includes(q));
        if (m) {
          const t = m.content, i = t.toLowerCase().indexOf(q);
          snip.set(c.id, (i > 30 ? '…' : '') + t.slice(Math.max(0, i - 30), i + q.length + 40));
        }
        return !!m;
      });
    }
    if (!sorted.length) {
      list.innerHTML = `<div class="hint pad">${q ? 'Ничего не найдено' : 'Чатов пока нет'}</div>`;
      return;
    }
    list.innerHTML = sorted.map((c) => `
      <div class="chat-item${c.id === activeId ? ' active' : ''}">
        <button class="chat-open" data-id="${esc(c.id)}">
          <span class="t">${c.pinned ? '📌 ' : ''}${esc(c.title)}</span>
          <span class="d">${snip.has(c.id) ? esc(snip.get(c.id)) : fmtDate(c.updatedAt)}</span>
        </button>
        <button class="chat-pin" data-pin="${esc(c.id)}" title="${c.pinned ? 'Открепить' : 'Закрепить'}">${c.pinned ? '★' : '☆'}</button>
        <button class="chat-exp" data-exp="${esc(c.id)}" title="Экспорт чата в файл">⤓</button>
        <button class="chat-del" data-del="${esc(c.id)}" title="Удалить">×</button>
      </div>`).join('');
  }

  // Экспорт одного чата в JSON-файл
  function exportChat(c) {
    const blob = new Blob([JSON.stringify({ chat: c }, null, 2)], { type: 'application/json' });
    const name = `${(c.title || 'chat').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60)}.json`;
    const reader = new FileReader();
    reader.onload = () => saveFileLink(name, reader.result);
    reader.onerror = () => toast('Не удалось подготовить файл');
    reader.readAsDataURL(blob);
  }

  function renderMessages(force) {
    const box = $('#messages');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 150;
    const chat = activeChat();
    box.innerHTML = '';
    if (!chat || !chat.messages.length) {
      box.innerHTML = `<div class="empty">
        <h2>Чем помочь?</h2>
        <p>Напишите сообщение или прикрепите фото и файлы.
        Чтобы сохранить факт в память, начните сообщение с «/запомни».</p>
      </div>`;
      return;
    }
    const lastIdx = chat.messages.length - 1;
    chat.messages.forEach((m, i) => box.appendChild(messageEl(m, i === lastIdx)));
    if (force || nearBottom) box.scrollTop = box.scrollHeight;
  }

  // Когда открывается клавиатура, последние сообщения должны оставаться над ней
  function keepBottomOnKeyboard() {
    const box = $('#messages');
    const scrollDown = () => { box.scrollTop = box.scrollHeight; };
    $('#input').addEventListener('focus', () => { setTimeout(scrollDown, 150); setTimeout(scrollDown, 450); });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => {
        if (document.activeElement === $('#input')) scrollDown();
      });
    }
  }
  keepBottomOnKeyboard();

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      renderMessages(false);
    });
  }

  function actionBtn(act, label) {
    return `<button data-act="${act}">${label}</button>`;
  }

  function messageEl(m, isLast) {
    const el = document.createElement('div');
    el.className = 'msg ' + m.role;
    el.dataset.id = m.id;
    const editing = editingId === m.id;
    let html = '';

    // ответ может быть на несколько фрагментов; старые сообщения хранят один объект
    const quotes = m.replyTo ? (Array.isArray(m.replyTo) ? m.replyTo : [m.replyTo]) : [];
    for (const q of quotes) html += `<div class="quote">↪ ${esc(trunc(q.quote, 300))}</div>`;
    if (m.attachments && m.attachments.length) {
      html += '<div class="atts">' + m.attachments.map((a) => (
        a.kind === 'image'
          ? `<img src="${esc(a.dataUrl)}" alt="${esc(a.name)}">`
          : `<span class="chip">📄 ${esc(a.name)}</span>`
      )).join('') + '</div>';
    }

    if (m.role === 'user') {
      if (editing) {
        html += `<textarea class="edit-area" rows="3">${esc(m.content)}</textarea>`;
      } else {
        html += `<div class="text">${esc(m.content).replace(/\n/g, '<br>')}${m.edited ? ' <span class="hint">(изменено)</span>' : ''}</div>`;
      }
    } else {
      html += `<div class="meta">${esc(m.model || '')}</div>`;
      if (editing) {
        html += `<textarea class="edit-area" rows="6">${esc(m.content)}</textarea>`;
      } else if (m.content) {
        html += `<div class="text md">${renderMarkdown(m.content)}${m.edited ? ' <span class="hint">(изменено)</span>' : ''}</div>`;
      } else if (busy && isLast && !m.error && !m.stopped) {
        html += '<div class="text typing"><span></span><span></span><span></span></div>';
      }
      if (m.stopped) html += '<div class="hint">Остановлено</div>';
      if (m.error) html += `<div class="err">⚠ ${esc(m.error)}</div>`;
      if (m.usage && !editing) html += `<div class="hint">токены: вход ${m.usage.in}, выход ${m.usage.out}</div>`;
    }

    if (editing) {
      html += `<div class="actions-row">
        ${m.role === 'user'
          ? '<button data-act="save-edit" class="primary small">Сохранить и перегенерировать</button>'
          : '<button data-act="save-ai" class="primary small">Сохранить</button>'}
        <button data-act="cancel-edit" class="ghost small">Отмена</button>
      </div>`;
    } else {
      const acts = [];
      if (m.role === 'user' && !busy) {
        const total = variantCount(m);
        if (total > 1) {
          acts.push(`<span class="alt-nav"><button data-act="alt-prev" title="Предыдущий вариант">‹</button><span>${(m.vi || 0) + 1}/${total}</span><button data-act="alt-next" title="Следующий вариант">›</button></span>`);
        }
        acts.push(actionBtn('edit', 'Редактировать'));
      }
      if (m.role === 'assistant' && !busy) {
        const total = variantCount(m);
        if (total > 1) {
          acts.push(`<span class="alt-nav"><button data-act="alt-prev" title="Предыдущий вариант">‹</button><span>${(m.vi || 0) + 1}/${total}</span><button data-act="alt-next" title="Следующий вариант">›</button></span>`);
        }
        acts.push(actionBtn('regen', 'Перегенерировать'));
        acts.push(actionBtn('edit', 'Редактировать'));
      }
      acts.push(actionBtn('reply', 'Ответить'));
      acts.push(actionBtn('copy', 'Копировать'));
      if (!busy) acts.push(actionBtn('del', 'Удалить'));
      html += `<div class="actions-row">${acts.join('')}</div>`;
    }

    el.innerHTML = html;
    return el;
  }

  // Удаление с подтверждением: только это сообщение или это и все сообщения выше
  let delTarget = null;
  function openDeleteDialog(id) {
    delTarget = id;
    $('#delDialog').showModal();
  }
  function deleteMessages(upTo) {
    const chat = activeChat();
    if (!chat || !delTarget) return;
    const idx = chat.messages.findIndex((x) => x.id === delTarget);
    delTarget = null;
    $('#delDialog').close();
    if (idx < 0) return;
    // «до» — удаляем это сообщение и всё ниже него; «только» — только его
    const removed = upTo ? chat.messages.length - idx : 1;
    const keep = upTo ? chat.messages.slice(0, idx) : chat.messages.filter((_, i) => i !== idx);
    // сжатая часть: если удалена её часть, краткое содержание может содержать удалённое — сбрасываем его
    if (upTo && (chat.compacted || 0) > idx) {
      chat.summary = '';
      chat.compacted = 0;
    } else if ((chat.compacted || 0) > idx) {
      chat.compacted = Math.max(0, (chat.compacted || 0) - removed);
    }
    chat.messages = keep;
    chat.updatedAt = Date.now();
    persistChats();
    renderAll(true);
  }
  $('#delOne').onclick = () => deleteMessages(false);
  $('#delUpTo').onclick = () => deleteMessages(true);
  $('#delCancel').onclick = () => { delTarget = null; $('#delDialog').close(); };

  function renderPending() {
    const box = $('#pending');
    box.innerHTML = pending.map((a, i) => `
      <span class="chip">${a.kind === 'image' ? '🖼' : '📄'} ${esc(a.name)}
        <button data-rm="${i}" title="Убрать">×</button>
      </span>`).join('');
    box.hidden = !pending.length;
  }

  function renderReplyBar() {
    const bar = $('#replyBar');
    if (!replyDrafts.length) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }
    bar.hidden = false;
    bar.innerHTML = replyDrafts.map((d, i) => {
      const who = d.role === 'assistant' ? 'ассистента' : 'ваше сообщение';
      return `<span class="reply-item">↪ ${esc(trunc(d.quote, 120))} <em class="hint">(${who})</em>
        <button data-drop="${i}" title="Убрать фрагмент">×</button></span>`;
    }).join('') + `<button data-cancel-reply class="ghost small">Очистить все</button>`;
  }

  function renderMemory() {
    const ul = $('#memList');
    ul.innerHTML = memory.length
      ? memory.map((m) => `<li><span>${esc(m.text)}</span><button class="small ghost" data-mem="${esc(m.id)}">Удалить</button></li>`).join('')
      : '<li class="hint">Память пока пуста</li>';
  }

  // ============ выбор модели ============
  let pickerCallback = null;
  let pickerProvider = null; // провайдер, чей список показываем (из формы настроек)
  let pickerCurrent = '';

  function openModelPicker(current, callback, provider) {
    pickerProvider = provider || null;
    pickerCallback = callback;
    pickerCurrent = current || '';
    $('#modelSearch').value = '';
    $('#modelCustom').value = '';
    renderModelOptions();
    $('#modelDialog').showModal();
  }

  function renderModelOptions() {
    const q = $('#modelSearch').value.trim().toLowerCase();
    const all = providerModels(pickerProvider || settings.provider);
    const list = q ? all.filter((id) => id.toLowerCase().includes(q)) : all;
    $('#modelCount').textContent = all.length
      ? `Показано ${list.length} из ${all.length}`
      : 'Список не загружен. Введите название ниже или загрузите список в настройках.';
    $('#modelOptions').innerHTML = list.length
      ? list.map((id) => `<li><button data-model="${esc(id)}" class="${id === pickerCurrent ? 'current' : ''}">${esc(id)}</button></li>`).join('')
      : (all.length ? '<li class="hint pad">Ничего не найдено. Введите название ниже.</li>' : '');
  }

  function pickerDone(value) {
    const cb = pickerCallback;
    pickerCallback = null;
    $('#modelDialog').close();
    if (cb) cb(value);
  }

  // ============ markdown (всё экранируется) ============
  function inline(s) {
    const codes = [];
    let out = esc(s).replace(/`([^`\n]+)`/g, (_, c) => {
      codes.push(c);
      return `\u0000${codes.length - 1}\u0000`;
    });
    // Ссылки: [текст](https://…) и голые https://… становятся кликабельными
    out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<]+)/g, (m, text, mdUrl, bare) => {
      if (mdUrl) return `<a href="${mdUrl}" data-link="${mdUrl}">${text}</a>`;
      const url = bare.replace(/[.,;:!?)\]]+$/, '');
      return `<a href="${url}" data-link="${url}">${url}</a>${bare.slice(url.length)}`;
    });
    out = out
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    return out.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  }

  function textBlock(v) {
    const lines = v.split('\n');
    let html = '';
    let list = null;
    let para = [];
    const flushPara = () => {
      if (para.length) {
        html += `<p>${para.map(inline).join('<br>')}</p>`;
        para = [];
      }
    };
    const closeList = () => {
      if (list) { html += `</${list}>`; list = null; }
    };
    for (let li = 0; li < lines.length; li++) {
      const raw = lines[li];
      const line = raw.trimEnd();
      let m;
      // таблица в markdown: строка с |, вторая строка — разделитель |---|
      if (/^\s*\|/.test(line) && li + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[li + 1])) {
        flushPara(); closeList();
        const cut = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
        const aligns = cut(lines[li + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left'));
        const head = cut(line);
        let body = '';
        let end = li + 2;
        while (end < lines.length && /^\s*\|/.test(lines[end])) {
          body += '<tr>' + cut(lines[end]).map((c, i) => `<td style="text-align:${aligns[i] || 'left'}">${inline(c)}</td>`).join('') + '</tr>';
          end++;
        }
        html += `<div class="tbl"><table><thead><tr>${head.map((c, i) => `<th style="text-align:${aligns[i] || 'left'}">${inline(c)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
        li = end - 1;
        continue;
      }
      if (!line.trim()) { flushPara(); closeList(); continue; }
      if ((m = line.match(/^(#{1,3})\s+(.*)$/))) {
        flushPara(); closeList();
        const lv = m[1].length + 2;
        html += `<h${lv}>${inline(m[2])}</h${lv}>`;
        continue;
      }
      if ((m = line.match(/^\s*[-*]\s+(.*)$/))) {
        flushPara();
        if (list !== 'ul') { closeList(); html += '<ul>'; list = 'ul'; }
        html += `<li>${inline(m[1])}</li>`;
        continue;
      }
      if ((m = line.match(/^\s*\d+\.\s+(.*)$/))) {
        flushPara();
        if (list !== 'ol') { closeList(); html += '<ol>'; list = 'ol'; }
        html += `<li>${inline(m[1])}</li>`;
        continue;
      }
      closeList();
      para.push(line);
    }
    flushPara();
    closeList();
    return html;
  }

  // Запуск Python: код выполняется в песочнице pyrunner.html (без доступа к данным приложения)
  const runOutputs = new Map(); // код -> { id, text, state: 'running' | 'done' | 'timeout' }
  const RUN_TIMEOUT_MS = 120000; // первый запуск скачивает Pyodide (~10 МБ)
  let runFrame = null;
  let runFrameReady = false;
  let runCurrent = null;
  let runCounter = 0;
  let runTimer = null;

  function runnerFrame() {
    if (!runFrame) {
      runFrameReady = false;
      runFrame = document.createElement('iframe');
      runFrame.src = 'pyrunner.html';
      runFrame.setAttribute('sandbox', 'allow-scripts');
      runFrame.hidden = true;
      document.body.appendChild(runFrame);
    }
    return runFrame;
  }

  function dropRunner() {
    if (runFrame) runFrame.remove();
    runFrame = null;
    runFrameReady = false;
  }

  // Картинки и GIF, которые создала программа (графики matplotlib, файлы .gif из Pillow)
  function runMedia(rec) {
    const pics = (rec.images || []).map((b) => `<img class="run-img" alt="График" src="data:image/png;base64,${b}">`);
    const gifs = (rec.gifs || []).map((g) => {
      const href = `data:image/gif;base64,${g.data}`;
      return `<figure class="run-gif"><img class="run-img" alt="${esc(g.name)}" src="${href}">
        <figcaption><a class="dl" href="${href}" download="${esc(g.name)}">Скачать ${esc(g.name)}</a></figcaption></figure>`;
    });
    return [...pics, ...gifs].join('');
  }

  // Вывод запуска: в ленте чата (под блоком кода) или в окне файла
  function paintRun(rec) {
    if (!rec.dialog) { renderMessages(false); return; }
    $('#fileRunWrap').hidden = false;
    $('#fileRunText').textContent = rec.text || (rec.state === 'running' ? 'Выполняется…' : '(нет вывода)');
    $('#fileRunImgs').innerHTML = runMedia(rec);
  }

  function finishRun(state, extra) {
    clearTimeout(runTimer);
    const rec = runCurrent;
    if (!rec) return;
    if (extra) rec.text += extra;
    rec.state = state;
    runCurrent = null;
    paintRun(rec);
  }

  function runCode(code, opts = {}) {
    if (runCurrent) { toast('Дождитесь окончания запуска'); return; }
    const rec = { id: ++runCounter, text: '', state: 'running', dialog: !!opts.dialog };
    runCurrent = rec;
    if (!rec.dialog) runOutputs.set(code, rec);
    paintRun(rec);
    const f = runnerFrame();
    const post = () => f.contentWindow.postMessage({ id: rec.id, code }, '*');
    if (runFrameReady) post();
    else rec.pendingPost = post;
    runTimer = setTimeout(() => {
      dropRunner();
      finishRun('timeout', '\nОстановлено: больше 2 минут');
    }, RUN_TIMEOUT_MS);
  }

  window.addEventListener('message', (e) => {
    if (!runFrame || e.source !== runFrame.contentWindow || !e.data) return;
    const d = e.data;
    if (d.type === 'ready') {
      runFrameReady = true;
      if (runCurrent && runCurrent.pendingPost) {
        const p = runCurrent.pendingPost;
        runCurrent.pendingPost = null;
        p();
      }
      return;
    }
    if (!runCurrent || d.id !== runCurrent.id) return;
    if (d.type === 'out' || d.type === 'err') {
      runCurrent.text += d.text + '\n';
      paintRun(runCurrent);
    } else if (d.type === 'img') {
      (runCurrent.images = runCurrent.images || []).push(d.data);
      paintRun(runCurrent);
    } else if (d.type === 'gif') {
      (runCurrent.gifs = runCurrent.gifs || []).push({ name: String(d.name || 'animation.gif').replace(/[\\/:*?"<>|]+/g, '_'), data: d.data });
      paintRun(runCurrent);
    } else if (d.type === 'done') {
      finishRun('done');
    }
  });

  // Предпросмотр HTML/CSS/JS в песочнице webrunner.html (открывается в диалоге)
  let webPending = null;
  function openPreview(lang, code) {
    const kind = /^css$/i.test(lang) ? 'css' : /^(js|javascript)$/i.test(lang) ? 'js' : 'html';
    webPending = { kind, code };
    $('#webTitle').textContent = kind === 'html' ? 'HTML' : kind.toUpperCase();
    $('#webLog').textContent = '';
    $('#webFrame').src = 'webrunner.html';
    $('#webDialog').showModal();
  }
  window.addEventListener('message', (e) => {
    const wf = $('#webFrame');
    if (!wf || e.source !== wf.contentWindow || !e.data) return;
    if (e.data.type === 'ready' && webPending) {
      wf.contentWindow.postMessage({ kind: webPending.kind, code: webPending.code }, '*');
    } else if (e.data.type === 'log') {
      const log = $('#webLog');
      log.textContent += e.data.text + '\n';
      log.hidden = false;
    }
  });

  function codeBlock(lang, code) {
    if (/^file:/i.test(lang)) return fileCard(lang.slice(5), code);
    if (/^ask$/i.test(lang)) return askCard(code);
    if (/^gh$/i.test(lang)) return ghCard(code);
    const isPy = /^(python|py)$/i.test(lang);
    const isWeb = /^(html?|css|js|javascript|svg)$/i.test(lang);
    const rec = isPy ? runOutputs.get(code) : null;
    let runBtn = '';
    if (isPy) runBtn = `<button data-run ${runCurrent ? 'disabled' : ''}>▶ Запустить</button>`;
    if (isWeb) runBtn = '<button data-preview>▶ Открыть</button>';
    const imgs = rec ? runMedia(rec) : '';
    const out = rec
      ? `<pre class="run-out">${esc(rec.text || (rec.state === 'running' ? 'Выполняется…' : '(нет вывода)'))}</pre>${imgs}`
      : '';
    return `<div class="code" data-lang="${esc(lang)}">
      <div class="code-head"><span>${esc(lang || 'code')}</span><span class="code-btns">${runBtn}<button data-copy>Копировать</button></span></div>
      <pre><code>${esc(code)}</code></pre>${out}
    </div>`;
  }

  // Уточняющий вопрос от модели: варианты кнопками и поле для своего ответа
  // Уточняющие вопросы: несколько вопросов листаются по очереди, после последнего ответы уходят одним сообщением
  const askCodes = new Map(); // ключ -> текст блока
  const askState = new Map(); // ключ -> { i: текущий вопрос, answers: [] }
  const askDone = new Map(); // ключ -> ответы, которые уже отправлены
  const askKey = (code) => {
    let h = 5381;
    for (let i = 0; i < code.length; i++) h = ((h << 5) + h + code.charCodeAt(i)) | 0;
    return 'a' + (h >>> 0).toString(36);
  };
  function askQuestions(code) {
    let data;
    try { data = JSON.parse(code); } catch { return []; }
    return (Array.isArray(data) ? data : [data])
      .filter((q) => q && typeof q.question === 'string' && q.question.trim())
      .map((q) => ({
        question: q.question.trim(),
        options: Array.isArray(q.options) ? q.options.filter((o) => typeof o === 'string' && o.trim()).slice(0, 4) : [],
      }));
  }

  function askCard(code) {
    const qs = askQuestions(code);
    if (!qs.length) return `<div class="code"><pre><code>${esc(code)}</code></pre></div>`;
    const key = askKey(code);
    askCodes.set(key, code);

    const done = askDone.get(key);
    if (done) {
      return `<div class="askcard" data-ask-key="${key}">
        ${qs.map((q, n) => `<div class="ask-sum-row"><div class="hint">${esc(q.question)}</div><div class="ask-chosen">${esc(done[n] || '')}</div></div>`).join('')}
      </div>`;
    }

    const st = askState.get(key) || { i: 0, answers: [] };
    const i = Math.min(st.i, qs.length - 1);
    const q = qs[i];
    const chosen = st.answers[i];
    const counter = qs.length > 1 ? `<div class="hint">Вопрос ${i + 1} из ${qs.length}</div>` : '';
    const buttons = q.options.map((o) => `<button type="button" class="ghost${o === chosen ? ' picked' : ''}" data-ask="${esc(o)}">${esc(o)}</button>`).join('');
    const nextLabel = i < qs.length - 1 ? 'Далее' : 'Отправить';
    const freeValue = chosen && !q.options.includes(chosen) ? chosen : '';
    return `<div class="askcard" data-ask-key="${key}">
      ${counter}
      <div class="ask-q">${esc(q.question)}</div>
      ${buttons ? `<div class="ask-opts">${buttons}</div>` : ''}
      <div class="ask-free">
        <input type="text" placeholder="Свой ответ" data-ask-input value="${esc(freeValue)}">
        <button type="button" data-ask-send>${nextLabel}</button>
      </div>
      ${i > 0 ? '<div class="ask-nav"><button type="button" class="ghost small" data-ask-back>← Назад</button></div>' : ''}
    </div>`;
  }

  // Ответ из текстового поля; если поле пустое — берём уже выбранный ранее ответ на этот вопрос
  function submitAskText(card) {
    const key = card.dataset.askKey;
    const st = askState.get(key);
    const inp = card.querySelector('[data-ask-input]');
    const value = (inp && inp.value.trim()) || (st && st.answers[st.i]) || '';
    if (!value) { toast('Выберите вариант или введите ответ'); return; }
    askAnswer(key, value);
  }

  // Ответ на текущий вопрос: переходим к следующему или отправляем все ответы
  function askAnswer(key, value) {
    if (busy) { toast('Дождитесь окончания ответа'); return; }
    const qs = askQuestions(askCodes.get(key) || '');
    if (!qs.length) return;
    const st = askState.get(key) || { i: 0, answers: [] };
    st.answers[st.i] = value;
    if (st.i < qs.length - 1) {
      st.i++;
      askState.set(key, st);
      renderMessages(false);
      return;
    }
    askState.set(key, st);
    askDone.set(key, st.answers.slice());
    if (qs.length === 1) {
      answerQuestion(value);
    } else {
      answerQuestion(qs.map((q, n) => `${n + 1}. ${q.question} — ${st.answers[n]}`).join('\n'));
    }
  }

  // Файл, который отправила модель: карточка со ссылкой на скачивание
  function fileCard(rawName, code) {
    const name = (rawName || '').trim().replace(/[\\/:*?"<>|]+/g, '_') || 'file.txt';
    const mime = /\.svg$/i.test(name) ? 'image/svg+xml' : 'text/plain';
    const href = `data:${mime};charset=utf-8;base64,` + utf8ToB64(code);
    return `<div class="filecard">
      <span>📄 ${esc(name)} <span class="hint">(${code.length} симв.)</span></span>
      <button type="button" class="dl" data-open>Открыть</button>
      <a class="dl" href="${href}" download="${esc(name)}">Скачать</a>
    </div>`;
  }

  function renderMarkdown(src) {
    src = restoreSecrets(src);
    let html = '';
    const re = /```([^\n`]*)\n([\s\S]*?)```/g;
    let last = 0;
    let m;
    while ((m = re.exec(src))) {
      html += textBlock(src.slice(last, m.index));
      html += codeBlock(m[1].trim(), m[2].replace(/\n$/, ''));
      last = re.lastIndex;
    }
    const rest = src.slice(last);
    const open = rest.indexOf('```');
    if (open !== -1) {
      // незакрытый блок (ответ ещё печатается)
      html += textBlock(rest.slice(0, open));
      const nl = rest.indexOf('\n', open);
      const lang = rest.slice(open + 3, nl === -1 ? rest.length : nl).trim();
      const code = nl === -1 ? '' : rest.slice(nl + 1);
      html += codeBlock(lang, code);
    } else {
      html += textBlock(rest);
    }
    return html;
  }

  // ============ файлы и вложения ============
  const MAX_KEEP_BYTES = 50 * 1024 * 1024; // исходный файл сохраняется в чате, если не больше этого размера
  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  function fileToImageDataUrl(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const k = Math.min(1, MAX_IMAGE_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.naturalWidth * k));
        c.height = Math.max(1, Math.round(img.naturalHeight * k));
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.85));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error(`Не удалось открыть изображение ${file.name}`));
      };
      img.src = url;
    });
  }

  // ============ архивы: ZIP, TAR, TAR.GZ/TGZ, GZ — читаем содержимое и отдаём модели как текст ============
  const ARCHIVE_EXT = /\.(zip|tar|tgz|tar\.gz|gz)$/i;
  const UNSUPPORTED_ARCHIVE = /\.(rar|7z|xz|bz2|lzh|cab|iso)$/i;
  const ARCHIVE_MAX_ENTRIES = 300;

  const looksText = (u8) => !u8.subarray(0, Math.min(u8.length, 4096)).includes(0);

  async function gunzipBytes(u8) {
    if (typeof DecompressionStream === 'undefined') throw new Error('Этот браузер не умеет распаковывать gzip');
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  function parseTar(u8) {
    const out = [];
    const dec = new TextDecoder();
    let off = 0;
    while (off + 512 <= u8.length && out.length < ARCHIVE_MAX_ENTRIES) {
      const h = u8.subarray(off, off + 512);
      if (h.every((b) => b === 0)) break;
      const field = (a, b) => dec.decode(h.subarray(a, b)).replace(/\0.*$/s, '').trim();
      const prefix = field(345, 500);
      const name = (prefix ? prefix + '/' : '') + field(0, 100);
      const size = parseInt(field(124, 136) || '0', 8) || 0;
      const type = h[156];
      if (type === 0 || type === 48) out.push({ name, data: u8.subarray(off + 512, off + 512 + size) });
      off += 512 + Math.ceil(size / 512) * 512;
    }
    return out;
  }

  async function unzipBytes(u8) {
    if (!window.JSZip) throw new Error('Не загрузилась поддержка ZIP');
    const zip = await JSZip.loadAsync(u8);
    const out = [];
    for (const [name, f] of Object.entries(zip.files)) {
      if (f.dir || out.length >= ARCHIVE_MAX_ENTRIES) continue;
      out.push({ name, data: await f.async('uint8array') });
    }
    return out;
  }

  async function readArchive(file) {
    const n = file.name.toLowerCase();
    const u8 = new Uint8Array(await file.arrayBuffer());
    if (n.endsWith('.zip')) return unzipBytes(u8);
    if (n.endsWith('.tgz') || n.endsWith('.tar.gz')) return parseTar(await gunzipBytes(u8));
    if (n.endsWith('.tar')) return parseTar(u8);
    return [{ name: file.name.replace(/\.gz$/i, ''), data: await gunzipBytes(u8) }];
  }

  async function archiveToText(file) {
    const entries = await readArchive(file);
    let text = `Архив ${file.name}, файлов: ${entries.length}\nСодержимое:\n` +
      entries.map((e) => `- ${e.name} (${e.data.length} байт)`).join('\n');
    const dec = new TextDecoder();
    for (const e of entries) {
      if (!looksText(e.data)) continue;
      text += `\n\n[Файл в архиве: ${e.name}]\n` + dec.decode(e.data);
      if (text.length > MAX_TEXT_CHARS) break;
    }
    if (text.length > MAX_TEXT_CHARS) text = text.slice(0, MAX_TEXT_CHARS) + '\n[…архив обрезан]';
    return { kind: 'text', name: file.name, text };
  }

  async function readAttachment(file) {
    if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name}: больше 10 МБ`);
    if (UNSUPPORTED_ARCHIVE.test(file.name)) throw new Error(`${file.name}: этот архив пока не поддерживается, сохраните как ZIP или TAR.GZ`);
    if (ARCHIVE_EXT.test(file.name) && !file.type.startsWith('image/')) return archiveToText(file);
    // исходные байты сохраняем (до 4 МБ), чтобы в библиотеку и в GitHub уходил тот же формат, что загрузили
    if (file.type.startsWith('image/')) {
      const dataUrl = await fileToImageDataUrl(file);
      const orig = file.size <= MAX_KEEP_BYTES ? await fileToDataUrl(file) : undefined;
      return { kind: 'image', name: file.name, dataUrl, ...(orig ? { orig } : {}) };
    }
    if (file.type.startsWith('text/') || TEXT_EXT.test(file.name) || TEXT_NAME.test(file.name)) {
      let text = await file.text();
      if (text.length > MAX_TEXT_CHARS) text = text.slice(0, MAX_TEXT_CHARS) + '\n[…файл обрезан]';
      return { kind: 'text', name: file.name, text };
    }
    // прочие файлы (музыка, видео, установщики, PDF): сохраняем байты, если не больше 4 МБ
    const mime = file.type || 'application/octet-stream';
    const dataUrl = file.size <= MAX_KEEP_BYTES ? await fileToDataUrl(file) : undefined;
    return { kind: 'file', name: file.name, mime, ...(dataUrl ? { dataUrl } : {}) };
  }

  // Скачать все файлы библиотеки одним ZIP
  async function zipLibrary() {
    if (!libItems.length) { toast('Пока нечего архивировать'); return; }
    if (!window.JSZip) { toast('Не загрузилась поддержка ZIP'); return; }
    const zip = new JSZip();
    const used = new Map();
    for (const it of libItems) {
      const count = (used.get(it.name) || 0) + 1;
      used.set(it.name, count);
      const name = count > 1 ? it.name.replace(/(\.[^.]*)?$/, ` (${count})$1`) : it.name;
      zip.file(name, dataUrlParts(it.href)[2], { base64: true });
    }
    const b64 = await zip.generateAsync({ type: 'base64' });
    saveFileLink(`файлы-${libTab}.zip`, 'data:application/zip;base64,' + b64);
  }

  async function onFilesPicked(e) {
    const files = [...e.target.files];
    e.target.value = '';
    for (const f of files) {
      try {
        pending.push(await readAttachment(f));
      } catch (err) {
        toast(err.message);
      }
    }
    renderPending();
  }

  // ============ запрос к API ============
  // ============ личные данные и ключи: не отправляем модели, подставляем обратно ============
  // Настоящие значения хранятся в vault (локально и в синхронизации аккаунта), в API уходят заглушки.
  let vault = { n: 0, byValue: {}, values: {} };

  function normalizeVault(v) {
    const out = { n: Number(v && v.n) || 0, byValue: {}, values: {} };
    for (const [id, val] of Object.entries((v && v.values) || {})) {
      if (typeof val === 'string' && val) {
        out.values[id] = val;
        out.byValue[val] = id;
      }
    }
    return out;
  }

  function mergeVault(a, b) {
    const out = normalizeVault(a);
    for (const [id, val] of Object.entries(normalizeVault(b).values)) {
      if (!out.values[id] && !out.byValue[val]) {
        out.values[id] = val;
        out.byValue[val] = id;
      }
    }
    out.n = Math.max(out.n, normalizeVault(b).n, ...Object.keys(out.values).map((id) => Number(id.slice(4)) || 0));
    return out;
  }

  function persistVault() {
    kvSet('vault', vault).catch(() => toast('Не удалось сохранить данные защиты.'));
    scheduleSync();
  }

  function luhnOk(text) {
    const digits = text.replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19) return false;
    let sum = 0;
    let dbl = false;
    for (let i = digits.length - 1; i >= 0; i--) {
      let d = Number(digits[i]);
      if (dbl) { d *= 2; if (d > 9) d -= 9; }
      sum += d;
      dbl = !dbl;
    }
    return sum % 10 === 0;
  }

  const PII_PATTERNS = [
    { re: /(?<=(?:ключ|key|token|токен|пароль|password|secret|секрет)\s*[:=]\s*)[^\s"'`,;]{6,}/gi },
    { re: /\bsk-[A-Za-z0-9_-]{12,}/g },
    { re: /\bAIza[0-9A-Za-z_-]{20,}/g },
    { re: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g },
    { re: /(?<!\d)(?:\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d)/g },
    { re: /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g, check: luhnOk },
    { re: /(?<=(?:паспорт|passport)[^\n\d]{0,20})\d{4} ?\d{6}/gi },
    { re: /(?<=(?:снилс|snils)[^\n\d]{0,10})\d{3}-\d{3}-\d{3} ?\d{2}/gi },
    { re: /(?<=(?:инн|inn)[^\n\d]{0,10})\d{10}(?:\d{2})?/gi },
    { re: /\bRU\d{2}[0-9A-Z]{16,30}\b/g },
  ];

  function explicitSecrets() {
    const lk = localKeysOf();
    const list = [settings.apiKey, settings.gigaSecret, settings.gigaClientId, lk.groq, lk.openrouter, lk.cloudflare, lk.cloudflareAccount, lk.replicate,
      ...String(settings.hideList || '').split('\n')]
      .map((v) => (v || '').trim())
      .filter((v) => v.length >= 3);
    return [...new Set(list)].sort((a, b) => b.length - a.length);
  }

  function piiToken(value) {
    if (!vault.byValue[value]) {
      vault.n += 1;
      const id = 'PII_' + vault.n;
      vault.byValue[value] = id;
      vault.values[id] = value;
      persistVault();
    }
    return `[[${vault.byValue[value]}]]`;
  }

  // Заменяет личные данные и ключи на заглушки
  function redactText(text) {
    if (!settings.hideSensitive || !text) return text;
    let out = text;
    for (const v of explicitSecrets()) {
      if (out.includes(v)) out = out.split(v).join(piiToken(v));
    }
    for (const p of PII_PATTERNS) {
      out = out.replace(p.re, (m) => (p.check && !p.check(m) ? m : piiToken(m)));
    }
    return out;
  }

  // Подставляет настоящие значения вместо заглушек (для показа пользователю и файлов)
  function restoreSecrets(text) {
    if (!text || !text.includes('[[PII_')) return text;
    return text.replace(/\[\[PII_(\d+)\]\]/g, (m, n) => (vault.values['PII_' + n] !== undefined ? vault.values['PII_' + n] : m));
  }

  function toApi(m) {
    if (m.role === 'assistant') return { role: 'assistant', content: redactText(m.content) };
    let text = m.content || '';
    const images = [];
    for (const a of m.attachments || []) {
      if (a.kind === 'image' && !isGiga()) images.push(a);
      else if (a.kind === 'image') text += `\n\n[Изображение ${a.name}: через GigaChat в этом клиенте картинки не передаются]`;
      else if (a.kind === 'text') text += `\n\n[Файл: ${a.name}]\n${a.text}`;
      else text += `\n\n[Прикреплён файл ${a.name} (${a.mime}). Содержимое не передано: модель принимает только текст и изображения.]`;
    }
    text = text.trim();
    if (m.replyTo) {
      const list = Array.isArray(m.replyTo) ? m.replyTo : [m.replyTo];
      const parts = list.map((q) => {
        const who = q.role === 'assistant' ? 'ассистента' : 'пользователя';
        return `Фрагмент сообщения ${who}:\n"""\n${q.quote}\n"""`;
      });
      text = `Пользователь отвечает на фрагменты:\n\n${parts.join('\n\n')}\n\n${text}`;
    }
    text = redactText(text);
    if (!images.length) return { role: 'user', content: text };
    const parts = [];
    if (text) parts.push({ type: 'text', text });
    for (const img of images) parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
    return { role: 'user', content: parts };
  }

  function buildPayload(chat, upTo) {
    const messages = [];
    let system = (settings.system || '').trim();
    // всегда: в приложении нельзя прикрепить файл, поэтому код выводится блоком, который приложение умеет открыть
    system += (system ? '\n\n' : '') + APP_HINT;
    const lastUser = [...chat.messages].reverse().find((m) => m.role === 'user');
    const lastText = lastUser ? lastUser.content : '';
    // автоматически: инструкция подключается, только если сообщение про это; вручную — как отмечено в настройках
    const useFiles = settings.autoInstructions ? FILE_WORDS.test(lastText) : settings.allowFiles;
    const useAsk = settings.autoInstructions ? ASK_WORDS.test(lastText) : settings.allowQuestions;
    const useGh = settings.allowGithub && ghEnabled() && (!settings.autoInstructions || GH_WORDS.test(lastText));
    const useDjango = DJANGO_WORDS.test(lastText);
    if (useFiles) system += (system ? '\n\n' : '') + FILE_INSTRUCTION;
    if (useAsk) system += (system ? '\n\n' : '') + ASK_INSTRUCTION;
    if (useDjango) system += (system ? '\n\n' : '') + DJANGO_INSTRUCTION;
    if (settings.hideSensitive) system += (system ? '\n\n' : '') + PII_INSTRUCTION;
    if (useGh) system += (system ? '\n\n' : '') + ghInstruction(lastText);
    if (chat.summary) system += (system ? '\n\n' : '') + 'Паспорт сюжета: предыдущая часть разговора, сжатая. Держись его фактов и не противоречь им:\n' + chat.summary;
    if (settings.useMemory && memory.length) {
      system += (system ? '\n\n' : '') +
        'Важные сведения, которые пользователь попросил запомнить:\n' +
        memory.map((m) => '- ' + m.text).join('\n');
    }
    system = redactText(system);
    if (system) messages.push({ role: 'system', content: system });
    for (let i = 0; i < chat.messages.length; i++) {
      const m = chat.messages[i];
      if (m === upTo) break;
      if (i < (chat.compacted || 0)) continue; // уже в кратком содержании
      if (m.role === 'assistant' && !m.content) continue;
      messages.push(toApi(m));
    }
    const body = { model: chat.model, messages };
    if (settings.temperature !== '' && settings.temperature != null) {
      body.temperature = Number(settings.temperature);
    }
    return body;
  }

  async function httpError(res) {
    let detail = '';
    try {
      const t = await res.text();
      try {
        const j = JSON.parse(t);
        detail = j.error?.message || j.message || t;
      } catch {
        detail = t;
      }
    } catch { /* тело не прочитано */ }
    const hints = {
      401: 'неверный ключ или секрет',
      402: 'недостаточно средств на балансе',
      403: 'доступ запрещён или не хватает средств',
      404: 'модель или адрес API не найдены',
      429: 'слишком много запросов, попробуйте позже',
    };
    const hint = hints[res.status] ? ` (${hints[res.status]})` : '';
    return new Error(`Ошибка ${res.status}${hint}${detail ? ': ' + String(detail).slice(0, 500) : ''}`);
  }

  // Разбор потока Server-Sent Events (формат OpenAI).
  function makeSSEParser(onDelta) {
    let buf = '';
    let full = '';
    let raw = '';
    const handle = (line) => {
      const t = line.trim();
      if (!t.startsWith('data:')) return;
      const data = t.slice(5).trim();
      if (!data || data === '[DONE]') return;
      let j;
      try { j = JSON.parse(data); } catch { return; }
      if (j.error) throw new Error(j.error.message || 'Ошибка в потоке ответа');
      if (j.usage) lastUsage = j.usage;
      const d = j.choices?.[0]?.delta?.content;
      if (d) {
        full += d;
        onDelta(d);
      }
    };
    return {
      push(text) {
        raw += text;
        buf += text;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          handle(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      },
      end() {
        if (buf) handle(buf);
        if (!full && raw.trim().startsWith('{')) {
          try {
            const j = JSON.parse(raw);
            const t = j.choices?.[0]?.message?.content ?? '';
            if (t) { full = t; onDelta(t); }
          } catch { /* оставляем пустым */ }
        }
        return full;
      },
    };
  }

  // Replicate: свой API (предсказания), поэтому отдельная функция; текст собираем из диалога
  async function replicateLocal(body, signal, onDelta) {
    const token = localKeysOf().replicate.trim();
    const model = String(body.model || '');
    const lines = (body.messages || []).map((m) => {
      const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      return `${{ system: 'System', assistant: 'Assistant' }[m.role] || 'User'}: ${content}`;
    });
    lines.push('Assistant:');
    const input = { prompt: lines.join('\n\n'), max_tokens: Number(body.max_tokens) || 1024 };
    if (body.temperature != null) input.temperature = Number(body.temperature);
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Prefer: 'wait=120' };
    let res = await fetch(`https://api.replicate.com/v1/models/${model}/predictions`, {
      method: 'POST', signal, headers, body: JSON.stringify({ input }),
    });
    if (!res.ok) throw await httpError(res);
    let j = await res.json();
    for (let i = 0; i < 60 && j.status !== 'succeeded' && j.status !== 'failed' && j.status !== 'canceled' && j.urls; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      res = await fetch(j.urls.get, { signal, headers: { Authorization: 'Bearer ' + token } });
      j = await res.json();
    }
    if (j.status !== 'succeeded') throw new Error('Replicate не вернул ответ: ' + (j.error || j.status || 'ошибка'));
    const text = Array.isArray(j.output) ? j.output.join('') : String(j.output || '');
    onDelta(text);
    return text;
  }

  async function complete(body, signal, onDelta) {
    lastUsage = null;
    if (KEY_PROVIDERS.includes(settings.provider) && !localKeyFor(settings)) throw new Error('Добавьте ключ провайдера в настройках (хранится только на этом устройстве)');
    if (settings.provider === 'replicate') return replicateLocal(body, signal, onDelta);
    const local = !!LOCAL_OPENAI[settings.provider];
    // GPT-OSS на Groq отдаёт рассуждения в отдельном поле reasoning; для чата они не нужны
    const extra = settings.provider === 'groq' && /gpt-oss/.test(body.model || '') ? { include_reasoning: false } : {};
    const reqUrl = local
      ? LOCAL_OPENAI[settings.provider].url(localKeysOf()) + '/chat/completions'
      : apiBase(settings, body.model) + '/chat/completions';
    const reqHeaders = local
      ? { 'Content-Type': 'application/json', Authorization: 'Bearer ' + LOCAL_OPENAI[settings.provider].key(localKeysOf()).trim() }
      : { 'Content-Type': 'application/json', ...(await authHeaders()) };
    const reqBody = local ? { ...body, ...extra, stream: settings.stream } : { ...body, stream: settings.stream };
    // запоминаем запрос целиком (ключ скрываем), чтобы его можно было посмотреть в настройках
    lastRequest = {
      url: reqUrl,
      method: 'POST',
      headers: Object.fromEntries(Object.entries(reqHeaders).map(([k, v]) => [k, k === 'Authorization' ? String(v).replace(/ .{4}.*$/, ' ••••') : v])),
      body: reqBody,
    };
    const res = await fetch(reqUrl, { method: 'POST', signal, headers: reqHeaders, body: JSON.stringify(reqBody) });
    if (!res.ok) throw await httpError(res);

    if (!settings.stream) {
      const j = await res.json();
      if (j.usage) lastUsage = j.usage;
      const text = j.choices?.[0]?.message?.content ?? '';
      onDelta(text);
      return text;
    }

    const parser = makeSSEParser(onDelta);
    if (res.body && res.body.getReader) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        parser.push(dec.decode(value, { stream: true }));
      }
      parser.push(dec.decode());
    } else {
      parser.push(await res.text()); // нативный HTTP-клиент отдаёт ответ целиком
    }
    return parser.end();
  }

  // Оценка токенов одного сообщения (символы / 3)
  function messageTokens(m) {
    let chars = (m.content || '').length;
    for (const a of m.attachments || []) chars += (a.text || '').length;
    return Math.ceil(chars / CHARS_PER_TOKEN);
  }

  // Размер истории без уже сжатой части (плюс краткое содержание).
  // Если есть точный расход из API (usage), берём его вход последнего ответа после сжатия
  // и добавляем оценку только для сообщений, пришедших после него.
  function estimateTokens(chat) {
    const from0 = chat.compacted || 0;
    for (let i = chat.messages.length - 1; i >= from0; i--) {
      const u = chat.messages[i].usage;
      if (u && u.in) {
        let t = u.in;
        for (let k = i; k < chat.messages.length; k++) t += messageTokens(chat.messages[k]);
        return t;
      }
    }
    let tokens = Math.ceil((chat.summary || '').length / CHARS_PER_TOKEN);
    for (let i = from0; i < chat.messages.length; i++) tokens += messageTokens(chat.messages[i]);
    return tokens;
  }

  // Индекс, с которого начинается хвост, остающийся без сжатия (хвост не меньше KEEP_TOKENS и двух сообщений)
  function keepFrom(chat) {
    let tokens = 0;
    let i = chat.messages.length;
    while (i > 0) {
      tokens += messageTokens(chat.messages[i - 1]);
      i--;
      if (chat.messages.length - i >= 2 && tokens >= KEEP_TOKENS) break;
    }
    return i;
  }

  // Сворачивает старые сообщения в краткое содержание. Хвост остаётся как есть.
  async function compactChat(chat, signal) {
    const cut = keepFrom(chat);
    if (cut <= (chat.compacted || 0)) return false;
    const old = chat.messages.slice(chat.compacted || 0, cut).filter((m) => m.content);
    if (!old.length) return false;
    const transcript = old
      .map((m) => `${m.role === 'user' ? 'Пользователь' : 'Ассистент'}: ${m.content}`)
      .join('\n\n');
    const body = {
      model: chat.model,
      messages: [
        {
          role: 'system',
          content: 'Ты ведёшь подробный паспорт разговора или истории, на языке разговора. Он заменит старые сообщения, ' +
            'поэтому ничего важного не теряй. Структура, разделы с заголовками: ' +
            '0) пересказ: что происходило до этого, по порядку, несколькими абзацами, с деталями и причинами, ' +
            'чтобы по нему можно было продолжить разговор так, будто старые сообщения были видны; ' +
            '1) действующие лица или стороны: имя, внешность, характер, отношения, текущее состояние; ' +
            '2) места и обстановка; ' +
            '3) хронология ключевых событий и решений по порядку; ' +
            '4) факты о пользователе, его задачи, предпочтения и договорённости; ' +
            '5) важные имена, числа, названия файлов и ключевые фрагменты кода; ' +
            '6) открытые линии, обещания и нерешённые вопросы. ' +
            'Если есть предыдущий паспорт, дополни его новыми событиями, а не пересказывай заново. ' +
            'Без вступления, не длиннее 30000 символов.',
        },
        {
          role: 'user',
          content: (chat.summary ? 'Предыдущий паспорт:\n' + chat.summary + '\n\n' : '') +
            'Новые сообщения:\n' + redactText(transcript),
        },
      ],
    };
    let text = (await complete(body, signal, () => {})).trim();
    if (!text) return false;
    if (text.length > SUMMARY_MAX) text = text.slice(0, SUMMARY_MAX) + '\n[…краткое содержание обрезано]';
    chat.summary = text;
    chat.compacted = cut;
    persistChats();
    toast('Старые сообщения сжаты в паспорт сюжета');
    return true;
  }

  // После редактирования или перегенерации: если сжатая часть удалена, сбрасываем сжатие
  function afterTruncate(chat) {
    if ((chat.compacted || 0) > chat.messages.length) {
      chat.compacted = 0;
      chat.summary = '';
    }
  }

  // ============ GitHub: токен только на этом устройстве, доступ только к выбранным репозиториям ============
  const LS_GH = 'rc.gh';
  // Ключи между устройствами: на сервер уходит только шифротекст (AES-GCM, ключ из фразы через PBKDF2)
  const LS_SECRETS = 'rc.secretsEnc';
  let sessionPass = ''; // фраза только в памяти текущей сессии, на диск не пишется
  const b64 = (u8) => btoa(String.fromCharCode(...u8));
  const unb64 = (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
  const getSecretsBlob = () => { try { return JSON.parse(localStorage.getItem(LS_SECRETS) || 'null'); } catch { return null; } };
  async function secKey(pass, salt) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 200000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function sealSecrets(pass) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await secKey(pass, salt);
    const plain = new TextEncoder().encode(JSON.stringify({
      apiKey: settings.apiKey || '', gigaClientId: settings.gigaClientId || '', gigaSecret: settings.gigaSecret || '', gh: ghToken(),
      lk: localKeysOf(),
    }));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
    return { v: 1, salt: b64(salt), iv: b64(iv), data: b64(ct) };
  }
  async function openSecrets(blob, pass) {
    const key = await secKey(pass, unb64(blob.salt));
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(blob.iv) }, key, unb64(blob.data));
    return JSON.parse(new TextDecoder().decode(plain));
  }
  const GH_API = 'https://api.github.com';
  const GH_READ_OPS = new Set(['list_repos', 'list_branches', 'list_commits', 'list_dir', 'get_file', 'list_issues', 'get_issue', 'list_pulls']);
  const GH_WRITE_OPS = new Set(['create_repo', 'delete_repo', 'create_branch', 'delete_branch', 'put_file', 'create_dir', 'delete_path', 'delete_file', 'move_file',
    'delete_folder', 'create_pr', 'merge_pr', 'close_pr', 'create_issue', 'comment_issue', 'close_issue']);
  const GH_MAX_ROUNDS = 6;
  const GH_MAX_CHARS = 20000;
  const ghDone = new Map();
  const ghProg = new Map(); // что сейчас выполняется
  const ghOut = new Map(); // итоги выполненных операций, показываются под карточкой // текст карточки -> 'done' | 'cancel'
  let ghRounds = 0;

  const ghToken = () => { try { return localStorage.getItem(LS_GH) || ''; } catch { return ''; } };
  function setGhToken(t) {
    try {
      if (t) localStorage.setItem(LS_GH, t);
      else localStorage.removeItem(LS_GH);
    } catch { toast('Не удалось сохранить токен GitHub'); }
  }
  function ghRepoList() {
    return (settings.ghRepos || '').split('\n')
      .map((x) => x.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/$/, ''))
      .filter((x) => /^[\w.-]+\/[\w.-]+$/.test(x));
  }
  const ghEnabled = () => !!ghToken() && ghRepoList().length > 0;
  const ghAllowed = (repo) => ghRepoList().some((r) => r.toLowerCase() === String(repo || '').toLowerCase());

  // Репозиторий не в списке: если токен к нему доступ видит, добавляем его сам (без ручной правки списка)
  async function ghAutoAdd(repo) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo || '')) || !ghToken()) return false;
    try {
      const info = await ghFetch(`/repos/${repo}`);
      const list = ghRepoList();
      if (!list.some((r) => r.toLowerCase() === info.full_name.toLowerCase())) list.push(info.full_name);
      settings.ghRepos = list.join('\n');
      persistSettings();
      const ta = $('#settingsForm').ghRepos;
      if (ta) ta.value = settings.ghRepos;
      return true;
    } catch {
      return false;
    }
  }

  // Ветки и pull request модель использует только когда пользователь о них просит
  const GH_PR_WORDS = /(\bpr\b|pull|пулл|пул-?реквест|ветк|branch)/i;

  function ghInstruction(lastUserText) {
    const wantsPr = GH_PR_WORDS.test(lastUserText || '');
    const reads = 'list_repos, list_branches(repo), list_commits(repo, branch, limit), list_dir(repo, path, ref), get_file(repo, path, ref), list_issues(repo, state), get_issue(repo, number), list_pulls(repo, state)';
    const writes = 'put_file(repo, path, branch, content, message), delete_path(repo, path, branch, message), move_file(repo, from, to, branch, message), ' +
      'comment_issue(repo, number, body), create_issue(repo, title, body), close_issue(repo, number)';
    const prWrites = 'create_branch(repo, branch, from), delete_branch(repo, branch), create_pr(repo, head, base, title, body), merge_pr(repo, number, method: merge|squash|rebase), close_pr(repo, number)';
    return 'Ты можешь работать с репозиториями GitHub пользователя. Доступны только репозитории: ' + ghRepoList().join(', ') + '.\n' +
      'Чтобы выполнить действие, напиши блок ```gh, в котором каждая строка — один JSON-объект, например:\n' +
      '{"op":"list_dir","repo":"owner/name","path":""}\n' +
      '{"op":"get_file","repo":"owner/name","path":"README.md"}\n' +
      'Операции чтения: ' + reads + '.\n' +
      'Операции записи (файлы и issue): ' + writes + '. Для удаления файла или папки используй delete_path(repo, path, branch, message): сам определит, что это.\n' +
      (wantsPr ? 'Операции с ветками и pull request (пользователь их просит): ' + prWrites + '.\n' : '') +
      'Новый репозиторий создаётся операцией create_repo(name, description, private) — по умолчанию приватный. ' +
      'Репозиторий удаляется операцией delete_repo(name или owner/name) — это необратимо, делай только по прямой просьбе пользователя. ' +
      'Можно работать с любым репозиторием, к которому у токена есть доступ: приложение добавит его в список само. ' +
      'Ты можешь создавать любые файлы (put_file, путь с папками — папки создаются сами) и удалять любые файлы и папки (delete_path) в разрешённых репозиториях. ' +
      'Картинки и другие бинарные файлы (png, jpg, pdf, zip и т.п.) НИКОГДА не записывай текстом и не меняй формат: ' +
      'приложение возьмёт вложение из чата с тем же именем и отправит его как есть. Пример: {"op":"put_file","repo":"owner/name","path":"img/meme.png","from_library":"meme.png","message":"Добавил картинку"}. ' +
      'Пустую папку создай через create_dir(repo, path, branch, message) — она появится с файлом .gitkeep. ' +
      'ПО УМОЛЧАНИЮ работай с файлами прямо в основной ветке (branch = main), как коммитами в раздел Code. ' +
      'Не создавай ветки и pull request, если пользователь прямо об этом не просит.\n' +
      'Записи пользователь подтверждает кнопкой, поэтому после них жди результата. Пиши «жду подтверждения», а не «удалено/сохранено»: успех пиши только по полученному результату, и если результат — ошибка или «не подтвердилось», скажи об этом.\n' +
      'Результаты чтения придут следующим сообщением. Не выдумывай содержимое файлов и репозиториев: сначала прочитай.';
  }

  // Частые синонимы, которые модель пишет вместо имён операций приложения
  const GH_ALIASES = {
    list_files: 'list_dir', list_directory: 'list_dir', ls: 'list_dir',
    read_file: 'get_file', get_contents: 'get_file', cat: 'get_file',
    write_file: 'put_file', create_file: 'put_file', upload_file: 'put_file', save_file: 'put_file',
    remove_file: 'delete_path', remove_path: 'delete_path', rm: 'delete_path',
    list_repositories: 'list_repos', repos: 'list_repos',
  };

  function parseGhLines(block) {
    const ops = [];
    for (const line of String(block || '').split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const o = JSON.parse(t);
        if (o && typeof o.op === 'string') {
          o.op = GH_ALIASES[o.op] || o.op;
          ops.push(o);
        }
      } catch { ops.push({ op: '?', raw: t }); }
    }
    return ops;
  }

  function parseGhOps(text) {
    const ops = [];
    const re = /```gh\n([\s\S]*?)```/g;
    let m;
    while ((m = re.exec(text || ''))) ops.push(...parseGhLines(m[1]));
    return ops;
  }

  async function ghFetch(path, opts = {}) {
    const res = await fetch(GH_API + path, {
      method: opts.method || 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + ghToken(),
        'X-GitHub-Api-Version': '2022-11-28',
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GitHub ${res.status}${data.message ? ': ' + data.message : ''}`);
    return data;
  }

  const ghPath = (p) => String(p || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
  // Все файлы внутри пути (рекурсивно) через contents API
  async function ghListFiles(repo, path, branch) {
    const ref = `?ref=${encodeURIComponent(branch)}`;
    const data = await ghFetch(`/repos/${repo}/contents/${ghPath(path)}${ref}`);
    if (!Array.isArray(data)) return [{ path: data.path, sha: data.sha }];
    const out = [];
    for (const item of data) {
      if (item.type === 'dir') out.push(...(await ghListFiles(repo, item.path, branch)));
      else if (item.type === 'file') out.push({ path: item.path, sha: item.sha });
    }
    return out;
  }

  // Проверка после удаления: путь действительно отсутствует в ветке
  async function ghGone(repo, path, branch) {
    try {
      await ghFetch(`/repos/${repo}/contents/${ghPath(path)}?ref=${encodeURIComponent(branch)}`);
      return false;
    } catch (e) {
      return /GitHub 404/.test(e.message || '');
    }
  }
  const ghCut = (t) => (t.length > GH_MAX_CHARS ? t.slice(0, GH_MAX_CHARS) + '\n[…обрезано]' : t);

  function ghDecodeContent(b64) {
    const bytes = Uint8Array.from(atob(String(b64 || '').replace(/\n/g, '')), (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }

  async function runGhOp(o) {
    if (['put_file', 'delete_path', 'delete_file', 'move_file', 'delete_folder'].includes(o.op) && !o.branch) o.branch = settings.ghBranch || 'main';
    const label = `${o.op}${o.repo ? ' ' + o.repo : ''}`;
    try {
      if (o.op === 'list_repos') return `${label}:\n${ghRepoList().join('\n')}`;
      if (o.op === 'delete_repo') {
        // необратимо: выполняется только после «Выполнить» на карточке
        let full = String(o.repo || o.name || '').trim();
        if (!full.includes('/')) full = `${(await ghFetch('/user')).login}/${full}`;
        await ghFetch(`/repos/${full}`, { method: 'DELETE' });
        const still = await ghFetch(`/repos/${full}`).then(() => true, () => false);
        settings.ghRepos = ghRepoList().filter((x) => x.toLowerCase() !== full.toLowerCase()).join('\n');
        persistSettings();
        const ta = $('#settingsForm').ghRepos;
        if (ta) ta.value = settings.ghRepos;
        return still ? `${label}:\nGitHub ответил, но репозиторий ${full} всё ещё существует`
          : `${label}:\nРепозиторий ${full} удалён, проверено: GitHub его больше не отдаёт`;
      }
      if (o.op === 'create_repo') {
        // репозитория ещё нет в списке разрешённых, поэтому проверку доступа пропускаем
        const repo = await ghFetch('/user/repos', {
          method: 'POST',
          body: { name: o.name, description: o.description || '', private: o.private !== false, auto_init: true },
        });
        const list = ghRepoList();
        if (!list.includes(repo.full_name)) list.push(repo.full_name);
        settings.ghRepos = list.join('\n');
        persistSettings();
        const ta = $('#settingsForm').ghRepos;
        if (ta) ta.value = settings.ghRepos;
        return `${label}:\nРепозиторий создан: ${repo.full_name} (${repo.private ? 'приватный' : 'публичный'}) ${repo.html_url}\n` +
          'Добавлен в список разрешённых. Если токен выдан только на выбранные репозитории, добавьте его в токен на GitHub.';
      }
      if (!GH_READ_OPS.has(o.op) && !GH_WRITE_OPS.has(o.op)) throw new Error('неизвестная операция');
      if (!ghAllowed(o.repo) && !(await ghAutoAdd(o.repo))) {
        throw new Error('токен не видит этот репозиторий: добавьте его в доступ токена на GitHub');
      }
      const r = o.repo;
      // удаление файла или папки: определяем сами, что это
      // Git не хранит пустые папки: создаём папку через файл .gitkeep внутри неё
      if (o.op === 'create_dir') {
        return runGhOp({ ...o, op: 'put_file', path: `${String(o.path || '').replace(/\/+$/, '')}/.gitkeep`, content: '', message: o.message || `Создание папки ${o.path}` });
      }
      if (o.op === 'delete_path') {
        const info = await ghFetch(`/repos/${r}/contents/${ghPath(o.path)}?ref=${encodeURIComponent(o.branch)}`);
        return runGhOp({ ...o, op: Array.isArray(info) ? 'delete_folder' : 'delete_file' });
      }
      let out;
      switch (o.op) {
        case 'list_branches':
          out = (await ghFetch(`/repos/${r}/branches?per_page=50`)).map((b) => b.name).join('\n');
          break;
        case 'list_commits': {
          const q = new URLSearchParams({ per_page: String(o.limit || 10) });
          if (o.branch) q.set('sha', o.branch);
          out = (await ghFetch(`/repos/${r}/commits?${q}`)).map((c) => `${c.sha.slice(0, 7)} ${c.commit.message.split('\n')[0]}`).join('\n');
          break;
        }
        case 'list_dir':
        case 'get_file': {
          const ref = o.ref ? `?ref=${encodeURIComponent(o.ref)}` : '';
          const data = await ghFetch(`/repos/${r}/contents/${ghPath(o.path)}${ref}`);
          out = Array.isArray(data)
            ? data.map((x) => (x.type === 'dir' ? 'DIR ' : '') + x.path).join('\n')
            : ghDecodeContent(data.content);
          break;
        }
        case 'list_issues':
          out = (await ghFetch(`/repos/${r}/issues?state=${o.state || 'open'}&per_page=20`)).map((i) => `#${i.number} ${i.title}`).join('\n');
          break;
        case 'get_issue': {
          const i = await ghFetch(`/repos/${r}/issues/${Number(o.number)}`);
          out = `#${i.number} ${i.title}\n${i.body || ''}`;
          break;
        }
        case 'list_pulls':
          out = (await ghFetch(`/repos/${r}/pulls?state=${o.state || 'open'}&per_page=20`)).map((p) => `#${p.number} ${p.title}`).join('\n');
          break;
        case 'create_branch': {
          const base = await ghFetch(`/repos/${r}/git/ref/heads/${encodeURIComponent(o.from || 'main')}`);
          await ghFetch(`/repos/${r}/git/refs`, { method: 'POST', body: { ref: `refs/heads/${o.branch}`, sha: base.object.sha } });
          out = `Ветка ${o.branch} создана`;
          break;
        }
        case 'put_file': {
          let sha;
          try {
            sha = (await ghFetch(`/repos/${r}/contents/${ghPath(o.path)}?ref=${encodeURIComponent(o.branch)}`)).sha;
          } catch { /* файла ещё нет */ }
          // содержимое: текст (content), готовый base64 (base64) или файл из библиотеки чатов (from_library) — любой формат
          let b64;
          const BIN_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|zip|rar|7z|gz|tar|docx|xlsx|pptx|mp3|mp4|wav|ogg|webm|mov|woff2?|ttf|otf)$/i;
          const libFile = (name) => {
            const lib = collectLibrary();
            const found = [...lib.images, ...lib.files, ...lib.code].find((x) => x.name === name);
            const parts = found && dataUrlParts(found.href);
            if (!parts) throw new Error('Файл не найден в библиотеке: ' + name);
            return parts[2];
          };
          if (o.from_library) {
            b64 = libFile(o.from_library);
          } else if (o.base64) {
            b64 = String(o.base64);
          } else if (BIN_EXT.test(o.path || '')) {
            // картинку или другой бинарный файл нельзя записать текстом: берём вложение с тем же именем
            const base = String(o.path).split('/').pop();
            b64 = libFile(base);
          } else {
            b64 = utf8ToB64(o.content || '');
          }
          const res = await ghFetch(`/repos/${r}/contents/${ghPath(o.path)}`, {
            method: 'PUT',
            body: { message: o.message || 'Изменение из Ranvik Chat', content: b64, branch: o.branch, ...(sha ? { sha } : {}) },
          });
          out = `Файл сохранён: ${res.content.path} (коммит ${res.commit.sha.slice(0, 7)})`;
          break;
        }
        case 'delete_file': {
          const file = await ghFetch(`/repos/${r}/contents/${ghPath(o.path)}?ref=${encodeURIComponent(o.branch)}`);
          await ghFetch(`/repos/${r}/contents/${ghPath(o.path)}`, {
            method: 'DELETE',
            body: { message: o.message || 'Удаление из Ranvik Chat', sha: file.sha, branch: o.branch },
          });
          const gone = await ghGone(r, o.path, o.branch);
          out = gone ? `Файл удалён: ${o.path} (ветка ${o.branch}), проверено: в ветке его нет`
            : `Удаление не подтвердилось: файл ${o.path} всё ещё есть в ветке ${o.branch}`;
          break;
        }
        case 'delete_branch':
          await ghFetch(`/repos/${r}/git/refs/heads/${ghPath(o.branch)}`, { method: 'DELETE' });
          out = `Ветка ${o.branch} удалена`;
          break;
        case 'move_file': {
          const src = await ghFetch(`/repos/${r}/contents/${ghPath(o.from)}?ref=${encodeURIComponent(o.branch)}`);
          const text = new TextDecoder().decode(Uint8Array.from(atob(src.content.replace(/\n/g, '')), (ch) => ch.charCodeAt(0)));
          let dstSha;
          try {
            dstSha = (await ghFetch(`/repos/${r}/contents/${ghPath(o.to)}?ref=${encodeURIComponent(o.branch)}`)).sha;
          } catch { /* целевого файла ещё нет */ }
          const msg = o.message || `Перемещение ${o.from} → ${o.to}`;
          await ghFetch(`/repos/${r}/contents/${ghPath(o.to)}`, {
            method: 'PUT',
            body: { message: msg, content: utf8ToB64(text), branch: o.branch, ...(dstSha ? { sha: dstSha } : {}) },
          });
          await ghFetch(`/repos/${r}/contents/${ghPath(o.from)}`, {
            method: 'DELETE', body: { message: msg, sha: src.sha, branch: o.branch },
          });
          const srcGone = await ghGone(r, o.from, o.branch);
          out = srcGone ? `Файл перемещён: ${o.from} → ${o.to} (ветка ${o.branch}), проверено`
            : `Перемещение не подтвердилось: ${o.from} всё ещё есть в ветке ${o.branch}`;
          break;
        }
        case 'delete_folder': {
          const dir = String(o.path || '').replace(/^\/+|\/+$/g, '');
          if (!dir) throw new Error('укажите путь папки');
          const files = await ghListFiles(r, dir, o.branch);
          if (!files.length) throw new Error('папка пуста или не найдена');
          const msg = o.message || `Удаление папки ${dir}`;
          let how = 'одним коммитом';
          try {
            // как у git: один коммит, в котором все файлы папки удалены разом
            const step = (name, p) => p.catch((e) => { throw new Error(`шаг «${name}»: ${e.message}`); });
            const ref = await step('получить ветку', ghFetch(`/repos/${r}/git/ref/heads/${ghPath(o.branch)}`));
            const parent = await step('получить коммит', ghFetch(`/repos/${r}/git/commits/${ref.object.sha}`));
            const tree = await step('создать дерево', ghFetch(`/repos/${r}/git/trees`, {
              method: 'POST',
              body: { base_tree: parent.tree.sha, tree: files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', sha: null })) },
            }));
            const commit = await step('создать коммит', ghFetch(`/repos/${r}/git/commits`, {
              method: 'POST', body: { message: msg, tree: tree.sha, parents: [ref.object.sha] },
            }));
            await step('обновить ветку', ghFetch(`/repos/${r}/git/refs/heads/${ghPath(o.branch)}`, { method: 'PATCH', body: { sha: commit.sha } }));
          } catch (e) {
            // запасной путь: удаляем файлы по одному (как создаются файлы)
            how = `по файлам (одна из операций не прошла: ${e.message})`;
            for (const f of files) {
              await ghFetch(`/repos/${r}/contents/${ghPath(f.path)}`, {
                method: 'DELETE', body: { message: msg, sha: f.sha, branch: o.branch },
              });
            }
          }
          const dirGone = await ghGone(r, dir, o.branch);
          out = dirGone ? `Папка ${dir} удалена: файлов ${files.length}, ${how}; проверено: в ветке её нет`
            : `Удаление папки не подтвердилось: ${dir} всё ещё есть в ветке ${o.branch}`;
          break;
        }
        case 'merge_pr':
          await ghFetch(`/repos/${r}/pulls/${o.number}/merge`, { method: 'PUT', body: { merge_method: o.method || 'merge' } });
          out = `Pull request #${o.number} слит`;
          break;
        case 'close_pr':
          await ghFetch(`/repos/${r}/pulls/${o.number}`, { method: 'PATCH', body: { state: 'closed' } });
          out = `Pull request #${o.number} закрыт`;
          break;
        case 'create_issue': {
          const iss = await ghFetch(`/repos/${r}/issues`, { method: 'POST', body: { title: o.title, body: o.body || '' } });
          out = `Issue создан: ${iss.html_url}`;
          break;
        }
        case 'comment_issue':
          await ghFetch(`/repos/${r}/issues/${o.number}/comments`, { method: 'POST', body: { body: o.body || '' } });
          out = `Комментарий добавлен к #${o.number}`;
          break;
        case 'close_issue':
          await ghFetch(`/repos/${r}/issues/${o.number}`, { method: 'PATCH', body: { state: 'closed' } });
          out = `Issue #${o.number} закрыт`;
          break;
        case 'create_pr': {
          const pr = await ghFetch(`/repos/${r}/pulls`, { method: 'POST', body: { title: o.title, head: o.head, base: o.base || 'main', body: o.body || '' } });
          out = `Pull request создан: ${pr.html_url}`;
          break;
        }
      }
      return `${label}:\n${ghCut(out || '(пусто)')}`;
    } catch (e) {
      return `${label}: ошибка: ${e.message || e}`;
    }
  }

  // Что произойдёт при «Выполнить»: короткий список без обращения к GitHub
  function ghPreview(o) {
    const br = o.branch || settings.ghBranch || 'main';
    switch (o.op) {
      case 'put_file': return `записать файл ${o.path} (ветка ${br})`;
      case 'delete_path': case 'delete_file': case 'delete_folder': return `УДАЛИТЬ ${o.path} (ветка ${br})`;
      case 'move_file': return `переместить ${o.from} → ${o.to} (ветка ${br})`;
      case 'create_dir': return `создать папку ${o.path}`;
      case 'create_repo': return `создать репозиторий ${o.name}${o.private === false ? ' (публичный)' : ' (приватный)'}`;
      case 'delete_repo': return `УДАЛИТЬ репозиторий ${o.repo || o.name}`;
      case 'create_branch': return `создать ветку ${o.branch}`;
      case 'delete_branch': return `УДАЛИТЬ ветку ${o.branch}`;
      case 'create_pr': return `открыть PR ${o.head} → ${o.base || 'main'}: ${o.title || ''}`;
      case 'merge_pr': return `слить PR #${o.number}`;
      case 'close_pr': return `закрыть PR #${o.number}`;
      case 'create_issue': return `создать issue: ${o.title || ''}`;
      case 'comment_issue': return `комментарий к issue #${o.number}`;
      case 'close_issue': return `закрыть issue #${o.number}`;
      default: return o.op;
    }
  }

  // Карточка блока gh: записи ждут подтверждения, чтение показывается как код
  function ghCard(code) {
    const writes = parseGhLines(code).filter((o) => GH_WRITE_OPS.has(o.op));
    const state = ghDone.get(code);
    const out = ghOut.get(code);
    // репозитории блока, к которым приложение ещё не получило доступ: спрашиваем, как Claude
    const need = [...new Set(parseGhLines(code).map((o) => o.repo).filter(Boolean))].filter((r) => !ghAllowed(r));
    let actions = '';
    if (state === 'running') {
      const prog = ghProg.get(code) || 'начинаю';
      actions = `<div class="gh-running"><span class="gh-spin"></span><span>Выполняется: ${esc(prog)}</span></div>`;
    } else if (state) {
      actions = `<div class="hint pad">${state === 'done' ? '✓ Выполнено' : 'Отменено'}</div>`;
    } else if (need.length) {
      actions = `<div class="gh-actions"><span class="hint pad">Нужен доступ к репозиторию: ${esc(need.join(', '))}</span><button data-gh-allow>Разрешить</button><button data-gh-cancel class="ghost">Отмена</button></div>`;
    } else if (writes.length) {
      const lines = writes.map((o) => `• ${esc(ghPreview(o))}`).join('<br>');
      actions = `<div class="gh-preview"><div class="hint pad">Будет сделано:</div><div class="gh-preview-list">${lines}</div></div>` +
        '<div class="gh-actions"><button data-gh-run>Выполнить</button><button data-gh-cancel class="ghost">Отмена</button></div>';
    }
    const known = new Set([...GH_READ_OPS, ...GH_WRITE_OPS, 'list_repos']);
    const bad = parseGhLines(code).filter((o) => o.op === '?' || !known.has(o.op));
    if (bad.length) actions += `<div class="hint pad">⚠ Не распознано: ${esc(bad.map((o) => o.raw || o.op).join('; '))}</div>`;
    if (out) actions += `<div class="gh-result"><div class="hint pad">Итог:</div><pre>${esc(out)}</pre></div>`;
    return `<div class="code" data-lang="gh">
      <div class="code-head"><span>GitHub</span></div>
      <pre><code>${esc(code)}</code></pre>${actions}
    </div>`;
  }

  async function ghContinue(chat, text) {
    if (busy) return;
    chat.messages.push({ id: uid(), role: 'user', content: text, attachments: [], ts: Date.now() });
    const a = newAssistant(chat);
    chat.messages.push(a);
    chat.updatedAt = Date.now();
    persistChats();
    renderAll(true);
    await generate(chat, a);
  }

  // Чтение выполняется сразу, результат уходит модели следующим сообщением
  async function afterGhReply(chat, assistant) {
    if (!ghEnabled() || assistant.error || assistant.stopped) return;
    const reads = parseGhOps(assistant.content).filter((o) => GH_READ_OPS.has(o.op));
    if (!reads.length) return;
    if (ghRounds >= GH_MAX_ROUNDS) { toast('Достигнут лимит действий GitHub за один запрос'); return; }
    ghRounds++;
    const results = [];
    for (const o of reads) results.push(await runGhOp(o));
    await ghContinue(chat, 'Результаты GitHub:\n\n' + results.join('\n\n'));
  }

  // Подтверждённая карточка: выполняем её операции (чтение и запись) и отдаём результаты модели
  // Журнал операций GitHub на этом устройстве (последние 100)
  const LS_GHLOG = 'rc.ghlog';
  function ghLogAdd(text) {
    try {
      const log = JSON.parse(localStorage.getItem(LS_GHLOG) || '[]');
      log.unshift({ ts: Date.now(), text: String(text).slice(0, 1500) });
      localStorage.setItem(LS_GHLOG, JSON.stringify(log.slice(0, 100)));
    } catch { /* журнал необязателен */ }
  }
  function renderGhLog() {
    const el = $('#ghLogList');
    if (!el) return;
    let log = [];
    try { log = JSON.parse(localStorage.getItem(LS_GHLOG) || '[]'); } catch { /* пусто */ }
    el.innerHTML = log.length
      ? log.map((e) => `<div class="gh-log-row"><span class="hint">${fmtDate(e.ts)}</span><pre>${esc(e.text)}</pre></div>`).join('')
      : '<span class="hint">Операций пока не было</span>';
  }

  async function runGhBlock(code) {
    if (busy) { toast('Дождитесь окончания ответа'); return; }
    const chat = activeChat();
    if (!chat) return;
    // сразу показываем, что действие запущено, и прячем кнопки
    ghDone.set(code, 'running');
    renderMessages(false);
    const results = [];
    for (const o of parseGhLines(code)) {
      if (!(GH_READ_OPS.has(o.op) || GH_WRITE_OPS.has(o.op) || o.op === 'list_repos')) {
        results.push(`${o.op === '?' ? o.raw : o.op}: ошибка: команда не распознана (проверь название операции и JSON)`);
        continue;
      }
      ghProg.set(code, `${o.op}${o.path ? ' ' + o.path : ''}`);
      renderMessages(false);
      results.push(await runGhOp(o));
    }
    ghDone.set(code, 'done');
    ghOut.set(code, results.join('\n\n'));
    ghLogAdd(results.join('\n'));
    renderMessages(false);
    await ghContinue(chat, 'Результаты GitHub:\n\n' + results.join('\n\n'));
  }

  async function generate(chat, assistant) {
    setBusy(true);
    renderMessages(true);
    const ctrl = new AbortController();
    abortCtrl = ctrl;
    if (estimateTokens(chat) > COMPACT_TOKENS) {
      try {
        await compactChat(chat, ctrl.signal);
      } catch (e) {
        if (ctrl.signal.aborted) { setBusy(false); return; }
        toast('Не удалось сжать историю: ' + errText(e));
      }
    }
    const body = buildPayload(chat, assistant);
    const aborted = new Promise((_, reject) => {
      ctrl.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
    aborted.catch(() => {});
    try {
      await Promise.race([
        complete(body, ctrl.signal, (d) => {
          if (ctrl.signal.aborted) return;
          assistant.content += d;
          scheduleRender();
        }),
        aborted,
      ]);
      // расход из ответа API (usage): вход — то, что ушло в запрос, выход — сгенерированное
      if (lastUsage) assistant.usage = { in: Number(lastUsage.prompt_tokens) || 0, out: Number(lastUsage.completion_tokens) || 0 };
    } catch (e) {
      if (e.name === 'AbortError') assistant.stopped = true;
      else assistant.error = e.message || String(e);
    } finally {
      abortCtrl = null;
      chat.updatedAt = Date.now();
      persistChats();
      setBusy(false);
      renderAll(true);
      await afterGhReply(chat, assistant);
    }
  }

  function setBusy(v) {
    busy = v;
    $('#sendBtn').hidden = v;
    $('#stopBtn').hidden = !v;
    // на Android: фоновый сервис, чтобы ответ не обрывался при сворачивании
    if (NATIVE && window.Capacitor.Plugins && window.Capacitor.Plugins.RanvikBluetooth?.setGenerating) {
      window.Capacitor.Plugins.RanvikBluetooth.setGenerating({ on: !!v }).catch(() => {});
    }
  }

  // ============ действия пользователя ============
  async function send() {
    if (busy) return;
    const input = $('#input');
    const text = input.value.trim();
    if (!text && !pending.length) return;
    ghRounds = 0;

    if (/^\/запомни\s+/i.test(text)) {
      addMemory(text.replace(/^\/запомни\s+/i, '').trim());
      input.value = '';
      autoResize(input);
      return;
    }
    if (!hasCredentials()) {
      toast(isGiga() ? 'Укажите Client ID и Secret GigaChat в настройках' : 'Укажите API-ключ в настройках');
      openSettings();
      return;
    }

    const chat = activeChat() || newChat();
    const attachments = pending;
    pending = [];
    const reply = replyDrafts;
    replyDrafts = [];
    chat.model = currentModel();
    const user = { id: uid(), role: 'user', content: text, attachments, ts: Date.now() };
    if (reply.length) user.replyTo = reply.map((r) => ({ id: r.id, role: r.role, quote: r.quote }));
    chat.messages.push(user);
    if (chat.title === 'Новый чат') {
      chat.title = (text || attachments[0]?.name || 'Чат').slice(0, 60);
    }
    const assistant = newAssistant(chat);
    chat.messages.push(assistant);
    chat.updatedAt = Date.now();

    input.value = '';
    autoResize(input);
    renderPending();
    persistChats();
    renderAll(true);
    await generate(chat, assistant);
  }

  // Ответ на уточняющий вопрос уходит обычным сообщением
  function answerQuestion(text) {
    if (busy) { toast('Дождитесь окончания ответа'); return; }
    $('#input').value = text;
    send();
  }

  // ============ библиотека: файлы, код и изображения из всех чатов ============
  let libTab = 'files';
  let libItems = [];

  function libHref(name, text, mime) {
    return `data:${mime};charset=utf-8;base64,` + utf8ToB64(text);
  }

  function collectLibrary() {
    const lib = { files: [], code: [], images: [] };
    for (const chat of chats) {
      const title = chat.title || 'Чат';
      for (const m of chat.messages) {
        const ts = m.ts || chat.updatedAt || 0;
        for (const a of m.attachments || []) {
          if (a.kind === 'image' && a.dataUrl) {
            lib.images.push({ name: a.name, href: a.orig || a.dataUrl, chat: title, ts });
          } else if (a.kind === 'text' && typeof a.text === 'string') {
            lib.files.push({ name: a.name, href: libHref(a.name, a.text, 'text/plain'), chat: title, ts, size: a.text.length });
          } else if (a.kind === 'file' && a.dataUrl) {
            lib.files.push({ name: a.name, href: a.dataUrl, chat: title, ts, size: a.dataUrl.length });
          }
        }
        const re = /```([^\n`]*)\n([\s\S]*?)```/g;
        let mm;
        const text = m.content || '';
        while ((mm = re.exec(text))) {
          const lang = mm[1].trim();
          const code = mm[2].replace(/\n$/, '');
          if (/^ask$/i.test(lang)) continue;
          if (/^file:/i.test(lang)) {
            const name = (lang.slice(5).trim().replace(/[\\/:*?"<>|]+/g, '_')) || 'file.txt';
            const mime = /\.svg$/i.test(name) ? 'image/svg+xml' : 'text/plain';
            lib.files.push({ name, href: libHref(name, code, mime), chat: title, ts, size: code.length });
          } else {
            const name = (lang || 'code') + '.txt';
            lib.code.push({ name, href: libHref(name, code, 'text/plain'), chat: title, ts, size: code.length, lang: lang || 'code' });
          }
        }
      }
    }
    for (const k of Object.keys(lib)) lib[k].sort((a, b) => b.ts - a.ts);
    return lib;
  }

  function renderLibrary() {
    const lib = collectLibrary();
    libItems = lib[libTab];
    document.querySelectorAll('[data-lib]').forEach((b) => {
      b.className = b.dataset.lib === libTab ? 'primary small' : 'ghost small';
    });
    const list = $('#libList');
    if (!libItems.length) {
      list.innerHTML = '<li class="hint pad">Пока пусто</li>';
      return;
    }
    list.innerHTML = libItems.map((it, i) => {
      const date = it.ts ? new Date(it.ts).toLocaleDateString('ru-RU') : '';
      const thumb = libTab === 'images' ? `<img class="lib-thumb" src="${esc(it.href)}" alt="">` : '';
      return `<li><button type="button" class="lib-item" data-lib-open="${i}">
        ${thumb}<span class="lib-name">${esc(it.name)}</span>
        <span class="hint">${esc(it.chat)} · ${date}${it.size ? ` · ${it.size} симв.` : ''}</span>
      </button></li>`;
    }).join('');
  }

  // Варианты ответа: все перегенерации одного сообщения. m.vi — номер показанного варианта,
  // m.variants — сохранённые варианты (текущий сохраняется при переключении).
  const variantSnap = (m) => ({ content: m.content, model: m.model, error: m.error, stopped: m.stopped, edited: !!m.edited });
  // Вариант сообщения пользователя: текст плюс всё, что шло после него (ответ ИИ и дальше)
  const userSnap = (m, chat, idx) => ({ content: m.content, edited: !!m.edited, tail: chat.messages.slice(idx + 1) });
  function variantCount(m) {
    return Math.max((m.variants || []).length, (m.vi || 0) + 1);
  }
  function switchVariant(msgId, dir) {
    if (busy) return;
    const chat = activeChat();
    const m = chat && chat.messages.find((x) => x.id === msgId);
    if (!m) return;
    const cur = m.vi || 0;
    const next = cur + dir;
    if (next < 0 || next >= variantCount(m)) return;
    if (m.role === 'user') {
      const uIdx = chat.messages.indexOf(m);
      const uList = (m.variants || []).slice();
      uList[cur] = userSnap(m, chat, uIdx);
      const ut = uList[next];
      m.variants = uList;
      m.vi = next;
      m.content = ut.content;
      m.edited = ut.edited;
      chat.messages = chat.messages.slice(0, uIdx + 1).concat(ut.tail || []);
      afterTruncate(chat);
      persistChats();
      renderAll(true);
      return;
    }
    const list = (m.variants || []).slice();
    list[cur] = variantSnap(m);
    const t = list[next];
    m.variants = list;
    m.vi = next;
    m.content = t.content;
    m.model = t.model;
    m.error = t.error;
    m.stopped = t.stopped;
    m.edited = !!t.edited;
    persistChats();
    renderMessages(false);
  }

  // Перегенерировать ответ: старый сохраняем как вариант, удаляем всё после него, генерируем заново
  function regenerate(msgId) {
    if (busy) return;
    const chat = activeChat();
    if (!chat) return;
    const idx = chat.messages.findIndex((m) => m.id === msgId);
    if (idx < 0) return;
    const prev = chat.messages[idx];
    const hist = (prev.variants || []).slice();
    hist[prev.vi || 0] = variantSnap(prev);
    chat.messages = chat.messages.slice(0, idx);
    afterTruncate(chat);
    chat.model = currentModel();
    const a = newAssistant(chat);
    a.variants = hist;
    a.vi = hist.length;
    chat.messages.push(a);
    persistChats();
    renderAll(true);
    generate(chat, a);
  }

  // Сохранить правку сообщения пользователя и перегенерировать ответ
  function saveEdit(msgId, text) {
    if (busy) return;
    const chat = activeChat();
    if (!chat) return;
    const idx = chat.messages.findIndex((m) => m.id === msgId);
    if (idx < 0) return;
    const m = chat.messages[idx];
    const content = text.trim();
    if (!content && !(m.attachments || []).length) {
      toast('Сообщение не может быть пустым');
      return;
    }
    // старый текст и ответы после него сохраняем как вариант; правка становится новым вариантом
    const hist = (m.variants || []).slice();
    hist[m.vi || 0] = userSnap(m, chat, idx);
    hist.push({ content, edited: true, tail: [] });
    m.variants = hist;
    m.vi = hist.length - 1;
    m.content = content;
    m.edited = true;
    chat.messages = chat.messages.slice(0, idx + 1);
    afterTruncate(chat);
    chat.model = currentModel();
    const a = newAssistant(chat);
    chat.messages.push(a);
    editingId = null;
    chat.updatedAt = Date.now();
    persistChats();
    renderAll(true);
    generate(chat, a);
  }

  function setReplyDraft(msgId, quote) {
    const chat = activeChat();
    const m = chat?.messages.find((x) => x.id === msgId);
    if (!m) return;
    const text = (quote || m.content || '').trim();
    if (!text) {
      toast('Нечего цитировать');
      return;
    }
    // фрагменты копятся: можно выделить несколько и ответить на все сразу
    replyDrafts.push({ id: m.id, role: m.role, quote: text.slice(0, 2000) });
    renderReplyBar();
    $('#input').focus();
  }

  function autoResize(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 220) + 'px';
  }

  function closeSidebar() {
    $('#sidebar').classList.remove('open');
  }

  // Выделение текста внутри сообщения — показываем кнопку «Ответить на выделенное»
  function checkSelection() {
    const sel = window.getSelection();
    const text = sel ? sel.toString().trim() : '';
    const btn = $('#selBtn');
    if (!text || !sel.rangeCount) {
      btn.hidden = true;
      return;
    }
    const anchor = sel.anchorNode;
    const el = anchor && (anchor.nodeType === 1 ? anchor : anchor.parentElement);
    const row = el && el.closest ? el.closest('.msg[data-id]') : null;
    if (!row || !$('#messages').contains(row) || row.querySelector('.edit-area')) {
      btn.hidden = true;
      return;
    }
    selectedQuote = text.slice(0, 2000);
    selectedMsgId = row.dataset.id;
    // Кнопка внизу экрана, над полем ввода: системное меню выделения (Копировать / Выбрать все) её не перекрывает
    const composer = document.querySelector('.composer');
    btn.style.bottom = (composer ? composer.offsetHeight : 80) + 12 + 'px';
    btn.hidden = false;
  }

  // ============ настройки ============
  function openSettings() {
    const f = $('#settingsForm');
    f.provider.value = settings.provider;
    f.baseUrl.value = settings.baseUrl;
    f.apiKey.value = settings.apiKey;
    f.gigaClientId.value = settings.gigaClientId;
    f.gigaSecret.value = settings.gigaSecret;
    f.gigaScope.value = settings.gigaScope;
    f.model.value = settings.model;
    f.system.value = settings.system;
    f.temperature.value = settings.temperature;
    f.stream.checked = !!settings.stream;
    f.useMemory.checked = !!settings.useMemory;
    f.allowFiles.checked = !!settings.allowFiles;
    f.allowQuestions.checked = !!settings.allowQuestions;
    f.autoInstructions.checked = !!settings.autoInstructions;
    f.allowGithub.checked = settings.allowGithub !== false;
    f.hideSensitive.checked = !!settings.hideSensitive;
    f.hideList.value = settings.hideList || '';
    f.ghRepos.value = settings.ghRepos || '';
    f.ghBranch.value = settings.ghBranch || 'main';
    const lk = localKeysOf();
    f.kGroq.value = lk.groq || '';
    f.kOpenrouter.value = lk.openrouter || '';
    f.kCfAccount.value = lk.cloudflareAccount || '';
    f.kCfToken.value = lk.cloudflare || '';
    f.kReplicate.value = lk.replicate || '';
    f.dataset.provider = f.provider.value || 'ranvik';
    showLocalKeyFields(f.provider.value);
    renderGhLog();
    f.ghToken.value = '';
    f.ghToken.placeholder = ghToken() ? 'сохранён на этом устройстве (введите, чтобы заменить)' : 'не задан';
    f.dataset.provider = settings.provider;
    $('#tempVal').textContent = settings.temperature;
    $('#fetchStatus').textContent = '';
    renderAccount();
    $('#settingsDialog').showModal();
  }

  function readForm(f) {
    const provider = f.provider.value || 'ranvik';
    return {
      provider,
      baseUrl: f.baseUrl.value.trim() || RANVIK_DEFAULT_URL,
      apiKey: f.apiKey.value.trim(),
      gigaClientId: f.gigaClientId.value.trim(),
      gigaSecret: f.gigaSecret.value.trim(),
      gigaScope: f.gigaScope.value,
      model: f.model.value.trim(),
      system: f.system.value,
      temperature: Number(f.temperature.value),
      stream: f.stream.checked,
      useMemory: f.useMemory.checked,
      allowFiles: f.allowFiles.checked,
      allowQuestions: f.allowQuestions.checked,
      autoInstructions: f.autoInstructions.checked,
      allowGithub: f.allowGithub.checked,
      hideSensitive: f.hideSensitive.checked,
      hideList: f.hideList.value,
      ghRepos: f.ghRepos.value,
      ghBranch: f.ghBranch.value.trim() || 'main',
      localKeys: {
        groq: f.kGroq.value.trim(),
        openrouter: f.kOpenrouter.value.trim(),
        cloudflareAccount: f.kCfAccount.value.trim(),
        cloudflare: f.kCfToken.value.trim(),
        replicate: f.kReplicate.value.trim(),
      },
    };
  }

  function onSettingsSubmit(e) {
    e.preventDefault();
    const v = readForm(e.currentTarget);
    Object.assign(settings, v);
    const newToken = $('#settingsForm').ghToken.value.trim();
    if (newToken) setGhToken(newToken);
    // если модель не выбрана, берём модель, которая есть у выбранного провайдера (а не модель Ranvik)
    settings.model = v.model || (v.provider === 'gigachat' ? 'GigaChat' : (providerModels(v.provider)[0] || DEFAULT_SETTINGS.model));
    settings.defaultModels = { ...(settings.defaultModels || {}), [v.provider]: settings.model };
    persistSettings();
    if (sessionPass) {
      sealSecrets(sessionPass)
        .then((b) => { localStorage.setItem(LS_SECRETS, JSON.stringify(b)); if (auth) pushNow(); })
        .catch(() => {});
    }
    const cur = activeChat(); // модель текущего чата тоже обновляем, иначе вверху остаётся старая
    if (cur) {
      cur.model = settings.model;
      persistChats();
    }
    $('#settingsDialog').close();
    renderAll(true);
    toast('Настройки сохранены');
  }

  let lastRequest = null;
  let lastUsage = null;
  function showLastRequest() {
    $('#lastReq').textContent = lastRequest
      ? JSON.stringify(lastRequest, null, 2)
      : 'Запросов ещё не было.';
  }
  $('#showReq').onclick = showLastRequest;

  async function fetchModels() {
    const f = $('#settingsForm');
    const cfg = { ...settings, ...readForm(f) };
    const status = $('#fetchStatus');
    status.textContent = 'Загрузка…';
    try {
      const ids = await listModels(cfg);
      settings.modelLists[cfg.provider] = ids;
      persistSettings();
      status.textContent = `Загружено моделей: ${providerModels(cfg.provider).length}`;
    } catch (e) {
      const why = e.name === 'TimeoutError' ? 'сервер не ответил за 20 секунд' : e.message;
      status.textContent = 'Список не получен: ' + why + '. Введите название вручную.';
    }
  }

  // ============ перенос чатов (файл, системная отправка, Bluetooth) ============
  // Нативный мост доступен только в Android-сборке (Capacitor). В Electron его нет.
  const NATIVE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  const BT = NATIVE && window.Capacitor.Plugins ? window.Capacitor.Plugins.RanvikBluetooth : null;
  let pendingImport = null;

  const errText = (e) => (e && e.message) || String(e);
  const selectedChatIds = () => [...document.querySelectorAll('#xferChats input:checked')].map((i) => i.value);
  const exportName = () => `ranvik-chat-${new Date().toISOString().slice(0, 10)}.json`;

  // Формат переноса: выбранные чаты, память и (по желанию) настройки без ключей API.
  function buildTransfer() {
    const ids = selectedChatIds();
    const withMemory = $('#xferMemory').checked;
    const withSettings = $('#xferSettings').checked;
    if (!ids.length && !withMemory && !withSettings) {
      toast('Выберите, что перенести');
      return null;
    }
    const payload = {
      format: 'ranvik-transfer',
      version: 3,
      exportedAt: Date.now(),
      chats: chats.filter((c) => ids.includes(c.id)),
    };
    if (withMemory) payload.memory = memory;
    if (withSettings) {
      const { apiKey, gigaSecret, gigaClientId, localKeys, ...safe } = settings;
      payload.settings = safe;
    }
    return JSON.stringify(payload);
  }

  function renderExportList() {
    const box = $('#xferChats');
    const sorted = [...chats].sort((a, b) => b.updatedAt - a.updatedAt);
    box.innerHTML = sorted.length
      ? sorted.map((c) => `<label class="check"><input type="checkbox" value="${esc(c.id)}" checked>
          <span>${esc(c.title)} <span class="hint">· сообщений: ${c.messages.length}</span></span></label>`).join('')
      : '<div class="hint">Чатов пока нет</div>';
  }

  function setXferStatus(text) {
    $('#xferStatus').textContent = text;
  }

  function saveTransferFile() {
    const text = buildTransfer();
    if (!text) return;
    download(exportName(), text);
    toast('Файл сохранён');
  }

  // Android: системное окно «Поделиться» (Bluetooth, почта, мессенджеры и т.д.).
  async function shareTransferFile() {
    const text = buildTransfer();
    if (!text) return;
    try {
      await BT.shareFile({ name: exportName(), data: text });
    } catch (e) {
      setXferStatus('Не удалось отправить: ' + errText(e));
    }
  }

  // Android: прямое соединение по Bluetooth с сопряжённым устройством.
  async function showPairedDevices() {
    const list = $('#xferDevices');
    list.hidden = false;
    list.innerHTML = '<div class="hint">Поиск сопряжённых устройств…</div>';
    try {
      await BT.requestBluetooth();
      const { devices } = await BT.listPaired();
      if (!devices.length) {
        list.innerHTML = '<div class="hint">Нет сопряжённых устройств. Сначала сопрягите телефоны в настройках Bluetooth.</div>';
        return;
      }
      list.innerHTML = '';
      for (const d of devices) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ghost';
        b.textContent = `${d.name}`;
        b.onclick = () => sendDirect(d);
        list.appendChild(b);
      }
    } catch (e) {
      list.innerHTML = `<div class="hint">${esc(errText(e))}</div>`;
    }
  }

  async function sendDirect(device) {
    const text = buildTransfer();
    if (!text) return;
    setXferStatus(`Отправка на «${device.name}»…`);
    try {
      await BT.send({ address: device.address, data: text });
      setXferStatus(`Отправлено на «${device.name}»`);
    } catch (e) {
      setXferStatus(errText(e));
    }
  }

  async function receiveDirect() {
    $('#xferReceive').hidden = true;
    $('#xferCancelRecv').hidden = false;
    setXferStatus('Ожидание отправителя… Включите Bluetooth и отправьте чаты с другого устройства.');
    try {
      await BT.requestBluetooth();
      const res = await BT.receive({});
      setXferStatus(`Получено от «${res.from || 'устройства'}»`);
      showImportPreview(res.data, 'по Bluetooth');
    } catch (e) {
      setXferStatus(errText(e));
    } finally {
      $('#xferReceive').hidden = false;
      $('#xferCancelRecv').hidden = true;
    }
  }

  async function cancelReceive() {
    try { await BT.cancelReceive(); } catch { /* уже закрыто */ }
  }

  // Общий импорт: читаем файл или данные по Bluetooth и показываем, что изменится.
  function showImportPreview(text, source) {
    let data;
    try {
      data = JSON.parse(text);
      // файл одного чата (кнопка ⤓ в списке) хранит чат в поле chat — приводим к общему виду
      if (data && data.chat && typeof data.chat === 'object' && !Array.isArray(data.chats)) {
        data = { chats: [data.chat] };
      }
      if (!data || !Array.isArray(data.chats)) throw new Error('неверный формат файла');
    } catch (e) {
      setXferStatus('Импорт не удался: ' + errText(e));
      return;
    }
    // импортированные чаты получают новый id: копия не перезаписывает и не путается с удалённым чатом
    const incoming = data.chats
      .filter((c) => c && c.id && Array.isArray(c.messages))
      .map((c) => ({ ...c, id: uid() }));
    const byId = new Map(chats.map((c) => [c.id, c]));
    let added = 0, updated = 0, same = 0;
    for (const c of incoming) {
      const cur = byId.get(c.id);
      if (!cur) added++;
      else if ((c.updatedAt || 0) > (cur.updatedAt || 0)) updated++;
      else same++;
    }
    const memIn = Array.isArray(data.memory) ? data.memory.filter((m) => m && m.id) : null;
    const memNew = memIn ? memIn.filter((m) => !memory.some((x) => x.id === m.id)).length : 0;

    pendingImport = { data, incoming };
    $('#impSummary').textContent =
      `${source}: новых чатов ${added}, обновится ${updated}, без изменений ${same}` +
      (memIn ? `; новых записей памяти: ${memNew}` : '') + '. Существующие чаты не удаляются.';
    $('#impSettingsRow').hidden = !data.settings;
    $('#impSettings').checked = false;
    $('#xferPreview').hidden = false;
    setXferStatus('');
  }

  function applyImport() {
    if (!pendingImport) return;
    const { data, incoming } = pendingImport;
    const byId = new Map(chats.map((c) => [c.id, c]));
    for (const c of incoming) {
      const cur = byId.get(c.id);
      if (!cur || (c.updatedAt || 0) > (cur.updatedAt || 0)) byId.set(c.id, c);
    }
    chats = [...byId.values()];
    if (Array.isArray(data.memory)) {
      const ids = new Set(memory.map((m) => m.id));
      for (const m of data.memory) if (m && m.id && !ids.has(m.id)) memory.push(m);
    }
    if (data.settings && $('#impSettings').checked) {
      const { apiKey, gigaSecret, gigaClientId, localKeys, ...rest } = data.settings; // секреты из файла не берём
      settings = { ...settings, ...rest, modelLists: { ...settings.modelLists, ...(rest.modelLists || {}) } };
      persistSettings();
    }
    if (activeId && !chats.some((c) => c.id === activeId)) setActive(null);
    pendingImport = null;
    $('#xferPreview').hidden = true;
    persistChats();
    persistMemory();
    renderAll(true);
    renderMemory();
    setXferStatus('Импортировано');
    toast('Чаты импортированы');
  }

  function cancelImport() {
    pendingImport = null;
    $('#xferPreview').hidden = true;
    setXferStatus('');
  }

  function openTransfer() {
    renderExportList();
    $('#xferDevices').hidden = true;
    $('#xferPreview').hidden = true;
    pendingImport = null;
    setXferStatus('');
    $('#xferDirect').hidden = !BT;
    $('#xferShare').hidden = !BT;
    $('#xferReceive').hidden = !BT;
    $('#xferHint').hidden = !!BT;
    $('#transferDialog').showModal();
  }

  // ============ обновления из GitHub Releases ============
  // Каждая сборка CI публикуется релизом build-N с файлами ranvik-chat.apk и ranvik-chat.exe.
  const RELEASE_API = 'https://api.github.com/repos/maksvesh/123/releases/latest';
  // номер последней сборки и ссылки: CI отправляет их на наш сервер. Лимита GitHub API здесь нет
  const LATEST_URL = 'https://maksvesh.pythonanywhere.com/api/build-info';
  const LS_SKIP_BUILD = 'rc.skipBuild';
  let updateInfo = null;

  // Плашка обновления поверх окон: пока открыто модальное окно, остальная страница недоступна (inert),
  // поэтому плашку переносим внутрь самого верхнего открытого окна. Когда окно закрывается — возвращаем.
  function placeUpdateBar() {
    const opened = [...document.querySelectorAll('dialog[open]')];
    const host = opened.length ? opened[opened.length - 1] : document.body;
    for (const el of [$('#updateBar'), $('#toast')]) {
      if (el && el.parentElement !== host) host.appendChild(el);
    }
  }
  function setUpdateBar(on) {
    $('#updateBar').hidden = !on;
    placeUpdateBar();
  }
  const nativeShowModal = HTMLDialogElement.prototype.showModal;
  HTMLDialogElement.prototype.showModal = function () {
    nativeShowModal.call(this);
    placeUpdateBar();
  };
  document.querySelectorAll('dialog').forEach((d) => d.addEventListener('close', placeUpdateBar));

  async function checkUpdate({ silent = false } = {}) {
    const current = Number(window.RANVIK_BUILD) || 0;
    if (!current) {
      if (!silent) toast('Это локальная сборка, проверка обновлений отключена');
      return;
    }
    // GitHub API без входа ограничивает число запросов с одного адреса (403/429).
    // Ответ кэшируем на 30 минут; при ограничении берём последний сохранённый ответ.
    const LS_UPD_CACHE = 'rc.updCache';
    let cached = null;
    try { cached = JSON.parse(localStorage.getItem(LS_UPD_CACHE) || 'null'); } catch { cached = null; }
    try {
      // сначала latest.json (raw.githubusercontent.com); если его нет, идём через API, как раньше
      let info = null;
      try {
        const lr = await fetch(LATEST_URL + '?t=' + Math.floor(Date.now() / 600000), { cache: 'no-store' });
        if (lr.ok) {
          const lj = await lr.json();
          const b = Number(lj.build) || 0;
          const u = BT ? lj.apk : lj.exe;
          if (b && typeof u === 'string' && u.startsWith('https://')) info = { build: b, url: u };
        }
      } catch { info = null; }
      if (info) {
        if (info.build <= current) {
          if (!silent) toast('Установлена последняя версия');
          return;
        }
        if (silent && localStorage.getItem(LS_SKIP_BUILD) === String(info.build)) return;
        updateInfo = info;
        $('#updateText').textContent = `Доступна новая версия (сборка ${info.build})`;
        setUpdateBar(true);
        return;
      }
      let rel;
      if (cached && Date.now() - cached.t < 30 * 60 * 1000) {
        rel = cached.rel;
      } else {
        const r = await fetch(RELEASE_API, { headers: { Accept: 'application/vnd.github+json' } });
        if (r.status === 403 || r.status === 429) {
          if (cached && cached.rel) rel = cached.rel;
          else {
            // GitHub временно не отдаёт данные с этого адреса: без ошибки, просто попросим повторить позже
            if (!silent) toast('Проверьте обновления позже');
            return;
          }
        } else {
          if (!r.ok) throw new Error('GitHub ответил ' + r.status);
          rel = await r.json();
          try { localStorage.setItem(LS_UPD_CACHE, JSON.stringify({ t: Date.now(), rel })); } catch { /* кэш необязателен */ }
        }
      }
      const build = Number((/^build-(\d+)$/.exec(rel.tag_name || '') || [])[1]);
      const ext = BT ? '.apk' : '.exe';
      const asset = (rel.assets || []).find((a) => a.name.toLowerCase().endsWith(ext));
      if (!build || !asset || build <= current) {
        if (!silent) toast('Установлена последняя версия');
        return;
      }
      if (silent && localStorage.getItem(LS_SKIP_BUILD) === String(build)) return;
      updateInfo = { build, url: asset.browser_download_url };
      $('#updateText').textContent = `Доступна новая версия (сборка ${build})`;
      setUpdateBar(true);
    } catch (e) {
      if (!silent) toast('Не удалось проверить обновления: ' + errText(e));
    }
  }

  async function applyUpdate() {
    if (!updateInfo) return;
    // ПК (Electron): скачиваем новую версию в приложении, затем приложение перезапускается уже обновлённым
    if (!BT && window.ranvikDesktop) {
      const dsk = window.ranvikDesktop;
      const stop = dsk.onProgress((pct) => { $('#updateText').textContent = `Скачивание обновления… ${pct}%`; });
      try {
        $('#updateText').textContent = 'Скачивание обновления…';
        await dsk.downloadUpdate(updateInfo.url, updateInfo.build);
        const r = await dsk.applyUpdate();
        if (r && r.ok) {
          toast('Перезапуск с новой версией…');
        } else {
          toast(r?.error || 'Не удалось установить обновление');
          setUpdateBar(false);
        }
      } catch (e) {
        toast('Не удалось обновить: ' + errText(e));
        setUpdateBar(false);
      } finally {
        stop();
      }
      return;
    }
    // Остальное (ПК без новой версии приложения, веб): открываем файл в браузере
    if (!BT) {
      window.open(updateInfo.url, '_blank');
      return;
    }
    // Android: скачивание и системный установщик
    try {
      toast('Скачивание обновления…');
      await BT.installUpdate({ url: updateInfo.url, name: `ranvik-update-${updateInfo.build}.apk` });
    } catch (e) {
      toast(errText(e));
    }
  }

  // ============ обработчики ============
  function bindUi() {
    $('#chatSearch').oninput = () => renderSidebar();
    $('#chatSearch').oninput = () => renderSidebar();
    $('#newChat').onclick = () => { startNewChat(); closeSidebar(); $('#input').focus(); };
    $('#newChatTop').onclick = () => { startNewChat(); $('#input').focus(); };
    $('#menuBtn').onclick = () => $('#sidebar').classList.toggle('open');
    $('#openSettings').onclick = openSettings;
    $('#openMemory').onclick = () => { renderMemory(); $('#memoryDialog').showModal(); };
    $('#openLibrary').onclick = () => { renderLibrary(); $('#libDialog').showModal(); };
    $('#libClose').onclick = () => $('#libDialog').close();
    $('#libZip').onclick = () => zipLibrary();
    $('#ghLoad').onclick = async () => {
      if (!ghToken()) { toast('Сначала вставьте токен GitHub'); return; }
      try {
        const list = await ghFetch('/user/repos?per_page=100&sort=updated');
        const names = list.map((r) => r.full_name);
        $('#settingsForm').ghRepos.value = names.join('\n');
        toast(`Найдено репозиториев: ${names.length}. Нажмите «Сохранить», чтобы применить`);
      } catch (e) {
        toast('Не удалось получить список: ' + (e.message || e));
      }
    };
    $('#secSave').onclick = async () => {
      const pass = $('#secPass').value;
      if (pass.length < 8) { toast('Фраза должна быть не короче 8 символов'); return; }
      try {
        // если окно настроек открыто, шифруем то, что в полях (ещё не сохранённое), а не старые значения
        if ($('#settingsDialog').open) {
          const f = $('#settingsForm');
          const v = readForm(f);
          settings.apiKey = v.apiKey;
          settings.gigaClientId = v.gigaClientId;
          settings.gigaSecret = v.gigaSecret;
          settings.localKeys = v.localKeys;
        }
        localStorage.setItem(LS_SECRETS, JSON.stringify(await sealSecrets(pass)));
        sessionPass = pass;
        $('#secPass').value = '';
        if (auth) { toast('Ключи зашифрованы и отправлены на синхронизацию'); pushNow(); }
        else toast('Ключи зашифрованы. Отправятся на сервер после входа в аккаунт синхронизации');
      } catch (e) {
        toast('Не удалось зашифровать: ' + (e.message || e));
      }
    };
    $('#secLoad').onclick = async () => {
      const pass = $('#secPass').value;
      const blob = getSecretsBlob();
      if (!blob) { toast('На этом устройстве ещё нет ключей из синхронизации'); return; }
      try {
        const s = await openSecrets(blob, pass);
        $('#secPass').value = '';
        settings.apiKey = s.apiKey || settings.apiKey;
        settings.gigaClientId = s.gigaClientId || settings.gigaClientId;
        if (s.lk) settings.localKeys = s.lk;
        settings.gigaSecret = s.gigaSecret || settings.gigaSecret;
        if (s.gh) setGhToken(s.gh);
        sessionPass = pass;
        persistSettings({ sync: false });
        // поля в настройках могли быть открыты раньше: обновляем их, иначе «Сохранить» вернёт пустые значения
        const form = $('#settingsForm');
        form.apiKey.value = settings.apiKey;
        form.gigaClientId.value = settings.gigaClientId;
        form.gigaSecret.value = settings.gigaSecret;
        // ключи новых провайдеров тоже: иначе «Сохранить» запишет пустые поля и сотрёт загруженные ключи
        const lk = localKeysOf();
        form.kGroq.value = lk.groq || '';
        form.kOpenrouter.value = lk.openrouter || '';
        form.kCfAccount.value = lk.cloudflareAccount || '';
        form.kCfToken.value = lk.cloudflare || '';
        form.kReplicate.value = lk.replicate || '';
        showLocalKeyFields(form.provider.value);
        form.ghToken.placeholder = ghToken() ? 'сохранён на этом устройстве (введите, чтобы заменить)' : 'не задан';
        renderHeader();
        const got = [
          settings.apiKey && 'Ranvik',
          settings.gigaClientId && settings.gigaSecret && 'GigaChat',
          ghToken() && 'GitHub',
        ].filter(Boolean);
        toast(got.length ? `Ключи загружены: ${got.join(', ')}` : 'В наборе нет ключей');
      } catch {
        toast('Неверная фраза или повреждённые данные');
      }
    };
    $('#ghClear').onclick = () => {
      setGhToken('');
      $('#settingsForm').ghToken.placeholder = 'не задан';
      toast('Токен GitHub удалён с этого устройства');
    };
    $('#libDialog').addEventListener('click', (e) => {
      const tab = e.target.closest('[data-lib]');
      if (tab) { libTab = tab.dataset.lib; renderLibrary(); return; }
      const item = e.target.closest('[data-lib-open]');
      if (item) {
        const it = libItems[Number(item.dataset.libOpen)];
        if (it) openFile(it.name, it.href, it.lang);
      }
    });
    $('#memClose').onclick = () => $('#memoryDialog').close();
    $('#memAdd').onclick = () => {
      const i = $('#memText');
      addMemory(i.value.trim());
      i.value = '';
    };
    $('#memText').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); $('#memAdd').click(); }
    });
    $('#memList').onclick = (e) => {
      const b = e.target.closest('[data-mem]');
      if (!b) return;
      memory = memory.filter((m) => m.id !== b.dataset.mem);
      persistMemory();
      renderMemory();
    };

    $('#chatList').onclick = (e) => {
      const del = e.target.closest('[data-del]');
      if (del) { deleteChat(del.dataset.del); return; }
      const pinEl = e.target.closest('[data-pin]');
      if (pinEl) {
        const c = chats.find((x) => x.id === pinEl.dataset.pin);
        if (c) { c.pinned = !c.pinned; persistChats(); renderSidebar(); }
        return;
      }
      const expEl = e.target.closest('[data-exp]');
      if (expEl) {
        const c = chats.find((x) => x.id === expEl.dataset.exp);
        if (c) exportChat(c);
        return;
      }
      const open = e.target.closest('[data-id]');
      if (open) {
        setActive(open.dataset.id);
        closeSidebar();
        renderAll(true);
      }
    };

    $('#deleteChat').onclick = () => { if (activeId) deleteChat(activeId); };

    $('#modelBtn').onclick = () => openModelPicker(currentModel(), setModel);
    $('#modelSearch').addEventListener('input', renderModelOptions);
    $('#modelOptions').onclick = (e) => {
      const b = e.target.closest('[data-model]');
      if (b) pickerDone(b.dataset.model);
    };
    $('#modelUse').onclick = () => {
      const v = $('#modelCustom').value.trim();
      if (v) pickerDone(v);
    };
    $('#modelCustom').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); $('#modelUse').click(); }
    });
    $('#modelClose').onclick = () => { pickerCallback = null; $('#modelDialog').close(); };

    // Свайп влево по списку чатов закрывает его; тап по основной области тоже
    const sidebar = $('#sidebar');
    let touchX = null;
    let touchY = null;
    sidebar.addEventListener('touchstart', (e) => {
      touchX = e.touches[0].clientX;
      touchY = e.touches[0].clientY;
    }, { passive: true });
    sidebar.addEventListener('touchend', (e) => {
      if (touchX === null) return;
      const dx = e.changedTouches[0].clientX - touchX;
      const dy = e.changedTouches[0].clientY - touchY;
      touchX = null;
      if (dx < -60 && Math.abs(dy) < 50) closeSidebar();
    });
    // Свайп вправо по любой части экрана открывает список чатов.
    // Свайп, начатый внутри блока кода или файла, не считается: там прокручивается текст.
    let edgeX = null;
    let edgeY = null;
    $('.main').addEventListener('touchstart', (e) => {
      edgeX = e.target.closest('pre, .file-text') ? null : e.touches[0].clientX;
      edgeY = e.touches[0].clientY;
    }, { passive: true });
    $('.main').addEventListener('touchend', (e) => {
      if (edgeX === null) return;
      const dx = e.changedTouches[0].clientX - edgeX;
      const dy = e.changedTouches[0].clientY - edgeY;
      edgeX = null;
      if (dx > 60 && Math.abs(dy) < 50) $('#sidebar').classList.add('open');
    });
    $('.main').addEventListener('click', (e) => {
      if (e.target.closest('#menuBtn')) return;
      if (sidebar.classList.contains('open')) closeSidebar();
    });

    // ---- аккаунт
    $('#authForm').addEventListener('submit', onAuthSubmit);
    $('#authSwitch').onclick = () => setAuthMode(authMode === 'login' ? 'register' : 'login');
    $('#authSkip').onclick = () => { localStorage.setItem(LS_SKIP, '1'); showAuth(false); };
    $('#accountBtn').onclick = () => { $('#settingsDialog').close(); showAuth(true); };
    $('#syncNow').onclick = async () => {
      await pullNow();
      if (auth && !syncDirty) toast('Синхронизировано');
    };
    $('#logoutBtn').onclick = logout;
    // подтягиваем изменения с других устройств при возврате в приложение и раз в минуту
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) pullNow({ silent: true });
    });
    setInterval(() => {
      if (!document.hidden) pullNow({ silent: true });
    }, 60000);

    $('#sendBtn').onclick = send;
    $('#stopBtn').onclick = () => { if (abortCtrl) abortCtrl.abort(); };

    const input = $('#input');
    input.addEventListener('input', () => autoResize(input));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) {
        e.preventDefault();
        send();
      }
    });

    $('#fileInput').addEventListener('change', onFilesPicked);
    $('#pending').onclick = (e) => {
      const b = e.target.closest('[data-rm]');
      if (!b) return;
      pending.splice(Number(b.dataset.rm), 1);
      renderPending();
    };

    $('#replyBar').onclick = (e) => {
      const drop = e.target.closest('[data-drop]');
      if (drop) { replyDrafts.splice(Number(drop.dataset.drop), 1); renderReplyBar(); return; }
      if (!e.target.closest('[data-cancel-reply]')) return;
      replyDrafts = [];
      renderReplyBar();
    };

    // Кнопка «Ответить на выделенное»
    // Срабатываем при нажатии: выделение снимается раньше, чем пришёл бы click
    const selBtn = $('#selBtn');
    selBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (!selectedQuote || !selectedMsgId) return;
      setReplyDraft(selectedMsgId, selectedQuote);
      selBtn.hidden = true;
      const sel = window.getSelection();
      if (sel) sel.removeAllRanges();
    });
    document.addEventListener('mouseup', () => setTimeout(checkSelection, 0));
    document.addEventListener('touchend', () => setTimeout(checkSelection, 200));
    // Выделение меняется и при перетаскивании маркеров Android (без touchend) — проверяем после паузы
    document.addEventListener('selectionchange', () => {
      const sel = window.getSelection();
      if (!sel || !sel.toString().trim()) {
        selBtn.hidden = true;
        return;
      }
      checkSelection(); // кнопка появляется сразу, вместе с системным меню выделения
    });

    const sf = $('#settingsForm');
    sf.addEventListener('submit', onSettingsSubmit);
    sf.provider.addEventListener('change', () => {
      sf.dataset.provider = sf.provider.value;
      showLocalKeyFields(sf.provider.value);
      // Если текущая модель не из нового провайдера — берём первую его модель
      const list = providerModels(sf.provider.value);
      // по умолчанию — модель из настроек по умолчанию (claude-haiku-5-5), если она есть у провайдера
      if (list.length && !list.includes(sf.model.value)) {
        const mine = (settings.defaultModels || {})[sf.provider.value];
        if (mine && list.includes(mine)) sf.model.value = mine;
        else sf.model.value = list.includes(DEFAULT_SETTINGS.model) ? DEFAULT_SETTINGS.model : list[0];
      }
    });
    sf.temperature.addEventListener('input', (e) => { $('#tempVal').textContent = e.target.value; });
    $('#settingsCancel').onclick = () => $('#settingsDialog').close();
    $('#fetchModels').onclick = fetchModels;
    $('#pickModel').onclick = () => openModelPicker(sf.model.value, (v) => { sf.model.value = v; }, sf.provider.value);
    $('#transferBtn').onclick = openTransfer;
    $('#xferSave').onclick = saveTransferFile;
    $('#xferShare').onclick = shareTransferFile;
    $('#xferDirect').onclick = showPairedDevices;
    $('#xferReceive').onclick = receiveDirect;
    $('#xferCancelRecv').onclick = cancelReceive;
    $('#xferAll').onclick = () => {
      const on = $('#xferAll').dataset.on !== '1';
      $('#xferAll').dataset.on = on ? '1' : '0';
      document.querySelectorAll('#xferChats input').forEach((i) => { i.checked = on; });
    };
    $('#xferPickFile').onclick = () => $('#importFile').click();
    $('#importFile').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (file) showImportPreview(await file.text(), 'из файла');
    });
    $('#impConfirm').onclick = applyImport;
    $('#impCancel').onclick = cancelImport;
    $('#transferClose').onclick = () => { cancelReceive(); $('#transferDialog').close(); };
    $('#transferDialog').addEventListener('close', cancelReceive);
    // Кнопка «назад» на Android: закрывает последнее открытое окно или список чатов.
    // Возвращает true, если что-то закрыла; иначе приложение выполняет обычное «назад».
    window.ranvikHandleBack = () => {
      const open = [...document.querySelectorAll('dialog[open]')];
      if (open.length) { open[open.length - 1].close(); return true; }
      if ($('#sidebar').classList.contains('open')) { closeSidebar(); return true; }
      return false;
    };
    $('#checkUpdate').onclick = () => checkUpdate();
    // версия: номер сборки (проставляется при сборке), либо «локальная»
    {
      const b = Number(window.RANVIK_BUILD) || 0;
      $('#buildInfo').textContent = b ? `Версия: сборка ${b}` : 'Версия: локальная сборка';
    }
    $('#updateNow').onclick = applyUpdate;
    $('#updateLater').onclick = () => {
      if (updateInfo) localStorage.setItem(LS_SKIP_BUILD, String(updateInfo.build));
      setUpdateBar(false);
    };
    setTimeout(() => checkUpdate({ silent: true }), 3000);
    // Файлы от модели: «Открыть» показывает содержимое в приложении, «Скачать» на Android сохраняет нативно
    $('#messages').addEventListener('click', (e) => {
      const ask = e.target.closest('[data-ask]');
      if (ask) { askAnswer(ask.closest('.askcard').dataset.askKey, ask.getAttribute('data-ask')); return; }
      const askBack = e.target.closest('[data-ask-back]');
      if (askBack) {
        const st = askState.get(askBack.closest('.askcard').dataset.askKey);
        if (st) { st.i = Math.max(0, st.i - 1); renderMessages(false); }
        return;
      }
      const askSend = e.target.closest('[data-ask-send]');
      if (askSend) {
        submitAskText(askSend.closest('.askcard'));
        return;
      }
      const open = e.target.closest('[data-open]');
      if (open) {
        const a = open.parentElement.querySelector('a.dl');
        if (a) openFile(a.getAttribute('download'), a.getAttribute('href'));
        return;
      }
      const dl = e.target.closest('a.dl');
      if (dl && BT) {
        e.preventDefault();
        saveFileLink(dl.getAttribute('download'), dl.getAttribute('href'));
      }
    });
    $('#messages').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || !e.target.matches('[data-ask-input]')) return;
      e.preventDefault();
      submitAskText(e.target.closest('.askcard'));
    });
    $('#fileSave').onclick = () => { if (openedFile) saveFileLink(openedFile.name, openedFile.href); };
    $('#fileCopy').onclick = async () => {
      try {
        await navigator.clipboard.writeText($('#fileText').textContent);
        toast('Скопировано');
      } catch {
        toast('Не удалось скопировать');
      }
    };
    $('#fileClose').onclick = () => $('#fileDialog').close();
    $('#fileRun').onclick = () => {
      if (!openedFile) return;
      if (/^(python|py)$/.test(openedFile.lang)) runCode(openedFile.text, { dialog: true });
      else openPreview(openedFile.lang, openedFile.text);
    };
    $('#fileDialog').addEventListener('close', () => {
      const img = $('#fileImage');
      img.removeAttribute('src');
      $('#fileImageBox').hidden = true;
    });
    const imgBox = $('#fileImageBox');
    imgBox.addEventListener('wheel', (e) => {
      e.preventDefault();
      setImgZoom(imgView.s * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    }, { passive: false });
    imgBox.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.img-zoom')) return; // кнопки масштаба не перехватываем
      imgPointers.set(e.pointerId, e);
      imgBox.setPointerCapture(e.pointerId);
      imgDrag = { x: e.clientX, y: e.clientY };
      if (imgPointers.size === 2) imgPinch = imgDist();
    });
    imgBox.addEventListener('pointermove', (e) => {
      if (!imgPointers.has(e.pointerId)) return;
      imgPointers.set(e.pointerId, e);
      if (imgPointers.size === 2) {
        const d = imgDist();
        if (imgPinch) setImgZoom(imgView.s * d / imgPinch);
        imgPinch = d;
      } else if (imgPointers.size === 1 && imgView.s > 1) {
        imgView.x += e.clientX - imgDrag.x;
        imgView.y += e.clientY - imgDrag.y;
        applyImgView();
      }
      imgDrag = { x: e.clientX, y: e.clientY };
    });
    const imgUp = (e) => {
      imgPointers.delete(e.pointerId);
      imgPinch = 0;
      const left = [...imgPointers.values()][0];
      if (left) imgDrag = { x: left.clientX, y: left.clientY };
    };
    imgBox.addEventListener('pointerup', imgUp);
    imgBox.addEventListener('pointercancel', imgUp);
    $('#imgIn').onclick = () => setImgZoom(imgView.s * 1.25);
    $('#imgOut').onclick = () => setImgZoom(imgView.s / 1.25);
    $('#imgReset').onclick = () => setImgZoom(1);
    $('#fileFolder').onclick = async () => {
      try {
        await BT.openDownloads();
      } catch (err) {
        toast(errText(err));
      }
    };

    // Окна закрываются кликом вне их области, как и клавишей Esc.
    // detail === 0 — клик с клавиатуры (Enter/пробел), координаты у него нулевые, его пропускаем.
    document.querySelectorAll('dialog').forEach((d) => {
      d.addEventListener('click', (e) => {
        if (e.detail === 0) return;
        const r = d.getBoundingClientRect();
        const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        if (!inside) d.close();
      });
    });
    $('#modelDialog').addEventListener('close', () => { pickerCallback = null; });
    $('#webClose').onclick = () => $('#webDialog').close();
    $('#webDialog').addEventListener('close', () => {
      webPending = null;
      $('#webFrame').src = 'about:blank';
    });

    $('#messages').onclick = (e) => {
      const linkEl = e.target.closest('a[data-link]');
      if (linkEl) { e.preventDefault(); openLink(linkEl.dataset.link); return; }
      const attImg = e.target.closest('.atts img');
      if (attImg) { openFile(attImg.alt || 'image', attImg.src); return; }
      const runImg = e.target.closest('.run-img');
      if (runImg) { openFile('график.png', runImg.src); return; }
      const copyEl = e.target.closest('[data-copy]');
      if (copyEl) {
        copyText(copyEl.closest('.code').querySelector('code').textContent);
        return;
      }
      const pvEl = e.target.closest('[data-preview]');
      if (pvEl) {
        const block = pvEl.closest('.code');
        openPreview(block.dataset.lang, block.querySelector('code').textContent);
        return;
      }
      const ghAllowEl = e.target.closest('[data-gh-allow]');
      if (ghAllowEl) {
        const code = ghAllowEl.closest('.code').querySelector('code').textContent;
        const repos = [...new Set(parseGhLines(code).map((o) => o.repo).filter(Boolean))].filter((r) => !ghAllowed(r));
        (async () => {
          for (const r of repos) {
            if (!(await ghAutoAdd(r))) toast(`Токен не видит ${r}: добавьте репозиторий в доступ токена на GitHub`);
          }
          renderMessages(false);
        })();
        return;
      }
      const ghRunEl = e.target.closest('[data-gh-run]');
      if (ghRunEl) {
        runGhBlock(ghRunEl.closest('.code').querySelector('code').textContent);
        return;
      }
      const ghCancelEl = e.target.closest('[data-gh-cancel]');
      if (ghCancelEl) {
        ghDone.set(ghCancelEl.closest('.code').querySelector('code').textContent, 'cancel');
        renderMessages(false);
        return;
      }
      const runEl = e.target.closest('[data-run]');
      if (runEl) {
        runCode(runEl.closest('.code').querySelector('code').textContent);
        return;
      }
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const row = btn.closest('.msg');
      const chat = activeChat();
      if (!row || !chat) return;
      const id = row.dataset.id;
      const m = chat.messages.find((x) => x.id === id);
      if (!m) return;
      switch (btn.dataset.act) {
        case 'copy': copyText(m.content || ''); break;
        case 'reply': setReplyDraft(id, m.content); break;
        case 'regen': regenerate(id); break;
        case 'alt-prev': switchVariant(id, -1); break;
        case 'alt-next': switchVariant(id, 1); break;
        case 'edit':
          editingId = id;
          renderMessages(true);
          document.querySelector('.edit-area')?.focus();
          break;
        case 'cancel-edit':
          editingId = null;
          renderMessages(true);
          break;
        case 'save-edit': {
          const ta = row.querySelector('.edit-area');
          saveEdit(id, ta ? ta.value : m.content);
          break;
        }
        case 'save-ai': {
          const ta = row.querySelector('.edit-area');
          const text = ta ? ta.value.trim() : m.content;
          if (!text) { toast('Сообщение не может быть пустым'); break; }
          // старый текст сохраняем как вариант, правка становится новым вариантом (стрелки ‹ › переключают)
          const hist = (m.variants || []).slice();
          hist[m.vi || 0] = variantSnap(m);
          hist.push({ content: text, model: m.model, error: undefined, stopped: undefined, edited: true });
          m.variants = hist;
          m.vi = hist.length - 1;
          m.content = text;
          m.edited = true;
          editingId = null;
          persistChats();
          renderAll(true);
          break;
        }
        case 'del':
          if (busy) break;
          openDeleteDialog(id);
          break;
        default:
          break;
      }
    };

    window.addEventListener('unhandledrejection', (e) => {
      toast('Ошибка: ' + (e.reason?.message || e.reason));
    });
  }

  // ============ аккаунт и синхронизация между устройствами ============
  // Сервер хранит последнюю версию чатов пользователя. Секреты (API-ключи) на сервер не уходят.
  let auth = null;          // { server, token, username } или null
  let syncTimer = null;
  let syncDirty = false;    // есть локальные изменения, которые не отправлены
  let syncing = false;
  let authMode = 'login';

  function loadAuth() {
    try {
      return JSON.parse(localStorage.getItem(LS_AUTH) || 'null');
    } catch {
      return null;
    }
  }

  async function api(server, path, { method = 'GET', body, token } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    let res;
    try {
      res = await fetch(server.replace(/\/+$/, '') + '/api' + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new Error('нет связи с сервером');
    }
    let data = {};
    try { data = await res.json(); } catch { /* пустой ответ */ }
    if (!res.ok) {
      const err = new Error(data.error || `ошибка ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function syncPayload() {
    const { apiKey, gigaSecret, gigaClientId, localKeys, ...safeSettings } = settings; // секреты на сервер не отправляем
    return { chats, memory, settings: safeSettings, vault, secretsEnc: getSecretsBlob() };
  }

  // Применить данные с сервера локально (без обратной отправки)
  function applyServer(r) {
    const p = r.payload || {};
    if (p.secretsEnc && typeof p.secretsEnc === 'object') {
      try { localStorage.setItem(LS_SECRETS, JSON.stringify(p.secretsEnc)); } catch { /* нет места — ничего страшного */ }
      if (!settings.apiKey && !settings.gigaSecret && !ghToken()) {
        toast('Введите фразу в настройках, чтобы загрузить ключи на этом устройстве');
      }
    }
    chats = Array.isArray(p.chats) ? p.chats : [];
    // память объединяем, а не заменяем: иначе записи, сделанные на этом устройстве после последней синхронизации, пропадают
    if (Array.isArray(p.memory)) {
      const have = new Set(memory.map((m) => m.id));
      for (const m of p.memory) if (m && m.id && !have.has(m.id)) memory.push(m);
    }
    if (p.vault && typeof p.vault === 'object') {
      vault = mergeVault(vault, p.vault);
      kvSet('vault', vault).catch(() => {});
    }
    for (const c of chats) {
      for (const m of c.messages || []) if (!m.id) m.id = uid();
    }
    if (p.settings) {
      settings = {
        ...structuredClone(DEFAULT_SETTINGS),
        ...settings,
        ...p.settings,
        apiKey: settings.apiKey,
        localKeys: settings.localKeys,
        gigaClientId: settings.gigaClientId,
        gigaSecret: settings.gigaSecret,
      };
      settings.modelLists = {
        ...structuredClone(DEFAULT_SETTINGS.modelLists),
        ...(p.settings.modelLists || {}),
      };
      persistSettings({ sync: false });
    }
    kvSet('chats', chats).catch(() => {});
    kvSet('memory', memory).catch(() => {});
    if (activeId && !chats.some((c) => c.id === activeId)) setActive(null);
    renderAll(true);
    renderMemory();
  }

  async function pushNow() {
    if (!auth) return;
    if (syncing) {
      syncDirty = true;
      return;
    }
    syncing = true;
    try {
      const r = await api(auth.server, '/data', {
        method: 'PUT', token: auth.token, body: { payload: syncPayload() },
      });
      localStorage.setItem(LS_SYNCED, String(r.updatedAt));
      syncDirty = false;
    } catch (e) {
      if (e.status === 401) {
        sessionExpired();
        return;
      }
      syncDirty = true;
      toast('Синхронизация не удалась: ' + e.message + '. Данные сохранены на устройстве.');
    } finally {
      syncing = false;
    }
  }

  // Отложенная отправка: после паузы в изменениях или повторно через 30 с при ошибке
  function scheduleSync(delay = 2000) {
    if (!auth) return;
    syncDirty = true;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      await pushNow();
      if (syncDirty && auth) scheduleSync(30000);
    }, delay);
  }

  // Получить данные с сервера, если там новее. Пока есть неотправленные изменения — сначала отправляем их.
  async function pullNow({ silent = false } = {}) {
    if (!auth || busy || editingId) return;
    if (syncDirty) {
      await pushNow();
      if (syncDirty) return;
    }
    try {
      const r = await api(auth.server, '/data', { token: auth.token });
      const localSynced = Number(localStorage.getItem(LS_SYNCED) || 0);
      if (r.payload && r.updatedAt > localSynced) {
        applyServer(r);
        localStorage.setItem(LS_SYNCED, String(r.updatedAt));
        if (!silent) toast('Чаты обновлены с сервера');
      }
    } catch (e) {
      if (e.status === 401) {
        sessionExpired();
      } else if (!silent) {
        toast('Нет связи с сервером');
      }
    }
  }

  // Первый вход: решаем, что делать с данными на устройстве и на сервере
  async function afterLogin() {
    const r = await api(auth.server, '/data', { token: auth.token });
    const hasLocal = chats.length > 0 || memory.length > 0;
    if (r.payload && hasLocal) {
      const useServer = confirm(
        'На сервере уже есть чаты.\n\n' +
        'ОК — заменить чаты на этом устройстве данными с сервера.\n' +
        'Отмена — загрузить чаты с этого устройства на сервер (старые данные на сервере будут перезаписаны).'
      );
      if (useServer) {
        applyServer(r);
        localStorage.setItem(LS_SYNCED, String(r.updatedAt));
      } else {
        await pushNow();
      }
    } else if (r.payload) {
      applyServer(r);
      localStorage.setItem(LS_SYNCED, String(r.updatedAt));
    } else {
      await pushNow();
    }
  }

  async function authenticate(mode, server, username, password) {
    const srv = server.replace(/\/+$/, '');
    const data = await api(srv, mode === 'register' ? '/register' : '/login', {
      method: 'POST', body: { username, password },
    });
    auth = { server: srv, token: data.token, username: data.username };
    localStorage.setItem(LS_AUTH, JSON.stringify(auth));
    localStorage.setItem(LS_SERVER, srv);
    localStorage.removeItem(LS_SYNCED);
    localStorage.removeItem(LS_SKIP);
  }

  // Сервер не узнал сохранённый вход: выходим и открываем экран входа с объяснением
  function sessionExpired() {
    logoutLocal();
    showAuth(true);
    $('#authError').textContent = 'Сессия на сервере истекла или сервер не узнал ваш вход. Войдите снова.';
    $('#authError').hidden = false;
  }

  function logoutLocal() {
    auth = null;
    clearTimeout(syncTimer);
    syncDirty = false;
    localStorage.removeItem(LS_AUTH);
    localStorage.removeItem(LS_SYNCED);
    renderAccount();
  }

  async function logout() {
    if (syncDirty) await pushNow();
    if (auth) {
      try {
        await api(auth.server, '/logout', { method: 'POST', token: auth.token });
      } catch { /* сервер недоступен — выходим локально */ }
    }
    logoutLocal();
    toast('Вы вышли. Данные остались на этом устройстве.');
  }

  function renderAccount() {
    const info = $('#accountInfo');
    if (!info) return;
    info.textContent = auth
      ? `Аккаунт: ${auth.username} · сервер ${auth.server}`
      : 'Вход не выполнен. Чаты хранятся только на этом устройстве.';
    $('#accountBtn').textContent = auth ? 'Сменить аккаунт' : 'Войти или зарегистрироваться';
    $('#syncNow').hidden = !auth;
    $('#logoutBtn').hidden = !auth;
  }

  function setAuthMode(mode) {
    authMode = mode;
    const reg = mode === 'register';
    $('#authTitle').textContent = reg ? 'Регистрация' : 'Вход';
    $('#authSubmit').textContent = reg ? 'Создать аккаунт' : 'Войти';
    $('#authSwitch').textContent = reg ? 'Уже есть аккаунт? Войти' : 'Нет аккаунта? Регистрация';
    $('#authPassword').setAttribute('autocomplete', reg ? 'new-password' : 'current-password');
  }

  function showAuth(show) {
    $('#authScreen').hidden = !show;
    if (!show) return;
    $('#authServer').value = auth?.server || localStorage.getItem(LS_SERVER) || SYNC_DEFAULT_URL;
    $('#authUsername').value = '';
    $('#authPassword').value = '';
    $('#authError').hidden = true;
    setAuthMode('login');
  }

  async function onAuthSubmit(e) {
    e.preventDefault();
    const server = $('#authServer').value.trim();
    const username = $('#authUsername').value.trim();
    const password = $('#authPassword').value;
    const err = $('#authError');
    err.hidden = true;
    if (!/^https?:\/\//i.test(server)) {
      err.textContent = 'Укажите адрес сервера, например https://chat.example.com';
      err.hidden = false;
      return;
    }
    const btn = $('#authSubmit');
    btn.disabled = true;
    try {
      await authenticate(authMode, server, username, password);
      await afterLogin();
      $('#authScreen').hidden = true;
      $('#authPassword').value = '';
      renderAccount();
      renderAll(true);
      toast('Вы вошли как ' + auth.username);
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  }

  // ============ запуск ============
  async function init() {
    bindUi();
    // установщики обновлений удаляем при следующем запуске (Android не сообщает, когда установка закончилась)
    if (BT) BT.cleanupUpdates().catch(() => {});
    try {
      const stored = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}');
      settings = { ...structuredClone(DEFAULT_SETTINGS), ...stored };
      settings.modelLists = { ...structuredClone(DEFAULT_SETTINGS.modelLists), ...(stored.modelLists || {}) };
      // миграция: раньше список моделей хранился одним полем
      if (Array.isArray(stored.modelList) && stored.modelList.length) {
        settings.modelLists.ranvik = stored.modelList;
      }
    } catch {
      settings = structuredClone(DEFAULT_SETTINGS);
    }
    try {
      chats = (await kvGet('chats')) || [];
      memory = (await kvGet('memory')) || [];
      vault = normalizeVault(await kvGet('vault'));
    } catch {
      chats = [];
      memory = [];
      toast('Не удалось открыть хранилище истории');
    }
    // у старых сообщений могло не быть id
    for (const c of chats) {
      for (const m of c.messages) if (!m.id) m.id = uid();
    }
    // При входе всегда пустой экран нового чата; прошлый чат остаётся в списке
    setActive(null);
    renderAll(true);
    renderMemory();
    auth = loadAuth();
    renderAccount();
    if (auth) {
      pullNow({ silent: true });
    } else if (!localStorage.getItem(LS_SKIP)) {
      showAuth(true);
    }
    if (!hasCredentials()) toast('Добавьте ключ API в настройках, чтобы начать');
  }

  init();
})();
