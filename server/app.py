"""Ranvik Chat: регистрация, вход и синхронизация чатов между устройствами.

Только стандартная библиотека Python. Один файл, одна точка входа `application` (WSGI),
поэтому работает на PythonAnywhere и локально (python server/app.py).

Переменные окружения:
  DATA_FILE  путь к файлу базы (по умолчанию server/data/db.json)
  PORT       порт для локального запуска (по умолчанию 8787)
"""
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import threading
import time
import traceback
import uuid

DATA_FILE = os.environ.get('DATA_FILE') or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), 'data', 'db.json')
MAX_BODY = 150 * 1024 * 1024         # чаты могут содержать файлы до 50 МБ (в base64 это примерно +33%)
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


BUILD_INFO_FILE = os.path.join(os.path.dirname(DATA_FILE), 'build-info.json')


def _read_build_info():
    try:
        with open(BUILD_INFO_FILE, encoding='utf-8') as f:
            info = json.load(f)
        return info if isinstance(info, dict) else {'build': 0}
    except (OSError, ValueError):
        return {'build': 0}


def _write_build_info(info):
    try:
        build = int(info.get('build'))
    except (TypeError, ValueError):
        raise HttpError(400, 'нет номера сборки')
    apk, exe = info.get('apk'), info.get('exe')
    if build <= 0 or not isinstance(apk, str) or not isinstance(exe, str):
        raise HttpError(400, 'некорректные данные сборки')
    if not (apk.startswith('https://') and exe.startswith('https://')):
        raise HttpError(400, 'ссылки должны быть https')
    clean = {'build': build, 'apk': apk, 'exe': exe}
    os.makedirs(os.path.dirname(BUILD_INFO_FILE), exist_ok=True)
    tmp = BUILD_INFO_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(clean, f, ensure_ascii=False)
    os.replace(tmp, BUILD_INFO_FILE)
    return {'ok': True, 'build': build}


def _dispatch(environ):
    method = environ['REQUEST_METHOD']
    path = environ.get('PATH_INFO', '') or '/'

    if method == 'OPTIONS':
        return 204, None
    if path == '/api/health':
        return 200, {'ok': True}

    # последняя сборка: GET отдаёт приложению (без входа), POST пишет CI с секретным токеном
    if path == '/api/build-info' and method == 'GET':
        return 200, _read_build_info()
    if path == '/api/build-info' and method == 'POST':
        token = os.environ.get('BUILD_INFO_TOKEN') or ''
        given = environ.get('HTTP_X_BUILD_TOKEN', '')
        if not token or not hmac.compare_digest(given.encode('utf-8'), token.encode('utf-8')):
            raise HttpError(403, 'нет доступа')
        info = _read_json(environ)
        return 200, _write_build_info(info)

    body = _read_json(environ) if method in ('POST', 'PUT') else {}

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
