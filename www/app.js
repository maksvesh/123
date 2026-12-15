(() => {
  'use strict';

  // ============ константы ============
  const DEFAULT_SETTINGS = {
    baseUrl: 'https://api.ranvik.ru/v1',
    apiKey: '',
    model: 'claude-haiku-5-5',
    system: 'Ты полезный ассистент. Отвечай на языке пользователя.',
    temperature: 0.7,
    stream: true,
    useMemory: true,
    modelList: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'deepseek-v4-pro', 'deepseek-flash'],
  };
  const MAX_TEXT_CHARS = 200000;
  const MAX_IMAGE_SIDE = 1600;
  const MAX_FILE_BYTES = 10 * 1024 * 1024;
  const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|yaml|yml|ini|toml|log|html?|css|js|mjs|ts|jsx|tsx|py|java|kt|c|h|cpp|hpp|cs|go|rs|rb|php|sql|sh|bat|ps1|dart|swift|vue)$/i;
  const LS_SETTINGS = 'rc.settings';
  const LS_ACTIVE = 'rc.active';

  // ============ утилиты ============
  const $ = (sel) => document.querySelector(sel);
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
  const fmtDate = (t) => new Date(t).toLocaleString('ru-RU', {
    day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
  });

  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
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

  function download(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);
  }

  // ============ хранилище ============
  // Чаты и память лежат в IndexedDB (в localStorage мало места под картинки).
  // Настройки — в localStorage (небольшие).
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
  let settings = { ...DEFAULT_SETTINGS };
  let chats = [];
  let memory = [];
  let activeId = null;
  let pending = [];      // вложения, ещё не отправленные
  let busy = false;
  let abortCtrl = null;
  let renderQueued = false;

  function persistChats() {
    kvSet('chats', chats).catch(() => toast('Не удалось сохранить историю. Проверьте место на устройстве.'));
  }
  function persistMemory() {
    kvSet('memory', memory).catch(() => toast('Не удалось сохранить память.'));
  }
  function persistSettings() {
    try {
      localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
    } catch {
      toast('Не удалось сохранить настройки.');
    }
  }

  const activeChat = () => chats.find((c) => c.id === activeId) || null;
  function setActive(id) {
    activeId = id;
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
    persistSettings();
    const c = activeChat();
    if (c) {
      c.model = value;
      persistChats();
    }
    renderHeader();
  }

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
  }

  function renderHeader() {
    const c = activeChat();
    $('#chatTitle').textContent = c ? c.title : '';
    $('#modelBtn').textContent = currentModel();
  }

  function renderSidebar() {
    const list = $('#chatList');
    const sorted = [...chats].sort((a, b) => b.updatedAt - a.updatedAt);
    if (!sorted.length) {
      list.innerHTML = '<div class="hint pad">Чатов пока нет</div>';
      return;
    }
    list.innerHTML = sorted.map((c) => `
      <div class="chat-item${c.id === activeId ? ' active' : ''}">
        <button class="chat-open" data-id="${esc(c.id)}">
          <span class="t">${esc(c.title)}</span>
          <span class="d">${fmtDate(c.updatedAt)}</span>
        </button>
        <button class="chat-del" data-del="${esc(c.id)}" title="Удалить">×</button>
      </div>`).join('');
  }

  // ============ выбор модели (окно со всем списком и поиском) ============
  let pickerCallback = null;
  let pickerCurrent = '';

  function openModelPicker(current, callback) {
    pickerCallback = callback;
    pickerCurrent = current || '';
    $('#modelSearch').value = '';
    $('#modelCustom').value = '';
    renderModelOptions();
    $('#modelDialog').showModal();
  }

  function renderModelOptions() {
    const q = $('#modelSearch').value.trim().toLowerCase();
    const all = settings.modelList;
    const list = q ? all.filter((id) => id.toLowerCase().includes(q)) : all;
    $('#modelCount').textContent = `Показано ${list.length} из ${all.length}`;
    $('#modelOptions').innerHTML = list.length
      ? list.map((id) => `<li><button data-model="${esc(id)}" class="${id === pickerCurrent ? 'current' : ''}">${esc(id)}</button></li>`).join('')
      : '<li class="hint pad">Ничего не найдено. Введите название ниже.</li>';
  }

  function pickerDone(value) {
    const cb = pickerCallback;
    pickerCallback = null;
    $('#modelDialog').close();
    if (cb) cb(value);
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
    chat.messages.forEach((m, i) => box.appendChild(messageEl(m, i, i === lastIdx)));
    if (force || nearBottom) box.scrollTop = box.scrollHeight;
  }

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      renderMessages(false);
    });
  }

  function messageEl(m, i, isLast) {
    const el = document.createElement('div');
    el.className = 'msg ' + m.role;
    el.dataset.index = i;
    let html = '';

    if (m.attachments && m.attachments.length) {
      html += '<div class="atts">' + m.attachments.map((a) => (
        a.kind === 'image'
          ? `<img src="${a.dataUrl}" alt="${esc(a.name)}">`
          : `<span class="chip">📄 ${esc(a.name)}</span>`
      )).join('') + '</div>';
    }

    if (m.role === 'user') {
      html += `<div class="text">${esc(m.content).replace(/\n/g, '<br>')}</div>`;
    } else {
      html += `<div class="meta">${esc(m.model || '')}</div>`;
      if (m.content) {
        html += `<div class="text md">${renderMarkdown(m.content)}</div>`;
      } else if (busy && isLast && !m.error && !m.stopped) {
        html += '<div class="text typing"><span></span><span></span><span></span></div>';
      }
      if (m.stopped) html += '<div class="hint">Остановлено</div>';
      if (m.error) html += `<div class="err">⚠ ${esc(m.error)}</div>`;
    }

    const actions = [];
    if (m.role === 'assistant' && isLast && !busy) actions.push('<button data-act="retry">Повторить</button>');
    actions.push('<button data-act="copy">Копировать</button>');
    actions.push('<button data-act="del">Удалить</button>');
    html += `<div class="actions-row">${actions.join('')}</div>`;

    el.innerHTML = html;
    return el;
  }

  function renderPending() {
    const box = $('#pending');
    box.innerHTML = pending.map((a, i) => `
      <span class="chip">${a.kind === 'image' ? '🖼' : '📄'} ${esc(a.name)}
        <button data-rm="${i}" title="Убрать">×</button>
      </span>`).join('');
    box.hidden = !pending.length;
  }

  function renderMemory() {
    const ul = $('#memList');
    ul.innerHTML = memory.length
      ? memory.map((m) => `<li><span>${esc(m.text)}</span><button class="small ghost" data-mem="${esc(m.id)}">Удалить</button></li>`).join('')
      : '<li class="hint">Память пока пуста</li>';
  }

  // ============ markdown (безопасный: всё экранируется) ============
  function inline(s) {
    const codes = [];
    let out = esc(s).replace(/`([^`\n]+)`/g, (_, c) => {
      codes.push(c);
      return `\u0000${codes.length - 1}\u0000`;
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
    for (const raw of lines) {
      const line = raw.trimEnd();
      let m;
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

  function codeBlock(lang, code) {
    return `<div class="code">
      <div class="code-head"><span>${esc(lang || 'code')}</span><button data-copy>Копировать</button></div>
      <pre><code>${esc(code)}</code></pre>
    </div>`;
  }

  function renderMarkdown(src) {
    let html = '';
    const re = /```([\w+.#-]*)[ \t]*\n?([\s\S]*?)```/g;
    let last = 0;
    let m;
    while ((m = re.exec(src))) {
      html += textBlock(src.slice(last, m.index));
      html += codeBlock(m[1], m[2].replace(/\n$/, ''));
      last = re.lastIndex;
    }
    const rest = src.slice(last);
    const open = rest.indexOf('```');
    if (open !== -1) {
      // незакрытый блок кода (ответ ещё печатается)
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

  async function readAttachment(file) {
    if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name}: больше 10 МБ`);
    if (file.type.startsWith('image/')) {
      return { kind: 'image', name: file.name, dataUrl: await fileToImageDataUrl(file) };
    }
    if (file.type.startsWith('text/') || TEXT_EXT.test(file.name)) {
      let text = await file.text();
      if (text.length > MAX_TEXT_CHARS) text = text.slice(0, MAX_TEXT_CHARS) + '\n[…файл обрезан]';
      return { kind: 'text', name: file.name, text };
    }
    return { kind: 'file', name: file.name, mime: file.type || 'application/octet-stream' };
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
  function toApi(m) {
    if (m.role === 'assistant') return { role: 'assistant', content: m.content };
    let text = m.content || '';
    const images = [];
    for (const a of m.attachments || []) {
      if (a.kind === 'image') images.push(a);
      else if (a.kind === 'text') text += `\n\n[Файл: ${a.name}]\n${a.text}`;
      else text += `\n\n[Прикреплён файл ${a.name} (${a.mime}). Содержимое не передано: модель принимает только текст и изображения.]`;
    }
    text = text.trim();
    if (!images.length) return { role: 'user', content: text };
    const parts = [];
    if (text) parts.push({ type: 'text', text });
    for (const img of images) parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
    return { role: 'user', content: parts };
  }

  function buildPayload(chat, upTo) {
    const messages = [];
    let system = (settings.system || '').trim();
    if (settings.useMemory && memory.length) {
      system += (system ? '\n\n' : '') +
        'Важные сведения, которые пользователь попросил запомнить:\n' +
        memory.map((m) => '- ' + m.text).join('\n');
    }
    if (system) messages.push({ role: 'system', content: system });
    for (const m of chat.messages) {
      if (m === upTo) break;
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
    } catch { /* тело не прочитано — не страшно */ }
    const hints = {
      401: 'неверный API-ключ',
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
        // сервер вернул обычный JSON вместо потока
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

  async function complete(body, signal, onDelta) {
    const url = settings.baseUrl.trim().replace(/\/+$/, '') + '/chat/completions';
    const res = await fetch(url, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + settings.apiKey.trim(),
      },
      body: JSON.stringify({ ...body, stream: settings.stream }),
    });
    if (!res.ok) throw await httpError(res);

    if (!settings.stream) {
      const j = await res.json();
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
      // нативный HTTP-клиент (Capacitor) отдаёт ответ целиком
      parser.push(await res.text());
    }
    return parser.end();
  }

  async function generate(chat, assistant) {
    setBusy(true);
    renderMessages(true);
    const ctrl = new AbortController();
    abortCtrl = ctrl;
    const body = buildPayload(chat, assistant);
    // Остановка работает даже если нижележащий клиент не поддерживает отмену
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
    } catch (e) {
      if (e.name === 'AbortError') assistant.stopped = true;
      else assistant.error = e.message || String(e);
    } finally {
      abortCtrl = null;
      chat.updatedAt = Date.now();
      persistChats();
      setBusy(false);
      renderAll(true);
    }
  }

  function setBusy(v) {
    busy = v;
    $('#sendBtn').hidden = v;
    $('#stopBtn').hidden = !v;
  }

  // ============ действия пользователя ============
  async function send() {
    if (busy) return;
    const input = $('#input');
    const text = input.value.trim();
    if (!text && !pending.length) return;

    if (/^\/запомни\s+/i.test(text)) {
      addMemory(text.replace(/^\/запомни\s+/i, '').trim());
      input.value = '';
      autoResize(input);
      return;
    }
    if (!settings.apiKey.trim()) {
      toast('Укажите API-ключ в настройках');
      openSettings();
      return;
    }

    const chat = activeChat() || newChat();
    const attachments = pending;
    pending = [];
    chat.model = currentModel();
    chat.messages.push({ role: 'user', content: text, attachments, ts: Date.now() });
    if (chat.title === 'Новый чат') {
      chat.title = (text || attachments[0]?.name || 'Чат').slice(0, 60);
    }
    const assistant = { role: 'assistant', content: '', model: chat.model, ts: Date.now() };
    chat.messages.push(assistant);
    chat.updatedAt = Date.now();

    input.value = '';
    autoResize(input);
    renderPending();
    persistChats();
    renderAll(true);
    await generate(chat, assistant);
  }

  function retry() {
    const chat = activeChat();
    if (busy || !chat) return;
    const last = chat.messages[chat.messages.length - 1];
    if (!last || last.role !== 'assistant') return;
    chat.messages.pop();
    chat.model = currentModel();
    const assistant = { role: 'assistant', content: '', model: chat.model, ts: Date.now() };
    chat.messages.push(assistant);
    persistChats();
    renderAll(true);
    generate(chat, assistant);
  }

  function autoResize(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 220) + 'px';
  }

  function closeSidebar() {
    $('#sidebar').classList.remove('open');
  }

  // ============ настройки ============
  function openSettings() {
    const f = $('#settingsForm');
    f.baseUrl.value = settings.baseUrl;
    f.apiKey.value = settings.apiKey;
    f.model.value = settings.model;
    f.system.value = settings.system;
    f.temperature.value = settings.temperature;
    f.stream.checked = !!settings.stream;
    f.useMemory.checked = !!settings.useMemory;
    $('#tempVal').textContent = settings.temperature;
    $('#fetchStatus').textContent = '';
    $('#settingsDialog').showModal();
  }

  function onSettingsSubmit(e) {
    e.preventDefault();
    const f = e.currentTarget;
    settings.baseUrl = f.baseUrl.value.trim() || DEFAULT_SETTINGS.baseUrl;
    settings.apiKey = f.apiKey.value.trim();
    settings.model = f.model.value.trim() || DEFAULT_SETTINGS.model;
    settings.system = f.system.value;
    settings.temperature = Number(f.temperature.value);
    settings.stream = f.stream.checked;
    settings.useMemory = f.useMemory.checked;
    persistSettings();
    $('#settingsDialog').close();
    renderAll(true);
    toast('Настройки сохранены');
  }

  async function fetchModels() {
    const f = $('#settingsForm');
    const base = (f.baseUrl.value.trim() || DEFAULT_SETTINGS.baseUrl).replace(/\/+$/, '');
    const key = f.apiKey.value.trim();
    const status = $('#fetchStatus');
    status.textContent = 'Загрузка…';
    try {
      const res = await fetch(base + '/models', { headers: { Authorization: 'Bearer ' + key } });
      if (!res.ok) throw await httpError(res);
      const j = await res.json();
      const ids = (j.data || []).map((m) => m.id).filter(Boolean);
      if (!ids.length) throw new Error('список пуст');
      settings.modelList = ids.sort();
      persistSettings();
      status.textContent = `Загружено моделей: ${ids.length}`;
    } catch (e) {
      status.textContent = 'Список не получен (' + e.message + '). Введите название модели вручную.';
    }
  }

  function exportData() {
    const { apiKey, ...safeSettings } = settings; // ключ в бэкап не попадает
    const stamp = new Date().toISOString().slice(0, 10);
    download(`ranvik-chat-backup-${stamp}.json`, JSON.stringify({
      version: 1, settings: safeSettings, chats, memory,
    }, null, 2));
  }

  async function importData(e) {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!Array.isArray(data.chats)) throw new Error('неверный формат файла');
      if (!confirm('Импорт заменит текущие чаты и память. Продолжить?')) return;
      chats = data.chats;
      memory = Array.isArray(data.memory) ? data.memory : [];
      if (data.settings) {
        const { apiKey, ...rest } = data.settings; // ключ из файла не берём
        settings = { ...settings, ...rest };
      }
      setActive(chats[0]?.id || null);
      persistChats();
      persistMemory();
      persistSettings();
      renderAll(true);
      renderMemory();
      toast('Данные импортированы');
    } catch (err) {
      toast('Импорт не удался: ' + err.message);
    }
  }

  // ============ обработчики ============
  function bindUi() {
    $('#newChat').onclick = () => { newChat(); closeSidebar(); $('#input').focus(); };
    $('#menuBtn').onclick = () => $('#sidebar').classList.toggle('open');
    $('#openSettings').onclick = openSettings;
    $('#openMemory').onclick = () => { renderMemory(); $('#memoryDialog').showModal(); };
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
    $('.main').addEventListener('click', (e) => {
      if (e.target.closest('#menuBtn')) return;
      if (sidebar.classList.contains('open')) closeSidebar();
    });

    $('#sendBtn').onclick = send;
    $('#stopBtn').onclick = () => { if (abortCtrl) abortCtrl.abort(); };

    const input = $('#input');
    input.addEventListener('input', () => autoResize(input));
    input.addEventListener('keydown', (e) => {
      // Enter отправляет на ПК; на телефоне Enter — перенос строки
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

    const sf = $('#settingsForm');
    sf.addEventListener('submit', onSettingsSubmit);
    sf.temperature.addEventListener('input', (e) => { $('#tempVal').textContent = e.target.value; });
    $('#settingsCancel').onclick = () => $('#settingsDialog').close();
    $('#fetchModels').onclick = fetchModels;
    $('#pickModel').onclick = () => openModelPicker(sf.model.value, (v) => { sf.model.value = v; });
    $('#exportBtn').onclick = exportData;
    $('#importBtn').onclick = () => $('#importFile').click();
    $('#importFile').addEventListener('change', importData);

    $('#messages').onclick = (e) => {
      const code = e.target.closest('[data-copy]');
      if (code) {
        copyText(code.closest('.code').querySelector('code').textContent);
        return;
      }
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const chat = activeChat();
      const row = btn.closest('.msg');
      if (!chat || !row) return;
      const idx = Number(row.dataset.index);
      const m = chat.messages[idx];
      const act = btn.dataset.act;
      if (act === 'copy' && m) copyText(m.content || '');
      if (act === 'del' && m && !busy) {
        chat.messages.splice(idx, 1);
        persistChats();
        renderAll(true);
      }
      if (act === 'retry') retry();
    };

    window.addEventListener('unhandledrejection', (e) => {
      toast('Ошибка: ' + (e.reason?.message || e.reason));
    });
  }

  // ============ запуск ============
  async function init() {
    bindUi();
    try {
      settings = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}') };
    } catch {
      settings = { ...DEFAULT_SETTINGS };
    }
    try {
      chats = (await kvGet('chats')) || [];
      memory = (await kvGet('memory')) || [];
    } catch {
      chats = [];
      memory = [];
      toast('Не удалось открыть хранилище истории');
    }
    const saved = localStorage.getItem(LS_ACTIVE);
    setActive(chats.some((c) => c.id === saved) ? saved : (chats[0]?.id || null));
    renderAll(true);
    renderMemory();
    if (!settings.apiKey) toast('Добавьте API-ключ в настройках, чтобы начать');
  }

  init();
})();
