import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
import urllib.parse
from unittest import mock

from bookmanager.bridge import BridgeRequestHandler
from bookmanager.operation_log import OperationLogger
from bookmanager.store import LibraryStore


class OrphanCleanupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.home = self.root / 'library'
        self.store = LibraryStore(self.home)
        self.source = self.root / 'example.txt'
        self.source.write_text('synthetic data', encoding='utf-8')
        self.item_id = self.store.add_local_file(self.source, 1, note='note', tags=['tag'])
        self.item = self.store.get_item(self.item_id)

    def tearDown(self):
        self.store.close()
        self.temp.cleanup()

    def shutdown(self):
        handler = object.__new__(BridgeRequestHandler)
        handler.server = mock.Mock()
        handler.server.open_store.side_effect = lambda: LibraryStore(self.home, run_maintenance=False)
        handler.server.operation_logger = OperationLogger(self.home)
        handler._send_json = mock.Mock()
        handler._authorized = mock.Mock(return_value=True)
        handler._handle_api(urllib.parse.urlparse('/api/shutdown'))
        return handler._send_json.call_args.args[1]

    def logs(self):
        result = []
        for path in (self.home / 'logs').glob('*.jsonl'):
            result.extend(json.loads(line) for line in path.read_text(encoding='utf-8').splitlines())
        return result

    def delete_last(self):
        self.store.delete_item(self.item_id)
        self.assertTrue(self.store.undo_status()['operation_id'])

    def test_undo_is_preserved_until_shutdown_then_cleanup_is_logged(self):
        self.delete_last()
        with self.assertRaisesRegex(ValueError, '撤销'):
            self.store.cleanup_unmirrored_documents(set())
        self.assertTrue(self.item.stored_path.exists())
        self.assertTrue(self.shutdown()['ok'])
        self.assertIsNone(self.store.undo_status()['operation_id'])
        self.assertIsNone(self.store.conn.execute('SELECT id FROM documents WHERE id=?', (self.item.document_id,)).fetchone())
        self.assertFalse(self.item.stored_path.exists())
        self.assertIsNone(self.store.conn.execute('SELECT sha256 FROM blobs WHERE sha256=?', (self.item.sha256,)).fetchone())
        logs = self.logs()
        self.assertTrue(any(r['event'] == 'store.unmirrored_document_removed' for r in logs))
        self.assertTrue(any(r['event'] == 'store.unreferenced_blob_removed' for r in logs))
        summary = next(r for r in logs if r['event'] == 'library.orphan_cleanup')
        self.assertEqual(summary['result'], 'success')
        self.assertEqual(summary['details']['documents_removed'], 1)
        self.assertEqual(summary['details']['reclaimed_bytes'], self.item.size)

    def test_live_undo_still_restores_deleted_mirror_before_shutdown(self):
        self.delete_last()
        status = self.store.undo_status()
        with self.assertRaises(ValueError):
            self.store.cleanup_unmirrored_documents(set())
        self.store.undo(status['library_id'], status['operation_id'])
        self.assertEqual(self.store.get_item(self.item_id), self.item)
        self.shutdown()
        self.assertEqual(self.store.get_item(self.item_id), self.item)
        self.assertTrue(self.item.stored_path.exists())

    def test_referenced_document_and_shared_blob_survive(self):
        with self.store.transaction():
            cursor = self.store.conn.execute('INSERT INTO documents(current_hash,original_name,created_at,updated_at) SELECT current_hash,original_name,created_at,updated_at FROM documents WHERE id=?', (self.item.document_id,))
            orphan_id = cursor.lastrowid
        self.shutdown()
        self.assertIsNone(self.store.conn.execute('SELECT id FROM documents WHERE id=?', (orphan_id,)).fetchone())
        self.assertEqual(self.store.get_item(self.item_id), self.item)
        self.assertTrue(self.item.stored_path.exists())

    def test_open_cache_protects_mirrorless_document_and_blob(self):
        cache = self.store.prepare_cache_directory('open_cache', 'copy')
        (cache / 'copy.txt').write_text('synthetic data', encoding='utf-8')
        self.store.register_open_cache_copy(cache, self.item.document_id, self.item.sha256, 'copy.txt')
        self.delete_last()
        self.shutdown()
        self.assertIsNotNone(self.store.conn.execute('SELECT id FROM documents WHERE id=?', (self.item.document_id,)).fetchone())
        self.assertTrue(self.item.stored_path.exists())
        summary = next(r for r in self.logs() if r['event'] == 'library.orphan_cleanup')
        self.assertEqual(summary['details']['documents_protected'], 1)

    def test_edited_open_cache_is_synced_and_document_is_retained(self):
        cache = self.store.prepare_cache_directory('open_cache', 'copy')
        path = cache / 'copy.txt'
        path.write_text('synthetic data', encoding='utf-8')
        self.store.register_open_cache_copy(cache, self.item.document_id, self.item.sha256, 'copy.txt')
        path.write_text('edited synthetic data for sync', encoding='utf-8')
        self.delete_last()
        self.shutdown()
        current = self.store.document_blob(self.item.document_id)
        self.assertEqual(current.stored_path.read_text(encoding='utf-8'), 'edited synthetic data for sync')
        self.assertTrue(path.exists())
        self.assertTrue(any(r['event'] == 'library.orphan_cleanup' and r['result'] == 'success' for r in self.logs()))

    def test_rename_failure_is_logged_and_retried_later(self):
        self.delete_last()
        original_rename = Path.rename
        def fail_blob(path, target):
            if path == self.item.stored_path:
                raise PermissionError('injected rename failure')
            return original_rename(path, target)
        with mock.patch('pathlib.Path.rename', fail_blob):
            self.shutdown()
        self.assertTrue(self.item.stored_path.exists())
        self.assertIsNotNone(self.store.conn.execute('SELECT sha256 FROM blobs WHERE sha256=?', (self.item.sha256,)).fetchone())
        summary = next(r for r in self.logs() if r['event'] == 'library.orphan_cleanup')
        self.assertEqual(summary['result'], 'failure')
        self.assertEqual(summary['details']['blobs_failed'], 1)
        self.assertTrue(any(r['event'] == 'store.blob_cleanup_rename_failed' for r in self.logs()))
        self.shutdown()
        self.assertFalse(self.item.stored_path.exists())

    def test_staged_file_unlink_failure_is_logged_without_false_reclaimed_bytes(self):
        self.delete_last()
        original_unlink = Path.unlink
        def fail_temporary(path, *args, **kwargs):
            if path.name.startswith('.bookmanager-tmp-'):
                raise PermissionError('injected unlink failure')
            return original_unlink(path, *args, **kwargs)
        with mock.patch('pathlib.Path.unlink', fail_temporary):
            self.shutdown()
        staged = list(self.item.stored_path.parent.glob('.bookmanager-tmp-*'))
        self.assertEqual(len(staged), 1)
        self.assertEqual(staged[0].read_text(encoding='utf-8'), 'synthetic data')
        summary = next(r for r in self.logs() if r['event'] == 'library.orphan_cleanup')
        self.assertEqual(summary['result'], 'failure')
        self.assertEqual(summary['details']['reclaimed_bytes'], 0)
        self.assertEqual(summary['details']['blobs_failed'], 1)
        self.assertTrue(any(r['event'] == 'store.blob_unlink_failed' for r in self.logs()))

    def test_invalid_cache_causes_fail_closed_and_is_logged(self):
        cache = self.store.prepare_cache_directory('open_cache', 'broken')
        (cache / 'file.txt').write_text('do not remove', encoding='utf-8')
        self.delete_last()
        self.shutdown()
        self.assertTrue(self.item.stored_path.exists())
        self.assertTrue((cache / 'file.txt').exists())
        self.assertIsNotNone(self.store.conn.execute('SELECT id FROM documents WHERE id=?', (self.item.document_id,)).fetchone())
        summary = next(r for r in self.logs() if r['event'] == 'library.orphan_cleanup')
        self.assertEqual(summary['result'], 'failure')
        self.assertTrue(any(r['event'] == 'store.unmirrored_cleanup_skipped' for r in self.logs()))

    def test_document_cleanup_failure_leaves_data_and_logs_failure(self):
        self.delete_last()
        with mock.patch.object(LibraryStore, 'cleanup_unmirrored_documents', side_effect=sqlite3.OperationalError('injected')):
            self.shutdown()
        self.assertIsNotNone(self.store.conn.execute('SELECT id FROM documents WHERE id=?', (self.item.document_id,)).fetchone())
        self.assertTrue(self.item.stored_path.exists())
        summary = next(r for r in self.logs() if r['event'] == 'library.orphan_cleanup')
        self.assertEqual(summary['result'], 'failure')
        self.assertTrue(any(r['event'] == 'store.unmirrored_cleanup_failed' for r in self.logs()))

    def test_missing_blob_preserves_document_and_reports_failure(self):
        self.delete_last()
        self.item.stored_path.unlink()
        self.shutdown()
        self.assertIsNotNone(self.store.conn.execute('SELECT id FROM documents WHERE id=?', (self.item.document_id,)).fetchone())
        summary = next(r for r in self.logs() if r['event'] == 'library.orphan_cleanup')
        self.assertEqual(summary['result'], 'failure')
        self.assertEqual(summary['details']['documents_failed'], 1)
        self.assertTrue(any(r['event'] == 'store.unmirrored_document_preserved' for r in self.logs()))

    def test_blob_commit_failure_restores_file_and_record_for_retry(self):
        self.delete_last()
        with self.store.transaction():
            self.store.conn.execute('DELETE FROM undo_state')
        self.store.cleanup_unmirrored_documents(set())
        def authorizer(action, arg1, arg2, database, trigger):
            if action == sqlite3.SQLITE_TRANSACTION and arg1 == 'COMMIT':
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK
        self.store.conn.set_authorizer(authorizer)
        try:
            with self.assertRaises(sqlite3.DatabaseError):
                self.store.cleanup_unreferenced_blobs()
        finally:
            self.store.conn.set_authorizer(None)
        self.assertTrue(self.item.stored_path.exists())
        self.assertIsNotNone(self.store.conn.execute('SELECT sha256 FROM blobs WHERE sha256=?', (self.item.sha256,)).fetchone())
        self.assertEqual(self.store.cleanup_unreferenced_blobs(), self.item.size)
        self.assertFalse(self.item.stored_path.exists())


if __name__ == '__main__':
    unittest.main()
