"""1B compatibility experiments, NOT a production recovery implementation.

Only temporary libraries are used. A pinned pre-guard Git revision is extracted
into a temporary directory and invoked in a separate interpreter. Experiment
receipts are synthetic and must never be used in a real library.
"""
import concurrent.futures
import hashlib
import io
import json
import os
import queue
import shutil
from pathlib import Path
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import threading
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

    def test_process_exit_between_blob_publish_and_db_insert_leaves_orphan(self):
        source = self.root / 'crash.txt'
        source.write_bytes(b'published before row commit')
        digest = hashlib.sha256(source.read_bytes()).hexdigest()
        blob = self.home / 'blobs' / digest[:2] / (digest + '.txt')
        self.old(r'''import os, sys
from pathlib import Path
import bookmanager.store as module
s = module.LibraryStore(sys.argv[1], run_maintenance=False)
p = s.prepare_blob(Path(sys.argv[2]))
replace = module.os.replace
def publish_then_exit(src, dst):
    replace(src, dst)
    os._exit(17)
module.os.replace = publish_then_exit
s.install_prepared_blob(p, 'text/plain', '.txt')
''', source, expected=17)
        self.store.close()
        self.store = LibraryStore(self.home, run_maintenance=False)
        self.assertEqual(blob.read_bytes(), source.read_bytes())
        self.assertIsNone(self.store.conn.execute('SELECT 1 FROM blobs WHERE sha256=?', (digest,)).fetchone())

    def test_process_exit_between_gc_unlink_and_commit_leaves_missing_blob(self):
        source = self.root / 'gc-crash.txt'
        source.write_bytes(b'unlinked before gc row delete')
        prepared = self.store.prepare_blob(source)
        blob = self.store.install_prepared_blob(prepared, 'text/plain', '.txt')
        self.old(r'''import os, sys
from pathlib import Path
from bookmanager.store import LibraryStore
s = LibraryStore(sys.argv[1], run_maintenance=False)
target = Path(sys.argv[2])
unlink = Path.unlink
def unlink_then_exit(path, *args, **kwargs):
    result = unlink(path, *args, **kwargs)
    if path == target: os._exit(17)
    return result
Path.unlink = unlink_then_exit
s.cleanup_unreferenced_blobs()
''', blob, expected=17)
        self.store.close()
        self.store = LibraryStore(self.home, run_maintenance=False)
        self.assertFalse(blob.exists())
        self.assertIsNotNone(self.store.conn.execute('SELECT 1 FROM blobs WHERE sha256=?', (prepared.sha256,)).fetchone())

    def test_external_lease_does_not_fence_an_unmodified_old_writer(self):
        folder = self.store.create_folder(1, 'before')
        lease = self.root / 'experimental-lease'
        lease.mkdir()  # atomic acquisition among cooperating users only
        self.assertTrue(lease.is_dir())
        self.old(r'''import sys
from bookmanager.store import LibraryStore
s = LibraryStore(sys.argv[1], run_maintenance=False)
try: s.rename_folder(int(sys.argv[2]), 'old-write')
finally: s.close()
''', folder)
        self.assertTrue(lease.is_dir())
        self.assertEqual(self.store.get_folder(folder).name, 'old-write')

    def test_live_data_version_detects_other_connection_aba_but_not_rows(self):
        folder = self.store.create_folder(1, 'original')
        before = tuple(self.store.conn.execute('SELECT * FROM folders WHERE id=?', (folder,)).fetchone())
        generation = self.store.conn.execute('PRAGMA data_version').fetchone()[0]
        self.old(r'''import sys
from bookmanager.store import LibraryStore
s = LibraryStore(sys.argv[1], run_maintenance=False)
try:
    s.rename_folder(int(sys.argv[2]), 'changed')
    s.rename_folder(int(sys.argv[2]), 'original')
finally: s.close()
''', folder)
        after = tuple(self.store.conn.execute('SELECT * FROM folders WHERE id=?', (folder,)).fetchone())
        self.assertEqual(before, after)
        current = self.store.conn.execute('PRAGMA data_version').fetchone()[0]
        self.assertNotEqual(generation, current)
        self.store.rename_folder(folder, 'same-connection-write')
        self.assertEqual(current, self.store.conn.execute('PRAGMA data_version').fetchone()[0])

    def test_private_copy_survives_legacy_gc_but_restored_blob_is_unpinned(self):
        source = self.root / 'source.txt'
        source.write_bytes(b'private backup is not a business object')
        prepared = self.store.prepare_blob(source)
        blob = self.store.install_prepared_blob(prepared, 'text/plain', '.txt')
        backup = self.root / 'outside-library' / 'backup'
        backup.parent.mkdir()
        shutil.copyfile(blob, backup)
        self.assertEqual(backup.read_bytes(), source.read_bytes())
        gc = r'''import sys
from bookmanager.store import LibraryStore
s = LibraryStore(sys.argv[1], run_maintenance=False)
try: s.cleanup_unreferenced_blobs()
finally: s.close()
'''
        self.old(gc)
        self.assertFalse(blob.exists())
        self.assertEqual(backup.read_bytes(), source.read_bytes())
        restored = self.store.prepare_blob(backup)
        self.assertEqual(restored.sha256, prepared.sha256)
        blob = self.store.install_prepared_blob(restored, 'text/plain', '.txt')
        self.assertEqual(blob.read_bytes(), source.read_bytes())
        self.old(gc)
        self.assertFalse(blob.exists())  # a copy is not a database reference
        self.assertEqual(backup.read_bytes(), source.read_bytes())

    def test_old_gc_can_race_blob_restore_between_unlink_and_row_delete(self):
        source = self.root / 'race.txt'
        source.write_bytes(b'isolated interleaving, no synthetic document')
        first = self.store.prepare_blob(source)
        blob = self.store.install_prepared_blob(first, 'text/plain', '.txt')
        restore = self.store.prepare_blob(source)
        gc_script = r'''import sys
from pathlib import Path
from bookmanager.store import LibraryStore
s = LibraryStore(sys.argv[1], run_maintenance=False)
target = Path(sys.argv[2])
original = Path.unlink
def pause_after_unlink(path, *args, **kwargs):
    result = original(path, *args, **kwargs)
    if path == target:
        print('unlinked', flush=True)
        if sys.stdin.readline().strip() != 'continue': raise RuntimeError('missing release')
    return result
Path.unlink = pause_after_unlink
try: s.cleanup_unreferenced_blobs()
finally: s.close()
'''
        env = {**os.environ, 'PYTHONPATH': str(self.old_root),
               'BOOK_MANAGER_HOME': str(self.home),
               'BOOKMANAGER_DIAGNOSTIC_HOME': str(self.root / 'diag'),
               'PYTHONDONTWRITEBYTECODE': '1'}
        ready, start, installed = threading.Event(), threading.Event(), threading.Event()
        original_replace = os.replace
        def watch_replace(src, dst):
            result = original_replace(src, dst)
            if Path(src) == restore.temp_path:
                installed.set()
            return result
        def reinstall():
            s = LibraryStore(self.home, run_maintenance=False)
            ready.set()
            try:
                if not start.wait(10): raise TimeoutError('restore not released')
                return s.install_prepared_blob(restore, 'text/plain', '.txt')
            finally: s.close()
        with mock.patch('bookmanager.store.os.replace', side_effect=watch_replace):
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                future = pool.submit(reinstall)
                self.assertTrue(ready.wait(10))
                proc = subprocess.Popen([sys.executable, '-c', gc_script, str(self.home), str(blob)],
                    cwd=self.old_root, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE, text=True)
                lines = queue.Queue()
                threading.Thread(target=lambda: lines.put(proc.stdout.readline()), daemon=True).start()
                try:
                    self.assertEqual(lines.get(timeout=10).strip(), 'unlinked')
                    start.set()
                    self.assertTrue(installed.wait(10), 'restore did not reach file publish')
                finally:
                    start.set()
                    if proc.poll() is None:
                        proc.stdin.write('continue\n')
                        proc.stdin.flush()
                    try:
                        _stdout, stderr = proc.communicate(timeout=15)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.communicate()
                        raise
                self.assertEqual(proc.returncode, 0, stderr)
                self.assertEqual(future.result(timeout=15), blob)
        self.assertTrue(blob.exists())
        self.assertIsNone(self.store.conn.execute('SELECT 1 FROM blobs WHERE sha256=?', (first.sha256,)).fetchone())

if __name__ == '__main__':
    unittest.main()
