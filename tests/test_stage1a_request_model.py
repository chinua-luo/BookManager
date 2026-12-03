"""In-memory 1A request-shape and receipt examples; not a production API."""
import json
import re
import unittest
from test_stage1a_confirm_model import check_shape, InvalidArgument


OPERATIONS = {
    'scan': ({'candidateId'}, set()),
    'list': ({'batchId', 'manifestVersion'}, {'limit', 'cursor'}),
    'confirm': ({'batchId', 'manifestVersion', 'tags'},
                {'targetFolderId', 'targetFolderIds', 'nameParts', 'note'}),
    'execute': ({'batchId', 'manifestVersion', 'itemId', 'requestId'}, set()),
    'status': ({'batchId'}, {'itemId', 'requestId'}),
    'cancel': ({'batchId'}, set()),
    'recover': ({'batchId'}, set()),
    'continue': ({'batchId', 'candidateId'}, set()),
}
ID_FIELDS = {'libraryId', 'candidateId', 'batchId', 'itemId', 'requestId'}


def validate(operation, raw, *, single_file=True):
    if operation not in OPERATIONS or not isinstance(raw, bytes) or len(raw) > 1_048_576:
        raise InvalidArgument()
    try:
        data = json.loads(raw.decode('utf-8'))
    except (UnicodeError, ValueError, RecursionError):
        raise InvalidArgument() from None
    if not isinstance(data, dict):
        raise InvalidArgument()
    req, opt = OPERATIONS[operation]
    req = req | {'contractVersion', 'libraryId'}
    if not req <= data.keys() or data.keys() - (req | opt):
        raise InvalidArgument()
    if type(data['contractVersion']) is not int or data['contractVersion'] != 1:
        raise InvalidArgument()
    for key in data.keys() & ID_FIELDS:
        if not isinstance(data[key], str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,80}', data[key], re.ASCII):
            raise InvalidArgument()
    if 'manifestVersion' in data:
        v = data['manifestVersion']
        if type(v) is not int or not 1 <= v <= 2**53 - 1:
            raise InvalidArgument()
    if 'limit' in data and (type(data['limit']) is not int or not 1 <= data['limit'] <= 100):
        raise InvalidArgument()
    if 'cursor' in data and (not isinstance(data['cursor'], str) or not data['cursor']):
        raise InvalidArgument()
    if operation == 'status' and 'requestId' in data and 'itemId' not in data:
        raise InvalidArgument()
    if operation == 'confirm':
        check_shape({k: v for k, v in data.items() if k not in
                     {'contractVersion', 'libraryId', 'batchId', 'manifestVersion'}},
                    single_file=single_file)
    return data


class FakeReceiptBatch:
    """Single-threaded model: no disk, transaction, real capability, or IPC."""
    def __init__(self):
        self.state = 'awaiting_confirmation'
        self.receipts = {}
        self.writes = 0

    def confirm(self):
        if self.state not in ('awaiting_confirmation', 'ready'):
            raise ValueError('INVALID_STATE')
        self.state = 'ready'

    def execute(self, request, fingerprint, *, lose_response=False):
        if request in self.receipts:
            saved_fingerprint, result = self.receipts[request]
            if saved_fingerprint != fingerprint:
                raise ValueError('REQUEST_CONFLICT')
            return result
        if self.state not in ('ready', 'running'):
            raise ValueError('INVALID_STATE')
        self.state = 'running'
        self.writes += 1
        self.receipts[request] = (fingerprint, 'success')
        if lose_response:
            raise ConnectionError('OUTCOME_UNKNOWN')
        return 'success'

    def status(self, request):
        return self.receipts.get(request)

    def cancel(self):
        if self.state not in ('ready', 'running', 'stopped_cancelled'):
            raise ValueError('INVALID_STATE')
        self.state = 'stopped_cancelled'


def safe_status(batch, state, records, selected=None):
    counts = {}
    for row in records:
        counts[row['state']] = counts.get(row['state'], 0) + 1
    items = []
    if selected is not None:
        for row in records:
            if row['itemId'] == selected:
                items.append({k: row[k] for k in ('itemId', 'state', 'requestId', 'resultCode') if k in row})
                break
    return {'batchId': batch, 'state': state, 'counts': counts, 'items': items}


