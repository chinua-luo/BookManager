"""Test-only fakes do not demonstrate real native or persistence security."""
from __future__ import annotations

import json
import sqlite3
import tempfile
import threading
import unittest
from dataclasses import dataclass
from pathlib import Path

from bookmanager.stage1a_batch_service import BatchService, BatchUnavailable
from bookmanager.stage1a_contract import ConfirmArgumentError


def payload(**kw):
    return json.dumps({'contractVersion': 1, 'libraryId': 'lib', **kw}).encode()


@dataclass(frozen=True)
class Summary:
    version: int
    single_file: bool
    default_name: str


class TestRepository:
    """Isolated SQLite test double, not a production repository design."""
    __test__ = False
    def __init__(self, path):
        self.conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.conn.execute('CREATE TABLE batches(id TEXT PRIMARY KEY, library TEXT, state TEXT, version INT, single_file INT, name TEXT, frozen TEXT)')
        self.lock = threading.RLock()
        self.context = ('window', 'frame', 1)
        self.authorized = True
        self.targets = {1, 2}
        self.fail_begin = False
        self.fail_commit = False

    def check(self, context, library):
        if context != self.context or library != 'lib' or not self.authorized:
            raise ValueError('untrusted context')

    def begin_scan(self, context, library, batch, candidate):
        with self.lock:
            self.check(context, library)
            if candidate != 'candidate' or self.fail_begin:
                raise ValueError('unavailable')
            self.conn.execute('INSERT INTO batches(id,library,state,version) VALUES(?,?,?,0)',
                              (batch, library, 'scanning'))

    def commit_scan(self, context, library, batch, manifest, next_state):
        with self.lock:
            self.check(context, library)
            if self.fail_commit:
                raise ValueError('simulated commit failure')
            result = self.conn.execute("UPDATE batches SET state=?,version=1,single_file=?,name=? WHERE id=? AND library=? AND state='scanning'",
                                       (next_state, manifest.single_file, manifest.default_name, batch, library))
            if result.rowcount != 1:
                raise ValueError('stale')

    def abort_scan(self, library, batch, state):
        with self.lock:
            self.conn.execute("UPDATE batches SET state=? WHERE id=? AND library=? AND state='scanning'", (state, batch, library))

    def manifest_summary(self, context, library, batch):
        with self.lock:
            self.check(context, library)
            row = self.conn.execute('SELECT version,single_file,name FROM batches WHERE id=? AND library=? AND state IN (?,?)',
                                    (batch, library, 'awaiting_confirmation', 'ready')).fetchone()
            if not row:
                raise ValueError('missing')
            return Summary(row[0], bool(row[1]), row[2])

    def confirm(self, context, parsed, summary, transition):
        with self.lock:
            self.conn.execute('BEGIN IMMEDIATE')
            try:
                self.check(context, parsed.library_id)
                row = self.conn.execute('SELECT state,version,single_file,name FROM batches WHERE id=? AND library=?',
                                        (parsed.batch_id, parsed.library_id)).fetchone()
                if not row or Summary(row[1], bool(row[2]), row[3]) != summary or row[1] != parsed.manifest_version:
                    raise ValueError('stale')
                if not set(parsed.target_folder_ids) <= self.targets:
                    raise ValueError('missing target')
                state = transition(row[0], 'confirmed')
                frozen = json.dumps({'targets': parsed.target_folder_ids, 'tags': parsed.tags,
                                     'name': repr(parsed.name_parts), 'note': parsed.note})
                self.conn.execute('UPDATE batches SET state=?,frozen=? WHERE id=?', (state, frozen, parsed.batch_id))
                self.conn.execute('COMMIT')
            except Exception:
                self.conn.execute('ROLLBACK')
                raise


class TestSource:
    __test__ = False
    def __init__(self, repo):
        self.repo = repo
        self.reads = 0
        self.failure = False
        self.before_return = lambda: None
        self.manifest = Summary(1, True, 'Book.txt')

    def scan(self, context, library, batch, candidate):
        self.repo.check(context, library)
        row = self.repo.conn.execute('SELECT state FROM batches WHERE id=?', (batch,)).fetchone()
        if not row or row[0] != 'scanning':
            raise AssertionError('must persist before source reads')
        self.reads += 1
        if self.failure:
            raise ValueError('/private/source')
        self.before_return()
        return self.manifest


class BatchServiceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.repo = TestRepository(Path(self.temp.name) / 'test-only.sqlite')
        self.addCleanup(self.repo.conn.close)
        self.source = TestSource(self.repo)
        self.service = BatchService(repository=self.repo, source=self.source)
        self.ctx = self.repo.context
        self.scan_request = payload(candidateId='candidate')

    def confirm(self, batch, **overrides):
        fields = dict(batchId=batch, manifestVersion=1, targetFolderIds=[1, 2], tags=['tag'])
        fields.update(overrides)
        return payload(**fields)

    def test_default_fail_closed_and_creation_failure_zero_reads(self):
        with self.assertRaises(BatchUnavailable):
            BatchService().scan(self.scan_request, context=self.ctx)
        self.repo.fail_begin = True
        with self.assertRaises(BatchUnavailable):
            self.service.scan(self.scan_request, context=self.ctx)
        self.assertEqual(self.source.reads, 0)
        self.assertEqual(self.repo.conn.execute('SELECT count(*) FROM batches').fetchone()[0], 0)

    def test_wrong_context_library_generation_and_expiry_zero_reads(self):
        for ctx, library, allowed in [(('other', 'frame', 1), 'lib', True),
                                      (('window', 'other', 1), 'lib', True),
                                      (('window', 'frame', 2), 'lib', True),
                                      (self.ctx, 'elsewhere', True), (self.ctx, 'lib', False)]:
            self.repo.authorized = allowed
            with self.assertRaises(BatchUnavailable):
                self.service.scan(json.dumps({'contractVersion': 1, 'libraryId': library, 'candidateId': 'candidate'}).encode(), context=ctx)
        self.assertEqual(self.source.reads, 0)

    def test_success_confirmation_version_target_and_revocation(self):
        batch = self.service.scan(self.scan_request, context=self.ctx)
        self.assertEqual(self.source.reads, 1)
        with self.assertRaises(BatchUnavailable):
            self.service.confirm(self.confirm(batch, manifestVersion=2), context=self.ctx)
        with self.assertRaises(BatchUnavailable):
            self.service.confirm(self.confirm(batch, targetFolderIds=[99]), context=self.ctx)
        self.service.confirm(self.confirm(batch), context=self.ctx)
        state, frozen = self.repo.conn.execute('SELECT state,frozen FROM batches WHERE id=?', (batch,)).fetchone()
        self.assertEqual(state, 'ready')
        self.assertEqual(json.loads(frozen)['targets'], [1, 2])
        self.repo.authorized = False
        with self.assertRaises(BatchUnavailable):
            self.service.confirm(self.confirm(batch), context=self.ctx)
        self.assertEqual(self.repo.conn.execute('SELECT frozen FROM batches WHERE id=?', (batch,)).fetchone()[0], frozen)

    def test_directory_single_target_only(self):
        self.source.manifest = Summary(1, False, '')
        batch = self.service.scan(self.scan_request, context=self.ctx)
        with self.assertRaises(ConfirmArgumentError):
            self.service.confirm(self.confirm(batch), context=self.ctx)
        self.service.confirm(payload(batchId=batch, manifestVersion=1, targetFolderId=1, tags=[]), context=self.ctx)

    def test_scan_and_commit_failure_do_not_leave_ready_batches(self):
        for mode in ('source', 'commit', 'revoked'):
            with self.subTest(mode=mode):
                self.source.failure = mode == 'source'
                self.repo.fail_commit = mode == 'commit'
                self.repo.authorized = True
                self.source.before_return = (lambda: setattr(self.repo, 'authorized', False)) if mode == 'revoked' else (lambda: None)
                with self.assertRaises(BatchUnavailable) as error:
                    self.service.scan(self.scan_request, context=self.ctx)
                self.assertNotIn('/private/source', str(error.exception))
        self.assertEqual({row[0] for row in self.repo.conn.execute('SELECT state FROM batches')}, {'stopped_failure'})

    def test_scan_cancellation_competes_with_commit(self):
        def cancel():
            with self.repo.lock:
                self.repo.conn.execute("UPDATE batches SET state='stopped_cancelled' WHERE state='scanning'")
        self.source.before_return = cancel
        with self.assertRaises(BatchUnavailable):
            self.service.scan(self.scan_request, context=self.ctx)
        self.assertEqual(self.repo.conn.execute('SELECT state FROM batches').fetchone()[0], 'stopped_cancelled')

    def test_version_or_authority_change_between_read_and_freeze(self):
        batch = self.service.scan(self.scan_request, context=self.ctx)
        original = self.repo.confirm
        def version_changes(context, parsed, summary, transition):
            self.repo.conn.execute('UPDATE batches SET version=2 WHERE id=?', (batch,))
            return original(context, parsed, summary, transition)
        self.repo.confirm = version_changes
        with self.assertRaises(BatchUnavailable):
            self.service.confirm(self.confirm(batch), context=self.ctx)
        state, frozen = self.repo.conn.execute('SELECT state,frozen FROM batches WHERE id=?', (batch,)).fetchone()
        self.assertEqual((state, frozen), ('awaiting_confirmation', None))
        def revoked(context, parsed, summary, transition):
            self.repo.authorized = False
            return original(context, parsed, summary, transition)
        self.repo.confirm = revoked
        with self.assertRaises(BatchUnavailable):
            self.service.confirm(self.confirm(batch, manifestVersion=2), context=self.ctx)
        self.assertEqual(self.repo.conn.execute('SELECT frozen FROM batches WHERE id=?', (batch,)).fetchone()[0], None)

    def test_concurrent_confirmation_is_serialized_by_test_repository(self):
        batch = self.service.scan(self.scan_request, context=self.ctx)
        errors = []
        barrier = threading.Barrier(2)
        def confirm(target):
            try:
                barrier.wait()
                self.service.confirm(payload(batchId=batch, manifestVersion=1, targetFolderId=target, tags=[]), context=self.ctx)
            except Exception as error:
                errors.append(error)
        threads = [threading.Thread(target=confirm, args=(i,)) for i in (1, 2)]
        for thread in threads: thread.start()
        for thread in threads: thread.join()
        self.assertEqual(errors, [])
        state, frozen = self.repo.conn.execute('SELECT state,frozen FROM batches WHERE id=?', (batch,)).fetchone()
        self.assertEqual(state, 'ready')
        self.assertIn(json.loads(frozen)['targets'], [[1], [2]])


if __name__ == '__main__':
    unittest.main()
