"""Read-only 1A target existence check against an already-open library.

This does not create a batch, authorize a caller, verify a manifest or source,
or freeze anything. An affirmative result is only a database snapshot. A
future caller that needs atomic confirmation must recheck inside the *same*
validated write transaction that performs its own frozen-batch update. No such
production batch transaction is provided here. Do not treat the result as proof
of filesystem writability, ownership beyond this database, or source authority.
"""
from __future__ import annotations

import re
import sqlite3

from .importing import ImportProblem, target_ids
from .store import LibraryStore

_LIBRARY_ID = re.compile(r'[A-Za-z0-9_-]{1,80}', re.ASCII)


def targets_match_current_library(store: LibraryStore | None = None, *,
                                  library_id: str = '',
                                  folder_ids: tuple[int, ...] = ()) -> bool:
    """Check identity and all folder IDs in one SQL statement, otherwise deny.

    Uses the existing target normalizer. The caller owns the already-open store
    and any transaction; this function neither opens nor modifies a library.
    The result has no validity beyond the SQLite snapshot and grants no right.
    """
    if (not isinstance(store, LibraryStore) or not isinstance(library_id, str)
            or not _LIBRARY_ID.fullmatch(library_id)
            or not isinstance(folder_ids, (tuple, list))):
        return False
    try:
        ids = target_ids({'folderIds': list(folder_ids)})
        placeholders = ','.join('?' for _ in ids)
        row = store.conn.execute(
            f'''SELECT i.library_id,
                       (SELECT COUNT(*) FROM folders WHERE id IN ({placeholders}))
                FROM library_identity AS i WHERE i.id=1''', ids).fetchone()
        return row is not None and row[0] == library_id and row[1] == len(ids)
    except (ImportProblem, sqlite3.Error, OverflowError, TypeError, ValueError):
        return False
