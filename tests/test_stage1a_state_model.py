"""Synthetic 1A state/authority model; never used by production or real IPC.

These tests exercise a deliberately small reference model with fake callers,
clock, capabilities and reads. They cannot validate native source identity,
actual sender/frame validation, lifecycle races or real filesystem access.
"""
import unittest


class Refusal(Exception):
    pass


class ReferenceBatch:
    def __init__(self):
        self.version = 0
        self.state = 'new'
        self.read_count = 0
        self.frozen_version = None
        self.capabilities = {}

    def grant(self, stage, library, window, frame, navigation, deadline):
        # This is a trusted test fixture, not a page-callable operation.
        self.capabilities[stage] = (library, window, frame, navigation, deadline)

    def revoke(self):
        self.capabilities.clear()

    def check(self, stage, library, window, frame, navigation, now):
        cap = self.capabilities.get(stage)
        if not cap or cap[:4] != (library, window, frame, navigation):
            raise Refusal('UNAUTHORIZED')
        if now >= cap[4]:
            raise Refusal('CAPABILITY_EXPIRED')

    def scan(self, library, window, frame, navigation, now):
        self.check('scan', library, window, frame, navigation, now)
        if self.state not in ('new', 'awaiting_confirmation', 'ready'):
            raise Refusal('INVALID_STATE')
        self.read_count += 1
        self.version += 1
        self.frozen_version = None
        self.state = 'awaiting_confirmation'
        self.capabilities.pop('scan')

    def confirm(self, version):
        if version != self.version:
            raise Refusal('MANIFEST_MISMATCH')
        if self.state not in ('awaiting_confirmation', 'ready'):
            raise Refusal('INVALID_STATE')
        self.frozen_version = version
        self.state = 'ready'

    def execute(self, version, library, window, frame, navigation, now):
        self.check('execute', library, window, frame, navigation, now)
        if version != self.version or self.frozen_version != version:
            raise Refusal('MANIFEST_MISMATCH')
        if self.state != 'ready':
            raise Refusal('INVALID_STATE')
        self.state = 'running'
        self.capabilities.pop('execute')
        self.read_count += 1


class ReferenceStateTests(unittest.TestCase):
    def setUp(self):
        self.model = ReferenceBatch()
        self.caller = ('library', 'window', 'main-frame', 7)
        self.model.grant('scan', *self.caller, 50)

    def test_rejected_scan_does_not_read(self):
        invalid = [('other', 'window', 'main-frame', 7, 1),
                   ('library', 'other', 'main-frame', 7, 1),
                   ('library', 'window', 'subframe', 7, 1),
                   ('library', 'window', 'main-frame', 8, 1),
                   (*self.caller, 50)]
        for caller in invalid:
            with self.subTest(caller=caller):
                with self.assertRaises(Refusal):
                    self.model.scan(*caller)
                self.assertEqual(self.model.read_count, 0)
        self.model.scan(*self.caller, 49)
        self.assertEqual(self.model.read_count, 1)
        with self.assertRaises(Refusal):
            self.model.scan(*self.caller, 49)
        self.assertEqual(self.model.read_count, 1)

    def test_revoke_and_phase_specific_grants_stop_execution(self):
        self.model.scan(*self.caller, 1)
        self.model.confirm(1)
        with self.assertRaises(Refusal):
            self.model.execute(1, *self.caller, 1)
        self.assertEqual(self.model.read_count, 1)
        self.model.grant('execute', *self.caller, 50)
        for caller in [('other', 'window', 'main-frame', 7, 1),
                       ('library', 'other', 'main-frame', 7, 1),
                       ('library', 'window', 'subframe', 7, 1),
                       ('library', 'window', 'main-frame', 8, 1),
                       (*self.caller, 50)]:
            with self.subTest(caller=caller):
                with self.assertRaises(Refusal):
                    self.model.execute(1, *caller)
                self.assertEqual(self.model.read_count, 1)
        self.model.revoke()
        with self.assertRaises(Refusal):
            self.model.execute(1, *self.caller, 1)
        self.assertEqual(self.model.read_count, 1)

    def test_rescan_requires_new_confirmation_before_execution(self):
        self.model.scan(*self.caller, 1)
        self.model.confirm(1)
        self.model.grant('scan', *self.caller, 50)
        self.model.scan(*self.caller, 1)
        self.model.grant('execute', *self.caller, 50)
        with self.assertRaisesRegex(Refusal, '^MANIFEST_MISMATCH$'):
            self.model.confirm(1)
        with self.assertRaises(Refusal):
            self.model.execute(2, *self.caller, 1)
        self.assertEqual(self.model.read_count, 2)
        self.model.confirm(2)
        self.model.execute(2, *self.caller, 1)
        self.assertEqual(self.model.read_count, 3)
        with self.assertRaises(Refusal):
            self.model.confirm(2)


if __name__ == '__main__':
    unittest.main()
