"""Internal 1A request syntax tests, not authorization or transport tests."""
import json
import unittest
from unittest import mock

from bookmanager.stage1a_contract import ConfirmArgumentError, parse_operation


def body(**kwargs):
    return json.dumps({'contractVersion': 1, 'libraryId': 'lib', **kwargs},
                      ensure_ascii=False, separators=(',', ':')).encode('utf-8')


class OperationParserTests(unittest.TestCase):
    def test_every_documented_operation_and_optional_fields(self):
        cases = {
            'scan': {'candidateId': 'candidate_1'},
            'list': {'batchId': 'batch', 'manifestVersion': 1},
            'execute': {'batchId': 'batch', 'manifestVersion': 1,
                        'itemId': 'item', 'requestId': 'request'},
            'status': {'batchId': 'batch'},
            'cancel': {'batchId': 'batch'},
            'recover': {'batchId': 'batch'},
            'continue': {'batchId': 'batch', 'candidateId': 'candidate'},
        }
        for operation, fields in cases.items():
            with self.subTest(operation=operation):
                result = parse_operation(operation, body(**fields))
                for key, value in fields.items(): self.assertEqual(result[key], value)
                self.assertEqual(result['libraryId'], 'lib')
                self.assertEqual(result['contractVersion'], 1)
                if operation == 'list': self.assertEqual(result['limit'], 50)
        self.assertEqual(parse_operation('list', body(batchId='b', manifestVersion=1,
                              limit=100, cursor='opaque:token'))['cursor'], 'opaque:token')
        self.assertEqual(parse_operation('status', body(batchId='b', itemId='i',
                              requestId='r'))['requestId'], 'r')
        self.assertEqual(parse_operation('status', body(batchId='b', itemId='i'))['itemId'], 'i')
        # The format is not specified here: token validity/binding belongs to the caller.
        self.assertEqual(parse_operation('list', body(batchId='b', manifestVersion=1,
                              cursor=''))['cursor'], '')

    def test_unknown_missing_and_type_errors_are_uniform(self):
        valid = {'scan': {'candidateId':'c'}, 'list': {'batchId':'b', 'manifestVersion':1},
                 'execute': {'batchId':'b','manifestVersion':1,'itemId':'i','requestId':'r'},
                 'status': {'batchId':'b'}, 'cancel': {'batchId':'b'},
                 'recover': {'batchId':'b'}, 'continue': {'batchId':'b','candidateId':'c'}}
        for operation, fields in valid.items():
            base = json.loads(body(**fields))
            for field in base:
                candidate = dict(base); del candidate[field]
                with self.subTest(operation=operation, missing=field), self.assertRaises(ConfirmArgumentError):
                    parse_operation(operation, json.dumps(candidate).encode())
            candidate = {**base, 'unknown': {'path': '/secret'}}
            with self.subTest(operation=operation), self.assertRaisesRegex(ConfirmArgumentError, '^INVALID_ARGUMENT$'):
                parse_operation(operation, json.dumps(candidate).encode())
        for raw in (b'', b'[]', b'null', b'\xff', b'{'):
            with self.subTest(raw=raw), self.assertRaises(ConfirmArgumentError): parse_operation('scan', raw)
        for op in ('confirm', 'register', '', None):
            with self.subTest(op=op), self.assertRaises(ConfirmArgumentError): parse_operation(op, body(candidateId='c'))
        for invalid in (True, False, None, 0, 2, 1.0, '1'):
            with self.subTest(version=invalid), self.assertRaises(ConfirmArgumentError):
                parse_operation('scan', body(candidateId='c', contractVersion=invalid))

    def test_id_request_id_and_manifest_boundaries(self):
        for invalid in ('', 'a/b', '中', 'a'*81, None, True, 1):
            for operation, fields, key in (
                ('scan', {'candidateId':'c'}, 'candidateId'),
                ('cancel', {'batchId':'b'}, 'batchId'),
                ('execute', {'batchId':'b','manifestVersion':1,'itemId':'i','requestId':'r'}, 'itemId'),
                ('execute', {'batchId':'b','manifestVersion':1,'itemId':'i','requestId':'r'}, 'requestId'),
                ('scan', {'candidateId':'c'}, 'libraryId')):
                with self.subTest(key=key, invalid=invalid), self.assertRaises(ConfirmArgumentError):
                    parse_operation(operation, body(**{**fields, key:invalid}))
        for bad in (0, -1, True, None, 2**53, 1.0, '1'):
            with self.subTest(version=bad), self.assertRaises(ConfirmArgumentError):
                parse_operation('list', body(batchId='b', manifestVersion=bad))
        self.assertEqual(parse_operation('scan', body(candidateId='a'*80))['candidateId'], 'a'*80)
        self.assertEqual(parse_operation('list', body(batchId='b', manifestVersion=2**53-1))['manifestVersion'], 2**53-1)

    def test_list_limits_cursor_and_status_pairing(self):
        for limit in (0, 101, True, None, 1.0, '1'):
            with self.subTest(limit=limit), self.assertRaises(ConfirmArgumentError):
                parse_operation('list', body(batchId='b', manifestVersion=1, limit=limit))
        for cursor in (None, True, 0, [], {}):
            with self.subTest(cursor=cursor), self.assertRaises(ConfirmArgumentError):
                parse_operation('list', body(batchId='b', manifestVersion=1, cursor=cursor))
        with self.assertRaises(ConfirmArgumentError):
            parse_operation('status', body(batchId='b', requestId='r'))
        self.assertEqual(parse_operation('list', body(batchId='b', manifestVersion=1, limit=1))['limit'], 1)

    def test_request_size_is_raw_utf8_and_no_io_is_performed(self):
        prefix = body(batchId='b', manifestVersion=1, cursor='')
        exact = body(batchId='b', manifestVersion=1, cursor='x'*(1_048_576-len(prefix)))
        self.assertEqual(len(exact), 1_048_576)
        with mock.patch('bookmanager.store.LibraryStore') as store:
            self.assertEqual(parse_operation('list', exact)['batchId'], 'b')
            store.assert_not_called()
        with self.assertRaises(ConfirmArgumentError): parse_operation('list', exact + b' ')
        with self.assertRaises(ConfirmArgumentError):
            parse_operation('list', body(batchId='b', manifestVersion=1, cursor='中'*350_000))


if __name__ == '__main__':
    unittest.main()
