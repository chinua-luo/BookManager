from __future__ import annotations
import http.client
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock
from bookmanager.bridge import BridgeServer


class PreflightBridgeTests(unittest.TestCase):
    def test_authenticated_preview_without_opening_store(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); source = root / 'source'; source.mkdir()
            (source / 'ok.txt').write_text('ok'); (source / 'bad.sh').write_text('bad')
            server = BridgeServer(('127.0.0.1', 0), root / 'library', 'token', root)
            server.wait_for_startup_cleanup(5)
            thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
            store_guard = mock.patch.object(server, 'open_store', side_effect=AssertionError('preflight must not open store'))
            store_guard.start()
            def request(method, path, body=None, auth=True):
                conn = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=3)
                headers = {'Authorization': 'Bearer token'} if auth else {}
                if body is not None: headers.update({'Content-Type': 'application/json', 'X-BookManager-Drop': '1'})
                conn.request(method, path, json.dumps(body) if body is not None else None, headers)
                response = conn.getresponse(); status = response.status; data = json.loads(response.read()); conn.close()
                return status, data
            try:
                self.assertEqual(request('POST', '/api/internal/preflight/register', {'jobId':'job-1','sources':[str(source)]}, False)[0], 401)
                self.assertEqual(request('POST', '/api/internal/preflight/register', {'jobId':'job-1','sources':[str(source)]})[0], 200)
                self.assertEqual(request('POST', '/api/internal/preflight/start', {'jobId':'job-1'})[0], 200)
                for _ in range(100):
                    status, response = request('GET', '/api/internal/preflight/job-1')
                    if response['data']['state'] not in ('registered', 'running'): break
                    time.sleep(0.005)
                self.assertEqual(status, 200); self.assertEqual(response['data']['state'], 'done')
                self.assertNotIn(str(root), json.dumps(response, ensure_ascii=False))
                self.assertEqual({x['reason'] for x in response['data']['result'][0]['entries']}, {None, 'unsupported_format'})
                self.assertEqual(request('POST', '/api/internal/preflight/release', {'jobId':'job-1'})[0], 200)
                self.assertEqual(request('GET', '/api/internal/preflight/job-1')[0], 400)
            finally:
                store_guard.stop(); server.shutdown(); server.server_close(); thread.join(timeout=2)
