"""Test only internal 1A confirm parsing; no platform or authority claim."""
import json
import unittest
from unittest import mock

from bookmanager.bridge import name_parts_from_payload
from bookmanager.importing import target_ids
from bookmanager.naming import normalize_structured_file_name
from bookmanager.stage1a_contract import ConfirmArgumentError, parse_confirm
from bookmanager.store import normalize_tag_names


def encoded(**changes):
    payload = {'contractVersion': 1, 'libraryId': 'library_1', 'batchId': 'batch-1',
               'manifestVersion': 1, 'targetFolderId': 1, 'tags': []}
    payload.update(changes)
    return json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


class ConfirmParserTests(unittest.TestCase):
    def parse(self, body, *, single=True, name='Example.txt'):
        return parse_confirm(body, single_file=single, default_name=name if single else '')

    def test_single_file_uses_real_business_normalization_and_name_fallback(self):
        request = {'contractVersion': 1, 'libraryId': 'lib', 'batchId': 'batch',
                   'manifestVersion': 3, 'targetFolderIds': [3, 2, 3],
                   'nameParts': {'mainTitle': ' Custom ', 'number': '7'},
                   'tags': [' A，b ', 'a', 'B; C'], 'note': '  kept  '}
        result = self.parse(json.dumps(request).encode())
        self.assertEqual(result.target_folder_ids, tuple(target_ids({'folderIds': [3, 2, 3]})))
        self.assertEqual(result.tags, normalize_tag_names(request['tags']))
        self.assertEqual(result.name_parts, normalize_structured_file_name(
            name_parts_from_payload(request['nameParts'], 'Example.txt')))
        self.assertEqual(result.name_parts.extension, '.txt')
        self.assertEqual(result.note, '  kept  ')
        self.assertEqual(self.parse(encoded()).name_parts.main_title, 'Example')

    def test_directory_and_multi_item_require_exactly_one_target(self):
        result = self.parse(encoded(targetFolderId=9, tags=[' X ']), single=False)
        self.assertEqual(result.target_folder_ids, (9,))
        self.assertEqual(result.tags, ('X',))
        self.assertIsNone(result.name_parts)
        for changed in ({'targetFolderIds': [1]}, {'note': ''}, {'nameParts': {}}):
            data = json.loads(encoded())
            if 'targetFolderIds' in changed: del data['targetFolderId']
            data.update(changed)
            with self.subTest(data=data), self.assertRaises(ConfirmArgumentError):
                self.parse(json.dumps(data).encode(), single=False)

    def test_unknown_missing_types_and_invalid_name_rejected(self):
        variants = [dict(extra=1), dict(contractVersion=True), dict(contractVersion=2),
                    dict(libraryId='a/b'), dict(libraryId='中'), dict(batchId='a'*81),
                    dict(manifestVersion=True), dict(manifestVersion=0),
                    dict(manifestVersion=2**53), dict(targetFolderId=True),
                    dict(targetFolderId=0), dict(targetFolderId=None), dict(tags=None),
                    dict(tags=[False]), dict(nameParts=None), dict(nameParts={'other': 'x'}),
                    dict(nameParts={'mainTitle': None}), dict(nameParts={'mainTitle': 'a/b'}),
                    dict(note=None), dict(note=False), dict(targetFolderIds=[1])]
        for value in variants:
            with self.subTest(value=value), self.assertRaisesRegex(ConfirmArgumentError, '^INVALID_ARGUMENT$'):
                self.parse(encoded(**value))
        for field in ('contractVersion', 'libraryId', 'batchId', 'manifestVersion', 'tags', 'targetFolderId'):
            data = json.loads(encoded()); del data[field]
            with self.subTest(field=field), self.assertRaises(ConfirmArgumentError):
                self.parse(json.dumps(data).encode())
        for body in (b'', b'[]', b'null', b'\xff', b'{'):
            with self.subTest(body=body), self.assertRaises(ConfirmArgumentError):
                self.parse(body)

    def test_target_array_rules_and_boundaries(self):
        data = json.loads(encoded()); del data['targetFolderId']
        for targets in ([], [True], [0], [1, None], list(range(1, 102))):
            with self.subTest(targets=targets), self.assertRaises(ConfirmArgumentError):
                self.parse(json.dumps({**data, 'targetFolderIds': targets}).encode())
        result = self.parse(json.dumps({**data, 'targetFolderIds': list(range(1, 101)) + [1]}).encode())
        self.assertEqual(result.target_folder_ids, tuple(range(1, 101)))

    def test_request_limit_is_actual_utf8_encoded_bytes(self):
        prefix = encoded(note='')
        exact = encoded(note='x' * (1_048_576 - len(prefix)))
        self.assertEqual(len(exact), 1_048_576)
        self.parse(exact)
        with self.assertRaises(ConfirmArgumentError):
            self.parse(exact + b' ')
        chinese = encoded(note='中' * ((1_048_576 // 3) + 1))
        self.assertGreater(len(chinese), 1_048_576)
        with self.assertRaises(ConfirmArgumentError):
            self.parse(chinese)

    def test_trusted_manifest_arguments_are_not_authorization(self):
        with self.assertRaises(ConfirmArgumentError): parse_confirm(encoded(), single_file=True)
        with self.assertRaises(ConfirmArgumentError): parse_confirm(encoded(), single_file=1, default_name='x')
        with mock.patch('bookmanager.store.LibraryStore') as store:
            self.parse(encoded())
            store.assert_not_called()
        # Success only parses: deliberately nonexistent-looking ids are accepted.
        self.assertEqual(self.parse(encoded(libraryId='unknown', batchId='missing')).batch_id, 'missing')


if __name__ == '__main__':
    unittest.main()
