from __future__ import annotations

import http.client
import json
import tempfile
import threading
import unittest
from unittest import mock
from pathlib import Path

from bookmanager.bridge import BridgeRequestHandler, BridgeServer
from bookmanager.importing import ImportProblem, import_file
from bookmanager.naming import infer_structured_file_name
from bookmanager.store import LibraryStore


class DropBackendTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.home = self.root / 'library'
        self.source = self.root / 'private-name.txt'
        self.source.write_text('same content')
        self.parts = infer_structured_file_name(self.source.name)

    def test_existing_articles_preserved_for_drag_only(self):
        store = LibraryStore(self.home, run_maintenance=False)
        self.addCleanup(store.close)
        articles = store.create_folder(1, 'Articles')
        target = store.create_folder(1, 'Target')
        original = store.add_local_file(self.source, articles, self.parts, 'old note', ['old'])
        before = store.get_item(original)
        result = import_file(store, self.source, [target], self.parts, 'new', ['article'], 'drag-1',
                             preserve_existing_article=True)
        after = store.get_item(original)
        self.assertEqual((after.display_name, after.note, after.tags), (before.display_name, before.note, before.tags))
        self.assertEqual(result['stats']['created'], 1)
        self.assertEqual(import_file(store, self.source, [target], self.parts, 'new', ['article'], 'drag-1',
                                     preserve_existing_article=True), result)
        # Existing button path retains its historic Articles-tag behavior.
        import_file(store, self.source, [target], self.parts, 'new', ['article'], 'old-button')
        self.assertIn('article', store.get_item(original).tags)

    def test_cancelled_directory_may_leave_articles_side_effect(self):
        source = self.root / 'incoming'
        source.mkdir()
        (source / 'a.txt').write_text('one')
        (source / 'b.txt').write_text('two')
        store = LibraryStore(self.home, run_maintenance=False)
        self.addCleanup(store.close)
        handler = object.__new__(BridgeRequestHandler)
        cancelled = False

        def progress(**fields):
            nonlocal cancelled
            if fields.get('imported', 0) >= 1:
                cancelled = True

        with mock.patch('bookmanager.bridge.FOLDER_IMPORT_BATCH_SIZE', 1):
            with self.assertRaises(ImportProblem) as raised:
                handler._import_folder_tree(store, source, 1, ('article',),
                                            on_progress=progress,
                                            cancel_requested=lambda: cancelled)
        self.assertEqual(raised.exception.import_error_type, 'import_cancelled')
        # The attempted root cleanup does not undo an Articles mirror elsewhere.
        self.assertEqual(store.conn.execute("SELECT COUNT(*) FROM folders WHERE name='incoming'").fetchone()[0], 0)
        self.assertEqual(store.conn.execute("SELECT COUNT(*) FROM folders WHERE name='Articles'").fetchone()[0], 1)
        self.assertEqual(store.conn.execute("SELECT COUNT(*) FROM items").fetchone()[0], 1)

    def test_private_diagnostics_and_wrong_library_directory(self):
        source = self.root / 'secret-dir'
        source.mkdir()
        (source / 'test.txt').write_text('document')
        server = BridgeServer(('127.0.0.1', 0), self.home, 'token', self.root)
        server.wait_for_startup_cleanup(5)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            conn = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=5)
            body = json.dumps({'path': str(source), 'folderId': 1, 'libraryId': 'wrong'}).encode()
            conn.request('POST', '/api/import/folder', body,
                         {'Authorization': 'Bearer token', 'Content-Type': 'application/json', 'X-BookManager-Drop': '1'})
            response = conn.getresponse()
            result = json.loads(response.read())
            conn.close()
            self.assertFalse(result['ok'])
            store = LibraryStore(self.home, run_maintenance=False)
            try:
                self.assertEqual(store.conn.execute('SELECT COUNT(*) FROM documents').fetchone()[0], 0)
                self.assertEqual(store.conn.execute('SELECT COUNT(*) FROM folders').fetchone()[0], 1)
            finally:
                store.close()
            logs = self.home / 'logs'
            for log in logs.glob('*.jsonl'):
                self.assertNotIn(str(self.root), log.read_text())
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == '__main__':
    unittest.main()
