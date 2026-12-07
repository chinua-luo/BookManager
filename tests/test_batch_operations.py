from pathlib import Path
import tempfile
import unittest
from unittest import mock

from bookmanager.bridge import BridgeRequestHandler
from bookmanager.store import LibraryStore


class BatchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.home = root / 'library'
        self.store = LibraryStore(self.home)
        self.source = root / 'file.txt'
        self.source.write_text('example', encoding='utf-8')
        self.a = self.store.create_folder(1, 'A')
        self.b = self.store.create_folder(1, 'B')
        self.c = self.store.create_folder(self.a, 'C')
        self.item = self.store.add_local_file(self.source, self.a, tags=['tag'])
        self.library = self.store.undo_status()['library_id']

    def tearDown(self):
        self.store.close()
        self.temp.cleanup()

    def file(self, value=None):
        return {'kind': 'file', 'id': self.item if value is None else value}

    def folder(self, value):
        return {'kind': 'folder', 'id': value}

    def test_batch_move_has_one_undo_and_preserves_other_data(self):
        self.store.batch_move(self.library, [self.folder(self.c), self.file()], self.b)
        self.assertEqual(self.store.get_folder(self.c).parent_id, self.b)
        self.assertEqual(self.store.get_item(self.item).folder_id, self.b)
        status = self.store.undo_status()
        self.assertEqual(status['summary'], '批量移动')
        self.store.undo(self.library, status['operation_id'])
        self.assertEqual(self.store.get_folder(self.c).parent_id, self.a)
        self.assertEqual(self.store.get_item(self.item).folder_id, self.a)
        self.assertEqual(self.store.get_item(self.item).tags, ('tag',))

    def test_invalid_or_conflicting_selection_rolls_back_and_retains_undo(self):
        old = self.store.undo_status()
        for objects, target in [([self.folder(self.a)], self.c), ([self.file(), self.file()], self.b), ([self.file(), self.file(999999)], self.b), ([self.folder(1)], self.b)]:
            with self.assertRaises((ValueError, KeyError)):
                self.store.batch_move(self.library, objects, target)
            self.assertEqual(self.store.get_item(self.item).folder_id, self.a)
            self.assertEqual(self.store.undo_status(), old)

    def test_parent_dedup_and_folder_delete_invalidates_undo(self):
        self.store.batch_delete_folders(self.library, [self.folder(self.a), self.folder(self.c), self.file()])
        self.assertIsNone(self.store.undo_status()['operation_id'])
        self.assertTrue((self.store.blob_dir).is_dir())
        with self.assertRaises((ValueError, KeyError)):
            self.store.get_item(self.item)

    def test_files_delete_undo_and_mirror_conflict(self):
        self.store.batch_delete_files(self.library, [self.file()])
        status = self.store.undo_status()
        self.store.undo(self.library, status['operation_id'])
        self.assertEqual(self.store.get_item(self.item).tags, ('tag',))
        with self.assertRaises(ValueError):
            self.store.batch_mirror(self.library, [self.file()], self.a)
        self.store.batch_mirror(self.library, [self.file()], self.b)
        status = self.store.undo_status()
        self.assertEqual(status['summary'], '批量创建镜像')
        self.store.undo(self.library, status['operation_id'])
        self.assertEqual(self.store.get_item(self.item).tags, ('tag',))

    def test_folder_name_conflict_and_duplicate_document_do_not_change_data(self):
        self.store.create_folder(self.b, 'C')
        before = self.store.undo_status()
        with self.assertRaisesRegex(ValueError, '同名'):
            self.store.batch_move(self.library, [self.folder(self.c), self.file()], self.b)
        self.assertEqual(self.store.get_folder(self.c).parent_id, self.a)
        self.assertEqual(self.store.get_item(self.item).folder_id, self.a)
        self.assertEqual(self.store.undo_status(), before)
        self.store.mirror_item(self.item, self.b)
        before = self.store.undo_status()
        with self.assertRaisesRegex(ValueError, '已有'):
            self.store.batch_mirror(self.library, [self.file()], self.b)
        with self.assertRaisesRegex(ValueError, '已有'):
            self.store.batch_move(self.library, [self.file()], self.b)
        self.assertEqual(self.store.get_item(self.item).folder_id, self.a)
        self.assertEqual(self.store.undo_status(), before)

    def test_failure_mid_batch_rolls_back_all_mutations(self):
        second = self.store.create_folder(self.a, 'other')
        old = self.store.undo_status()
        original = self.store.move_folder
        def fail_second(folder_id, target_id):
            if folder_id == second:
                raise ValueError('injected')
            original(folder_id, target_id)
        with mock.patch.object(self.store, 'move_folder', side_effect=fail_second):
            with self.assertRaisesRegex(ValueError, 'injected'):
                self.store.batch_move(self.library, [self.folder(self.c), self.folder(second)], self.b)
        self.assertEqual(self.store.get_folder(self.c).parent_id, self.a)
        self.assertEqual(self.store.get_folder(second).parent_id, self.a)
        self.assertEqual(self.store.undo_status(), old)

    def test_endpoint_executes_snapshot_and_single_undo(self):
        payload = {'action': 'move', 'library_id': self.library, 'objects': [self.file()], 'target_id': self.b}
        handler = object.__new__(BridgeRequestHandler)
        handler.server = mock.Mock()
        handler.server.open_store.side_effect = lambda: LibraryStore(self.home, run_maintenance=False)
        handler._send_json = mock.Mock()
        handler._handle_post('/api/internal/batch/preview', payload)
        preview = handler._send_json.call_args.args[1]
        self.assertTrue(preview['names'])
        handler._handle_post('/api/internal/batch/execute', {**payload, 'fingerprint': preview['fingerprint']})
        self.assertEqual(self.store.get_item(self.item).folder_id, self.b)
        status = self.store.undo_status()
        self.store.undo(self.library, status['operation_id'])
        self.assertEqual(self.store.get_item(self.item).folder_id, self.a)

    def test_preview_fingerprint_rejects_changed_target_or_selection(self):
        payload = {'action': 'move', 'library_id': self.library, 'objects': [self.file()], 'target_id': self.b}
        with self.store.transaction():
            preview = self.store.batch_preview(self.library, payload['objects'], self.b)
        self.store.rename_folder(self.b, 'changed')
        handler = object.__new__(BridgeRequestHandler)
        handler.server = mock.Mock()
        handler.server.open_store.side_effect = lambda: LibraryStore(self.home, run_maintenance=False)
        handler._send_json = mock.Mock()
        with self.assertRaisesRegex(ValueError, '改变'):
            handler._handle_post('/api/internal/batch/execute', {**payload, 'fingerprint': preview['fingerprint']})
        self.assertEqual(self.store.get_item(self.item).folder_id, self.a)


if __name__ == '__main__':
    unittest.main()
