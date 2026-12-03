"""Selected 1A batch-state transitions only; no recovery or IO implementation."""
import unittest


class StateError(Exception):
    pass


def transition(state, event, *, item_states=()):
    if event == 'cleanup_required' and state in ('running', 'stopped_failure', 'stopped_cancelled', 'recovery_required'):
        return 'recovery_required'
    transitions = {
        ('scanning', 'scan_success'): 'awaiting_confirmation',
        ('scanning', 'scan_failure'): 'stopped_failure',
        ('scanning', 'cancel'): 'stopped_cancelled',
        ('awaiting_confirmation', 'confirm'): 'ready',
        ('ready', 'confirm'): 'ready',
        ('ready', 'execute'): 'running',
        ('ready', 'cancel'): 'stopped_cancelled',
        ('running', 'unknown'): 'paused_unknown',
        ('running', 'failure'): 'stopped_failure',
        ('running', 'cancel'): 'stopped_cancelled',
    }
    if (state, event) == ('running', 'finish'):
        if item_states and all(x in ('success', 'existing') for x in item_states):
            return 'completed'
        raise StateError('INVALID_STATE')
    try:
        return transitions[(state, event)]
    except KeyError:
        raise StateError('INVALID_STATE') from None


class TransitionsTests(unittest.TestCase):
    def test_specified_transitions_and_cleanup_priority(self):
        for state, event, expected in [
            ('scanning', 'scan_success', 'awaiting_confirmation'),
            ('scanning', 'scan_failure', 'stopped_failure'),
            ('scanning', 'cancel', 'stopped_cancelled'),
            ('awaiting_confirmation', 'confirm', 'ready'),
            ('ready', 'confirm', 'ready'), ('ready', 'execute', 'running'),
            ('ready', 'cancel', 'stopped_cancelled'),
            ('running', 'unknown', 'paused_unknown'),
            ('running', 'failure', 'stopped_failure'),
            ('running', 'cancel', 'stopped_cancelled'),
            ('stopped_cancelled', 'cleanup_required', 'recovery_required'),
            ('stopped_failure', 'cleanup_required', 'recovery_required'),
        ]:
            with self.subTest(state=state, event=event):
                self.assertEqual(transition(state, event), expected)
        self.assertEqual(transition('running', 'finish', item_states=['success', 'existing']), 'completed')
        for items in ([], ['success', 'queued'], ['success', 'unknown'], ['success', 'cleanup_failed']):
            with self.subTest(items=items):
                with self.assertRaises(StateError):
                    transition('running', 'finish', item_states=items)
        for state, event in [('scanning', 'execute'), ('ready', 'finish'),
                             ('running', 'confirm'), ('completed', 'execute')]:
            with self.assertRaises(StateError):
                transition(state, event)


if __name__ == '__main__':
    unittest.main()
