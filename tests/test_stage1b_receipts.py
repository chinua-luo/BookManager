from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from bookmanager.importing import ImportProblem, import_file
from bookmanager.naming import infer_structured_file_name
from bookmanager.stage1b_receipts import observe_receipt
from bookmanager.store import LibraryStore


class ReceiptObservationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = LibraryStore(self.root / 'library', run_maintenance=False)
        self.addCleanup(self.store.close)
        self.source = self.root / 'private-source.txt'
        self.source.write_text('private content')
        self.parts = infer_structured_file_name(self.source.name)
        self.library_id = self.store.conn.execute('SELECT library_id FROM library_identity WHERE id=1').fetchone()[0]

    def run_import(self, request='request-1'):
        return import_file(self.store, self.source, [1], self.parts, 'private note', ['private-tag'], request)

    def args(self, request='request-1'):
        row = self.store.conn.execute('SELECT fingerprint FROM import_requests WHERE request_id=?', (request,)).fetchone()
        return dict(library_id=self.library_id, batch_id='batch-1', item_id='item-1',
                    request_id=request, fingerprint=row[0], binding_verified=True)

    def test_genuine_success_is_single_select_no_mutation_or_source_access(self):
        self.run_import()
        args = self.args()
        before = list(self.store.conn.iterdump())
        changes = self.store.conn.total_changes
        statements = []
        self.store.conn.set_trace_callback(statements.append)
        try:
            with mock.patch.object(Path, 'open', side_effect=AssertionError('source read')), \
                 mock.patch.object(Path, 'stat', side_effect=AssertionError('source stat')):
                result = observe_receipt(self.store, **args)
        finally:
            self.store.conn.set_trace_callback(None)
        self.assertEqual(result, 'success')
        self.assertEqual(len(statements), 1)
        self.assertTrue(statements[0].lstrip().upper().startswith('SELECT '))
        self.assertEqual(self.store.conn.total_changes, changes)
        self.assertEqual(list(self.store.conn.iterdump()), before)
        self.assertNotIn(str(self.source), result)
        self.assertNotIn(args['fingerprint'], result)

    def test_success_hash_missing_or_malformed_is_unavailable(self):
        self.run_import()
        args = self.args()
        actual = self.store.conn.execute(
            'SELECT content_hash FROM import_requests WHERE request_id=?', (args['request_id'],)
        ).fetchone()[0]
        self.assertRegex(actual, r'^[0-9a-f]{64}$')
        self.assertEqual(observe_receipt(self.store, **args), 'success')
        for value in ('', 'a' * 63, 'a' * 65, 'G' * 64, 'A' * 64, 'a' * 63 + '\n', b'a' * 64):
            with self.subTest(value=value):
                # Corrupt only the isolated, genuine receipt, never the real library.
                self.store.conn.execute('UPDATE import_requests SET content_hash=? WHERE request_id=?',
                                        (value, args['request_id']))
                before = list(self.store.conn.iterdump())
                statements = []
                self.store.conn.set_trace_callback(statements.append)
                try:
                    with mock.patch.object(Path, 'open', side_effect=AssertionError('source read')), \
                         mock.patch.object(Path, 'stat', side_effect=AssertionError('source stat')):
                        observed = observe_receipt(self.store, **args)
                finally:
                    self.store.conn.set_trace_callback(None)
                self.assertEqual(observed, 'unavailable')
                self.assertEqual(len(statements), 1)
                self.assertIn('r.content_hash', statements[0])
                self.assertEqual(list(self.store.conn.iterdump()), before)
                self.assertNotIn(actual, observed)
                self.assertNotIn(str(self.source), observed)

    def test_missing_wrong_identity_fingerprint_and_binding(self):
        self.run_import()
        args = self.args()
        self.assertEqual(observe_receipt(self.store, **{**args, 'library_id': 'other'}), 'conflict')
        self.assertEqual(observe_receipt(self.store, **{**args, 'fingerprint': '0' * 64}), 'conflict')
        self.assertEqual(observe_receipt(self.store, **{**args, 'request_id': 'missing'}), 'not_found')
        for change in ({'binding_verified': False}, {'binding_verified': 1}, {'item_id': ''},
                       {'batch_id': '../path'}, {'request_id': '../bad'}, {'fingerprint': 'bad'}):
            statements = []
            self.store.conn.set_trace_callback(statements.append)
            try:
                self.assertEqual(observe_receipt(self.store, **{**args, **change}), 'unavailable')
            finally:
                self.store.conn.set_trace_callback(None)
            self.assertEqual(statements, [])

    def test_success_with_existing_and_automatic_mirrors(self):
        folder = self.store.create_folder(1, 'Target')
        import_file(self.store, self.source, [folder], self.parts, '', [], 'first')
        import_file(self.store, self.source, [1, folder], self.parts, '', ['article'], 'request-1')
        self.assertEqual(observe_receipt(self.store, **self.args()), 'success')

    def test_pending_and_failure_come_from_real_import(self):
        seen = []
        def fail_during_import(_source):
            args = self.args()
            before = list(self.store.conn.iterdump())
            seen.append(observe_receipt(self.store, **args))
            self.assertEqual(list(self.store.conn.iterdump()), before)
            raise ImportProblem('fixture_failure', 'private failure message')
        with mock.patch.object(self.store, 'prepare_blob', side_effect=fail_during_import):
            with self.assertRaises(ImportProblem):
                self.run_import()
        self.assertEqual(seen, ['pending'])
        self.assertEqual(observe_receipt(self.store, **self.args()), 'failed')

    def test_corrupt_payload_and_unknown_state_fail_closed(self):
        self.run_import()
        args = self.args()
        self.store.conn.execute('PRAGMA ignore_check_constraints=ON')
        for state, payload in [('success', '{'), ('success', '{}'),
                               ('success', json.dumps({'result': {'requestId': 'other'}})),
                               ('pending', '{}'), ('failed', '{}'), ('alien', '{}')]:
            self.store.conn.execute('UPDATE import_requests SET state=?, result_json=? WHERE request_id=?',
                                    (state, payload, args['request_id']))
            self.assertEqual(observe_receipt(self.store, **args), 'unavailable')

    def test_sql_error_and_missing_identity_are_indeterminate(self):
        self.run_import()
        args = self.args()
        self.store.conn.execute('DELETE FROM library_identity WHERE id=1')
        self.assertEqual(observe_receipt(self.store, **args), 'unavailable')
        self.store.conn.execute('DROP TABLE import_requests')
        self.assertEqual(observe_receipt(self.store, **args), 'unavailable')


if __name__ == '__main__':
    unittest.main()
