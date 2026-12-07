from __future__ import annotations

import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from bookmanager.naming import StructuredFileName, build_structured_file_name
from bookmanager.store import (
    MIGRATION_COMPLETE_MARKER,
    MIGRATION_STAGING_PREFIX,
    LibraryStore,
    _legacy_name_parts,
    migrate_library_home,
    resolve_default_library_home,
)


class LibraryMigrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.env = mock.patch.dict(os.environ, {'BOOKMANAGER_DIAGNOSTIC_HOME': str(self.root / 'diagnostics')})
        self.env.start()

    def tearDown(self) -> None:
        self.env.stop()
        self.temporary.cleanup()

    def make_library(self, home: Path, *, content: str = 'book contents'):
        store = LibraryStore(home)
        try:
            source = self.root / 'Book.txt'
            source.write_text(content, encoding='utf-8')
            item_id = store.add_local_file(source, 1)
            item = store.get_item(item_id)
        finally:
            store.close()
        return item

    def test_chinese_display_names_upgrade_once_preserving_records(self):
        home = self.root / 'chinese-names'
        store = LibraryStore(home)
        source = self.root / 'source.txt'
        source.write_text('content', encoding='utf-8')
        parts = StructuredFileName('ABC', '001', '主标题', '副标题', '2', '作者', '.txt', '中文')
        chinese = store.add_local_file(source, 1, name_parts=parts, note='保留备注', tags=['标签'])
        folder = store.create_folder(1, '镜像')
        mirror = store.mirror_item(chinese, folder)
        english = store.add_local_file(source, 1)
        with store.conn:
            store.conn.execute("UPDATE items SET display_name = ? WHERE id IN (?, ?)", ('ABC001 主标题 - 副标题 - 第二版 _ 作者.txt', chinese, mirror))
            store.conn.execute('PRAGMA user_version = 6')
        before = [store.get_item(i) for i in (chinese, mirror, english)]
        store.close()

        store = LibraryStore(home)
        try:
            after = [store.get_item(i) for i in (chinese, mirror, english)]
            for old, new in zip(before[:2], after[:2]):
                self.assertEqual(new.display_name, 'ABC001 主标题•副标题•第二版 _ 作者.txt')
                self.assertEqual((new.id, new.document_id, new.name_parts, new.note, new.tags, new.stored_path),
                                 (old.id, old.document_id, old.name_parts, old.note, old.tags, old.stored_path))
                self.assertEqual(new.stored_path.read_text(), 'content')
            self.assertEqual(after[2], before[2])
            self.assertEqual(store.conn.execute('PRAGMA user_version').fetchone()[0], 7)
        finally:
            store.close()
        store = LibraryStore(home)
        try:
            self.assertEqual(store.get_item(chinese).display_name, after[0].display_name)
        finally:
            store.close()

    def test_chinese_display_name_migration_rolls_back_on_error(self):
        home = self.root / 'failed-name-migration'
        store = LibraryStore(home)
        source = self.root / 'source.txt'
        source.write_text('content', encoding='utf-8')
        parts = StructuredFileName('', '', '标题', '副题', '1', '', '.txt', '中文')
        first = store.add_local_file(source, 1, name_parts=parts)
        second = store.add_local_file(source, 1, name_parts=parts)
        with store.conn:
            store.conn.execute("UPDATE items SET display_name = '标题 - 副题.txt'")
            store.conn.execute(f"CREATE TRIGGER fail_name_upgrade BEFORE UPDATE OF display_name ON items WHEN OLD.id = {second} BEGIN SELECT RAISE(ABORT, 'injected migration failure'); END")
            store.conn.execute('PRAGMA user_version = 6')
        store.close()
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'injected migration failure'):
            LibraryStore(home)
        connection = sqlite3.connect(home / 'library.db')
        try:
            self.assertEqual(connection.execute('PRAGMA user_version').fetchone()[0], 6)
            self.assertEqual(connection.execute('SELECT display_name FROM items ORDER BY id').fetchall(), [('标题 - 副题.txt',), ('标题 - 副题.txt',)])
            connection.execute('DROP TRIGGER fail_name_upgrade')
            connection.commit()
        finally:
            connection.close()
        store = LibraryStore(home)
        try:
            self.assertEqual(store.get_item(first).display_name, '标题•副题.txt')
            self.assertEqual(store.get_item(second).display_name, '标题•副题.txt')
        finally:
            store.close()

    def staging_paths(self):
        return [path for path in self.root.iterdir() if path.name.startswith(MIGRATION_STAGING_PREFIX)]

    def test_successful_migration_copies_the_library_and_retains_the_source(self):
        source = self.root / 'old'
        target = self.root / 'new'
        target.mkdir()  # preflight creates the empty target before migrating
        item = self.make_library(source)

        migrate_library_home(source, target)

        self.assertTrue((target / 'library.db').is_file())
        self.assertTrue((source / 'library.db').exists())
        self.assertTrue((source / 'blobs').exists())
        self.assertEqual(self.staging_paths(), [])
        self.assertFalse((target / MIGRATION_COMPLETE_MARKER).exists())
        store = LibraryStore(target)
        try:
            restored = store.get_item(item.id)
            self.assertEqual(restored.display_name, item.display_name)
            self.assertTrue(restored.stored_path.is_file())
            self.assertEqual(restored.stored_path.read_bytes(), b'book contents')
            self.assertTrue(restored.stored_path.is_relative_to(target.resolve() / 'blobs'))
        finally:
            store.close()

    def test_migration_retries_after_a_partial_copy_failure(self):
        source = self.root / 'old'
        target = self.root / 'new'
        item = self.make_library(source)

        with mock.patch('bookmanager.store.shutil.copy2', side_effect=OSError('disk full')):
            with self.assertRaisesRegex(OSError, '迁移资料库失败'):
                migrate_library_home(source, target)

        self.assertFalse(target.exists())
        self.assertTrue((source / 'library.db').is_file())
        self.assertEqual(self.staging_paths(), [])

        migrate_library_home(source, target)
        store = LibraryStore(target)
        try:
            self.assertEqual(store.get_item(item.id).stored_path.read_bytes(), b'book contents')
        finally:
            store.close()

    def test_database_rewrite_failure_never_publishes_a_partial_target(self):
        source = self.root / 'old'
        target = self.root / 'new'
        self.make_library(source)

        with mock.patch(
            'bookmanager.store._rewrite_blob_paths_in_database',
            side_effect=sqlite3.OperationalError('disk I/O error'),
        ):
            with self.assertRaisesRegex(OSError, '迁移资料库失败'):
                migrate_library_home(source, target)

        self.assertFalse(target.exists())
        self.assertTrue((source / 'library.db').is_file())
        self.assertEqual(self.staging_paths(), [])

    def test_failed_atomic_rename_leaves_no_target_and_cleans_staging(self):
        source = self.root / 'old'
        target = self.root / 'new'
        target.mkdir()
        self.make_library(source)

        with mock.patch('bookmanager.store.os.replace', side_effect=OSError('rename failed')):
            with self.assertRaisesRegex(OSError, '迁移资料库失败'):
                migrate_library_home(source, target)

        self.assertFalse(target.exists())
        self.assertTrue((source / 'library.db').is_file())
        self.assertEqual(self.staging_paths(), [])

    def test_stale_staging_directory_from_a_crash_is_discarded(self):
        source = self.root / 'old'
        target = self.root / 'new'
        item = self.make_library(source)
        stale = self.root / f'{MIGRATION_STAGING_PREFIX}{target.name}-stale'
        stale.mkdir()
        (stale / 'library.db').write_text('abandoned partial copy', encoding='utf-8')

        migrate_library_home(source, target)

        self.assertFalse(stale.exists())
        store = LibraryStore(target)
        try:
            self.assertEqual(store.get_item(item.id).stored_path.read_bytes(), b'book contents')
        finally:
            store.close()

    def test_non_empty_target_and_same_source_are_rejected_without_moving_data(self):
        source = self.root / 'old'
        self.make_library(source)
        same = self.make_library(self.root / 'other')
        migrate_library_home(source, source)
        non_empty = self.root / 'occupied'
        non_empty.mkdir()
        (non_empty / 'keep.txt').write_text('keep', encoding='utf-8')

        with self.assertRaisesRegex(OSError, '必须为空'):
            migrate_library_home(source, non_empty)

        self.assertTrue((source / 'library.db').is_file())
        self.assertTrue((non_empty / 'keep.txt').is_file())
        self.assertTrue((self.root / 'other' / 'library.db').is_file())
        self.assertEqual(same.display_name, 'Book.txt')

    def test_historical_dirty_display_names_survive_startup_migration(self):
        source = self.root / 'old'
        target = self.root / 'new'
        store = LibraryStore(source)
        try:
            original = self.root / 'Clean Book.txt'
            original.write_text('dirty contents', encoding='utf-8')
            item_id = store.add_local_file(original, 1)
            dirty_name = 'Bad\x01/Title: <Book>.txt'
            with store.conn:
                store.conn.execute(
                    'UPDATE items SET display_name = ?, name_data = ? WHERE id = ?',
                    (dirty_name, 'not-json{', item_id),
                )
                # Simulate a library written by a pre-versioning release.
                store.conn.execute('PRAGMA user_version = 0')
        finally:
            store.close()

        migrate_library_home(source, target)

        # Opening the migrated library must sanitize the historical row, not crash.
        store = LibraryStore(target)
        try:
            item = store.get_item(item_id)
            parts = item.name_parts
            self.assertEqual(item.display_name, dirty_name)
            self.assertNotIn('\x01', parts.main_title)
            self.assertNotIn('/', parts.main_title)
            self.assertNotIn('<', parts.main_title)
            self.assertEqual(parts.extension, '.txt')
        finally:
            store.close()

    def test_default_library_resolution_migrates_legacy_dirty_data(self):
        source = self.root / 'legacy'
        target = self.root / 'installed'
        store = LibraryStore(source)
        try:
            original = self.root / 'Clean Book.txt'
            original.write_text('dirty contents', encoding='utf-8')
            item_id = store.add_local_file(original, 1)
            with store.conn:
                store.conn.execute(
                    'UPDATE items SET display_name = ?, name_data = ? WHERE id = ?',
                    ('Bad\x02/Title<>.txt', '[]', item_id),
                )
                store.conn.execute('PRAGMA user_version = 0')
        finally:
            store.close()

        with (
            mock.patch('bookmanager.store.DEFAULT_LIBRARY_HOME', target),
            mock.patch('bookmanager.store.PROJECT_LIBRARY_HOME', source),
            mock.patch('bookmanager.store.configured_library_home', return_value=None),
            mock.patch.dict(os.environ, {'BOOK_MANAGER_HOME': ''}),
        ):
            resolved, migrated = resolve_default_library_home()

        self.assertEqual(resolved, target)
        self.assertTrue(migrated)
        self.assertTrue((target / 'library.db').is_file())
        self.assertTrue((source / 'library.db').exists())
        store = LibraryStore(resolved)
        try:
            self.assertEqual(store.get_item(item_id).name_parts.extension, '.txt')
        finally:
            store.close()

    def test_nested_homes_are_rejected_before_creating_staging(self):
        source = self.root / 'old'
        self.make_library(source)
        for target in (source / 'child', self.root):
            with self.subTest(target=target), self.assertRaisesRegex(OSError, '不能互相包含'):
                migrate_library_home(source, target)
        self.assertFalse((source / 'child').exists())
        self.assertEqual(self.staging_paths(), [])

    def test_backup_includes_committed_wal_without_copying_sidecars(self):
        source, target = self.root / 'old', self.root / 'new'
        store = LibraryStore(source)
        try:
            store.conn.execute('PRAGMA wal_autocheckpoint = 0')
            with store.conn:
                store.conn.execute("UPDATE folders SET name = 'WAL name' WHERE id = 1")
            self.assertTrue((source / 'library.db-wal').exists())
            import shutil
            original = shutil.copy2
            def copy(src, dst, *args, **kwargs):
                self.assertFalse(Path(src).name.startswith('library.db'))
                return original(src, dst, *args, **kwargs)
            with mock.patch('bookmanager.store.shutil.copy2', side_effect=copy):
                migrate_library_home(source, target)
            with sqlite3.connect(target / 'library.db') as conn:
                self.assertEqual(conn.execute('SELECT name FROM folders WHERE id = 1').fetchone()[0], 'WAL name')
        finally:
            store.close()

    def test_invalid_blob_or_foreign_key_never_publishes_target(self):
        for corruption in ('hash', 'missing', 'foreign_key', 'outside'):
            with self.subTest(corruption=corruption):
                source, target = self.root / corruption, self.root / (corruption + '-target')
                item = self.make_library(source)
                if corruption == 'hash':
                    item.stored_path.write_bytes(b'corrupt')
                elif corruption == 'missing':
                    item.stored_path.unlink()
                else:
                    with sqlite3.connect(source / 'library.db') as conn:
                        if corruption == 'foreign_key':
                            conn.execute('UPDATE items SET document_id = 999999')
                        else:
                            conn.execute('UPDATE blobs SET stored_path = ?', (str(self.root / 'Book.txt'),))
                with self.assertRaises(OSError):
                    migrate_library_home(source, target)
                self.assertFalse(target.exists())
                self.assertTrue((source / 'library.db').exists())
                self.assertEqual(self.staging_paths(), [])

    def test_staged_corruption_is_detected_before_publication(self):
        source, target = self.root / 'old', self.root / 'new'
        self.make_library(source)
        from bookmanager.store import _rewrite_blob_paths_in_database
        def corrupt(db, old, new):
            _rewrite_blob_paths_in_database(db, old, new)
            db.write_bytes(b'not sqlite')
        with mock.patch('bookmanager.store._rewrite_blob_paths_in_database', side_effect=corrupt):
            with self.assertRaises(OSError):
                migrate_library_home(source, target)
        self.assertFalse(target.exists())
        self.assertTrue((source / 'library.db').exists())

    def test_legacy_name_parts_cleans_unsupported_characters(self):
        for dirty in (
            'Bad\x00\x01Name.txt',
            'Chapter/One: <Intro>.pdf',
            'A _ B - C _ D.txt',
            'Book\twith\nnewlines.pdf',
        ):
            with self.subTest(dirty=dirty):
                parts = _legacy_name_parts(dirty)
                self.assertTrue(build_structured_file_name(parts))


if __name__ == '__main__':
    unittest.main()
