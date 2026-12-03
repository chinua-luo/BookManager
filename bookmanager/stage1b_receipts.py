"""Unconnected, read-only observation of legacy single-file receipts.

This is not recovery, authorization, a lock, or proof of a batch/item binding.
The trusted caller must first verify a persisted binding of the exact library,
batch, item, request and original legacy fingerprint. There is currently no
validated mechanism here for establishing that binding. An unavailable result,
a pending result, or absent evidence must not be interpreted as completion.
"""
from __future__ import annotations

import json
import re
import sqlite3

from .importing import ImportProblem, validate_request_id
from .store import LibraryStore

_ID = re.compile(r'[A-Za-z0-9_-]{1,80}', re.ASCII)
_FINGERPRINT = re.compile(r'[0-9a-f]{64}', re.ASCII)


def _valid_success(result: object, request_id: str) -> bool:
    if not isinstance(result, dict) or result.get('requestId') != request_id:
        return False
    if type(result.get('documentId')) is not int or result['documentId'] <= 0:
        return False
    entries, automatic, stats = result.get('entries'), result.get('automatic'), result.get('stats')
    if not isinstance(entries, list) or not isinstance(automatic, list) or not isinstance(stats, dict):
        return False
    for entry in entries + automatic:
        if (not isinstance(entry, dict)
                or any(type(entry.get(k)) is not int or entry[k] <= 0 for k in ('itemId', 'folderId'))
                or not isinstance(entry.get('folderPath'), str) or type(entry.get('created')) is not bool):
            return False
    keys = ('targetCount', 'created', 'existing', 'automatic')
    if any(type(stats.get(k)) is not int or stats[k] < 0 for k in keys):
        return False
    return (stats['targetCount'] > 0 and stats['targetCount'] == len(entries)
            and stats['created'] + stats['existing'] == len(entries)
            and stats['created'] == sum(entry['created'] for entry in entries)
            and stats['automatic'] == len(automatic))


def observe_receipt(store: LibraryStore, *, library_id: str, batch_id: str,
                    item_id: str, request_id: str, fingerprint: str,
                    binding_verified: bool) -> str:
    """Return only an internal evidence category from one SELECT snapshot.

    binding_verified must attest to the exact supplied tuple, after the caller
    has verified its durable batch/item/request association. It is not derived
    from matching request ID or fingerprint. No category authorizes replay or
    establishes directory completion. The result can become stale immediately.
    """
    if (binding_verified is not True
            or any(not isinstance(value, str) or not _ID.fullmatch(value)
                   for value in (library_id, batch_id, item_id))
            or not isinstance(fingerprint, str) or not _FINGERPRINT.fullmatch(fingerprint)):
        return 'unavailable'
    try:
        validate_request_id(request_id)
    except ImportProblem:
        return 'unavailable'
    try:
        # The join prevents receipt lookup when the trusted library does not
        # match; identity and receipt are nevertheless read in one snapshot.
        row = store.conn.execute(
            '''SELECT i.library_id, r.request_id, r.fingerprint, r.state, r.result_json, r.content_hash
               FROM library_identity AS i
               LEFT JOIN import_requests AS r
                 ON i.library_id = ? AND r.request_id = ?
               WHERE i.id = 1''', (library_id, request_id)).fetchone()
        if row is None or not isinstance(row['library_id'], str):
            return 'unavailable'
        if row['library_id'] != library_id:
            return 'conflict'
        if row['request_id'] is None:
            return 'not_found'
        if not isinstance(row['fingerprint'], str) or not _FINGERPRINT.fullmatch(row['fingerprint']):
            return 'unavailable'
        if row['fingerprint'] != fingerprint:
            return 'conflict'
        state = row['state']
        payload = json.loads(row['result_json'])
        if not isinstance(payload, dict):
            return 'unavailable'
        if state == 'pending':
            valid = isinstance(payload.get('session'), str) and bool(payload['session'])
        elif state == 'failed':
            valid = isinstance(payload.get('errorType'), str) and isinstance(payload.get('message'), str)
        elif state == 'success':
            # Legacy sha256_file/prepare_blob use hexdigest(): this is only
            # structural validation, not verification of blob existence or bytes.
            content_hash = row['content_hash']
            valid = (isinstance(content_hash, str) and bool(_FINGERPRINT.fullmatch(content_hash))
                     and _valid_success(payload.get('result'), request_id))
        else:
            return 'unavailable'
        return state if valid else 'unavailable'
    except (sqlite3.Error, TypeError, ValueError, KeyError, IndexError, RecursionError):
        return 'unavailable'
