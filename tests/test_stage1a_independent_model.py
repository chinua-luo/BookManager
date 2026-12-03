"""Independent model-only checks; no production IPC or filesystem evidence."""
import unittest

from test_stage1a_protocol_model import ListModel, ContractError, encoded
from test_stage1a_request_model import FakeReceiptBatch
from test_stage1a_state_model import ReferenceBatch, Refusal
from test_stage1a_transition_model import transition, StateError


class IndependentModelChecks(unittest.TestCase):
    def test_scan_expiry_and_execute_version_failure_leave_reads_unchanged(self):
        batch = ReferenceBatch()
        caller = ('lib', 'win', 'frame', 1)
        batch.grant('scan', *caller, 10)
        with self.assertRaisesRegex(Refusal, 'CAPABILITY_EXPIRED'):
            batch.scan(*caller, 10)
        self.assertEqual((batch.read_count, batch.version), (0, 0))
        batch.scan(*caller, 9)
        batch.confirm(1)
        batch.grant('execute', *caller, 10)
        with self.assertRaisesRegex(Refusal, 'MANIFEST_MISMATCH'):
            batch.execute(2, *caller, 9)
        self.assertEqual((batch.read_count, batch.state), (1, 'ready'))
        batch.execute(1, *caller, 9)
        self.assertEqual(batch.read_count, 2)
        with self.assertRaisesRegex(Refusal, 'UNAUTHORIZED'):
            batch.execute(1, *caller, 9)
        self.assertEqual(batch.read_count, 2)

    def test_empty_and_exact_boundary_pages_and_old_cursor(self):
        model = ListModel('batch_1', [])
        self.assertEqual(model.page(encoded())['items'], [])
        self.assertIsNone(model.page(encoded())['nextCursor'])
        entries = [dict(itemId='item_1', entryId=f'entry_{i}', parentEntryId=None,
                        kind='file', displayName=f'file_{i}.pdf', depth=0)
                   for i in range(101)]
        model = ListModel('batch_1', entries[:100])
        self.assertIsNone(model.page(encoded(limit=100))['nextCursor'])
        model = ListModel('batch_1', entries)
        first = model.page(encoded(limit=100))
        self.assertEqual(model.page(encoded(cursor=first['nextCursor']))['items'], entries[100:])
        model.rescan(entries[99:100])
        with self.assertRaisesRegex(ContractError, 'INVALID_ARGUMENT'):
            model.page(encoded(manifestVersion=2, cursor=first['nextCursor']))

    def test_replay_conflict_does_not_mutate_and_cancel_rejects_new(self):
        batch = FakeReceiptBatch()
        batch.confirm()
        with self.assertRaises(ConnectionError):
            batch.execute('r', 'v1', lose_response=True)
        with self.assertRaisesRegex(ValueError, 'REQUEST_CONFLICT'):
            batch.execute('r', 'v2')
        self.assertEqual((batch.status('r'), batch.writes), (('v1', 'success'), 1))
        batch.cancel()
        self.assertEqual(batch.execute('r', 'v1'), 'success')
        with self.assertRaisesRegex(ValueError, 'INVALID_STATE'):
            batch.execute('new', 'v1')
        self.assertEqual(batch.writes, 1)

    def test_terminal_transitions_do_not_restart(self):
        for state in ('completed', 'stopped_failure', 'stopped_cancelled', 'paused_unknown', 'recovery_required'):
            for event in ('confirm', 'execute', 'finish', 'scan_success'):
                with self.subTest(state=state, event=event):
                    with self.assertRaises(StateError):
                        transition(state, event)


if __name__ == '__main__':
    unittest.main()
