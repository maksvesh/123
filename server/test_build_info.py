"""Проверки /api/build-info: python -m unittest server/test_build_info.py (из корня проекта)."""
import importlib
import io
import json
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TOKEN = 'test-token-123'


def load_app(data_file):
    os.environ['DATA_FILE'] = data_file
    os.environ['BUILD_INFO_TOKEN'] = TOKEN
    sys.path.insert(0, HERE)
    import app
    importlib.reload(app)
    return app


def call(app, method, path, body=None, token=None):
    data = json.dumps(body).encode() if body is not None else b''
    env = {
        'REQUEST_METHOD': method, 'PATH_INFO': path, 'CONTENT_LENGTH': str(len(data)),
        'wsgi.input': io.BytesIO(data), 'REMOTE_ADDR': '1.2.3.4', 'HTTP_X_FORWARDED_FOR': '1.2.3.4',
    }
    if token is not None:
        env['HTTP_X_BUILD_TOKEN'] = token
    out = {}

    def start(status, headers):
        out['status'] = int(status.split()[0])
    text = b''.join(app.application(env, start))
    return out['status'], (json.loads(text) if text else None)


GOOD = {
    'build': 140,
    'apk': 'https://github.com/maksvesh/123/releases/download/build-140/ranvik-chat.apk',
    'exe': 'https://github.com/maksvesh/123/releases/download/build-140/ranvik-chat.exe',
}


class BuildInfoTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.app = load_app(os.path.join(self.dir, 'db.json'))

    def test_get_empty_returns_zero_build(self):
        status, body = call(self.app, 'GET', '/api/build-info')
        self.assertEqual(status, 200)
        self.assertEqual(body, {'build': 0})

    def test_post_requires_correct_token(self):
        status, _ = call(self.app, 'POST', '/api/build-info', GOOD)
        self.assertEqual(status, 403)
        status, _ = call(self.app, 'POST', '/api/build-info', GOOD, token='wrong')
        self.assertEqual(status, 403)

    def test_post_then_get_returns_info(self):
        status, _ = call(self.app, 'POST', '/api/build-info', GOOD, token=TOKEN)
        self.assertEqual(status, 200)
        status, body = call(self.app, 'GET', '/api/build-info')
        self.assertEqual(status, 200)
        self.assertEqual(body, GOOD)

    def test_rejects_non_https_links(self):
        bad = dict(GOOD, apk='http://example.com/a.apk')
        status, _ = call(self.app, 'POST', '/api/build-info', bad, token=TOKEN)
        self.assertEqual(status, 400)


if __name__ == '__main__':
    unittest.main()
