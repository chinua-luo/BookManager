"""1A v1 batch-state decisions, isolated from storage, IPC and authorization.

Events are internal names for documented facts, not a public protocol. A
trusted caller must establish those facts (including durable item outcomes,
current manifest/authorization and completion of recovery) and atomically
recheck/persist the result. This module supplies neither those checks nor IO.
"""
from __future__ import annotations


class InvalidState(ValueError):
    def __init__(self) -> None:
        super().__init__('INVALID_STATE')


_BATCH_STATES = frozenset({
    'scanning', 'awaiting_confirmation', 'ready', 'running', 'paused_unknown',
    'stopped_failure', 'stopped_cancelled', 'completed', 'recovery_required',
})
_ITEM_STATES = frozenset({
    'queued', 'running', 'success', 'existing', 'unknown',
    'failed_pending_cleanup', 'compensating', 'compensated', 'cleanup_failed', 'cancelled',
})
_CLEANUP_STATES = frozenset({'failed_pending_cleanup', 'compensating', 'cleanup_failed'})
_CONTINUATION_STATES = frozenset({'paused_unknown', 'stopped_failure', 'stopped_cancelled', 'recovery_required'})
_TRANSITIONS = {
    ('scanning', 'scan_success'): 'awaiting_confirmation',
    ('scanning', 'scan_failure'): 'stopped_failure',
    ('scanning', 'scan_cancelled'): 'stopped_cancelled',
    ('awaiting_confirmation', 'confirmed'): 'ready',
    ('ready', 'confirmed'): 'ready',
    ('ready', 'execute'): 'running',
    ('ready', 'cancelled'): 'stopped_cancelled',
    ('running', 'item_unknown'): 'paused_unknown',
    ('running', 'failed_without_cleanup'): 'stopped_failure',
    ('running', 'cancelled_without_cleanup'): 'stopped_cancelled',
}


def transition_batch(state: str, event: str, *, requires_recovery: bool = False,
                     item_states: tuple[str, ...] | None = None,
                     continuation_verified: bool = False) -> str:
    """Return a proposed batch state for a verified internal fact.

    Any supplied item_states is the complete trusted top-level snapshot;
    items_complete requires it to be nonempty.
    continue_after_rescan requires a verified new authorization, resolved unknown
    outcomes and compensation, reliable matching and a fresh scanned manifest.
    Failure/cancellation events from running mean a *confirmed durable outcome*
    that does not need cleanup, not a user request or a disconnected response.
    A known recovery requirement wins over otherwise valid decisions. No state,
    evidence, capability, locking or atomic transaction is created here.
    """
    if (not isinstance(state, str) or state not in _BATCH_STATES
            or not isinstance(event, str) or type(requires_recovery) is not bool
            or type(continuation_verified) is not bool):
        raise InvalidState()
    if item_states is not None and (not isinstance(item_states, tuple)
            or any(not isinstance(item, str) or item not in _ITEM_STATES for item in item_states)):
        raise InvalidState()
    normal = (state, event) in _TRANSITIONS
    finishing = state == 'running' and event == 'items_complete'
    continuing = state in _CONTINUATION_STATES and event == 'continue_after_rescan'
    recovering = event == 'recovery_required'
    if not (normal or finishing or continuing or recovering):
        raise InvalidState()
    if requires_recovery or (item_states is not None and any(item in _CLEANUP_STATES for item in item_states)):
        return 'recovery_required'
    if recovering:
        return 'recovery_required'
    if state == 'running' and item_states:
        if 'unknown' in item_states:
            return 'paused_unknown'
        if all(item in ('success', 'existing') for item in item_states):
            if event == 'cancelled_without_cleanup':
                return 'completed'
            if event in ('failed_without_cleanup', 'item_unknown'):
                raise InvalidState()
        if event in ('cancelled_without_cleanup', 'failed_without_cleanup') and 'running' in item_states:
            raise InvalidState()
    if finishing:
        if not item_states or any(item not in ('success', 'existing') for item in item_states):
            raise InvalidState()
        return 'completed'
    if continuing:
        if not continuation_verified or (item_states and 'unknown' in item_states):
            raise InvalidState()
        return 'awaiting_confirmation'
    return _TRANSITIONS[(state, event)]
