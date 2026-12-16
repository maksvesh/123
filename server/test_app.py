"""Проверки сервера: python -m unittest server/test_app.py (из корня проекта)."""
import importlib
import io
import json
import os
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


def load_app(data_file):
    os.environ['DATA_FILE'] = data_file
    import sys
    sys.path.insert(0, HERE)
    import app
    importlib.reload(app)
    return app


def call(app, method, path, body=None, token=None, ip='1.2.3.4', raw=None):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else b'')
    env = {
        'REQUEST_METHOD': method, 'PATH_INFO': path, 'CONTENT_LENGTH': str(len(data)),
        'wsgi.input': io.BytesIO(data), 'REMOTE_ADDR': ip, 'HTTP_X_FORWARDED_FOR': ip,
    }
    if token:
        env['HTTP_AUTHORIZATION'] = 'Bearer ' + token
    out = {}

    def start(status, headers):
        out['status'] = int(status.split()[0])
        out['headers'] = dict(headers)
    chunks = app.application(env, start)
    text = b''.join(chunks)
    return out['status'], (json.loads(text) if text else None), out['headers']


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.file = os.path.join(self.tmp, 'db.json')
        self.app = load_app(self.file)

    def test_health_and_cors(self):
        s, b, h = call(self.app, 'GET', '/api/health')
        self.assertEqual((s, b['ok']), (200, True))
        self.assertEqual(h['Access-Control-Allow-Origin'], '*')
        s, _, _ = call(self.app, 'OPTIONS', '/api/data')
        self.assertEqual(s, 204)

    def test_register_login_and_validation(self):
        s, b, _ = call(self.app, 'POST', '/api/register', {'username': 'maks', 'password': 'secret123'})
        self.assertEqual(s, 200)
        self.assertEqual(call(self.app, 'POST', '/api/register', {'username': 'MAKS', 'password': 'secret123'})[0], 409)
        self.assertEqual(call(self.app, 'POST', '/api/register', {'username': 'ab', 'password': 'secret123'})[0], 400)
        self.assertEqual(call(self.app, 'POST', '/api/register', {'username': 'newuser', 'password': 'short'})[0], 400)
        self.assertEqual(call(self.app, 'POST', '/api/login', {'username': 'maks', 'password': 'wrong-pass'})[0], 401)
        s, b, _ = call(self.app, 'POST', '/api/login', {'username': 'Maks', 'password': 'secret123'})
        self.assertEqual(s, 200)
        self.assertEqual(b['username'], 'maks')

    def test_passwords_not_stored_in_plain_text(self):
        call(self.app, 'POST', '/api/register', {'username': 'maks', 'password': 'secret123'})
        with open(self.file, encoding='utf-8') as f:
            self.assertNotIn('secret123', f.read())

    def test_data_requires_auth_and_roundtrips(self):
        token = call(self.app, 'POST', '/api/register', {'username': 'maks', 'password': 'secret123'})[1]['token']
        self.assertEqual(call(self.app, 'GET', '/api/data')[0], 401)
        self.assertEqual(call(self.app, 'PUT', '/api/data', {'payload': {'chats': []}}, token=token)[0], 200)
        s, b, _ = call(self.app, 'GET', '/api/data', token=token)
        self.assertEqual(b['payload'], {'chats': []})
        self.assertEqual(call(self.app, 'PUT', '/api/data', {'payload': 'x'}, token=token)[0], 400)
        s, b, _ = call(self.app, 'GET', '/api/me', token=token)
        self.assertEqual(b['username'], 'maks')

    def test_logout_revokes_token(self):
        token = call(self.app, 'POST', '/api/register', {'username': 'maks', 'password': 'secret123'})[1]['token']
        self.assertEqual(call(self.app, 'POST', '/api/logout', token=token)[0], 200)
        self.assertEqual(call(self.app, 'GET', '/api/me', token=token)[0], 401)

    def test_data_survives_restart(self):
        token = call(self.app, 'POST', '/api/register', {'username': 'maks', 'password': 'secret123'})[1]['token']
        call(self.app, 'PUT', '/api/data', {'payload': {'memory': [{'text': 'кофе'}]}}, token=token)
        app2 = load_app(self.file)
        s, b, _ = call(app2, 'GET', '/api/data', token=token)
        self.assertEqual(s, 200)
        self.assertEqual(b['payload']['memory'][0]['text'], 'кофе')

    def test_rate_limit_on_login(self):
        call(self.app, 'POST', '/api/register', {'username': 'maks', 'password': 'secret123'})
        codes = [call(self.app, 'POST', '/api/login', {'username': 'maks', 'password': 'bad-pass'}, ip='9.9.9.9')[0]
                 for _ in range(35)]
        self.assertIn(429, codes)
        self.assertEqual(codes[-1], 429)

    def test_body_limit_and_bad_json(self):
        self.app.MAX_BODY = 10
        self.assertEqual(call(self.app, 'POST', '/api/login', {'username': 'maks', 'password': 'x' * 50})[0], 413)
        self.app.MAX_BODY = 60 * 1024 * 1024
        self.assertEqual(call(self.app, 'POST', '/api/login', raw=b'{bad')[0], 400)

    def test_unknown_route(self):
        token = call(self.app, 'POST', '/api/register', {'username': 'maks', 'password': 'secret123'})[1]['token']
        self.assertEqual(call(self.app, 'GET', '/api/nothing', token=token)[0], 404)


if __name__ == '__main__':
    unittest.main()