def dump(data):
    return json.dumps(data, ensure_ascii=False).encode('utf-8')


class RequestShapeTests(unittest.TestCase):
    def test_all_eight_operations_have_exact_fields(self):
        base = {'contractVersion': 1, 'libraryId': 'lib'}
        examples = {
            'scan': {'candidateId': 'c'},
            'list': {'batchId': 'b', 'manifestVersion': 1},
            'confirm': {'batchId': 'b', 'manifestVersion': 1, 'tags': [], 'targetFolderId': 1},
            'execute': {'batchId': 'b', 'manifestVersion': 1, 'itemId': 'i', 'requestId': 'r'},
            'status': {'batchId': 'b'}, 'cancel': {'batchId': 'b'},
            'recover': {'batchId': 'b'}, 'continue': {'batchId': 'b', 'candidateId': 'c'},
        }
        self.assertEqual(set(examples), set(OPERATIONS))
        for operation, extra in examples.items():
            data = {**base, **extra}
            with self.subTest(operation=operation):
                self.assertEqual(validate(operation, dump(data)), data)
                for required in OPERATIONS[operation][0] | {'contractVersion', 'libraryId'}:
                    with self.assertRaises(InvalidArgument):
                        validate(operation, dump({k: v for k, v in data.items() if k != required}))
                for invalid in ({**data, 'sourcePath': '/tmp/x'},
                                {**data, 'contractVersion': True},
                                {**data, 'libraryId': 'bad/path'},
                                {k: v for k, v in data.items() if k != 'libraryId'}):
                    with self.assertRaises(InvalidArgument):
                        validate(operation, dump(invalid))
        with self.assertRaises(InvalidArgument):
            validate('status', dump({**base, 'batchId': 'b', 'requestId': 'r'}))
        with self.assertRaises(InvalidArgument):
            validate('scan', dump({**base, 'candidateId': None}))
        with self.assertRaises(InvalidArgument):
            validate('scan', dump({**base, 'candidateId': 'c', 'pad': '界' * 350_000}))

    def test_size_boundary_and_status_projection(self):
        raw = dump({'contractVersion': 1, 'libraryId': 'lib', 'candidateId': 'c'})
        at_limit = raw + b' ' * (1_048_576 - len(raw))
        validate('scan', at_limit)
        with self.assertRaises(InvalidArgument):
            validate('scan', at_limit + b' ')
        records = [{'itemId': 'i', 'state': 'success', 'requestId': 'r',
                    'resultCode': 'ok', 'sourcePath': '/secret', 'fingerprint': 'secret'},
                   {'itemId': 'j', 'state': 'queued'}]
        self.assertEqual(safe_status('b', 'running', records)['items'], [])
        result = safe_status('b', 'running', records, 'i')
        self.assertEqual(result['counts'], {'success': 1, 'queued': 1})
        self.assertEqual(result['items'], [{'itemId': 'i', 'state': 'success',
                                            'requestId': 'r', 'resultCode': 'ok'}])

    def test_fake_receipt_and_cancel(self):
        batch = FakeReceiptBatch()
        with self.assertRaisesRegex(ValueError, 'INVALID_STATE'):
            batch.execute('r', 'f')
        batch.confirm()
        with self.assertRaises(ConnectionError):
            batch.execute('r', 'f', lose_response=True)
        self.assertEqual(batch.status('r'), ('f', 'success'))
        self.assertEqual(batch.execute('r', 'f'), 'success')
        with self.assertRaisesRegex(ValueError, 'REQUEST_CONFLICT'):
            batch.execute('r', 'different')
        self.assertEqual(batch.writes, 1)
        batch.cancel()
        batch.cancel()
        self.assertEqual(batch.execute('r', 'f'), 'success')
        with self.assertRaisesRegex(ValueError, 'INVALID_STATE'):
            batch.execute('another', 'f')
        self.assertEqual(batch.writes, 1)


if __name__ == '__main__':
    unittest.main()
