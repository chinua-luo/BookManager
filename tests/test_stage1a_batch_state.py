"""State decision tests: no persistent state, authorized source or IPC."""
import unittest

from bookmanager.stage1a_state import InvalidState, transition_batch


class BatchTransitionTests(unittest.TestCase):
    def test_documented_direct_transitions(self):
        cases = [
            ('scanning', 'scan_success', 'awaiting_confirmation'),
            ('scanning', 'scan_failure', 'stopped_failure'),
            ('scanning', 'scan_cancelled', 'stopped_cancelled'),
            ('awaiting_confirmation', 'confirmed', 'ready'),
            ('ready', 'confirmed', 'ready'), ('ready', 'execute', 'running'),
            ('ready', 'cancelled', 'stopped_cancelled'),
            ('running', 'item_unknown', 'paused_unknown'),
            ('running', 'failed_without_cleanup', 'stopped_failure'),
            ('running', 'cancelled_without_cleanup', 'stopped_cancelled'),
        ]
        for state, event, expected in cases:
            with self.subTest(state=state, event=event):
                self.assertEqual(transition_batch(state, event), expected)
        self.assertEqual(transition_batch('running', 'items_complete', item_states=('success', 'existing')), 'completed')

    def test_complete_requires_full_nonempty_success_or_existing(self):
        for items in (None, (), ('success', 'queued'), ('success', 'running'),
                      ('success', 'cancelled'), ('compensated',), ('not-a-state',), ['success']):
            with self.subTest(items=items), self.assertRaisesRegex(InvalidState, '^INVALID_STATE$'):
                transition_batch('running', 'items_complete', item_states=items)
        self.assertEqual(transition_batch('running', 'items_complete', item_states=('success', 'unknown')), 'paused_unknown')
        self.assertEqual(transition_batch('running', 'items_complete', item_states=('success',)), 'completed')

    def test_recovery_overrides_valid_events_and_unknown(self):
        for state, event in [('scanning', 'scan_success'), ('ready', 'execute'),
                             ('running', 'cancelled_without_cleanup'), ('running', 'items_complete'),
                             ('paused_unknown', 'continue_after_rescan')]:
            with self.subTest(state=state, event=event):
                self.assertEqual(transition_batch(state, event, requires_recovery=True), 'recovery_required')
        for item in ('failed_pending_cleanup', 'compensating', 'cleanup_failed'):
            with self.subTest(item=item):
                self.assertEqual(transition_batch('running', 'items_complete',
                    item_states=('success', 'unknown', item)), 'recovery_required')
        for state in ('scanning','awaiting_confirmation','ready','running','paused_unknown',
                      'stopped_failure','stopped_cancelled','completed','recovery_required'):
            self.assertEqual(transition_batch(state, 'recovery_required'), 'recovery_required')

    def test_cancel_competes_with_committed_and_unknown_outcomes(self):
        self.assertEqual(transition_batch('running', 'cancelled_without_cleanup',
            item_states=('success', 'existing')), 'completed')
        self.assertEqual(transition_batch('running', 'cancelled_without_cleanup',
            item_states=('success', 'cancelled')), 'stopped_cancelled')
        self.assertEqual(transition_batch('running', 'cancelled_without_cleanup',
            item_states=('success', 'unknown')), 'paused_unknown')
        with self.assertRaises(InvalidState):
            transition_batch('running', 'cancelled_without_cleanup', item_states=('running',))
        with self.assertRaises(InvalidState):
            transition_batch('running', 'failed_without_cleanup', item_states=('success',))

    def test_continuation_requires_trusted_verified_facts(self):
        for state in ('paused_unknown', 'stopped_failure', 'stopped_cancelled', 'recovery_required'):
            with self.subTest(state=state):
                with self.assertRaises(InvalidState): transition_batch(state, 'continue_after_rescan')
                self.assertEqual(transition_batch(state, 'continue_after_rescan', continuation_verified=True), 'awaiting_confirmation')
                self.assertEqual(transition_batch(state, 'continue_after_rescan', continuation_verified=True,
                                 requires_recovery=True), 'recovery_required')
                with self.assertRaises(InvalidState):
                    transition_batch(state, 'continue_after_rescan', continuation_verified=True, item_states=('unknown',))

    def test_unlisted_transitions_and_invalid_facts_fail_closed(self):
        for state, event in [('scanning','execute'), ('ready','items_complete'),
                             ('running','confirmed'), ('completed','execute'),
                             ('awaiting_confirmation','manifest_expired'), ('new','scan_success'),
                             ('ready','unexpected'), (None,'execute')]:
            with self.subTest(state=state, event=event), self.assertRaisesRegex(InvalidState, '^INVALID_STATE$'):
                transition_batch(state, event)
        with self.assertRaises(InvalidState): transition_batch('ready', 'unexpected', requires_recovery=True)
        with self.assertRaises(InvalidState): transition_batch('ready', 'execute', requires_recovery=1)
        with self.assertRaises(InvalidState): transition_batch('ready', 'execute', continuation_verified=1)


if __name__ == '__main__':
    unittest.main()
