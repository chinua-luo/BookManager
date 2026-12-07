from pathlib import Path
import tempfile
import unittest
import sqlite3
from unittest import mock

from bookmanager.store import LibraryStore


class UndoStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / 'library'
        self.store = LibraryStore(self.home)
        self.source = self.root / 'book.txt'
        self.source.write_text('example', encoding='utf-8')

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def undo(self):
        status = self.store.undo_status()
        self.assertTrue(status['operation_id'])
        return self.store.undo(status['library_id'], status['operation_id'])

    def test_deleted_mirror_restores_identity_tags_and_blob_after_reopen(self):
        item_id = self.store.add_local_file(self.source, 1, tags=['first', 'second'], note='note')
        before = self.store.get_item(item_id)
        self.store.delete_item(item_id)
        self.store.close()
        self.store = LibraryStore(self.home)
        self.undo()
        after = self.store.get_item(item_id)
        self.assertEqual(before, after)
        self.assertTrue(after.stored_path.is_file())
        self.assertIsNone(self.store.undo_status()['operation_id'])

    def test_single_mirror_undo_preserves_original_and_existing_mirrors(self):
        source = self.store.add_local_file(self.source, 1, tags=['first', 'second'], note='note')
        target = self.store.create_folder(1, 'target')
        earlier = self.store.mirror_item(source, target)
        original = self.store.get_item(source)
        existing = self.store.get_item(earlier)
        mirror = self.store.create_mirror(source, target)
        status = self.store.undo_status()
        self.assertEqual(status['summary'], '创建镜像')
        self.assertEqual(self.store.get_item(mirror).tags, original.tags)
        self.undo()
        with self.assertRaises(ValueError):
            self.store.get_item(mirror)
        self.assertEqual(self.store.get_item(source), original)
        self.assertEqual(self.store.get_item(earlier), existing)
        self.assertTrue(original.stored_path.is_file())

    def test_batch_mirror_is_one_atomic_undo(self):
        first = self.store.add_local_file(self.source, 1, tags=['first'], note='note')
        other_source = self.root / 'second.txt'
        other_source.write_text('different', encoding='utf-8')
        second = self.store.add_local_file(other_source, 1, tags=['second'])
        target = self.store.create_folder(1, 'target')
        old_items = [self.store.get_item(first), self.store.get_item(second)]
        objects = [{'kind': 'file', 'id': first}, {'kind': 'file', 'id': second}]
        self.store.batch_mirror(self.store.undo_status()['library_id'], objects, target)
        mirrors = self.store.list_items(target)
        self.assertEqual(len(mirrors), 2)
        self.assertEqual(self.store.undo_status()['summary'], '批量创建镜像')
        self.undo()
        self.assertEqual(self.store.list_items(target), [])
        self.assertEqual([self.store.get_item(first), self.store.get_item(second)], old_items)
        self.assertTrue(all(item.stored_path.is_file() for item in old_items))

    def test_batch_mirror_undo_failure_rolls_back_and_retains_record(self):
        first = self.store.add_local_file(self.source, 1, tags=['first'])
        target = self.store.create_folder(1, 'target')
        self.store.batch_mirror(self.store.undo_status()['library_id'], [{'kind': 'file', 'id': first}], target)
        status = self.store.undo_status()
        before = self.store.list_items(target)
        def authorizer(action, arg1, arg2, database, trigger):
            if action == sqlite3.SQLITE_DELETE and arg1 == 'items':
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK
        self.store.conn.set_authorizer(authorizer)
        try:
            with self.assertRaises(sqlite3.DatabaseError):
                self.undo()
        finally:
            self.store.conn.set_authorizer(None)
        self.assertEqual(self.store.list_items(target), before)
        self.assertEqual(self.store.undo_status(), status)
        self.undo()
        self.assertEqual(self.store.list_items(target), [])

    def test_batch_mirror_failure_rolls_back_and_keeps_previous_undo(self):
        first = self.store.add_local_file(self.source, 1, tags=['first'])
        other_source = self.root / 'second.txt'
        other_source.write_text('different', encoding='utf-8')
        second = self.store.add_local_file(other_source, 1, tags=['second'])
        target = self.store.create_folder(1, 'target')
        before = self.store.undo_status()
        original = self.store.mirror_item
        def fail_second(item_id, target_id):
            if item_id == second:
                raise ValueError('injected')
            return original(item_id, target_id)
        with mock.patch.object(self.store, 'mirror_item', side_effect=fail_second):
            with self.assertRaisesRegex(ValueError, 'injected'):
                self.store.batch_mirror(before['library_id'], [{'kind': 'file', 'id': first}, {'kind': 'file', 'id': second}], target)
        self.assertEqual(self.store.list_items(target), [])
        self.assertEqual(self.store.undo_status(), before)

    def test_internal_mirror_does_not_capture_an_import_as_undo(self):
        first = self.store.add_local_file(self.source, 1)
        target = self.store.create_folder(1, 'target')
        self.store.mirror_item(first, target)
        self.assertIsNone(self.store.undo_status()['operation_id'])

    def test_later_write_invalidates_mirror_undo(self):
        first = self.store.add_local_file(self.source, 1)
        target = self.store.create_folder(1, 'target')
        mirror = self.store.create_mirror(first, target)
        self.assertTrue(self.store.undo_status()['operation_id'])
        self.store.add_local_file(self.source, target)
        self.assertIsNone(self.store.undo_status()['operation_id'])
        self.assertEqual(self.store.get_item(mirror).document_id, self.store.get_item(first).document_id)

    def test_folder_operations_and_noop(self):
        folder = self.store.create_folder(1, 'one')
        self.store.rename_folder(folder, 'two')
        status = self.store.undo_status()
        self.store.rename_folder(folder, 'two')
        self.assertEqual(status, self.store.undo_status())
        self.undo()
        self.assertEqual(self.store.get_folder(folder).name, 'one')

    def test_edit_with_article_side_effects_reverts_only_affected_rows(self):
        item_id = self.store.add_local_file(self.source, 1, tags=['old'], note='old note')
        before = self.store.get_item(item_id)
        self.store.rename_item(item_id, before.name_parts, note='new note', tags=['article'])
        self.assertTrue(any(folder.name == 'Articles' for folder in self.store.folders(1)))
        self.undo()
        self.assertEqual(self.store.get_item(item_id), before)
        self.assertFalse(any(folder.name == 'Articles' for folder in self.store.folders(1)))

    def test_move_item_and_folder(self):
        folder = self.store.create_folder(1, 'A')
        other = self.store.create_folder(1, 'B')
        item_id = self.store.add_local_file(self.source, folder)
        before = self.store.get_item(item_id)
        self.store.move_item(item_id, other)
        self.undo()
        self.assertEqual(self.store.get_item(item_id), before)
        self.store.move_folder(folder, other)
        self.undo()
        self.assertEqual(self.store.get_folder(folder).parent_id, 1)

    def test_nonundoable_write_invalidates(self):
        self.store.create_folder(1, 'one')
        self.store.add_local_file(self.source, 1)
        self.assertIsNone(self.store.undo_status()['operation_id'])

    def test_stale_operation_does_not_change_data(self):
        folder = self.store.create_folder(1, 'one')
        status = self.store.undo_status()
        with self.assertRaises(ValueError):
            self.store.undo(status['library_id'], 'incorrect')
        self.assertEqual(self.store.get_folder(folder).name, 'one')
        self.assertEqual(status, self.store.undo_status())

    def test_blob_copy_does_not_hold_write_lock(self):
        original = self.store.prepare_blob
        observed = []
        def prepare(path):
            observed.append(self.store.conn.in_transaction)
            return original(path)
        with mock.patch.object(self.store, 'prepare_blob', side_effect=prepare):
            item_id = self.store.add_local_file(self.source, 1)
            item = self.store.get_item(item_id)
            replacement = self.root / 'new.txt'
            replacement.write_text('new content', encoding='utf-8')
            self.store.replace_document_content(item.document_id, replacement)
        self.assertEqual(observed, [False, False])

    def test_permanent_delete_restores_blob_if_commit_fails(self):
        item_id = self.store.add_local_file(self.source, 1)
        item = self.store.get_item(item_id)
        def authorizer(action, arg1, arg2, database, trigger):
            if action == sqlite3.SQLITE_TRANSACTION and arg1 == 'COMMIT':
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK
        self.store.conn.set_authorizer(authorizer)
        try:
            with self.assertRaises(sqlite3.DatabaseError):
                self.store.delete_underlying_file(item_id)
        finally:
            self.store.conn.set_authorizer(None)
        self.assertEqual(self.store.get_item(item_id), item)
        self.assertTrue(item.stored_path.is_file())

    def test_permanent_delete_locks_before_resolving_item(self):
        item_id = self.store.add_local_file(self.source, 1)
        original = self.store.get_item
        seen = []
        def get_item(value):
            seen.append(self.store.conn.in_transaction)
            return original(value)
        with mock.patch.object(self.store, 'get_item', side_effect=get_item):
            self.store.delete_underlying_file(item_id)
        self.assertEqual(seen, [True])

    def test_missing_blob_fails_without_consuming_undo(self):
        item_id = self.store.add_local_file(self.source, 1)
        item = self.store.get_item(item_id)
        self.store.delete_item(item_id)
        status = self.store.undo_status()
        item.stored_path.unlink()
        with self.assertRaises(ValueError):
            self.undo()
        self.assertEqual(status, self.store.undo_status())


if __name__ == '__main__':
    unittest.main()
