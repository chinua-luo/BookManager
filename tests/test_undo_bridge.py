from __future__ import annotations

import unittest
import urllib.parse
from unittest import mock

from bookmanager.bridge import BridgeRequestHandler
from bookmanager.store import LibraryStore
import tempfile


class UndoBridgeTests(unittest.TestCase):
    def handler(self, store):
        handler = object.__new__(BridgeRequestHandler)
        handler.server = mock.Mock()
        handler.server.open_store.return_value = store
        handler._send_json = mock.Mock()
        handler._authorized = mock.Mock(return_value=True)
        return handler

    def test_status_and_undo_delegate_and_close(self):
        store = mock.Mock()
        status = {'library_id': 'lib', 'operation_id': 'op', 'summary': 'Rename'}
        store.undo_status.return_value = status
        handler = self.handler(store)
        handler._handle_api(urllib.parse.urlparse('/api/undo'))
        handler._send_json.assert_called_once_with(200, status)
        store.close.assert_called_once()
        store.reset_mock()
        handler._handle_post('/api/undo', {'library_id': 'lib', 'operation_id': 'op'})
        store.undo.assert_called_once_with('lib', 'op')
        store.close.assert_called_once()

    def test_invalid_undo_never_opens_store(self):
        handler = self.handler(mock.Mock())
        for payload in ({}, {'library_id': 'lib', 'operation_id': ''},
                        {'library_id': 'lib', 'operation_id': 1},
                        {'library_id': 'lib', 'operation_id': 'op', 'extra': 1}):
            with self.assertRaises(ValueError):
                handler._handle_post('/api/undo', payload)
        handler.server.open_store.assert_not_called()

    def test_stale_undo_error_closes_store(self):
        store = mock.Mock()
        store.undo.side_effect = ValueError('stale operation')
        handler = self.handler(store)
        with self.assertRaisesRegex(ValueError, 'stale'):
            handler._handle_post('/api/undo', {'library_id': 'lib', 'operation_id': 'op'})
        store.close.assert_called_once()

    def test_shortcut_default_conflict_and_persistent_unbind(self):
        with tempfile.TemporaryDirectory() as home:
            handler = self.handler(None)
            handler.server.open_store.side_effect = lambda: LibraryStore(home)
            handler._send_shortcuts()
            self.assertEqual(handler._send_json.call_args.args[1]['shortcuts']['undo-library'], 'CommandOrControl+Z')
            with self.assertRaises(ValueError):
                handler._save_shortcut({'action': 'search', 'accelerator': 'CommandOrControl+Z'})
            handler._save_shortcut({'action': 'undo-library', 'accelerator': ''})
            handler._send_shortcuts()
            self.assertEqual(handler._send_json.call_args.args[1]['shortcuts']['undo-library'], '')
            handler._save_shortcut({'action': 'search', 'accelerator': 'CommandOrControl+Z'})
            with self.assertRaises(ValueError):
                handler._save_shortcut({'action': 'undo-library', 'accelerator': 'CommandOrControl+Z'})
