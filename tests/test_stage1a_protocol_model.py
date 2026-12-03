"""Partial 1A v1 list model; not production, source identity or IPC evidence."""
import json
import re
import secrets
import unittest


class ContractError(Exception):
    pass


def validate_list(body):
    if not isinstance(body, bytes) or len(body) > 1_048_576:
        raise ContractError('INVALID_ARGUMENT')
    try:
        value = json.loads(body.decode('utf-8'))
    except (UnicodeError, ValueError, RecursionError):
        raise ContractError('INVALID_ARGUMENT') from None
    required = {'contractVersion', 'libraryId', 'batchId', 'manifestVersion'}
    if not isinstance(value, dict) or not required <= value.keys() or value.keys() - (required | {'limit', 'cursor'}):
        raise ContractError('INVALID_ARGUMENT')
    if type(value['contractVersion']) is not int or value['contractVersion'] != 1:
        raise ContractError('INVALID_ARGUMENT')
    for key in ('libraryId', 'batchId'):
        if not isinstance(value[key], str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,80}', value[key], flags=re.ASCII):
            raise ContractError('INVALID_ARGUMENT')
    version = value['manifestVersion']
    if type(version) is not int or not 1 <= version <= 2**53 - 1:
        raise ContractError('INVALID_ARGUMENT')
    limit = value.get('limit', 50)
    if type(limit) is not int or not 1 <= limit <= 100:
        raise ContractError('INVALID_ARGUMENT')
    if 'cursor' in value and (not isinstance(value['cursor'], str) or not value['cursor']):
        raise ContractError('INVALID_ARGUMENT')
    return value


class ListModel:
    """Synthetic in-memory pagination only: no source or authorization logic."""
    def __init__(self, batch, entries, library='lib_1'):
        self.library = library
        self.batch = batch
        self.entries = list(entries)
        self.version = 1
        self.cursors = {}

    def rescan(self, entries):
        self.version += 1
        self.entries = list(entries)
        self.cursors.clear()

    def page(self, body):
        request = validate_list(body)
        if request['libraryId'] != self.library:
            raise ContractError('NOT_FOUND')
        if request['batchId'] != self.batch or request['manifestVersion'] != self.version:
            raise ContractError('MANIFEST_MISMATCH')
        offset = 0
        if 'cursor' in request:
            if request['cursor'] not in self.cursors:
                raise ContractError('INVALID_ARGUMENT')
            offset = self.cursors[request['cursor']]
        end = min(offset + request.get('limit', 50), len(self.entries))
        next_cursor = None
        if end < len(self.entries):
            next_cursor = secrets.token_urlsafe(24)
            self.cursors[next_cursor] = end
        return {'items': self.entries[offset:end], 'nextCursor': next_cursor, 'manifestVersion': self.version}


def encoded(**changes):
    request = {'contractVersion': 1, 'libraryId': 'lib_1', 'batchId': 'batch_1', 'manifestVersion': 1}
    request.update(changes)
    return json.dumps(request, ensure_ascii=False).encode('utf-8')


class Stage1AListModelTests(unittest.TestCase):
    def assert_invalid(self, body):
        with self.assertRaisesRegex(ContractError, '^INVALID_ARGUMENT$'):
            validate_list(body)

    def test_invalid_request_shape(self):
        for body in (b'[]', b'null', bytes([255]), b'{', encoded(contractVersion=True),
                     encoded(contractVersion=2), encoded(libraryId='a/b'),
                     encoded(batchId='x' * 81), encoded(batchId='中文'),
                     encoded(manifestVersion=True), encoded(manifestVersion=0),
                     encoded(manifestVersion=2**53), encoded(limit=0), encoded(limit=101),
                     encoded(limit=True), encoded(cursor=None), encoded(extra={}),
                     encoded(cursor=''), encoded(extra='界' * 350_000)):
            with self.subTest(body=body[:120]):
                self.assert_invalid(body)
        self.assertEqual(validate_list(encoded(limit=100))['limit'], 100)
        self.assertEqual(validate_list(encoded())['manifestVersion'], 1)

    def test_pagination_is_complete_and_cursor_rejected_on_rescan(self):
        entries = [dict(itemId='item_1', entryId=f'entry_{i}', parentEntryId=None,
                        kind='file', displayName=f'file_{i}.pdf', depth=0)
                   for i in range(117)]
        model = ListModel('batch_1', entries)
        result, cursor = [], None
        while True:
            body = encoded(limit=17, **({'cursor': cursor} if cursor else {}))
            page = model.page(body)
            self.assertEqual(set(page), {'items', 'nextCursor', 'manifestVersion'})
            result.extend(page['items'])
            cursor = page['nextCursor']
            if cursor is None:
                break
        self.assertEqual(result, entries)
        self.assertEqual(set(result[0]), {'itemId', 'entryId', 'parentEntryId', 'kind', 'displayName', 'depth'})
        with self.assertRaisesRegex(ContractError, '^NOT_FOUND$'):
            model.page(encoded(libraryId='other'))
        first = model.page(encoded(limit=2))['nextCursor']
        with self.assertRaises(ContractError):
            model.page(encoded(cursor=first + 'x'))
        with self.assertRaises(ContractError):
            model.page(encoded(batchId='other', cursor=first))
        model.rescan(entries)
        with self.assertRaisesRegex(ContractError, '^MANIFEST_MISMATCH$'):
            model.page(encoded(cursor=first))
        with self.assertRaises(ContractError):
            model.page(encoded(manifestVersion=2, cursor=first))
        self.assertEqual(model.page(encoded(manifestVersion=2, limit=100))['items'], entries[:100])


if __name__ == '__main__':
    unittest.main()
