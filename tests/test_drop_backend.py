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

    def test_drop_empty_branches_and_button_compatibility(self):
        source = self.root / 'incoming'
        (source / 'empty' / 'deep').mkdir(parents=True)
        (source / 'has' / 'nested' / 'empty').mkdir(parents=True)
        (source / 'has' / 'nested' / 'book.txt').write_text('book')
        store = LibraryStore(self.home, run_maintenance=False)
        self.addCleanup(store.close)
        handler = object.__new__(BridgeRequestHandler)
        root, folders, files, errors = handler._import_folder_tree(store, source, 1, (), skip_empty_branches=True)
        self.assertEqual((folders, files, errors), (3, 1, []))
        names = [r[0] for r in store.conn.execute('SELECT name FROM folders WHERE id != 1')]
        self.assertCountEqual(names, ['incoming', 'has', 'nested'])
        self.assertIsNotNone(root)
        empty = self.root / 'all-empty'
        (empty / 'one' / 'two').mkdir(parents=True)
        before = store.conn.execute('SELECT COUNT(*) FROM folders').fetchone()[0]
        self.assertEqual(handler._import_folder_tree(store, empty, 1, (), skip_empty_branches=True), (None, 0, 0, []))
        self.assertEqual(store.conn.execute('SELECT COUNT(*) FROM folders').fetchone()[0], before)
        with self.assertRaises(ValueError):
            handler._import_folder_tree(store, empty, 999999, (), skip_empty_branches=True)
        _, count, files, _ = handler._import_folder_tree(store, empty, 1, ())
        self.assertEqual((count, files), (3, 0))

    def test_drop_scan_error_and_cancellation_do_not_create_root(self):
        source = self.root / 'incoming'
        (source / 'child').mkdir(parents=True)
        store = LibraryStore(self.home, run_maintenance=False)
        self.addCleanup(store.close)
        handler = object.__new__(BridgeRequestHandler)
        def broken_walk(*args, **kwargs):
            yield str(source), ['child'], []
            kwargs['onerror'](PermissionError('unreadable'))
        with mock.patch('bookmanager.bridge.os.walk', side_effect=broken_walk):
            with self.assertRaises(PermissionError):
                handler._import_folder_tree(store, source, 1, (), skip_empty_branches=True)
        (source / 'child' / 'a.txt').write_text('a')
        with self.assertRaises(ImportProblem):
            handler._import_folder_tree(store, source, 1, (), skip_empty_branches=True, cancel_requested=lambda: True)
        self.assertEqual(store.conn.execute('SELECT COUNT(*) FROM folders').fetchone()[0], 1)

    def test_drop_initial_progress_failure_cleans_root_and_preserves_button_behavior(self):
        source = self.root / 'incoming'
        source.mkdir()
        (source / 'a.txt').write_text('a')
        store = LibraryStore(self.home, run_maintenance=False)
        self.addCleanup(store.close)
        handler = object.__new__(BridgeRequestHandler)
        def fail(**fields):
            raise RuntimeError('progress failed')
        with self.assertRaisesRegex(RuntimeError, 'progress failed'):
            handler._import_folder_tree(store, source, 1, (), on_progress=fail, skip_empty_branches=True)
        self.assertEqual(store.conn.execute("SELECT COUNT(*) FROM folders WHERE name='incoming'").fetchone()[0], 0)
        # Preserve existing button behavior, including this historical limitation.
        with self.assertRaisesRegex(RuntimeError, 'progress failed'):
            handler._import_folder_tree(store, source, 1, (), on_progress=fail)
        self.assertEqual(store.conn.execute("SELECT COUNT(*) FROM folders WHERE name='incoming'").fetchone()[0], 1)

    def test_drop_cleanup_failure_propagates_and_can_leave_root(self):
        source = self.root / 'incoming'
        source.mkdir()
        (source / 'a.txt').write_text('a')
        store = LibraryStore(self.home, run_maintenance=False)
        self.addCleanup(store.close)
        handler = object.__new__(BridgeRequestHandler)
        def fail(**fields):
            raise RuntimeError('progress failed')
        with mock.patch.object(store, 'delete_folder', side_effect=OSError('cleanup failed')):
            with self.assertRaisesRegex(OSError, 'cleanup failed') as raised:
                handler._import_folder_tree(store, source, 1, (), on_progress=fail, skip_empty_branches=True)
        self.assertIsInstance(raised.exception.__context__, RuntimeError)
        self.assertEqual(store.conn.execute("SELECT COUNT(*) FROM folders WHERE name='incoming'").fetchone()[0], 1)

    def test_drop_header_selects_empty_pruning_over_http(self):
        source = self.root / 'empty'
        (source / 'child').mkdir(parents=True)
        server = BridgeServer(('127.0.0.1', 0), self.home, 'token', self.root)
        server.wait_for_startup_cleanup(5)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for drop in (True, False):
                headers = {'Authorization': 'Bearer token', 'Content-Type': 'application/json'}
                if drop:
                    headers['X-BookManager-Drop'] = '1'
                conn = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=5)
                conn.request('POST', '/api/import/folder', json.dumps({'path': str(source), 'folderId': 1}), headers)
                response = conn.getresponse()
                result = json.loads(response.read())
                conn.close()
                self.assertTrue(result['ok'], result)
                self.assertEqual(result['data']['folderCount'], 0 if drop else 2)
                self.assertEqual(result['data'].get('skippedEmpty', False), drop)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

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
