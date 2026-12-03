"""Unconnected *test-only* 1A scan/confirm orchestration prototype.

Not a production backend or security boundary. No production repository,
source capability, target validation, native identity, or atomic cross-system
protocol is implemented. Never wire this prototype to IPC, routes, or a real
library. Dependencies are explicit test doubles; defaults fail closed. Executor,
recovery, continuation, cancellation and rescan are intentionally absent.
"""
from __future__ import annotations

import uuid

from .stage1a_contract import _ALLOWED, _REQUIRED, _parse_fields, parse_confirm, parse_operation
from .stage1a_state import transition_batch


class BatchUnavailable(RuntimeError):
    """Operation is unavailable; no underlying exception or path is exposed."""

    def __init__(self) -> None:
        super().__init__('INTERNAL_ERROR')


class BatchService:
    """Test composition only; caller-supplied dependencies are not verified.

    Test repositories must atomically verify authority and persist scanning in
    begin_scan; commit_scan must recheck authorization and state before storing
    a trusted manifest. confirm must atomically recheck authority, target, state,
    manifest/version/summary and freeze all fields in one transaction. These
    requirements are NOT proven merely because a dependency implements methods.
    """

    def __init__(self, *, repository=None, source=None):
        self._repository = repository
        self._source = source

    def _dependencies(self):
        if self._repository is None or self._source is None:
            raise BatchUnavailable()
        return self._repository, self._source

    def scan(self, body: bytes, *, context: object):
        request = parse_operation('scan', body)
        repo, source = self._dependencies()
        batch = uuid.uuid4().hex
        # Authority validation + creation are the repository's atomic duty.
        # If creation fails, the source must never be touched.
        try:
            repo.begin_scan(context, request['libraryId'], batch, request['candidateId'])
        except Exception:
            raise BatchUnavailable() from None
        try:
            manifest = source.scan(context, request['libraryId'], batch, request['candidateId'])
            repo.commit_scan(context, request['libraryId'], batch, manifest,
                             transition_batch('scanning', 'scan_success'))
        except Exception:
            try:
                repo.abort_scan(request['libraryId'], batch,
                                transition_batch('scanning', 'scan_failure'))
            except Exception:
                # Orphan scanning is not executable. No recovery claim is made.
                pass
            raise BatchUnavailable() from None
        return batch

    def confirm(self, body: bytes, *, context: object):
        fields = _parse_fields(body, _REQUIRED, _ALLOWED)
        repo, _ = self._dependencies()
        try:
            summary = repo.manifest_summary(context, fields['libraryId'], fields['batchId'])
        except Exception:
            raise BatchUnavailable() from None
        parsed = parse_confirm(body, single_file=summary.single_file, default_name=summary.default_name)
        try:
            # The repository alone supplies state under its transaction; the
            # supplied transition function computes, not enforces, that state.
            repo.confirm(context, parsed, summary, transition_batch)
        except Exception:
            raise BatchUnavailable() from None
