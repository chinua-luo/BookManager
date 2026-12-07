from __future__ import annotations

import unittest
import urllib.parse
from unittest import mock

from pathlib import Path

from bookmanager.bridge import BridgeRequestHandler, BridgeServer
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

    def test_server_restart_clears_undo_but_not_library_data(self):
        with tempfile.TemporaryDirectory() as home:
            server = BridgeServer(("127.0.0.1", 0), Path(home), "x" * 32, Path(home))
            try:
                self.assertTrue(server.wait_for_startup_cleanup(10))
                store = server.open_store()
                try:
                    folder = store.create_folder(1, "kept")
                    previous = store.undo_status()
                    self.assertTrue(previous["operation_id"])
                finally:
                    store.close()
                # Request connections must not clear the current session.
                store = server.open_store()
                try:
                    self.assertEqual(store.undo_status(), previous)
                finally:
                    store.close()
            finally:
                server.server_close()
            server = BridgeServer(("127.0.0.1", 0), Path(home), "x" * 32, Path(home))
            try:
                self.assertTrue(server.wait_for_startup_cleanup(10))
                store = server.open_store()
                try:
                    self.assertIsNone(store.undo_status()["operation_id"])
                    self.assertEqual(store.get_folder(folder).name, "kept")
                    with self.assertRaises(ValueError):
                        store.undo(previous["library_id"], previous["operation_id"])
                    store.create_folder(1, "new session")
                    self.assertTrue(store.undo_status()["operation_id"])
                finally:
                    store.close()
            finally:
                server.server_close()

    def test_shutdown_clears_undo_without_reverting_data(self):
        with tempfile.TemporaryDirectory() as home:
            store = LibraryStore(home)
            folder = store.create_folder(1, "kept")
            handler = self.handler(store)
            handler._handle_api(urllib.parse.urlparse("/api/shutdown"))
            store = LibraryStore(home, run_maintenance=False)
            try:
                self.assertIsNone(store.undo_status()["operation_id"])
                self.assertEqual(store.get_folder(folder).name, "kept")
            finally:
                store.close()

    def test_single_mirror_endpoint_uses_undoable_operation(self):
        store = mock.Mock()
        store.create_mirror.return_value = 42
        handler = self.handler(store)
        handler._operation_details = {}
        handler._item_action(7, 'mirror', {'targetFolderId': 9})
        store.create_mirror.assert_called_once_with(7, 9)
        store.mirror_item.assert_not_called()
        store.close.assert_called_once()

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
