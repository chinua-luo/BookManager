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
        # The ordinary file button retains its historic article-tag update.
        import_file(store, self.source, [target], self.parts, 'new', ['article'], 'old-button')
        self.assertIn('article', store.get_item(original).tags)

    def test_article_tag_semantics_for_new_and_existing_targets_and_replay(self):
        for preserve in (False, True):
            for existing_target in (False, True):
                with self.subTest(preserve=preserve, existing_target=existing_target):
                    home = self.root / f'case-{preserve}-{existing_target}'
                    store = LibraryStore(home, run_maintenance=False)
                    try:
                        articles = store.create_folder(1, 'Articles')
                        target = store.create_folder(1, 'Target')
                        original = store.add_local_file(self.source, articles, self.parts, 'old note', ['old'])
                        before = store.get_item(original)
                        if existing_target:
                            store.add_local_file(self.source, target, self.parts, 'target note', ['target'])
                        result = import_file(store, self.source, [target], self.parts, 'new note', ['article'], 'request-1', preserve_existing_article=preserve)
                        after = store.get_item(original)
                        self.assertEqual((after.display_name, after.note), (before.display_name, before.note))
                        self.assertEqual('article' in after.tags, not preserve)
                        self.assertIn('old', after.tags)
                        self.assertEqual(result['stats']['existing'], int(existing_target))
                        self.assertEqual(result['stats']['created'], int(not existing_target))
                        before_replay = store.conn.execute('SELECT COUNT(*) FROM items').fetchone()[0]
                        replay = import_file(store, self.source, [target], self.parts, 'new note', ['article'], 'request-1', preserve_existing_article=preserve)
                        self.assertEqual(replay, result)
                        self.assertEqual(store.conn.execute('SELECT COUNT(*) FROM items').fetchone()[0], before_replay)
                        self.assertEqual(store.get_item(original).tags, after.tags)
                    finally:
                        store.close()

    def test_directory_button_and_drag_restore_article_tag(self):
        source = self.root / 'incoming'
        source.mkdir()
        (source / 'same.txt').write_text('same content')
        handler = object.__new__(BridgeRequestHandler)
        for drop in (False, True):
            with self.subTest(drop=drop):
                store = LibraryStore(self.root / f'directory-{drop}', run_maintenance=False)
                try:
                    articles = store.create_folder(1, 'Articles')
                    original = store.add_local_file(self.source, articles, self.parts, 'old note', ['old'])
                    before = store.get_item(original)
                    _, _, count, errors = handler._import_folder_tree(store, source, 1, ('article',), skip_empty_branches=drop)
                    after = store.get_item(original)
                    self.assertEqual((count, errors), (1, []))
                    self.assertEqual((after.display_name, after.note), (before.display_name, before.note))
                    self.assertIn('article', after.tags)
                    self.assertIn('old', after.tags)
                finally:
                    store.close()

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
        self.assertEqual((count, files), (0, 0))

    def test_whitelist_and_safe_error_details_for_both_directory_modes(self):
        source = self.root / 'incoming'
        (source / 'valid').mkdir(parents=True)
        (source / 'rejected').mkdir()
        (source / 'valid' / 'UPPER.TXT').write_text('ok')
        (source / 'rejected' / 'none').write_text('x')
        (source / 'rejected' / 'bad.exe').write_text('x')
        (source / 'rejected' / 'invalid.pdf').write_text('not pdf')
        (source / 'rejected' / 'unsafe\nname.exe').write_text('x')
        store = LibraryStore(self.home, run_maintenance=False)
        self.addCleanup(store.close)
        handler = object.__new__(BridgeRequestHandler)
        for mode in (False, True):
            root, count, files, errors = handler._import_folder_tree(store, source, 1, (), skip_empty_branches=mode)
            self.assertIsNotNone(root)
            self.assertEqual((count, files), (2, 1))
            self.assertCountEqual([e['reason'] for e in errors], ['no_extension', 'unsupported_format', 'invalid_document', 'unsupported_format'])
            self.assertTrue(all(not any('\n' in p or '/' in p or chr(92) in p for p in e['components']) for e in errors))
            self.assertTrue(any('名称不可显示' in e['components'] for e in errors))
            self.assertNotIn(str(source), str(errors))
            self.assertFalse(store.conn.execute("SELECT 1 FROM folders WHERE name='rejected'").fetchone())

    def test_single_file_whitelist_is_case_insensitive_and_receipt_first(self):
        from bookmanager.file_security import IMPORT_EXTENSIONS, import_extension_allowed
        self.assertEqual(len(IMPORT_EXTENSIONS), 21)
        for suffix in IMPORT_EXTENSIONS:
            self.assertTrue(import_extension_allowed(Path('book' + suffix.upper())))
        self.assertFalse(import_extension_allowed(Path('book.exe')))
        store = LibraryStore(self.home, run_maintenance=False)
        self.addCleanup(store.close)
        result = import_file(store, self.source, [1], self.parts, '', [], 'stable-receipt')
        self.source.unlink()
        self.assertEqual(import_file(store, self.source, [1], self.parts, '', [], 'stable-receipt'), result)
        bad = self.root / 'rejected.exe'
        bad.write_text('bad')
        with self.assertRaises(ImportProblem) as raised:
            import_file(store, bad, [1], infer_structured_file_name(bad.name), '', [], 'bad-receipt')
        self.assertEqual(raised.exception.import_error_type, 'unsupported_format')

    def test_directory_read_failure_and_original_article_metadata(self):
        source = self.root / 'incoming'
        source.mkdir()
        (source / 'a.txt').write_text('same content')
        (source / 'b.txt').write_text('cannot read')
        store = LibraryStore(self.home, run_maintenance=False)
        self.addCleanup(store.close)
        articles = store.create_folder(1, 'Articles')
        original = store.add_local_file(self.source, articles, self.parts, 'old note', ['old'])
        before = store.get_item(original)
        handler = object.__new__(BridgeRequestHandler)
        add = store.add_local_file
        def sometimes_fails(path, *args, **kwargs):
            if path.name == 'b.txt':
                raise PermissionError('private path should not be shown')
            return add(path, *args, **kwargs)
        with mock.patch.object(store, 'add_local_file', side_effect=sometimes_fails):
            _, _, count, errors = handler._import_folder_tree(store, source, 1, ('article',))
        self.assertEqual(count, 1)
        self.assertEqual(errors, [{'components': ['b.txt'], 'reason': 'read_error'}])
        after = store.get_item(original)
        self.assertEqual((after.display_name, after.note), (before.display_name, before.note))
        self.assertIn('article', after.tags)
        self.assertIn('old', after.tags)

    def test_all_files_fail_at_write_removes_only_new_empty_tree(self):
        source = self.root / 'incoming'
        (source / 'child').mkdir(parents=True)
        (source / 'child' / 'a.txt').write_text('content')
        store = LibraryStore(self.home, run_maintenance=False)
        self.addCleanup(store.close)
        existing = store.create_folder(1, 'incoming')
        handler = object.__new__(BridgeRequestHandler)
        with mock.patch.object(store, 'add_local_file', side_effect=ValueError('private details')):
            root, count, files, errors = handler._import_folder_tree(store, source, 1, ())
        self.assertEqual((root, count, files), (None, 0, 0))
        self.assertEqual(errors, [{'components': ['child', 'a.txt'], 'reason': 'import_failed'}])
        self.assertEqual(store.get_folder(existing).name, 'incoming')
        self.assertEqual(store.conn.execute('SELECT COUNT(*) FROM folders').fetchone()[0], 2)

    def test_all_rejected_http_retains_details_without_creating_folder(self):
        source = self.root / 'private-source'
        source.mkdir()
        (source / 'bad.exe').write_text('bad')
        server = BridgeServer(('127.0.0.1', 0), self.home, 'token', self.root)
        server.wait_for_startup_cleanup(5)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for drop in (False, True):
                headers = {'Authorization': 'Bearer token', 'Content-Type': 'application/json'}
                if drop:
                    headers['X-BookManager-Drop'] = '1'
                conn = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=5)
                conn.request('POST', '/api/import/folder', json.dumps({'path': str(source), 'folderId': 1}), headers)
                response = conn.getresponse()
                result = json.loads(response.read())
                conn.close()
                self.assertEqual(response.status, 201)
                self.assertTrue(result['ok'])
                self.assertEqual((result['level'], result['error_type']), ('warning', 'import_partial'))
                self.assertIsNone(result['data']['folderId'])
                self.assertNotIn('skippedEmpty', result['data'])
                self.assertEqual(result['data']['errors'], [{'components': ['bad.exe'], 'reason': 'unsupported_format'}])
                self.assertNotIn(str(source), json.dumps(result))
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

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
        # Button imports now use the same safe cleanup behavior.
        with self.assertRaisesRegex(RuntimeError, 'progress failed'):
            handler._import_folder_tree(store, source, 1, (), on_progress=fail)
        self.assertEqual(store.conn.execute("SELECT COUNT(*) FROM folders WHERE name='incoming'").fetchone()[0], 0)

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
                self.assertEqual(result['data']['folderCount'], 0)
                self.assertTrue(result['data'].get('skippedEmpty', False))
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
