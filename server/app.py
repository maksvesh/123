"""Ranvik Chat: регистрация, вход и синхронизация чатов между устройствами.

Только стандартная библиотека Python. Один файл, одна точка входа `application` (WSGI),
поэтому работает на PythonAnywhere и локально (python server/app.py).

Переменные окружения:
  DATA_FILE  путь к файлу базы (по умолчанию server/data/db.json)
  PORT       порт для локального запуска (по умолчанию 8787)
"""
import base64
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import ssl
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import uuid

DATA_FILE = os.environ.get('DATA_FILE') or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), 'data', 'db.json')
MAX_BODY = 60 * 1024 * 1024          # чаты могут содержать фото
SESSION_MS = 90 * 24 * 3600 * 1000   # сессия живёт 90 дней
AUTH_WINDOW_S = 15 * 60
AUTH_MAX_ATTEMPTS = 30
USERNAME_RE = re.compile(r'[\w.\-]{3,32}')
CORS = [
    ('Access-Control-Allow-Origin', '*'),
    ('Access-Control-Allow-Headers', 'Authorization, Content-Type'),
    ('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS'),
]
REASONS = {200: 'OK', 204: 'No Content', 400: 'Bad Request', 401: 'Unauthorized',
           404: 'Not Found', 409: 'Conflict', 413: 'Payload Too Large',
           429: 'Too Many Requests', 500: 'Internal Server Error'}


class HttpError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------- хранилище: один JSON-файл, запись атомарная ----------
# Все запросы обрабатываются под одной блокировкой. Это безопасно для одного процесса,
# на бесплатном PythonAnywhere он один.
_lock = threading.Lock()

# ---------- модель: ключи провайдеров лежат только на сервере (файл .env рядом с app.py, вне git) ----------
HERE = os.path.dirname(os.path.abspath(__file__))
ENV_FILE = os.path.join(HERE, '.env')
GIGA_CA = os.path.join(HERE, 'certs', 'russian_trusted_root_ca.crt')
RANVIK_URL = 'https://api.ranvik.ru/v1/chat/completions'
GIGA_OAUTH_URL = 'https://ngw.devices.sberbank.ru:9443/api/v2/oauth'
GIGA_CHAT_URL = 'https://gigachat.devices.sberbank.ru/api/v1/chat/completions'
MODEL_TIMEOUT = 180
_giga = {'token': '', 'exp': 0.0}
_giga_lock = threading.Lock()


