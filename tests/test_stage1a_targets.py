from __future__ import annotations

import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from bookmanager.stage1a_targets import targets_match_current_library
from bookmanager.store import LibraryStore


class TargetSnapshotTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = LibraryStore(self.root / 'a', run_maintenance=False)
        self.addCleanup(self.store.close)
        self.other = LibraryStore(self.root / 'b', run_maintenance=False)
        self.addCleanup(self.other.close)
        self.library = self.store.conn.execute('SELECT library_id FROM library_identity WHERE id=1').fetchone()[0]
        self.other_library = self.other.conn.execute('SELECT library_id FROM library_identity WHERE id=1').fetchone()[0]
        self.folder = self.store.create_folder(1, 'temporary')

    def check(self, ids, *, library=None, store=None):
        return targets_match_current_library(self.store if store is None else store,
                                             library_id=self.library if library is None else library,
                                             folder_ids=ids)

    def test_single_sql_snapshot_no_writes_or_source_access(self):
        before = list(self.store.conn.iterdump())
        total = self.store.conn.total_changes
        statements = []
        self.store.conn.set_trace_callback(statements.append)
        try:
            with mock.patch.object(Path, 'open', side_effect=AssertionError('unexpected source open')), \
                 mock.patch.object(Path, 'stat', side_effect=AssertionError('unexpected source stat')):
                result = self.check((self.folder, 1, self.folder))
        finally:
            self.store.conn.set_trace_callback(None)
        self.assertTrue(result)
        self.assertEqual(len(statements), 1)
        self.assertTrue(statements[0].lstrip().upper().startswith('SELECT'))
        self.assertEqual(self.store.conn.total_changes, total)
        self.assertEqual(list(self.store.conn.iterdump()), before)

    def test_default_and_invalid_and_cross_library_fail_closed(self):
        self.assertFalse(targets_match_current_library())
        for ids in ((), (True,), (0,), (-1,), ('1',), (1, 10**100), tuple(range(1, 102))):
            with self.subTest(ids=ids):
                self.assertFalse(self.check(ids))
        self.assertFalse(self.check((1,), library=self.other_library))
        self.assertFalse(self.check((1,), store=self.other))
        self.assertFalse(self.check((1, 999999)))
        self.assertFalse(self.check((1,), library='../invalid'))

    def test_maximum_unique_targets_and_legacy_deduplication(self):
        ids = [1, self.folder]
        ids.extend(self.store.create_folder(1, f'folder-{i}') for i in range(98))
        self.assertEqual(len(ids), 100)
        self.assertTrue(self.check(tuple(ids + [ids[0]])))
        extra = self.store.create_folder(1, 'one-more')
        self.assertFalse(self.check(tuple(ids + [extra])))

    def test_target_deleted_after_observation_is_not_a_persistent_grant(self):
        self.assertTrue(self.check((self.folder,)))
        self.store.delete_folder(self.folder)
        self.assertFalse(self.check((self.folder,)))

    def test_caller_write_transaction_can_hold_target_snapshot(self):
        second = sqlite3.connect(self.store.db_path, timeout=0)
        self.addCleanup(second.close)
        with self.store.transaction():
            self.assertTrue(self.check((self.folder,)))
            with self.assertRaises(sqlite3.OperationalError):
                second.execute('DELETE FROM folders WHERE id=?', (self.folder,))
        second.rollback()
        second.execute('DELETE FROM folders WHERE id=?', (self.folder,))
        second.commit()
        self.assertFalse(self.check((self.folder,)))

    def test_missing_identity_and_sql_failure_deny(self):
        self.store.conn.execute('DELETE FROM library_identity WHERE id=1')
        self.assertFalse(self.check((1,)))
        self.store.conn.execute('DROP TABLE library_identity')
        self.assertFalse(self.check((1,)))


if __name__ == '__main__':
    unittest.main()
