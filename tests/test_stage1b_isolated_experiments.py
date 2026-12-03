"""1B compatibility experiments, NOT a production recovery implementation.

Only temporary libraries are used. A pinned pre-guard Git revision is extracted
into a temporary directory and invoked in a separate interpreter. Experiment
receipts are synthetic and must never be used in a real library.
"""
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

from bookmanager.store import LibraryStore

OLD_REVISION = '611c346ba916e5931fd1a3efe41cd4cf5bc3bde0'
ROOT = Path(__file__).resolve().parent.parent


class IsolatedCompatibilityExperiments(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.old_tmp = tempfile.TemporaryDirectory(prefix='bookmanager-old-code-')
        cls.old_root = Path(cls.old_tmp.name)
        archive = subprocess.run(['git', 'archive', '--format=tar', OLD_REVISION, 'bookmanager'],
                                 cwd=ROOT, capture_output=True, check=True).stdout
        with tarfile.open(fileobj=io.BytesIO(archive), mode='r:') as tar:
            tar.extractall(cls.old_root, filter='data')

    @classmethod
    def tearDownClass(cls):
        cls.old_tmp.cleanup()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='bookmanager-1b-exp-')
        self.root = Path(self.tmp.name)
        self.home = self.root / 'library'
        self.env = mock.patch.dict(os.environ, {'BOOK_MANAGER_HOME': str(self.home),
                                                  'BOOKMANAGER_DIAGNOSTIC_HOME': str(self.root / 'diag')})
        self.env.start()
        self.store = LibraryStore(self.home, run_maintenance=False)

    def tearDown(self):
        self.store.close()
        self.env.stop()
        self.tmp.cleanup()

    def old(self, program, *arguments, expected=0):
        env = {**os.environ, 'PYTHONPATH': str(self.old_root),
               'BOOK_MANAGER_HOME': str(self.home),
               'BOOKMANAGER_DIAGNOSTIC_HOME': str(self.root / 'diag'),
               'PYTHONDONTWRITEBYTECODE': '1'}
        result = subprocess.run([sys.executable, '-c', program, str(self.home), *map(str, arguments)],
                                cwd=self.old_root, env=env, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, expected, result.stderr)
        return result.stdout

    def receipt(self, request, state, payload, *, owner_pid=0, content_hash=''):
        self.store.conn.execute("""INSERT INTO import_requests
            (request_id, fingerprint, content_hash, owner_pid, state, result_json, created_at)
            VALUES(?,?,?,?,?,?,?)""", (request, 'experiment-only', content_hash, owner_pid, state,
                                         json.dumps(payload), 'experiment'))

    def test_commit_or_process_exit_couples_row_and_experimental_receipt(self):
        child = r'''import json, os, sqlite3, sys
home, marker, commit = sys.argv[1:]
db = sqlite3.connect(home + '/library.db')
db.execute('PRAGMA foreign_keys=ON')
db.execute('BEGIN IMMEDIATE')
db.execute("INSERT INTO folders(parent_id,name,created_at) VALUES(1,?, 'exp')", (marker,))
db.execute("INSERT INTO import_requests(request_id,fingerprint,owner_pid,state,result_json,created_at) VALUES(?,?,0,'success',?,'exp')", (marker, 'experiment-only', json.dumps({'recovery': marker})))
if commit == 'yes': db.commit()
os._exit(17)
'''
        self.old(child, 'EXP_rollback', 'no', expected=17)
        self.old(child, 'EXP_commit', 'yes', expected=17)
        self.store.close()
        self.store = LibraryStore(self.home, run_maintenance=False)
        for marker, expected in [('EXP_rollback', 0), ('EXP_commit', 1)]:
            with self.subTest(marker=marker):
                self.assertEqual(self.store.conn.execute('SELECT count(*) FROM folders WHERE name=?', (marker,)).fetchone()[0], expected)
                self.assertEqual(self.store.conn.execute('SELECT count(*) FROM import_requests WHERE request_id=?', (marker,)).fetchone()[0], expected)

    def test_old_status_overwrites_pending_and_exposes_success_payload(self):
        with self.store.transaction():
            self.receipt('EXP_pending', 'pending', {'recovery': {'change': 'must-survive'}})
            self.receipt('EXP_success', 'success', {'recovery': {'change': 'private'}})
        script = r'''import json, sys
from bookmanager.store import LibraryStore
from bookmanager.importing import import_status
s = LibraryStore(sys.argv[1], run_maintenance=False)
try: print(json.dumps(import_status(s, sys.argv[2])))
finally: s.close()
'''
        pending = json.loads(self.old(script, 'EXP_pending'))
        self.assertEqual(pending['state'], 'failed')
        self.assertNotIn('recovery', pending)
        self.assertNotIn('recovery', json.loads(self.store.conn.execute("SELECT result_json FROM import_requests WHERE request_id='EXP_pending'").fetchone()[0]))
        success = json.loads(self.old(script, 'EXP_success'))
        self.assertEqual(success['recovery'], {'change': 'private'})

    def test_receipt_alone_preserves_undo_but_business_write_invalidates(self):
        self.store.create_folder(1, 'undoable')
        before = self.store.undo_status()
        self.assertTrue(before['operation_id'])
        with self.store.transaction():
            self.receipt('EXP_undo', 'success', {'recovery': 'experiment'})
        self.assertEqual(self.store.undo_status(), before)
        with self.store.transaction():
            self.store.conn.execute("INSERT INTO folders(parent_id,name,created_at) VALUES(1,'business','exp')")
        self.assertIsNone(self.store.undo_status()['operation_id'])

    def test_old_writer_obeys_sqlite_lock_only_while_transaction_is_held(self):
        folder = self.store.create_folder(1, 'before')
        script = r'''import sqlite3, sys
from bookmanager.store import LibraryStore
s = LibraryStore(sys.argv[1], run_maintenance=False)
s.conn.execute('PRAGMA busy_timeout=0')
try:
    try:
        s.rename_folder(int(sys.argv[2]), 'after')
        print('written')
    except sqlite3.OperationalError as exc:
        if 'locked' not in str(exc): raise
        print('locked')
finally: s.close()
'''
        with self.store.transaction():
            self.assertEqual(self.old(script, folder).strip(), 'locked')
            self.assertEqual(self.store.get_folder(folder).name, 'before')
        self.assertEqual(self.old(script, folder).strip(), 'written')
        self.assertEqual(self.store.get_folder(folder).name, 'after')

    def test_old_writer_aba_restores_identical_row_without_detectable_generation(self):
        folder = self.store.create_folder(1, 'original')
        before = tuple(self.store.conn.execute('SELECT * FROM folders WHERE id=?', (folder,)).fetchone())
        script = r'''import sys
from bookmanager.store import LibraryStore
s = LibraryStore(sys.argv[1], run_maintenance=False)
try:
    s.rename_folder(int(sys.argv[2]), 'changed')
    s.rename_folder(int(sys.argv[2]), 'original')
finally: s.close()
'''
        self.old(script, folder)
        after = tuple(self.store.conn.execute('SELECT * FROM folders WHERE id=?', (folder,)).fetchone())
        self.assertEqual(before, after)

    def test_old_articles_side_effect_and_gc_ignore_recovery_receipt(self):
        target = self.store.create_folder(1, 'Target')
        source = self.root / 'article.txt'
        source.write_text('isolated article data', encoding='utf-8')
        script = r'''import sys
from bookmanager.store import LibraryStore
s = LibraryStore(sys.argv[1], run_maintenance=False)
try: s.add_local_file(sys.argv[2], int(sys.argv[3]), tags=['article'])
finally: s.close()
'''
        self.old(script, source, target)
        articles = self.store.conn.execute("SELECT id FROM folders WHERE name='Articles'").fetchone()
        self.assertIsNotNone(articles)
        self.assertEqual(self.store.conn.execute('SELECT count(*) FROM items WHERE folder_id=?', (articles['id'],)).fetchone()[0], 1)
        orphan = self.root / 'orphan.txt'
        orphan.write_text('recoverable staged blob', encoding='utf-8')
        prepared = self.store.prepare_blob(orphan)
        path = self.store.install_prepared_blob(prepared, 'text/plain', '.txt')
        with self.store.transaction():
            self.receipt('EXP_blob', 'success', {'recovery': 'needs-blob'}, content_hash=prepared.sha256)
        self.assertTrue(path.exists())
        self.old(r'''import sys
from bookmanager.store import LibraryStore
s = LibraryStore(sys.argv[1], run_maintenance=False)
try: s.cleanup_unreferenced_blobs()
finally: s.close()
''')
        self.assertFalse(path.exists())
        self.assertIsNotNone(self.store.conn.execute("SELECT 1 FROM import_requests WHERE request_id='EXP_blob'").fetchone())


if __name__ == '__main__':
    unittest.main()
