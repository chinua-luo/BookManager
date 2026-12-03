"""Partial 1A v1 confirm parsing; not a confirm operation or authorization.

The caller must supply the trusted manifest's single-file classification and
safe default display name. This helper does not establish their trust, check
capabilities, inspect sources, verify targets or versions against a library,
freeze a manifest, or create a route or a batch.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
import re

from .importing import ImportProblem, target_ids
from .naming import (NamingValidationError, StructuredFileName,
                     build_structured_file_name, normalize_structured_file_name)
from .store import normalize_tag_names

_MAX_REQUEST_BYTES = 1_048_576
_MAX_SAFE_INTEGER = 2**53 - 1
_ID = re.compile(r'[A-Za-z0-9_-]{1,80}', re.ASCII)
_REQUIRED = frozenset({'contractVersion', 'libraryId', 'batchId', 'manifestVersion', 'tags'})
_ALLOWED = _REQUIRED | {'targetFolderId', 'targetFolderIds', 'nameParts', 'note'}
_NAME_FIELDS = frozenset({'seriesAbbr', 'number', 'mainTitle', 'subtitle', 'edition',
                          'authors', 'extension', 'editionLanguage'})


class ConfirmArgumentError(ValueError):
    """Invalid confirm syntax or parameter value, without raw user input."""

    def __init__(self) -> None:
        super().__init__('INVALID_ARGUMENT')


@dataclass(frozen=True)
class ParsedConfirm:
    """Internal parsed parameters, not a frozen or authorized batch."""
    library_id: str
    batch_id: str
    manifest_version: int
    target_folder_ids: tuple[int, ...]
    tags: tuple[str, ...]
    name_parts: StructuredFileName | None
    note: str | None


def parse_confirm(body: bytes, *, single_file: bool, default_name: str = '') -> ParsedConfirm:
    """Parse 1A v1 confirm syntax using caller-supplied trusted manifest facts.

    For one ordinary file, default_name is its trusted display name and is
    used exactly as in the legacy name-parts fallback. Other cases cannot use
    multi-target or name/note overrides. This is not a security boundary.
    """
    if (not isinstance(body, bytes) or len(body) > _MAX_REQUEST_BYTES
            or type(single_file) is not bool or not isinstance(default_name, str)
            or (single_file and not default_name)):
        raise ConfirmArgumentError()
    try:
        payload = json.loads(body.decode('utf-8'))
    except (UnicodeError, ValueError, RecursionError):
        raise ConfirmArgumentError() from None
    if (not isinstance(payload, dict) or not _REQUIRED <= payload.keys()
            or payload.keys() - _ALLOWED):
        raise ConfirmArgumentError()
    if type(payload['contractVersion']) is not int or payload['contractVersion'] != 1:
        raise ConfirmArgumentError()
    for field in ('libraryId', 'batchId'):
        if not isinstance(payload[field], str) or not _ID.fullmatch(payload[field]):
            raise ConfirmArgumentError()
    version = payload['manifestVersion']
    if type(version) is not int or not 1 <= version <= _MAX_SAFE_INTEGER:
        raise ConfirmArgumentError()
    has_one = 'targetFolderId' in payload
    has_many = 'targetFolderIds' in payload
    if has_one == has_many or (has_many and not single_file):
        raise ConfirmArgumentError()
    mapped_targets = ({'folderId': payload['targetFolderId']} if has_one
                      else {'folderIds': payload['targetFolderIds']})
    tags = payload['tags']
    if not isinstance(tags, list) or any(not isinstance(tag, str) for tag in tags):
        raise ConfirmArgumentError()
    if not single_file and ('nameParts' in payload or 'note' in payload):
        raise ConfirmArgumentError()
    if 'note' in payload and not isinstance(payload['note'], str):
        raise ConfirmArgumentError()
    if 'nameParts' in payload:
        parts = payload['nameParts']
        if (not isinstance(parts, dict) or parts.keys() - _NAME_FIELDS
                or any(not isinstance(value, str) for value in parts.values())):
            raise ConfirmArgumentError()
    try:
        targets = tuple(target_ids(mapped_targets))
        normalized_tags = normalize_tag_names(tags)
        name = None
        if single_file:
            # Lazy import lets a future bridge caller reuse this helper without a cycle.
            from .bridge import name_parts_from_payload
            name = name_parts_from_payload(payload.get('nameParts', {}), default_name)
            build_structured_file_name(name)
            name = normalize_structured_file_name(name)
    except (ImportProblem, NamingValidationError, ValueError):
        raise ConfirmArgumentError() from None
    return ParsedConfirm(payload['libraryId'], payload['batchId'], version, targets,
                         normalized_tags, name, payload.get('note'))
