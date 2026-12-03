"""Partial, synthetic 1A confirmation request shape model.

No business import, capability checks, target lookup, name/tag normalization,
transport, persistence or platform authorization is implemented or proven.
"""
import unittest


class InvalidArgument(Exception):
    pass


NAME_KEYS = frozenset({'seriesAbbr', 'number', 'mainTitle', 'subtitle', 'edition',
                       'authors', 'extension', 'editionLanguage'})


def check_shape(payload, *, single_file):
    """Check only documented confirmation-specific structural constraints."""
    if not isinstance(payload, dict):
        raise InvalidArgument()
    required = {'tags'}
    allowed = required | {'targetFolderId', 'targetFolderIds', 'nameParts', 'note'}
    if not required <= payload.keys() or payload.keys() - allowed:
        raise InvalidArgument()
    if ('targetFolderId' in payload) == ('targetFolderIds' in payload):
        raise InvalidArgument()
    if 'targetFolderId' in payload:
        value = payload['targetFolderId']
        if type(value) is not int or value <= 0:
            raise InvalidArgument()
    else:
        values = payload['targetFolderIds']
        if (not single_file or not isinstance(values, list) or not values
                or any(type(x) is not int or x <= 0 for x in values)
                or len(dict.fromkeys(values)) > 100):
            raise InvalidArgument()
    tags = payload['tags']
    if not isinstance(tags, list) or any(not isinstance(tag, str) for tag in tags):
        raise InvalidArgument()
    if 'nameParts' in payload:
        parts = payload['nameParts']
        if (not single_file or not isinstance(parts, dict) or parts.keys() - NAME_KEYS
                or any(not isinstance(value, str) for value in parts.values())):
            raise InvalidArgument()
    if 'note' in payload and (not single_file or not isinstance(payload['note'], str)):
        raise InvalidArgument()


class ConfirmationShapeTests(unittest.TestCase):
    def test_valid_single_and_batch_shapes(self):
        check_shape({'tags': [], 'targetFolderIds': [2, 2, 3],
                     'nameParts': {'mainTitle': 'Title'}, 'note': ''}, single_file=True)
        check_shape({'tags': ['tag'], 'targetFolderId': 1}, single_file=False)
        check_shape({'tags': [], 'targetFolderIds': list(range(1, 101))}, single_file=True)

    def test_reject_invalid_shapes(self):
        invalid = [({}, True),
                   ({'tags': [], 'targetFolderId': 1, 'targetFolderIds': [1]}, True),
                   ({'tags': [], 'targetFolderId': True}, True),
                   ({'tags': [], 'targetFolderId': 0}, True),
                   ({'tags': [], 'targetFolderIds': []}, True),
                   ({'tags': [], 'targetFolderIds': [1, False]}, True),
                   ({'tags': [], 'targetFolderIds': list(range(1, 102))}, True),
                   ({'tags': [], 'targetFolderIds': [1]}, False),
                   ({'tags': [], 'targetFolderId': 1, 'note': 'x'}, False),
                   ({'tags': [], 'targetFolderId': 1, 'nameParts': {}}, False),
                   ({'tags': [], 'targetFolderId': 1, 'nameParts': {'unknown': 'x'}}, True),
                   ({'tags': [], 'targetFolderId': 1, 'nameParts': {'mainTitle': None}}, True),
                   ({'tags': [], 'targetFolderId': 1, 'note': None}, True),
                   ({'tags': [1], 'targetFolderId': 1}, True),
                   ({'tags': None, 'targetFolderId': 1}, True),
                   ({'tags': [], 'targetFolderId': 1, 'items': []}, True)]
        for payload, single_file in invalid:
            with self.subTest(payload=payload, single_file=single_file):
                with self.assertRaises(InvalidArgument):
                    check_shape(payload, single_file=single_file)


if __name__ == '__main__':
    unittest.main()