def _load_env():
    try:
        with open(ENV_FILE, encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                k, v = line.split('=', 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    except OSError:
        pass


_load_env()


def _giga_ctx():
    ctx = ssl.create_default_context()
    if os.path.exists(GIGA_CA):
        ctx.load_verify_locations(GIGA_CA)  # корневой сертификат Минцифры: без него Сбер не принимает TLS
    return ctx


def _post(url, data, headers, ctx=None):
    req = urllib.request.Request(url, data=data, headers=headers, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=MODEL_TIMEOUT, context=ctx) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def _giga_access():
    with _giga_lock:
        if _giga['token'] and time.time() < _giga['exp'] - 60:
            return _giga['token']
        cid = os.environ.get('GIGA_CLIENT_ID', '')
        sec = os.environ.get('GIGA_SECRET', '')
        if not cid or not sec:
            raise HttpError(503, 'на сервере не заданы ключи GigaChat')
        basic = base64.b64encode(f'{cid}:{sec}'.encode()).decode()
        body = urllib.parse.urlencode({'scope': os.environ.get('GIGA_SCOPE', 'GIGACHAT_API_PERS')}).encode()
        status, raw = _post(GIGA_OAUTH_URL, body, {
            'Authorization': 'Basic ' + basic, 'RqUID': str(uuid.uuid4()),
            'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json',
        }, _giga_ctx())
        if status != 200:
            raise HttpError(502, 'GigaChat не выдал токен (код %s)' % status)
        j = json.loads(raw.decode('utf-8'))
        _giga['token'] = j['access_token']
        _giga['exp'] = float(j.get('expires_at', 0)) / 1000 or time.time() + 1500
        return _giga['token']


# Провайдеры с ключом из .env. OpenAI-совместимые ходят одинаково; Replicate — свой API.
OPENAI_LIKE = {
    'ranvik': (lambda: RANVIK_URL, 'RANVIK_API_KEY'),
    'groq': (lambda: 'https://api.groq.com/openai/v1/chat/completions', 'GROQ_API_KEY'),
    'openrouter': (lambda: 'https://openrouter.ai/api/v1/chat/completions', 'OPENROUTER_API_KEY'),
    'cloudflare': (lambda: 'https://api.cloudflare.com/client/v4/accounts/%s/ai/v1/chat/completions'
                   % os.environ.get('CLOUDFLARE_ACCOUNT_ID', ''), 'CLOUDFLARE_API_TOKEN'),
}
REPLICATE_KEY = 'REPLICATE_API_TOKEN'
PROVIDER_KEYS = {'ranvik': 'RANVIK_API_KEY', 'groq': 'GROQ_API_KEY', 'openrouter': 'OPENROUTER_API_KEY',
                 'cloudflare': 'CLOUDFLARE_API_TOKEN', 'replicate': REPLICATE_KEY}


def _replicate_call(payload):
    token = os.environ.get(REPLICATE_KEY, '')
    if not token:
        raise HttpError(503, 'на сервере не задан ключ Replicate')
    model = str(payload.get('model') or '')
    if not re.fullmatch(r'[\w.-]+/[\w.-]+', model):
        raise HttpError(400, 'для Replicate модель указывается как owner/name')
    # Replicate принимает одну строку: собираем диалог текстом
    lines = []
    for m in payload.get('messages') or []:
        content = m.get('content') if isinstance(m.get('content'), str) else json.dumps(m.get('content'), ensure_ascii=False)
        tag = {'system': 'System', 'assistant': 'Assistant'}.get(m.get('role'), 'User')
        lines.append(f'{tag}: {content}')
    lines.append('Assistant:')
    inp = {'prompt': '\n\n'.join(lines), 'max_tokens': int(payload.get('max_tokens') or 1024)}
    if payload.get('temperature') is not None:
        inp['temperature'] = float(payload['temperature'])
    headers = {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'Prefer': 'wait=120'}
    status, raw = _post(f'https://api.replicate.com/v1/models/{model}/predictions',
                        json.dumps({'input': inp}).encode(), headers)
    obj = json.loads(raw.decode('utf-8') or '{}') if raw else {}
    # если не успел за 120 секунд — опрашиваем предсказание
    for _ in range(60):
        if status >= 300 or obj.get('status') in ('succeeded', 'failed', 'canceled') or not obj.get('urls'):
            break
        time.sleep(2)
        req = urllib.request.Request(obj['urls']['get'], headers={'Authorization': 'Bearer ' + token})
        with urllib.request.urlopen(req, timeout=MODEL_TIMEOUT) as r:
            obj = json.loads(r.read().decode('utf-8'))
    if status >= 300 or obj.get('status') != 'succeeded':
        err = obj.get('error') or obj.get('detail') or 'код %s' % status
        raise HttpError(502, 'Replicate не вернул ответ: %s' % err)
    out = obj.get('output')
    text = ''.join(out) if isinstance(out, list) else str(out or '')
    return {'choices': [{'message': {'role': 'assistant', 'content': text}}]}


def _model_call(provider, payload):
    payload = dict(payload)
    payload['stream'] = False
    if provider == 'replicate':
        return _replicate_call(payload)
    headers = {'Content-Type': 'application/json', 'Accept': 'application/json'}
    if provider == 'gigachat':
        headers['Authorization'] = 'Bearer ' + _giga_access()
        status, raw = _post(GIGA_CHAT_URL, json.dumps(payload).encode(), headers, _giga_ctx())
    else:
        url_fn, key_env = OPENAI_LIKE.get(provider, OPENAI_LIKE['ranvik'])
        key = os.environ.get(key_env, '')
        if not key:
            raise HttpError(503, 'на сервере не задан ключ %s' % provider)
        headers['Authorization'] = 'Bearer ' + key
        status, raw = _post(url_fn(), json.dumps(payload).encode(), headers)
    try:
        obj = json.loads(raw.decode('utf-8') or '{}')
    except ValueError:
        obj = {}
    if status != 200:
        err = obj.get('error')
        msg = err.get('message') if isinstance(err, dict) else err
        raise HttpError(502, 'модель вернула ошибку (код %s): %s' % (status, msg or ''))
    return obj


def _load():
    try:
        with open(DATA_FILE, encoding='utf-8') as f:
            data = json.load(f)
    except (OSError, ValueError):
        data = {}
    return {'users': {}, 'sessions': {}, 'blobs': {}, **data}


db = _load()


def _save():
    os.makedirs(os.path.dirname(os.path.abspath(DATA_FILE)), exist_ok=True)
    tmp = DATA_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(db, f, ensure_ascii=False)
    os.replace(tmp, DATA_FILE)


# ---------- криптография ----------
def _now_ms():
    return int(time.time() * 1000)


def _sha256(s):
    return hashlib.sha256(s.encode('utf-8')).hexdigest()


def _hash_password(password, salt_hex):
    # те же параметры scrypt, что были в Node-версии: N=16384, r=8, p=1, 64 байта
    return hashlib.scrypt(password.encode('utf-8'), salt=bytes.fromhex(salt_hex),
                          n=16384, r=8, p=1, dklen=64).hex()


def _new_session(user_id):
    token = secrets.token_urlsafe(32)
    db['sessions'][_sha256(token)] = {'userId': user_id, 'expires': _now_ms() + SESSION_MS}
    return token


def _bearer(environ):
    h = environ.get('HTTP_AUTHORIZATION', '')
    return h[7:].strip() if h.startswith('Bearer ') else None


def _user_from_request(environ):
    token = _bearer(environ)
    if not token:
        return None
    key = _sha256(token)
    s = db['sessions'].get(key)
    if not s:
        return None
    if s['expires'] < _now_ms():
        del db['sessions'][key]
        _save()
        return None
    return db['users'].get(s['userId'])


# ---------- ограничение частоты попыток входа ----------
_attempts = {}


def _client_ip(environ):
    # PythonAnywhere дописывает в конец X-Forwarded-For адрес клиента, его и берём
    fwd = environ.get('HTTP_X_FORWARDED_FOR', '')
    if fwd:
        return fwd.split(',')[-1].strip()
    return environ.get('REMOTE_ADDR', 'unknown')


def _too_many_attempts(ip):
    now = time.time()
    rec = _attempts.get(ip)
    if not rec or rec[1] < now:
        _attempts[ip] = [1, now + AUTH_WINDOW_S]
        return False
    rec[0] += 1
    return rec[0] > AUTH_MAX_ATTEMPTS


# ---------- HTTP ----------
def _respond(start_response, status, obj=None):
    if status == 204:
        start_response('204 No Content', CORS)
        return [b'']
    body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
    headers = CORS + [('Content-Type', 'application/json; charset=utf-8'),
                      ('Content-Length', str(len(body)))]
    start_response(f'{status} {REASONS.get(status, "")}', headers)
    return [body]


def _read_json(environ):
    try:
        length = int(environ.get('CONTENT_LENGTH') or 0)
    except ValueError:
        raise HttpError(400, 'некорректный запрос')
    if length > MAX_BODY:
        raise HttpError(413, 'слишком большой запрос')
    raw = environ['wsgi.input'].read(length) if length > 0 else b''
    if not raw:
        return {}
    try:
        data = json.loads(raw.decode('utf-8'))
    except ValueError:
        raise HttpError(400, 'некорректный JSON')
    if not isinstance(data, dict):
        raise HttpError(400, 'некорректный JSON')
    return data


def _auth(environ, action, data):
    if _too_many_attempts(_client_ip(environ)):
        raise HttpError(429, 'Слишком много попыток. Подождите 15 минут.')
    username = str(data.get('username') or '').strip()
    password = str(data.get('password') or '')
    if not USERNAME_RE.fullmatch(username):
        raise HttpError(400, 'Логин: 3–32 символа, буквы, цифры, «_», «.», «-»')
    key = username.lower()

    if action == 'register':
        if len(password) < 8:
            raise HttpError(400, 'Пароль должен быть не короче 8 символов')
        if any(u['key'] == key for u in db['users'].values()):
            raise HttpError(409, 'Такой логин уже занят')
        uid = str(uuid.uuid4())
        salt = os.urandom(16).hex()
        db['users'][uid] = {'id': uid, 'key': key, 'username': username, 'salt': salt,
                            'passHash': _hash_password(password, salt), 'createdAt': _now_ms()}
        token = _new_session(uid)
        _save()
        return 200, {'token': token, 'username': username}

    # вход: хеш считаем всегда, чтобы время ответа не выдавало, есть ли такой логин
    user = next((u for u in db['users'].values() if u['key'] == key), None)
    salt = user['salt'] if user else '00' * 16
    given = _hash_password(password, salt)
    real = user['passHash'] if user else '00' * 64
    if not (user and hmac.compare_digest(given, real)):
        raise HttpError(401, 'Неверный логин или пароль')
    token = _new_session(user['id'])
    _save()
    return 200, {'token': token, 'username': user['username']}


def _dispatch(environ):
    method = environ['REQUEST_METHOD']
    path = environ.get('PATH_INFO', '') or '/'

    if method == 'OPTIONS':
        return 204, None
    if path == '/api/health':
        return 200, {'ok': True}

    body = _read_json(environ) if method in ('POST', 'PUT') else {}

    if path.startswith('/api/llm/'):
        with _lock:
            user = _user_from_request(environ)
        if not user:
            raise HttpError(401, 'Нужен вход в аккаунт')
        if path == '/api/llm/status' and method == 'GET':
            st = {p: bool(os.environ.get(env)) for p, env in PROVIDER_KEYS.items()}
            st['gigachat'] = bool(os.environ.get('GIGA_CLIENT_ID') and os.environ.get('GIGA_SECRET'))
            st['cloudflare'] = st['cloudflare'] and bool(os.environ.get('CLOUDFLARE_ACCOUNT_ID'))
            return 200, st
        if path == '/api/llm/chat' and method == 'POST':
            payload = body.get('payload')
            if not isinstance(payload, dict):
                raise HttpError(400, 'нет запроса к модели')
            prov = str(body.get('provider') or 'ranvik')
            provider = prov if prov in ('gigachat', 'groq', 'openrouter', 'cloudflare', 'replicate') else 'ranvik'
            return 200, _model_call(provider, payload)
        raise HttpError(404, 'не найдено')

    with _lock:
        if path == '/api/register' and method == 'POST':
            return _auth(environ, 'register', body)
        if path == '/api/login' and method == 'POST':
            return _auth(environ, 'login', body)

        user = _user_from_request(environ)
        if not user:
            raise HttpError(401, 'Нужен вход в аккаунт')

        if path == '/api/logout' and method == 'POST':
            db['sessions'].pop(_sha256(_bearer(environ)), None)
            _save()
            return 200, {'ok': True}
        if path == '/api/me' and method == 'GET':
            return 200, {'username': user['username']}
        if path == '/api/data' and method == 'GET':
            return 200, db['blobs'].get(user['id']) or {'updatedAt': 0, 'payload': None}
        if path == '/api/data' and method == 'PUT':
            payload = body.get('payload')
            if not isinstance(payload, dict):
                raise HttpError(400, 'нет данных для сохранения')
            updated_at = _now_ms()
            db['blobs'][user['id']] = {'updatedAt': updated_at, 'payload': payload}
            _save()
            return 200, {'updatedAt': updated_at}

    raise HttpError(404, 'не найдено')


def application(environ, start_response):
    try:
        status, obj = _dispatch(environ)
        return _respond(start_response, status, obj)
    except HttpError as e:
        return _respond(start_response, e.status, {'error': e.message})
    except Exception:
        traceback.print_exc()
        return _respond(start_response, 500, {'error': 'внутренняя ошибка сервера'})


if __name__ == '__main__':
    from wsgiref.simple_server import make_server
    port = int(os.environ.get('PORT') or 8787)
    print(f'Ranvik Chat: сервер на порту {port}, данные в {DATA_FILE}')
    with make_server('', port, application) as srv:
        srv.serve_forever()
