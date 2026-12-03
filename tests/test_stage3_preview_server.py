from contextlib import closing
import importlib.util
import io
import os
import http.client
import threading
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from urllib.parse import urljoin

SCRIPT = Path(__file__).resolve().parents[1] / 'tools/stage3-review-preview/serve.py'
spec = importlib.util.spec_from_file_location('stage3_preview_server', SCRIPT)
preview = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preview)


class FakeSocket:
    def __init__(self, request):
        self.input = io.BytesIO(request)
        self.output = bytearray()

    def makefile(self, mode, *args, **kwargs):
        return self.input

    def sendall(self, data):
        self.output.extend(data)


class PreviewServerTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'repo'
        self.root.mkdir()
        for url, (relative, _) in preview.ASSETS.items():
            target = self.root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(('asset:' + url).encode())
        (self.root / 'BookManagerData').mkdir()
        (self.root / 'BookManagerData' / 'private.txt').write_text('SECRET SAMPLE')
        (self.root / 'other.txt').write_text('OTHER SAMPLE')

    def request(self, path, method='GET'):
        sock = FakeSocket(f'{method} {path} HTTP/1.0\r\nHost: localhost\r\n\r\n'.encode())
        server = type('Server', (), {'server_name': 'localhost', 'server_port': 8765})()
        preview.make_handler(preview.load_assets(self.root))(sock, ('127.0.0.1', 1), server)
        return bytes(sock.output)

    def test_allowlist_and_relative_module_paths(self):
        for path in preview.ASSETS:
            response = self.request(path)
            self.assertIn(b' 200 ', response.splitlines()[0])
            self.assertIn(('asset:' + path).encode(), response)
            self.assertIn(b'X-Content-Type-Options: nosniff', response)
        self.assertEqual(urljoin('http://localhost/preview.js', '../../electron/src/stage3-review.js'), 'http://localhost/electron/src/stage3-review.js')
        self.assertEqual(urljoin('http://localhost/electron/src/stage3-review.js', './folder-targets.js'), 'http://localhost/electron/src/folder-targets.js')

    def test_loopback_http_serves_only_fixture_assets(self):
        with preview.ThreadingHTTPServer(('127.0.0.1', 0), preview.make_handler(preview.load_assets(self.root))) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                with closing(http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=3)) as conn:
                    conn.request('GET', '/')
                    response = conn.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.read(), b'asset:/')
                    conn.request('GET', '/BookManagerData/private.txt')
                    response = conn.getresponse()
                    self.assertEqual(response.status, 404)
                    self.assertNotIn(b'SECRET SAMPLE', response.read())
            finally:
                server.shutdown()
                thread.join()

    def test_other_paths_traversal_and_methods_are_denied(self):
        for path in ['/BookManagerData/private.txt', '/other.txt', '/electron/', '/../../other.txt', '/%2e%2e/other.txt', '/electron/src/../other.txt', '/preview.js?x=1', '/tools/stage3-review-preview/README.md']:
            response = self.request(path)
            self.assertIn(b' 404 ', response.splitlines()[0], path)
            self.assertNotIn(b'SECRET SAMPLE', response)
            self.assertNotIn(b'OTHER SAMPLE', response)
        self.assertIn(b' 501 ', self.request('/', 'POST').splitlines()[0])

    @unittest.skipUnless(hasattr(os, 'symlink') and hasattr(os, 'O_NOFOLLOW'), 'requires secure symlink handling')
    def test_symlink_file_and_parent_rejected_before_serving(self):
        asset = self.root / 'electron/src/stage3-review.js'
        asset.unlink()
        asset.symlink_to(self.root / 'BookManagerData/private.txt')
        with self.assertRaises(OSError):
            preview.load_assets(self.root)
        asset.unlink()
        asset.write_text('asset')
        src = self.root / 'electron/src'
        moved = self.root / 'electron/real-src'
        src.rename(moved)
        src.symlink_to(moved, target_is_directory=True)
        with self.assertRaises(OSError):
            preview.load_assets(self.root)


if __name__ == '__main__':
    unittest.main()
