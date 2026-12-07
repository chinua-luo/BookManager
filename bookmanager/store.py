from __future__ import annotations

import datetime as _dt
import hashlib
import json
import mimetypes
import os
import re
import stat
import shutil
import sqlite3
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from functools import wraps
from pathlib import Path

from .diagnostics import record_event, record_exception, silent_background
from typing import Iterable, Optional

from .naming import (
    StructuredFileName,
    build_structured_file_name,
    normalize_structured_file_name,
    parse_structured_file_name,
)
from .file_security import validate_supported_document


PROJECT_LIBRARY_HOME = Path(__file__).resolve().parent.parent
DEFAULT_LIBRARY_HOME = PROJECT_LIBRARY_HOME / "BookManagerData"
SETTINGS_PATH = PROJECT_LIBRARY_HOME / "bookmanager_settings.json"
LEGACY_LIBRARY_HOME = Path.home() / "BookManagerData"
LIBRARY_DATA_NAMES = (
    "library.db",
    "library.db-wal",
    "library.db-shm",
    "library.db-journal",
    "blobs",
    "open_cache",
    "render_cache",
    "tmp",
    "logs",
)

CACHE_POLICIES = {
    "平衡模式": {
        "open_days": 7,
        "render_days": 30,
        "max_bytes": 4 * 1024**3,
        "target_bytes": 3 * 1024**3,
        "clear_open_on_exit": False,
    },
    "节省磁盘模式": {
        "open_days": 0,
        "render_days": 7,
        "max_bytes": 1024**3,
        "target_bytes": 768 * 1024**2,
        "clear_open_on_exit": True,
    },
    "预览优先模式": {
        "open_days": 14,
        "render_days": 90,
        "max_bytes": 10 * 1024**3,
        "target_bytes": 8 * 1024**3,
        "clear_open_on_exit": False,
    },
    "仅容量控制": {
        "open_days": 0,
        "render_days": 0,
        "max_bytes": 4 * 1024**3,
        "target_bytes": 3 * 1024**3,
        "clear_open_on_exit": False,
    },
    "完全手动": {
        "open_days": 0,
        "render_days": 0,
        "max_bytes": 0,
        "target_bytes": 0,
        "clear_open_on_exit": False,
    },
}
CACHE_POLICY_NAMES = tuple(CACHE_POLICIES)
OPEN_CACHE_MANIFEST = ".bookmanager-open.json"
# Bump when the base schema or a data migration changes; existing libraries are
# upgraded once instead of re-scanning every item on each request.
SCHEMA_VERSION = 7
SQLITE_BUSY_TIMEOUT_MS = 5000
MIGRATION_STAGING_PREFIX = ".bookmanager-migration-"
CLEAN_SHUTDOWN_MARKER = ".bookmanager-clean-shutdown"
MIGRATION_COMPLETE_MARKER = ".bookmanager-migration-complete"
_BLOB_WRITE_LOCK = threading.RLock()


def resolve_default_library_home() -> tuple[Path, bool]:
    """Use the installation data directory and migrate earlier library layouts once."""
    configured_home = os.environ.get("BOOK_MANAGER_HOME")
    if configured_home:
        return Path(configured_home).expanduser(), False

    target = configured_library_home() or DEFAULT_LIBRARY_HOME
    if target.joinpath("library.db").exists():
        return target, False

    for source in (PROJECT_LIBRARY_HOME, LEGACY_LIBRARY_HOME):
        if source == target or not source.joinpath("library.db").exists():
            continue
        try:
            migrate_library_home(source, target)
        except OSError:
            # Keep using the intact old library instead of opening an empty new one.
            # A later launch can retry the migration without changing the source.
            record_event('store.migration_postponed', data_home=source, target=str(target))
            return source, False
        return target, True
    return target, False


def configured_library_home() -> Path | None:
    if not SETTINGS_PATH.exists():
        return None
    try:
        settings = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
        configured_path = str(settings.get("data_home", "")).strip()
    except (OSError, json.JSONDecodeError, TypeError):
        record_event('store.settings_invalid', settings_path=str(SETTINGS_PATH))
        return None
    return Path(configured_path).expanduser() if configured_path else None


def set_configured_library_home(home: Path) -> None:
    settings = {"data_home": str(home.expanduser().resolve())}
    temporary_path = SETTINGS_PATH.with_suffix(".tmp")
    temporary_path.write_text(json.dumps(settings, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary_path.replace(SETTINGS_PATH)


def migrate_library_home(source: Path, target: Path) -> None:
    """Publish a verified copy while retaining the source for recovery."""
    copy_library_home_atomically(source, target)


def copy_library_home_atomically(source: Path, target: Path) -> bool:
    """Copy into a sibling staging directory and rename it to target only when complete.

    A crash can therefore never leave a partial target library behind: the target
    directory only appears through one atomic rename after every file is copied.
    """
    source = source.expanduser().resolve()
    target = target.expanduser().resolve()
    if source == target:
        return False
    if source in target.parents or target in source.parents:
        raise OSError("源和目标数据文件夹不能互相包含")
    if not source.joinpath("library.db").exists():
        raise OSError(f"找不到资料库数据库：{source / 'library.db'}")
    if target.exists() and (not target.is_dir() or any(target.iterdir())):
        raise OSError(f"目标数据文件夹必须为空：{target}")
    target.parent.mkdir(parents=True, exist_ok=True)
    _remove_stale_migration_staging(target)
    staging = target.parent / f"{MIGRATION_STAGING_PREFIX}{target.name}-{uuid.uuid4().hex}"
    try:
        staging.mkdir()
        # SQLite backup includes committed WAL frames in one consistent snapshot.
        if (source / "library.db").is_symlink():
            raise OSError("数据库不能为软链接")
        source_db = sqlite3.connect((source / "library.db").as_uri() + "?mode=ro", uri=True)
        staged_db = sqlite3.connect(str(staging / "library.db"))
        try:
            source_db.backup(staged_db)
        finally:
            staged_db.close()
            source_db.close()
        for name in LIBRARY_DATA_NAMES:
            if name.startswith("library.db"):
                continue
            source_path = source / name
            if source_path.is_symlink():
                raise OSError("迁移源目录含有软链接")
            if not source_path.exists():
                continue
            target_path = staging / name
            if source_path.is_dir():
                shutil.copytree(source_path, target_path, symlinks=True, copy_function=shutil.copy2)
            else:
                shutil.copy2(source_path, target_path)
        if any(path.is_symlink() for path in staging.rglob("*")):
            raise OSError("迁移目录含有软链接")
        _rewrite_blob_paths_in_database(staging / "library.db", source / "blobs", target / "blobs")
        _validate_migration_staging(staging, target)
        (staging / MIGRATION_COMPLETE_MARKER).write_text(utc_now(), encoding="utf-8")
        if target.exists():
            target.rmdir()
        os.replace(staging, target)
    except BaseException as exc:
        _remove_migration_staging(staging)
        if isinstance(exc, (OSError, sqlite3.Error)):
            record_exception('store.migration_failed', exc, data_home=source, target=str(target))
            raise OSError(f"迁移资料库失败：{exc}") from exc
        raise
    try:
        (target / MIGRATION_COMPLETE_MARKER).unlink()
    except OSError:
        record_exception('store.migration_marker_cleanup_failed', data_home=target)
    return True


def _validate_migration_staging(staging: Path, target: Path) -> None:
    """Verify the exact staged snapshot and every blob before publication."""
    conn = sqlite3.connect(str(staging / "library.db"))
    try:
        if conn.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise OSError("迁移数据库完整性校验失败")
        if conn.execute("PRAGMA foreign_key_check").fetchone() is not None:
            raise OSError("迁移数据库外键校验失败")
        for digest, size, stored_path in conn.execute("SELECT sha256, size, stored_path FROM blobs"):
            try:
                relative = Path(stored_path).relative_to(target / "blobs")
                blob = (staging / "blobs" / relative).resolve()
                blob.relative_to((staging / "blobs").resolve())
            except ValueError as exc:
                raise OSError("迁移 Blob 路径不在资料库内") from exc
            if sha256_file(blob) != (digest, size):
                raise OSError("迁移 Blob 完整性校验失败")
    finally:
        conn.close()


def _remove_stale_migration_staging(target: Path) -> None:
    """Drop staging directories left behind by an interrupted earlier migration."""
    prefix = f"{MIGRATION_STAGING_PREFIX}{target.name}-"
    try:
        candidates = list(target.parent.iterdir())
    except OSError:
        return
    for candidate in candidates:
        if not candidate.name.startswith(prefix) or candidate.is_symlink() or not candidate.is_dir():
            continue
        _remove_migration_staging(candidate)


def _remove_migration_staging(staging: Path) -> None:
    if not staging.exists():
        return
    try:
        shutil.rmtree(staging, onerror=lambda _function, path, details: record_exception('store.migration_cleanup_failed', details[1], data_home=path))
    except OSError as exc:
        record_exception('store.migration_cleanup_failed', exc, data_home=staging)


def delete_library_source_data(source: Path) -> None:
    """Remove the copied dataset from the old home now that the new home is in place."""
    source = source.expanduser().resolve()
    for name in LIBRARY_DATA_NAMES:
        source_path = source / name
        if not source_path.exists() and not source_path.is_symlink():
            continue
        try:
            if source_path.is_dir() and not source_path.is_symlink():
                shutil.rmtree(source_path, onerror=lambda _function, path, details: record_exception('store.migration_source_cleanup_failed', details[1], data_home=path))
            else:
                source_path.unlink(missing_ok=True)
        except OSError as exc:
            record_exception('store.migration_source_cleanup_failed', exc, data_home=source)


def managed_blob_path(blob_dir: Path, stored_path: str | Path, blob_hash: str) -> Path:
    """Validate an untrusted database path before exposing or mutating a blob.

    Legacy extensionless blobs retain the same hash/shard layout. Missing
    files are allowed for repair and deletion, but existing components must
    be real directories and a regular file, never symbolic links.
    """
    if not isinstance(blob_hash, str) or re.fullmatch(r"[0-9a-f]{64}", blob_hash) is None:
        raise ValueError("Invalid managed blob hash")
    raw = str(stored_path)
    path = Path(raw)
    if not path.is_absolute() or ".." in path.parts or (os.name != "nt" and "\\" in raw) or "\x00" in raw:
        raise ValueError("Invalid managed blob path")
    root = blob_dir.parent.resolve() / blob_dir.name
    # Resolve aliases above the trusted library home (e.g. macOS /var),
    # never below it. Perform I/O via the trusted prefix, not the DB prefix.
    if path.parent.parent.name != root.name or path.parent.parent.parent.resolve() != root.parent.resolve():
        raise ValueError("Blob path is outside managed storage")
    relative = Path(path.parent.name) / path.name
    path = root / relative
    if (len(relative.parts) != 2 or relative.parts[0] != blob_hash[:2]
            or re.fullmatch(re.escape(blob_hash) + r"(?:\.[A-Za-z0-9]+)?", relative.name) is None):
        raise ValueError("Blob path does not match its hash")
    for candidate in (root, root / relative.parts[0], path):
        try:
            mode = candidate.lstat().st_mode
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(mode) or (os.name == "nt" and candidate.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT) or not (stat.S_ISREG(mode) if candidate == path else stat.S_ISDIR(mode)):
            raise ValueError("Managed blob path contains a link or invalid file type")
    if not path.resolve().is_relative_to(root.resolve()):
        raise ValueError("Blob path escapes managed storage")
    return path

def _rewrite_blob_paths_in_database(db_path: Path, old_blob_dir: Path, new_blob_dir: Path) -> None:
    conn = sqlite3.connect(str(db_path))
    try:
        rows = conn.execute("SELECT sha256, stored_path FROM blobs").fetchall()
        updates: list[tuple[str, str]] = []
        for sha256, stored_path in rows:
            try:
                relative_path = managed_blob_path(old_blob_dir, stored_path, sha256).relative_to(old_blob_dir)
            except ValueError as exc:
                raise OSError("迁移 Blob 路径无效") from exc
            updates.append((str(new_blob_dir / relative_path), str(sha256)))
        if updates:
            conn.executemany("UPDATE blobs SET stored_path = ? WHERE sha256 = ?", updates)
            conn.commit()
    finally:
        conn.close()


def utc_now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def safe_name(value: str, fallback: str = "Untitled") -> str:
    cleaned = "".join(ch if ch not in '<>:"/\\|?*\0' else "_" for ch in value).strip()
    cleaned = " ".join(cleaned.split())
    return cleaned[:180] or fallback


def sha256_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            size += len(chunk)
            digest.update(chunk)
    return digest.hexdigest(), size


def _atomic_copy_verified(source_path: Path, target_path: Path, expected_hash: str) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    with _BLOB_WRITE_LOCK:
        if target_path.is_symlink():
            raise ValueError("拒绝写入软链接目标")
        if target_path.exists():
            current_hash, _size = sha256_file(target_path)
            if current_hash == expected_hash:
                return
        temporary_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb",
                prefix=".bookmanager-tmp-",
                dir=target_path.parent,
                delete=False,
            ) as temporary:
                temporary_path = Path(temporary.name)
                with source_path.open("rb") as source:
                    shutil.copyfileobj(source, temporary, length=1024 * 1024)
                temporary.flush()
                os.fsync(temporary.fileno())
            copied_hash, _size = sha256_file(temporary_path)
            if copied_hash != expected_hash:
                raise OSError("Blob 完整性校验失败")
            try:
                temporary_path.chmod(0o600)
            except OSError:
                record_exception('store.permission_apply_failed', data_home=target_path.parent)
                pass
            os.replace(temporary_path, target_path)
            temporary_path = None
        finally:
            if temporary_path is not None:
                temporary_path.unlink(missing_ok=True)


def _library_write(summary: str | None = None):
    """Serialize reads and writes, grouping nested side effects into one undo."""
    def decorate(method):
        @wraps(method)
        def wrapped(self, *args, **kwargs):
            with self.transaction():
                nested = getattr(self, "_undo_depth", 0)
                self._undo_depth = nested + 1
                try:
                    capture = bool(summary and not nested)
                    if capture:
                        self._start_undo_capture()
                    try:
                        result = method(self, *args, **kwargs)
                        if capture:
                            changes = [dict(row) for row in self.conn.execute(
                                "SELECT table_name, action, before_json, after_json FROM undo_changes ORDER BY seq"
                            )]
                            if changes:
                                self.conn.execute(
                                    "INSERT OR REPLACE INTO undo_state VALUES(1, ?, ?, ?, ?)",
                                    (uuid.uuid4().hex, summary, json.dumps(changes), 'delta-v1'),
                                )
                        return result
                    finally:
                        if capture:
                            self._stop_undo_capture()
                finally:
                    self._undo_depth = nested
        return wrapped
    return decorate


@dataclass(frozen=True)
class Folder:
    id: int
    parent_id: Optional[int]
    name: str


@dataclass(frozen=True)
class Item:
    id: int
    folder_id: int
    document_id: int
    display_name: str
    name_parts: StructuredFileName
    note: str
    tags: tuple[str, ...]
    sha256: str
    size: int
    mime: str
    stored_path: Path
    updated_at: str


@dataclass(frozen=True)
class FolderStats:
    folder_count: int
    item_count: int
    unique_document_count: int
    unique_size: int


@dataclass(frozen=True)
class ExportFolder:
    """One subfolder of an exported folder, with its path below the export root."""

    id: int
    parent_id: Optional[int]
    name: str
    relative_parts: tuple[str, ...]


@dataclass(frozen=True)
class ExportItem:
    """One virtual item resolved to the underlying blob a folder export copies."""

    item_id: int
    folder_id: int
    document_id: int
    display_name: str
    name_parts: StructuredFileName
    relative_parts: tuple[str, ...]
    stored_path: Path
    size: int


@dataclass(frozen=True)
class FolderExportSnapshot:
    """Everything a folder export needs, resolved in one read-only pass."""

    folder: Folder
    folders: tuple[ExportFolder, ...]
    items: tuple[ExportItem, ...]
    missing_files: tuple[Path, ...]
    stats: FolderStats


@dataclass(frozen=True)
class PreparedBlob:
    """A copy-hashed source file staged outside any write transaction."""

    sha256: str
    size: int
    temp_path: Path


@dataclass(frozen=True)
class DocumentBlob:
    """Local content resolved from one document's current blob reference."""

    stored_path: Path
    mime: str
    size: int


@dataclass(frozen=True)
class CacheSettings:
    policy: str
    open_days: int
    render_days: int
    max_bytes: int
    target_bytes: int
    clear_open_on_exit: bool


@dataclass(frozen=True)
class TagInfo:
    name: str
    usage_count: int


def _normalize_note(value: str) -> str:
    return str(value).strip()[:2000]


def normalize_tag_names(values: Iterable[str] | str) -> tuple[str, ...]:
    raw_values = [values] if isinstance(values, str) else values
    tags: list[str] = []
    seen: set[str] = set()
    for raw_value in raw_values:
        text = str(raw_value).replace("，", ",").replace("；", ",").replace(";", ",").replace("\n", ",")
        for part in text.split(","):
            name = " ".join(part.split())[:100]
            key = name.casefold()
            if name and key not in seen:
                tags.append(name)
                seen.add(key)
    return tuple(tags)


def _name_parts_to_json(parts: StructuredFileName, note: str = "") -> str:
    parts = normalize_structured_file_name(parts)
    return json.dumps(
        {
            "series_abbr": parts.series_abbr,
            "number": parts.number,
            "main_title": parts.main_title,
            "subtitle": parts.subtitle,
            "edition": parts.edition,
            "edition_language": parts.edition_language,
            "authors": parts.authors,
            "extension": parts.extension,
            "note": _normalize_note(note),
        },
        ensure_ascii=False,
        sort_keys=True,
    )


def _name_parts_from_json(value: str) -> StructuredFileName:
    try:
        data = json.loads(value)
    except (TypeError, json.JSONDecodeError):
        record_event('store.name_data_invalid')
        data = {}
    if not isinstance(data, dict):
        record_event('store.name_data_invalid')
        data = {}
    return StructuredFileName(
        series_abbr=str(data.get("series_abbr", "")),
        number=str(data.get("number", "")),
        main_title=str(data.get("main_title", "")),
        subtitle=str(data.get("subtitle", "")),
        edition=str(data.get("edition", "1")) or "1",
        authors=str(data.get("authors", "")),
        extension=str(data.get("extension", "")),
        edition_language=str(data.get("edition_language", "英文")),
    )


def _note_from_json(value: str) -> str:
    try:
        data = json.loads(value)
    except (TypeError, json.JSONDecodeError):
        record_event('store.name_data_invalid')
        return ""
    if not isinstance(data, dict):
        record_event('store.name_data_invalid')
        return ""
    return _normalize_note(data.get("note", ""))


def _name_norms(parts: StructuredFileName) -> tuple[str, str, str]:
    return (parts.main_title.strip().lower(), parts.subtitle.strip().lower(), parts.authors.strip().lower())


def _like_contains(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def _parse_name_data(value: str) -> tuple[StructuredFileName, str]:
    """Parse name_data once for the hot item-listing path."""
    try:
        data = json.loads(value)
    except (TypeError, json.JSONDecodeError):
        record_event('store.name_data_invalid')
        data = {}
    if not isinstance(data, dict):
        record_event('store.name_data_invalid')
        data = {}
    parts = StructuredFileName(
        series_abbr=str(data.get("series_abbr", "")),
        number=str(data.get("number", "")),
        main_title=str(data.get("main_title", "")),
        subtitle=str(data.get("subtitle", "")),
        edition=str(data.get("edition", "1")) or "1",
        authors=str(data.get("authors", "")),
        extension=str(data.get("extension", "")),
        edition_language=str(data.get("edition_language", "英文")),
    )
    return parts, _normalize_note(data.get("note", ""))


_LEGACY_NAME_FORBIDDEN_CHARS = set('<>:"/\\|?*')


def _clean_legacy_display_name(value: str) -> str:
    """Make names saved by older versions safe for the current naming rules."""
    cleaned = "".join(
        "_" if ord(character) < 32 or ord(character) == 127 or character in _LEGACY_NAME_FORBIDDEN_CHARS else character
        for character in str(value)
    )
    return " ".join(cleaned.split())


def _legacy_name_parts(display_name: str) -> StructuredFileName:
    display_name = _clean_legacy_display_name(display_name) or "Untitled"
    parsed = parse_structured_file_name(display_name)
    if parsed is not None:
        try:
            build_structured_file_name(parsed)
            return parsed
        except ValueError:
            pass
    path = Path(display_name)
    fallback = StructuredFileName(
        series_abbr="",
        number="",
        main_title=safe_name(path.stem or display_name, "Untitled").replace(" - ", " ").replace(" _ ", " "),
        subtitle="",
        edition="1",
        authors="",
        extension=path.suffix,
    )
    try:
        build_structured_file_name(fallback)
    except ValueError:
        fallback = StructuredFileName("", "", "Untitled", "", "1", "", "")
    return fallback


class LibraryStore:
    """SQLite-backed virtual folder tree over content-addressed local files."""

    def __init__(self, home: Optional[Path] = None, *, run_maintenance: bool = True) -> None:
        if home is None:
            default_home, self.migrated_legacy_library = resolve_default_library_home()
            self.home = default_home.expanduser()
        else:
            self.home = Path(home).expanduser()
            self.migrated_legacy_library = False
        self.blob_dir = self.home / "blobs"
        self.db_path = self.home / "library.db"
        self.home.mkdir(parents=True, exist_ok=True)
        if self.blob_dir.is_symlink():
            raise ValueError("Invalid managed blob directory")
        self.blob_dir.mkdir(parents=True, exist_ok=True)
        self._secure_library_permissions()
        self.conn = sqlite3.connect(str(self.db_path))
        try:
            self.conn.row_factory = sqlite3.Row
            self.conn.execute("PRAGMA foreign_keys = ON")
            # Frames read from a WAL database do not block writers, but concurrent
            # maintenance/import transactions still need a bounded retry window.
            self.conn.execute(f"PRAGMA busy_timeout = {SQLITE_BUSY_TIMEOUT_MS}")
            self._ensure_schema()
            self._secure_library_permissions()
            if self.migrated_legacy_library:
                self._rewrite_legacy_blob_paths()
            if run_maintenance:
                # Only the long-lived startup store pays for the full-tree scan;
                # per-request stores created by the bridge skip it.
                self._cleanup_stale_temporary_files()
        except Exception:
            self.conn.close()
            raise

    def close(self) -> None:
        self.conn.close()

    def _secure_library_permissions(self) -> None:
        for directory in (self.home, self.blob_dir):
            try:
                directory.chmod(0o700)
            except OSError:
                record_exception('store.permission_apply_failed', data_home=self.home)
                pass
        for path in (self.db_path, self.db_path.with_name("library.db-wal"), self.db_path.with_name("library.db-shm")):
            if path.exists() and not path.is_symlink():
                try:
                    path.chmod(0o600)
                except OSError:
                    record_exception('store.permission_apply_failed', data_home=self.home)
                    pass

    REQUIRED_TABLES = (
        "folders", "blobs", "documents", "items", "library_identity", "import_requests",
        "shortcuts", "cache_settings", "tags", "item_tags", "undo_state",
    )

    def _schema_complete(self) -> bool:
        placeholders = ",".join("?" for _ in self.REQUIRED_TABLES)
        row = self.conn.execute(
            f"SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ({placeholders})",
            self.REQUIRED_TABLES,
        ).fetchone()
        return int(row[0]) == len(self.REQUIRED_TABLES)

    def _ensure_schema(self) -> None:
        """Run the base migration once per library, then only newer schema steps."""
        version = int(self.conn.execute("PRAGMA user_version").fetchone()[0])
        if version == 0 or not self._schema_complete():
            self._init_schema()
            version = 1
        if version > SCHEMA_VERSION:
            return
        while version < SCHEMA_VERSION:
            version += 1
            migration = getattr(self, f"_apply_schema_v{version}", None)
            if migration is not None:
                migration()
        if int(self.conn.execute("PRAGMA user_version").fetchone()[0]) != SCHEMA_VERSION:
            self.conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
            self.conn.commit()

    def _apply_schema_v2(self) -> None:
        # Folder listings and their name ordering are by far the hottest query.
        self.conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_items_folder_name ON items(folder_id, display_name)"
        )
        self.conn.commit()

    def _apply_schema_v3(self) -> None:
        # Normalized search columns let SQL filter rows before any Python parsing.
        columns = {str(row["name"]) for row in self.conn.execute("PRAGMA table_info(items)")}
        for column in ("main_title_norm", "subtitle_norm", "authors_norm"):
            if column not in columns:
                self.conn.execute(f"ALTER TABLE items ADD COLUMN {column} TEXT NOT NULL DEFAULT ''")
        updates: list[tuple[str, str, str, int]] = []
        for row in self.conn.execute("SELECT id, name_data FROM items").fetchall():
            parts, _note = _parse_name_data(row["name_data"])
            updates.append((*_name_norms(parts), int(row["id"])))
        if updates:
            self.conn.executemany(
                "UPDATE items SET main_title_norm = ?, subtitle_norm = ?, authors_norm = ? WHERE id = ?",
                updates,
            )
        self.conn.commit()

    def _apply_schema_v4(self) -> None:
        # WAL keeps per-request reads running while an import or cache sync
        # commits; the mode persists in the database file.
        self.conn.execute("PRAGMA journal_mode = WAL")
        self.conn.commit()

    def _apply_schema_v5(self) -> None:
        with self.transaction():
            self.conn.execute("""CREATE TABLE IF NOT EXISTS undo_state (
                id INTEGER PRIMARY KEY CHECK(id = 1), operation_id TEXT NOT NULL,
                summary TEXT NOT NULL, before_json TEXT NOT NULL, after_json TEXT NOT NULL
            )""")
            # Triggers also cover writes by other connections and bridge SQL.
            # Equality guards preserve history for SQL updates with no effect.
            for table in self._UNDO_TABLES + ("documents",):
                columns = [row["name"] for row in self.conn.execute(f"PRAGMA table_info({table})")]
                changed = " OR ".join(f'OLD."{c}" IS NOT NEW."{c}"' for c in columns)
                for action in ("INSERT", "DELETE", "UPDATE"):
                    condition = f" WHEN {changed}" if action == "UPDATE" else ""
                    self.conn.execute(
                        f"CREATE TRIGGER IF NOT EXISTS undo_invalidate_{table}_{action} "
                        f"AFTER {action} ON {table}{condition} BEGIN DELETE FROM undo_state; END"
                    )
            self.conn.execute("""CREATE TRIGGER IF NOT EXISTS undo_invalidate_blob_delete
                BEFORE DELETE ON blobs BEGIN DELETE FROM undo_state; END""")
            self.conn.execute("""CREATE TRIGGER IF NOT EXISTS undo_invalidate_blob_update
                AFTER UPDATE ON blobs WHEN OLD.sha256 IS NOT NEW.sha256
                OR OLD.stored_path IS NOT NEW.stored_path OR OLD.size IS NOT NEW.size
                BEGIN DELETE FROM undo_state; END""")

    def _apply_schema_v6(self) -> None:
        # Discard the experimental full-library snapshot format; it must never
        # be interpreted as an operation delta.
        self._apply_schema_v5()
        with self.transaction():
            self.conn.execute("DELETE FROM undo_state WHERE after_json != 'delta-v1'")

    def _apply_schema_v7(self) -> None:
        # Rename existing Chinese entries once, under the same write lock as
        # the version update, so other connections cannot repeat a stale scan.
        with self.transaction():
            if int(self.conn.execute("PRAGMA user_version").fetchone()[0]) >= 7:
                return
            rows = self.conn.execute("SELECT id, display_name, name_data FROM items").fetchall()
            for row in rows:
                try:
                    data = json.loads(row["name_data"])
                    if not isinstance(data, dict) or data.get("edition_language") != "中文":
                        continue
                    parts = _name_parts_from_json(row["name_data"])
                    name = build_structured_file_name(parts)
                except (TypeError, ValueError):
                    # An invalid record is safer left untouched than guessed.
                    continue
                if name != row["display_name"]:
                    self.conn.execute("UPDATE items SET display_name = ? WHERE id = ?", (name, row["id"]))
            self.conn.execute("PRAGMA user_version = 7")

    _UNDO_TABLES = ("folders", "items", "tags", "item_tags")
    _UNDO_KEYS = {"folders": ("id",), "items": ("id",), "tags": ("id",),
                  "item_tags": ("item_id", "tag_id")}

    def _start_undo_capture(self) -> None:
        self.conn.execute("CREATE TEMP TABLE undo_changes (seq INTEGER PRIMARY KEY, table_name TEXT, action TEXT, before_json TEXT, after_json TEXT)")
        for table in self._UNDO_TABLES:
            columns = [row["name"] for row in self.conn.execute(f"PRAGMA table_info({table})")]
            def payload(prefix):
                args = ", ".join(f"'{column}', {prefix}.\"{column}\"" for column in columns)
                return f"json_object({args})"
            changed = " OR ".join(f'OLD."{c}" IS NOT NEW."{c}"' for c in columns)
            for action in ("INSERT", "UPDATE", "DELETE"):
                old = "NULL" if action == "INSERT" else payload("OLD")
                new = "NULL" if action == "DELETE" else payload("NEW")
                when = f" WHEN {changed}" if action == "UPDATE" else ""
                self.conn.execute(
                    f"CREATE TEMP TRIGGER undo_capture_{table}_{action} AFTER {action} ON main.{table}{when} "
                    f"BEGIN INSERT INTO undo_changes(table_name, action, before_json, after_json) "
                    f"VALUES ('{table}', '{action}', {old}, {new}); END"
                )

    def _stop_undo_capture(self) -> None:
        for table in self._UNDO_TABLES:
            for action in ("INSERT", "UPDATE", "DELETE"):
                self.conn.execute(f"DROP TRIGGER IF EXISTS temp.undo_capture_{table}_{action}")
        self.conn.execute("DROP TABLE IF EXISTS temp.undo_changes")

    def undo_status(self) -> dict:
        row = self.conn.execute("""SELECT library_id, operation_id, summary
            FROM library_identity LEFT JOIN undo_state ON undo_state.id = 1
            WHERE library_identity.id = 1""").fetchone()
        return dict(row)

    def undo(self, library_id: str, operation_id: str) -> dict:
        """Consume exactly the operation observed by the caller, or change nothing."""
        with self.transaction():
            status = self.undo_status()
            if (not operation_id or status["library_id"] != library_id
                    or status["operation_id"] != operation_id):
                raise ValueError("撤销记录已失效，请刷新后重试")
            row = self.conn.execute("SELECT before_json, after_json FROM undo_state WHERE id = 1").fetchone()
            if row[1] != 'delta-v1':
                raise ValueError("撤销记录格式无效")
            changes = json.loads(row[0])
            for change in reversed(changes):
                table, action = change['table_name'], change['action']
                if table not in self._UNDO_KEYS or action not in ('INSERT', 'UPDATE', 'DELETE'):
                    raise ValueError("撤销记录格式无效")
                before = json.loads(change['before_json']) if change['before_json'] else None
                after = json.loads(change['after_json']) if change['after_json'] else None
                record = after if after is not None else before
                keys = self._UNDO_KEYS[table]
                where = ' AND '.join(f'"{key}" = ?' for key in keys)
                values = tuple(record[key] for key in keys)
                current = self.conn.execute(f'SELECT * FROM {table} WHERE {where}', values).fetchone()
                if (dict(current) if current else None) != after:
                    raise ValueError("资料库已改变，无法撤销")
                if action == 'DELETE':
                    if table == 'items':
                        blob = self.document_blob(before['document_id'])
                        if blob is None or not blob.stored_path.is_file():
                            raise ValueError("撤销所需的底层文件不存在")
                    columns = ','.join(f'"{column}"' for column in before)
                    placeholders = ','.join('?' for _ in before)
                    self.conn.execute(f'INSERT INTO {table} ({columns}) VALUES ({placeholders})', tuple(before.values()))
                elif action == 'INSERT':
                    checks = {'folders': ('SELECT 1 FROM folders WHERE parent_id = ? UNION ALL SELECT 1 FROM items WHERE folder_id = ? LIMIT 1', (record['id'], record['id']))} if table == 'folders' else {}
                    if checks and self.conn.execute(*checks['folders']).fetchone():
                        raise ValueError("文件夹不为空，无法撤销")
                    if table == 'items' and self.conn.execute('SELECT 1 FROM item_tags WHERE item_id = ? LIMIT 1', (record['id'],)).fetchone():
                        raise ValueError("条目标签已改变，无法撤销")
                    if table == 'tags' and self.conn.execute('SELECT 1 FROM item_tags WHERE tag_id = ? LIMIT 1', (record['id'],)).fetchone():
                        raise ValueError("标签已被使用，无法撤销")
                    self.conn.execute(f'DELETE FROM {table} WHERE {where}', values)
                else:
                    columns = list(before)
                    assignments = ','.join(f'"{column}" = ?' for column in columns)
                    self.conn.execute(f'UPDATE {table} SET {assignments} WHERE {where}', tuple(before[c] for c in columns) + values)
            self.conn.execute("DELETE FROM undo_state")
        return self.undo_status()

    @silent_background('cache.stale_temporary_cleanup_failed')
    def _cleanup_stale_temporary_files(self) -> None:
        cutoff = time.time() - 24 * 60 * 60
        temporary_paths = list(self.blob_dir.rglob(".bookmanager-tmp-*"))
        temporary_root = self.home / "tmp"
        if temporary_root.is_dir() and not temporary_root.is_symlink():
            temporary_paths.extend(path for path in temporary_root.rglob("*") if path.is_file())
        for path in temporary_paths:
            try:
                if not path.is_symlink() and path.is_file() and path.stat().st_mtime < cutoff:
                    path.unlink()
            except OSError:
                record_exception('store.temporary_cleanup_failed', data_home=self.home)
                continue

    def shortcuts(self) -> dict[str, str]:
        rows = self.conn.execute("SELECT action_id, accelerator FROM shortcuts").fetchall()
        return {str(row["action_id"]): str(row["accelerator"]) for row in rows}

    def set_shortcut(self, action_id: str, accelerator: str) -> None:
        with self.transaction():
            if accelerator:
                self.conn.execute(
                    "INSERT INTO shortcuts(action_id, accelerator) VALUES(?, ?) "
                    "ON CONFLICT(action_id) DO UPDATE SET accelerator = excluded.accelerator",
                    (action_id, accelerator),
                )
            else:
                self.conn.execute("DELETE FROM shortcuts WHERE action_id = ?", (action_id,))

    def tags_by_frequency(self, common_threshold: int = 3) -> tuple[list[TagInfo], list[TagInfo]]:
        rows = self.conn.execute(
            """
            SELECT t.name, COUNT(it.item_id) AS usage_count
            FROM tags t
            JOIN item_tags it ON it.tag_id = t.id
            GROUP BY t.id
            ORDER BY usage_count DESC, lower(t.name), t.name
            """
        ).fetchall()
        common: list[TagInfo] = []
        general: list[TagInfo] = []
        for row in rows:
            tag = TagInfo(str(row["name"]), int(row["usage_count"]))
            (common if tag.usage_count >= common_threshold else general).append(tag)
        return common, general

    def tag_names_for_item(self, item_id: int) -> tuple[str, ...]:
        rows = self.conn.execute(
            """
            SELECT t.name
            FROM tags t
            JOIN item_tags it ON it.tag_id = t.id
            WHERE it.item_id = ?
            ORDER BY lower(t.name), t.name
            """,
            (item_id,),
        ).fetchall()
        return tuple(str(row["name"]) for row in rows)

    def _replace_item_tags(self, item_id: int, values: Iterable[str] | str) -> None:
        tag_names = normalize_tag_names(values)
        tag_ids: list[int] = []
        for name in tag_names:
            normalized_name = name.casefold()
            row = self.conn.execute("SELECT id FROM tags WHERE normalized_name = ?", (normalized_name,)).fetchone()
            if row is None:
                cursor = self.conn.execute(
                    "INSERT INTO tags(name, normalized_name) VALUES(?, ?)",
                    (name, normalized_name),
                )
                tag_ids.append(int(cursor.lastrowid))
            else:
                tag_ids.append(int(row["id"]))
        self.conn.execute("DELETE FROM item_tags WHERE item_id = ?", (item_id,))
        self.conn.executemany(
            "INSERT INTO item_tags(item_id, tag_id) VALUES(?, ?)",
            [(item_id, tag_id) for tag_id in tag_ids],
        )
        self.conn.execute("DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM item_tags WHERE item_tags.tag_id = tags.id)")

    def cache_settings(self) -> CacheSettings:
        row = self.conn.execute(
            "SELECT policy, open_days, preview_days, max_bytes, target_bytes, clear_open_on_exit "
            "FROM cache_settings WHERE id = 1"
        ).fetchone()
        if row is None:
            defaults = CACHE_POLICIES["平衡模式"]
            return CacheSettings("平衡模式", **defaults)
        return CacheSettings(
            policy=str(row["policy"]),
            open_days=int(row["open_days"]),
            render_days=int(row["preview_days"]),
            max_bytes=int(row["max_bytes"]),
            target_bytes=int(row["target_bytes"]),
            clear_open_on_exit=bool(row["clear_open_on_exit"]),
        )

    def set_cache_settings(self, settings: CacheSettings) -> None:
        if settings.policy not in (*CACHE_POLICY_NAMES, "自定义"):
            raise ValueError("未知的缓存方案")
        values = (settings.open_days, settings.render_days, settings.max_bytes, settings.target_bytes)
        if any(value < 0 for value in values):
            raise ValueError("缓存天数和容量不能小于零")
        if settings.max_bytes and settings.target_bytes > settings.max_bytes:
            raise ValueError("回收目标容量不能大于缓存上限")
        with self.transaction():
            self.conn.execute(
                """
                INSERT INTO cache_settings(
                    id, policy, open_days, preview_days, max_bytes, target_bytes, clear_open_on_exit
                ) VALUES(1, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    policy = excluded.policy,
                    open_days = excluded.open_days,
                    preview_days = excluded.preview_days,
                    max_bytes = excluded.max_bytes,
                    target_bytes = excluded.target_bytes,
                    clear_open_on_exit = excluded.clear_open_on_exit
                """,
                (
                    settings.policy,
                    settings.open_days,
                    settings.render_days,
                    settings.max_bytes,
                    settings.target_bytes,
                    int(settings.clear_open_on_exit),
                ),
            )

    def cache_usage(self) -> dict[str, int]:
        return {
            name: self._cache_size_single_pass(self.home / name)
            for name in ("open_cache", "render_cache")
        }

    @staticmethod
    def _cache_size_single_pass(root: Path) -> int:
        """Total cache bytes with one directory walk instead of per-entry rglob."""
        if not root.is_dir() or root.is_symlink():
            return 0
        total = 0
        for directory, subdirectories, filenames in os.walk(root, followlinks=False):
            subdirectories[:] = [name for name in subdirectories if not (Path(directory) / name).is_symlink()]
            for name in filenames:
                path = Path(directory) / name
                try:
                    if not path.is_symlink():
                        total += path.stat().st_size
                except OSError:
                    record_exception('store.cache_entry_stat_failed')
        return total

    def prepare_cache_directory(self, cache_name: str, entry_name: str) -> Path:
        if cache_name not in {"open_cache", "render_cache"}:
            raise ValueError("未知的缓存目录")
        cache_dir = self.home / cache_name / entry_name
        cache_dir.mkdir(parents=True, exist_ok=True)
        self.touch_cache_directory(cache_dir)
        return cache_dir

    def register_open_cache_copy(
        self,
        cache_dir: Path,
        document_id: int,
        source_hash: str,
        file_name: str,
    ) -> None:
        """Record which document an externally opened cache copy belongs to."""
        cache_dir = Path(cache_dir)
        manifest: dict[str, object] = {
            "document_id": document_id,
            "source_hash": source_hash,
            "file_name": file_name,
        }
        try:
            stat = (cache_dir / file_name).stat()
            manifest.update(size=stat.st_size, mtime_ns=stat.st_mtime_ns)
        except OSError:
            record_exception('store.cache_manifest_invalid', data_home=self.home)
        self._write_open_cache_manifest(cache_dir, manifest)

    @staticmethod
    def _write_open_cache_manifest(cache_dir: Path, manifest: dict[str, object]) -> None:
        (Path(cache_dir) / OPEN_CACHE_MANIFEST).write_text(
            json.dumps(manifest, ensure_ascii=False),
            encoding="utf-8",
        )

    def mark_clean_shutdown(self) -> None:
        marker = self.home / CLEAN_SHUTDOWN_MARKER
        if marker.is_symlink():
            return
        marker.write_text(utc_now(), encoding="utf-8")
        try:
            marker.chmod(0o600)
        except OSError:
            record_exception('store.permission_apply_failed', data_home=self.home)

    def sync_open_cache_changes(self, *, strict: bool = False) -> int:
        """Write changed default-app copies back to their underlying documents."""
        cache_root = self.home / "open_cache"
        if not cache_root.is_dir():
            return 0

        changed_count = 0
        entries: list[tuple[int, Path]] = []
        for entry in cache_root.iterdir():
            if not entry.is_dir() or entry.is_symlink():
                continue
            try:
                manifest = json.loads((entry / OPEN_CACHE_MANIFEST).read_text(encoding="utf-8"))
                file_name = str(manifest["file_name"])
                if Path(file_name).name != file_name:
                    continue
                entries.append(((entry / file_name).stat().st_mtime_ns, entry))
            except (KeyError, OSError, TypeError, ValueError, json.JSONDecodeError):
                record_event('store.cache_manifest_invalid', data_home=self.home)
                continue

        # Apply independent edits deterministically; divergent copies are retained.
        for _modified_at, entry in sorted(entries, key=lambda value: value[0]):
            if self._sync_open_cache_entry(entry, strict=strict):
                changed_count += 1
        return changed_count

    def _sync_open_cache_entry(self, cache_dir: Path, *, strict: bool = False) -> bool:
        try:
            manifest = json.loads((cache_dir / OPEN_CACHE_MANIFEST).read_text(encoding="utf-8"))
            document_id = int(manifest["document_id"])
            file_name = str(manifest["file_name"])
        except (KeyError, OSError, TypeError, ValueError, json.JSONDecodeError):
            record_event('store.cache_manifest_invalid', data_home=self.home)
            return False

        if Path(file_name).name != file_name:
            return False
        cached_path = cache_dir / file_name
        if not cached_path.is_file():
            return False
        row = self.conn.execute(
            "SELECT current_hash FROM documents WHERE id = ?", (document_id,)
        ).fetchone()
        current_hash = str(row['current_hash']) if row else None
        try:
            cached_stat = cached_path.stat()
        except OSError:
            record_exception('store.cache_entry_stat_failed', data_home=self.home)
            if strict:
                raise
            return False
        # Unedited copies can be skipped without hashing: the manifest records the
        # size/mtime at copy time and the document still has the same hash.
        try:
            source_hash = str(manifest["source_hash"])
            manifest_stat = (manifest.get("size"), manifest.get("mtime_ns"))
        except (KeyError, TypeError):
            source_hash = ""
            manifest_stat = (None, None)
        if (
            source_hash
            and manifest_stat == (cached_stat.st_size, cached_stat.st_mtime_ns)
            and current_hash == source_hash
        ):
            return False
        try:
            cached_hash, _size = sha256_file(cached_path)
        except OSError:
            record_exception('store.cache_entry_hash_failed', data_home=self.home)
            if strict:
                raise
            return False
        if cached_hash == source_hash:
            return False  # This copy was never edited, even if the library moved on.
        try:
            if cached_hash == current_hash:
                manifest.update(source_hash=cached_hash, size=cached_stat.st_size, mtime_ns=cached_stat.st_mtime_ns)
                self._write_open_cache_manifest(cache_dir, manifest)
                return False
            if current_hash != source_hash:
                raise ValueError('打开副本与书库版本冲突')
            document_id = self.replace_document_content(document_id, cached_path, expected_hash=source_hash, copy_hash=cached_hash)
        except (OSError, ValueError):
            record_exception('store.open_cache_writeback_failed', data_home=self.home)
            if strict:
                raise
            return False
        try:
            manifest.update(document_id=document_id, source_hash=cached_hash, size=cached_stat.st_size, mtime_ns=cached_stat.st_mtime_ns)
            self._write_open_cache_manifest(cache_dir, manifest)
        except OSError:
            record_exception('store.cache_manifest_invalid', data_home=self.home)
        return True

    def touch_cache_directory(self, cache_dir: Path) -> None:
        try:
            os.utime(cache_dir, None)
        except OSError:
            record_event('store.cache_touch_failed', data_home=self.home)
            pass

    def clear_cache(self, cache_name: str) -> int:
        if cache_name not in {"open_cache", "render_cache"}:
            raise ValueError("未知的缓存目录")
        if cache_name == "open_cache":
            self.sync_open_cache_changes(strict=True)
        cache_dir = self.home / cache_name
        freed_bytes = self._cache_entry_size(cache_dir)
        if cache_dir.exists():
            shutil.rmtree(cache_dir)
        return freed_bytes

    @silent_background('cache.automatic_cleanup_failed')
    def cleanup_caches(self, trigger: str) -> int:
        """Apply the configured automatic policy and return reclaimed bytes."""
        settings = self.cache_settings()
        if trigger == "exit":
            self.sync_open_cache_changes()
            return self.clear_cache("open_cache") if settings.clear_open_on_exit else 0
        if trigger not in {"startup", "after_write"} or settings.policy == "完全手动":
            return 0
        if trigger == "startup":
            self.sync_open_cache_changes()

        freed_bytes = 0
        now = time.time()
        for cache_name, retention_days in (
            ("open_cache", settings.open_days),
            ("render_cache", settings.render_days),
        ):
            if retention_days <= 0:
                continue
            cutoff = now - retention_days * 24 * 60 * 60
            for path, modified_at, size in self._cache_entries(cache_name):
                if modified_at < cutoff:
                    if cache_name == "open_cache":
                        self._sync_open_cache_entry(path, strict=True)
                    freed_bytes += self._remove_cache_entry(path, size)

        usage = sum(self.cache_usage().values())
        if settings.max_bytes <= 0 or usage <= settings.max_bytes:
            return freed_bytes
        target_bytes = settings.target_bytes or settings.max_bytes
        for path, _modified_at, size in sorted(self._all_cache_entries(), key=lambda entry: entry[1]):
            if usage <= target_bytes:
                break
            if path.parent == self.home / "open_cache":
                self._sync_open_cache_entry(path, strict=True)
            reclaimed = self._remove_cache_entry(path, size)
            freed_bytes += reclaimed
            usage -= reclaimed
        return freed_bytes

    def open_cache_references(self) -> tuple[set[int], set[str]]:
        """Return protected ids and hashes, failing closed on ambiguous cache entries."""
        root = self.home / "open_cache"
        if root.is_symlink():
            raise ValueError("打开缓存路径无效，跳过无镜像文档清理")
        if not root.exists():
            return set(), set()
        if not root.is_dir():
            raise ValueError("打开缓存路径无效，跳过无镜像文档清理")
        ids, hashes = set(), set()
        for entry in root.iterdir():
            if entry.is_symlink() or not entry.is_dir():
                raise ValueError("打开缓存包含未知项目，跳过无镜像文档清理")
            manifest_path = entry / OPEN_CACHE_MANIFEST
            try:
                if manifest_path.is_symlink() or manifest_path.stat().st_size > 65536:
                    raise ValueError("invalid manifest")
                manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                document_id = manifest["document_id"]
                name = manifest["file_name"]
                source_hash = manifest["source_hash"]
                cached = entry / name if isinstance(name, str) else None
                if (type(document_id) is not int or document_id <= 0 or not name
                        or Path(name).name != name or cached is None
                        or cached.is_symlink() or not cached.is_file()
                        or not isinstance(source_hash, str) or re.fullmatch(r"[0-9a-f]{64}", source_hash) is None):
                    raise ValueError("invalid manifest")
                ids.add(document_id)
                hashes.add(source_hash)
            except (OSError, ValueError, TypeError, KeyError, json.JSONDecodeError) as exc:
                raise ValueError("打开缓存记录不完整，跳过无镜像文档清理") from exc
        return ids, hashes

    def cleanup_unmirrored_documents(self, protected_document_ids: set[int]) -> dict:
        """Remove mirrorless documents only after session undo has been invalidated.

        Blob reclamation is a separate step; a failed file removal leaves an
        unreferenced blob record for a later retry. No referenced Blob is removed.
        """
        if not isinstance(protected_document_ids, set) or any(type(value) is not int or value <= 0 for value in protected_document_ids):
            raise ValueError("无效的缓存文档保护列表")
        with self.transaction():
            if self.conn.execute("SELECT 1 FROM undo_state LIMIT 1").fetchone():
                raise ValueError("仍有撤销记录，不能清理无镜像文档")
            rows = self.conn.execute("""
                SELECT d.id, d.current_hash, b.stored_path FROM documents AS d
                LEFT JOIN blobs AS b ON b.sha256 = d.current_hash
                WHERE NOT EXISTS (SELECT 1 FROM items AS i WHERE i.document_id = d.id)
                ORDER BY d.id
            """).fetchall()
            removed = []
            protected = 0
            failed = 0
            for row in rows:
                document_id = int(row['id'])
                if document_id in protected_document_ids:
                    protected += 1
                    continue
                try:
                    if row['stored_path'] is None:
                        raise ValueError('缺少底层文件记录')
                    blob = managed_blob_path(self.blob_dir, row['stored_path'], str(row['current_hash']))
                    if not blob.is_file():
                        raise ValueError('底层文件不存在')
                except (ValueError, OSError) as exc:
                    failed += 1
                    record_exception('store.unmirrored_document_preserved', exc, data_home=self.home,
                                     document_id=document_id, sha256=str(row['current_hash']))
                    continue
                deleted = self.conn.execute("""
                    DELETE FROM documents WHERE id = ?
                    AND NOT EXISTS (SELECT 1 FROM items WHERE document_id = ?)
                """, (document_id, document_id)).rowcount
                if deleted:
                    removed.append((document_id, str(row['current_hash'])))
        for document_id, blob_hash in removed:
            record_event('store.unmirrored_document_removed', data_home=self.home,
                         document_id=document_id, sha256=blob_hash)
        return {'documents_removed': len(removed), 'documents_protected': protected, 'documents_failed': failed}

    def cleanup_unreferenced_blobs(self, protected_hashes: set[str] | None = None, *, report: dict | None = None) -> int:
        """Reclaim unreferenced blobs with per-file rollback on database failure."""
        if self.conn.in_transaction:
            raise ValueError("底层文件清理不能嵌套在事务中")
        protected = protected_hashes or set()
        rows = self.conn.execute("""
            SELECT b.sha256 FROM blobs AS b
            WHERE NOT EXISTS (SELECT 1 FROM documents AS d WHERE d.current_hash = b.sha256)
        """).fetchall()
        reclaimed_bytes = 0
        counts = {'blobs_removed': 0, 'blobs_protected': 0, 'blobs_failed': 0}
        if report is not None:
            report.update(counts)
            counts = report
        for candidate in rows:
            blob_hash = str(candidate['sha256'])
            if blob_hash in protected:
                counts['blobs_protected'] += 1
                continue
            original = temporary = None
            missing = False
            size = 0
            try:
                with self.transaction():
                    row = self.conn.execute("""
                        SELECT b.size, b.stored_path FROM blobs AS b WHERE b.sha256 = ?
                        AND NOT EXISTS (SELECT 1 FROM documents WHERE current_hash = b.sha256)
                    """, (blob_hash,)).fetchone()
                    if row is None:
                        continue
                    size = int(row['size'])
                    try:
                        original = managed_blob_path(self.blob_dir, row['stored_path'], blob_hash)
                    except ValueError as exc:
                        record_exception('store.blob_cleanup_invalid_path', exc, data_home=self.home, sha256=blob_hash)
                        counts['blobs_failed'] += 1
                        continue
                    temporary = original.with_name(f".bookmanager-tmp-{uuid.uuid4().hex}")
                    try:
                        original.rename(temporary)
                    except FileNotFoundError:
                        missing = True
                        temporary = None
                    except OSError as exc:
                        record_exception('store.blob_cleanup_rename_failed', exc, data_home=self.home, sha256=blob_hash)
                        counts['blobs_failed'] += 1
                        temporary = None
                        continue
                    self.conn.execute("DELETE FROM blobs WHERE sha256 = ?", (blob_hash,))
            except BaseException:
                if temporary is not None:
                    try:
                        temporary.rename(original)
                    except OSError as exc:
                        record_exception('store.blob_restore_failed', exc, data_home=self.home, sha256=blob_hash)
                raise
            if missing:
                record_event('store.blob_already_missing', data_home=self.home, sha256=blob_hash)
            elif temporary is not None:
                try:
                    temporary.unlink()
                    reclaimed_bytes += size
                except OSError as exc:
                    record_exception('store.blob_unlink_failed', exc, data_home=self.home, sha256=blob_hash)
                    counts['blobs_failed'] += 1
                    continue
            counts['blobs_removed'] += 1
            record_event('store.unreferenced_blob_removed', data_home=self.home,
                         sha256=blob_hash, reclaimed_bytes=0 if missing else size, missing=missing)
        return reclaimed_bytes

    def _all_cache_entries(self) -> list[tuple[Path, float, int]]:
        return self._cache_entries("open_cache") + self._cache_entries("render_cache")

    def _cache_entries(self, cache_name: str) -> list[tuple[Path, float, int]]:
        root = self.home / cache_name
        if not root.is_dir():
            return []
        entries: list[tuple[Path, float, int]] = []
        for path in root.iterdir():
            if path.is_symlink():
                continue
            try:
                entries.append((path, path.stat().st_mtime, self._cache_entry_size(path)))
            except OSError:
                record_event('store.cache_entry_stat_failed', data_home=self.home)
                continue
        return entries

    @staticmethod
    def _cache_entry_size(path: Path) -> int:
        if path.is_file():
            try:
                return path.stat().st_size
            except OSError:
                record_event('store.cache_entry_stat_failed')
                return 0
        if not path.is_dir():
            return 0
        size = 0
        for child in path.rglob("*"):
            if child.is_symlink() or not child.is_file():
                continue
            try:
                size += child.stat().st_size
            except OSError:
                record_event('store.cache_entry_stat_failed')
                continue
        return size

    @staticmethod
    def _remove_cache_entry(path: Path, size: int) -> int:
        try:
            if path.is_dir():
                shutil.rmtree(path)
            else:
                path.unlink()
        except OSError:
            record_exception('store.cache_entry_remove_failed')
            return 0
        return size

    @contextmanager
    def transaction(self):
        """Nested writes use savepoints; only the outermost writer commits."""
        if self.conn.in_transaction:
            marker = f"nested_{time.monotonic_ns()}"
            self.conn.execute(f"SAVEPOINT {marker}")
            try:
                yield
                self.conn.execute(f"RELEASE SAVEPOINT {marker}")
            except BaseException:
                self.conn.execute(f"ROLLBACK TO SAVEPOINT {marker}")
                self.conn.execute(f"RELEASE SAVEPOINT {marker}")
                raise
        else:
            self.conn.execute("BEGIN IMMEDIATE")
            try:
                yield
                self.conn.commit()
            except BaseException:
                self.conn.rollback()
                raise

    def _init_schema(self) -> None:
        self.conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS folders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                parent_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL,
                UNIQUE(parent_id, name)
            );

            CREATE TABLE IF NOT EXISTS blobs (
                sha256 TEXT PRIMARY KEY,
                size INTEGER NOT NULL,
                mime TEXT NOT NULL,
                extension TEXT NOT NULL,
                stored_path TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS documents (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                current_hash TEXT NOT NULL REFERENCES blobs(sha256),
                original_name TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_documents_hash ON documents(current_hash);

            CREATE TABLE IF NOT EXISTS items (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
                document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                display_name TEXT NOT NULL,
                name_data TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_items_document ON items(document_id);

            CREATE TABLE IF NOT EXISTS library_identity (
                id INTEGER PRIMARY KEY CHECK(id = 1),
                library_id TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS import_requests (
                request_id TEXT PRIMARY KEY,
                fingerprint TEXT NOT NULL,
                content_hash TEXT NOT NULL DEFAULT '',
                owner_pid INTEGER NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending', 'success', 'failed')),
                result_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS shortcuts (
                action_id TEXT PRIMARY KEY,
                accelerator TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS cache_settings (
                id INTEGER PRIMARY KEY CHECK(id = 1),
                policy TEXT NOT NULL,
                open_days INTEGER NOT NULL,
                preview_days INTEGER NOT NULL,
                max_bytes INTEGER NOT NULL,
                target_bytes INTEGER NOT NULL,
                clear_open_on_exit INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS tags (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                normalized_name TEXT NOT NULL UNIQUE
            );

            CREATE TABLE IF NOT EXISTS item_tags (
                item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
                tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
                PRIMARY KEY(item_id, tag_id)
            );

            CREATE INDEX IF NOT EXISTS idx_item_tags_tag ON item_tags(tag_id);
            """
        )
        self.conn.execute('INSERT OR IGNORE INTO library_identity(id,library_id) VALUES(1,?)', (uuid.uuid4().hex,))
        self.conn.commit()
        self._migrate_items_allow_duplicate_display_names()
        self._migrate_item_name_data()
        self.conn.execute(
            """
            INSERT OR IGNORE INTO folders(id, parent_id, name, created_at)
            VALUES(1, NULL, 'Library', ?)
            """,
            (utc_now(),),
        )
        defaults = CACHE_POLICIES["平衡模式"]
        self.conn.execute(
            """
            INSERT OR IGNORE INTO cache_settings(
                id, policy, open_days, preview_days, max_bytes, target_bytes, clear_open_on_exit
            ) VALUES(1, '平衡模式', ?, ?, ?, ?, ?)
            """,
            (
                defaults["open_days"],
                defaults["render_days"],
                defaults["max_bytes"],
                defaults["target_bytes"],
                int(defaults["clear_open_on_exit"]),
            ),
        )
        self.conn.commit()

    def _migrate_item_name_data(self) -> None:
        columns = {str(row["name"]) for row in self.conn.execute("PRAGMA table_info(items)")}
        if "name_data" not in columns:
            self.conn.execute("ALTER TABLE items ADD COLUMN name_data TEXT NOT NULL DEFAULT ''")

        rows = self.conn.execute("SELECT id, display_name, name_data FROM items").fetchall()
        updates: list[tuple[str, int]] = []
        for row in rows:
            parts = _legacy_name_parts(row["display_name"]) if not row["name_data"] else _name_parts_from_json(row["name_data"])
            try:
                normalized = normalize_structured_file_name(parts)
                build_structured_file_name(normalized)
            except ValueError:
                normalized = _legacy_name_parts(row["display_name"])
            serialized = _name_parts_to_json(normalized, _note_from_json(row["name_data"]))
            if serialized != row["name_data"]:
                updates.append((serialized, row["id"]))
        if not updates:
            return
        with self.transaction():
            self.conn.executemany(
                "UPDATE items SET name_data = ? WHERE id = ?",
                updates,
            )

    def _migrate_items_allow_duplicate_display_names(self) -> None:
        table_sql_row = self.conn.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'items'"
        ).fetchone()
        table_sql = "" if table_sql_row is None else str(table_sql_row["sql"] or "")
        if "UNIQUE(folder_id, display_name)" not in table_sql.replace("\n", " "):
            return

        self.conn.commit()
        self.conn.execute("PRAGMA foreign_keys = OFF")
        try:
            self.conn.executescript(
                """
                BEGIN;
                CREATE TABLE items_rebuilt (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
                    document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                    display_name TEXT NOT NULL,
                    name_data TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                INSERT INTO items_rebuilt(id, folder_id, document_id, display_name, name_data, created_at, updated_at)
                SELECT id, folder_id, document_id, display_name, name_data, created_at, updated_at FROM items;
                DROP TABLE items;
                ALTER TABLE items_rebuilt RENAME TO items;
                CREATE INDEX idx_items_document ON items(document_id);
                COMMIT;
                """
            )
        finally:
            self.conn.execute("PRAGMA foreign_keys = ON")

    def _rewrite_legacy_blob_paths(self) -> None:
        """Update absolute paths saved by the old user-home library after migration."""
        old_blob_dir = LEGACY_LIBRARY_HOME / "blobs"
        rows = self.conn.execute("SELECT sha256, stored_path FROM blobs").fetchall()
        updates: list[tuple[str, str]] = []
        for row in rows:
            stored_path = Path(row["stored_path"])
            try:
                relative_path = stored_path.relative_to(old_blob_dir)
            except ValueError:
                continue
            updates.append((str(self.blob_dir / relative_path), row["sha256"]))
        if updates:
            with self.transaction():
                self.conn.executemany("UPDATE blobs SET stored_path = ? WHERE sha256 = ?", updates)

    def folders(self, parent_id: Optional[int]) -> list[Folder]:
        if parent_id is None:
            rows = self.conn.execute("SELECT * FROM folders WHERE parent_id IS NULL ORDER BY name").fetchall()
        else:
            rows = self.conn.execute(
                "SELECT * FROM folders WHERE parent_id = ? ORDER BY name", (parent_id,)
            ).fetchall()
        return [Folder(row["id"], row["parent_id"], row["name"]) for row in rows]

    def folder_snapshot(self) -> list[Folder]:
        """Read all folders in the same name order used for individual levels."""
        rows = self.conn.execute(
            "SELECT id, parent_id, name FROM folders ORDER BY name, id"
        ).fetchall()
        return [Folder(row["id"], row["parent_id"], row["name"]) for row in rows]

    def get_folder(self, folder_id: int) -> Folder:
        row = self.conn.execute("SELECT * FROM folders WHERE id = ?", (folder_id,)).fetchone()
        if row is None:
            raise ValueError(f"Folder {folder_id} does not exist")
        return Folder(row["id"], row["parent_id"], row["name"])

    def _folder_path_lookup(self):
        """Return a memoized id -> "A / B / C" resolver backed by one query."""
        rows = self.conn.execute("SELECT id, parent_id, name FROM folders").fetchall()
        nodes = {int(row["id"]): (row["parent_id"], str(row["name"])) for row in rows}
        paths: dict[int, str] = {}

        def resolve(folder_id: int) -> str:
            cached = paths.get(folder_id)
            if cached is not None:
                return cached
            node = nodes.get(int(folder_id))
            if node is None:
                return ""
            parent_id, name = node
            resolved = name if parent_id is None else f"{resolve(int(parent_id))} / {name}"
            paths[int(folder_id)] = resolved
            return resolved

        return resolve

    def folder_path(self, folder_id: int) -> str:
        return self._folder_path_lookup()(folder_id)

    def folder_stats(self, folder_id: int) -> FolderStats:
        folder_ids = self._descendant_folder_ids(folder_id)
        placeholders = ",".join("?" for _ in folder_ids)
        item_count = self.conn.execute(
            f"SELECT COUNT(*) AS count FROM items WHERE folder_id IN ({placeholders})",
            tuple(folder_ids),
        ).fetchone()["count"]
        rows = self.conn.execute(
            f"""
            SELECT d.id AS document_id, b.size
            FROM items i
            JOIN documents d ON d.id = i.document_id
            JOIN blobs b ON b.sha256 = d.current_hash
            WHERE i.folder_id IN ({placeholders})
            GROUP BY d.id
            """,
            tuple(folder_ids),
        ).fetchall()
        return FolderStats(
            folder_count=max(len(folder_ids) - 1, 0),
            item_count=int(item_count),
            unique_document_count=len(rows),
            unique_size=sum(int(row["size"]) for row in rows),
        )

    def _descendant_folder_ids(self, folder_id: int) -> list[int]:
        rows = self.conn.execute(
            """
            WITH RECURSIVE descendants(id) AS (
                SELECT id FROM folders WHERE id = ?
                UNION
                SELECT folders.id FROM folders
                JOIN descendants ON folders.parent_id = descendants.id
            )
            SELECT id FROM descendants
            """,
            (folder_id,),
        ).fetchall()
        return [int(row["id"]) for row in rows]

    def folder_export_snapshot(self, folder_id: int) -> FolderExportSnapshot:
        """Resolve a folder subtree for export without changing any stored state.

        Subfolders come back in tree order, empty ones included. Items carry the
        underlying blob path and size, and physically absent blobs are listed
        separately so a caller can refuse the whole export before copying.
        """
        folder = self.get_folder(folder_id)
        folder_ids = self._descendant_folder_ids(folder.id)
        placeholders = ",".join("?" for _ in folder_ids)
        rows = self.conn.execute(
            f"SELECT id, parent_id, name FROM folders WHERE id IN ({placeholders})",
            tuple(folder_ids),
        ).fetchall()
        nodes = {int(row["id"]): (row["parent_id"], str(row["name"])) for row in rows}

        def relative_parts(current_id: int) -> tuple[str, ...]:
            parts: list[str] = []
            while current_id != folder.id:
                node = nodes.get(current_id)
                if node is None:
                    return tuple()
                parent_id, name = node
                parts.append(name)
                if parent_id is None:
                    break
                current_id = int(parent_id)
            parts.reverse()
            return tuple(parts)

        folders = tuple(
            sorted(
                (
                    ExportFolder(int(row["id"]), row["parent_id"], str(row["name"]), relative_parts(int(row["id"])))
                    for row in rows
                    if int(row["id"]) != folder.id
                ),
                key=lambda entry: (entry.relative_parts, entry.id),
            )
        )
        item_rows = self.conn.execute(
            f"""
            SELECT i.id AS item_id, i.folder_id, i.document_id, i.display_name, i.name_data,
                   b.sha256, b.size, b.stored_path
            FROM items i
            JOIN documents d ON d.id = i.document_id
            JOIN blobs b ON b.sha256 = d.current_hash
            WHERE i.folder_id IN ({placeholders})
            ORDER BY i.display_name, i.id
            """,
            tuple(folder_ids),
        ).fetchall()
        items: list[ExportItem] = []
        missing: list[Path] = []
        for row in item_rows:
            parts, _note = _parse_name_data(row["name_data"])
            try:
                # Reuse the canonical naming the library stores; a legacy name that
                # cannot be rebuilt must not abort the whole snapshot.
                _name, parts = self._item_name_parts(parts)
            except ValueError:
                pass
            stored_path = managed_blob_path(self.blob_dir, row["stored_path"], row["sha256"])
            if not stored_path.is_file():
                missing.append(stored_path)
            items.append(
                ExportItem(
                    item_id=int(row["item_id"]),
                    folder_id=int(row["folder_id"]),
                    document_id=int(row["document_id"]),
                    display_name=str(row["display_name"]),
                    name_parts=parts,
                    relative_parts=relative_parts(int(row["folder_id"])),
                    stored_path=stored_path,
                    size=int(row["size"]),
                )
            )
        items.sort(key=lambda entry: (entry.relative_parts, entry.display_name.casefold(), entry.item_id))
        return FolderExportSnapshot(
            folder=folder,
            folders=folders,
            items=tuple(items),
            missing_files=tuple(missing),
            stats=self.folder_stats(folder.id),
        )

    def _batch_selection(self, library_id: str, objects: list[dict]) -> tuple[list[Folder], list[Item]]:
        if self.undo_status()["library_id"] != library_id:
            raise ValueError("书库已更改，请重新选择")
        if not isinstance(objects, list) or not 1 <= len(objects) <= 500:
            raise ValueError("请选择 1 至 500 个对象")
        seen = set()
        folders, items = [], []
        for obj in objects:
            if (not isinstance(obj, dict) or set(obj) != {"kind", "id"}
                    or obj["kind"] not in ("folder", "file")
                    or type(obj["id"]) is not int or not 0 < obj["id"] <= 9007199254740991):
                raise ValueError("无效的批量对象")
            key = (obj["kind"], obj["id"])
            if key in seen:
                raise ValueError("批量对象重复")
            seen.add(key)
            if obj["kind"] == "folder":
                folder = self.get_folder(obj["id"])
                if folder.parent_id is None:
                    raise ValueError("根文件夹不能批量处理")
                folders.append(folder)
            else:
                items.append(self.get_item(obj["id"]))
        descendants = {folder.id: set(self._descendant_folder_ids(folder.id)) for folder in folders}
        roots = [folder for folder in folders if not any(
            folder.id in descendants[other.id] for other in folders if other.id != folder.id)]
        covered = set().union(*(descendants[folder.id] for folder in roots)) if roots else set()
        return roots, [item for item in items if item.folder_id not in covered]

    def batch_preview(self, library_id: str, objects: list[dict], target_id: int | None) -> dict:
        folders, items = self._batch_selection(library_id, objects)
        if target_id is not None:
            if type(target_id) is not int or target_id <= 0:
                raise ValueError("无效的目标文件夹")
            self.get_folder(target_id)
        folder_ids = sorted({ident for folder in folders for ident in self._descendant_folder_ids(folder.id)})
        if len(folder_ids) > 10000:
            raise ValueError("文件夹内容过多，无法批量处理")
        folder_rows, item_rows = [], []
        if folder_ids:
            for start in range(0, len(folder_ids), 500):
                ids = folder_ids[start:start + 500]
                marks = ','.join('?' for _ in ids)
                folder_rows.extend(dict(row) for row in self.conn.execute(f"SELECT * FROM folders WHERE id IN ({marks}) ORDER BY id", ids))
                item_rows.extend(dict(row) for row in self.conn.execute(f"SELECT * FROM items WHERE folder_id IN ({marks}) ORDER BY id LIMIT 10001", ids))
                if len(item_rows) > 10000:
                    raise ValueError("文件夹内容过多，无法批量处理")
        for item in items:
            row = self.conn.execute("SELECT * FROM items WHERE id = ?", (item.id,)).fetchone()
            item_rows.append(dict(row))
        folder_rows.sort(key=lambda row: row['id'])
        item_rows.sort(key=lambda row: row['id'])
        item_ids = [row['id'] for row in item_rows]
        tags = []
        for start in range(0, len(item_ids), 500):
            ids = item_ids[start:start + 500]
            marks = ','.join('?' for _ in ids)
            tags.extend(tuple(row) for row in self.conn.execute(
                f"SELECT item_id, tag_id FROM item_tags WHERE item_id IN ({marks}) ORDER BY item_id, tag_id", ids))
        document_ids = sorted({row['document_id'] for row in item_rows})
        documents = []
        for start in range(0, len(document_ids), 500):
            ids = document_ids[start:start + 500]
            marks = ','.join('?' for _ in ids)
            documents.extend(dict(row) for row in self.conn.execute(
                f"SELECT * FROM documents WHERE id IN ({marks}) ORDER BY id", ids))
        target = dict(self.conn.execute("SELECT * FROM folders WHERE id = ?", (target_id,)).fetchone()) if target_id else None
        path_for = self._folder_path_lookup()
        names = [path_for(folder.id) for folder in folders]
        names.extend(path_for(item.folder_id) + ' / ' + item.display_name for item in items)
        target_path = path_for(target_id) if target else None
        snapshot = {'library': library_id, 'objects': objects, 'target': target, 'target_path': target_path,
                    'names': names, 'folders': folder_rows, 'items': item_rows, 'tags': tags, 'documents': documents}
        fingerprint = hashlib.sha256(json.dumps(snapshot, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        return {'fingerprint': fingerprint, 'folderCount': len(folders), 'fileCount': len(items),
                'nestedFolderCount': len(folder_rows) - len(folders), 'nestedFileCount': len(item_rows) - len(items),
                'names': [name[:300] for name in names[:20]],
                'targetName': target_path}

    @_library_write('批量移动')
    def batch_move(self, library_id: str, objects: list[dict], target_id: int) -> dict:
        folders, items = self._batch_selection(library_id, objects)
        self.get_folder(target_id)
        names = set()
        for folder in folders:
            if target_id in self._descendant_folder_ids(folder.id):
                raise ValueError("不能将文件夹移动到自身或其子文件夹中")
            if folder.parent_id == target_id:
                raise ValueError("对象已在目标文件夹中")
            if folder.name in names or self.conn.execute(
                    "SELECT 1 FROM folders WHERE parent_id = ? AND name = ?", (target_id, folder.name)).fetchone():
                raise ValueError("目标文件夹存在同名文件夹")
            names.add(folder.name)
        documents = set()
        for item in items:
            if item.folder_id == target_id:
                raise ValueError("对象已在目标文件夹中")
            if item.document_id in documents or self.conn.execute(
                    "SELECT 1 FROM items WHERE folder_id = ? AND document_id = ?", (target_id, item.document_id)).fetchone():
                raise ValueError("目标文件夹已有该文档镜像")
            documents.add(item.document_id)
        for folder in folders:
            self.move_folder(folder.id, target_id)
        for item in items:
            self.move_item(item.id, target_id)
        return {"folders": len(folders), "files": len(items)}

    @_library_write('批量删除条目')
    def batch_delete_files(self, library_id: str, objects: list[dict]) -> dict:
        folders, items = self._batch_selection(library_id, objects)
        if folders:
            raise ValueError("文件夹删除不可撤销")
        for item in items:
            self.delete_item(item.id)
        return {"folders": 0, "files": len(items)}

    @_library_write()
    def batch_delete_folders(self, library_id: str, objects: list[dict]) -> dict:
        folders, items = self._batch_selection(library_id, objects)
        if not folders:
            raise ValueError("缺少文件夹")
        for item in items:
            self.delete_item(item.id)
        for folder in folders:
            self.delete_folder(folder.id)
        return {"folders": len(folders), "files": len(items)}

    @_library_write('批量创建镜像')
    def batch_mirror(self, library_id: str, objects: list[dict], target_id: int) -> dict:
        folders, items = self._batch_selection(library_id, objects)
        if folders:
            raise ValueError("仅文件可批量镜像")
        self.get_folder(target_id)
        documents = set()
        for item in items:
            if item.document_id in documents or self.conn.execute(
                    "SELECT 1 FROM items WHERE folder_id = ? AND document_id = ?", (target_id, item.document_id)).fetchone():
                raise ValueError("目标文件夹已有该文档镜像")
            documents.add(item.document_id)
        for item in items:
            self.mirror_item(item.id, target_id)
        return {"folders": 0, "files": len(items)}

    @_library_write('创建文件夹')
    def create_folder(self, parent_id: int, name: str) -> int:
        name = safe_name(name, "New Folder")
        now = utc_now()
        with self.transaction():
            cursor = self.conn.execute(
                "INSERT INTO folders(parent_id, name, created_at) VALUES(?, ?, ?)",
                (parent_id, self._unique_folder_name(parent_id, name), now),
            )
        return int(cursor.lastrowid)

    @_library_write('重命名文件夹')
    def rename_folder(self, folder_id: int, new_name: str) -> None:
        folder = self.get_folder(folder_id)
        name = safe_name(new_name, "Folder")
        with self.transaction():
            self.conn.execute(
                "UPDATE folders SET name = ? WHERE id = ?",
                (self._unique_folder_name(folder.parent_id, name, exclude_folder_id=folder_id), folder_id),
            )

    @_library_write('移动文件夹')
    def move_folder(self, folder_id: int, new_parent_id: int) -> None:
        folder = self.get_folder(folder_id)
        self.get_folder(new_parent_id)
        if folder.parent_id is None:
            raise ValueError("根文件夹不能移动")
        if folder_id == new_parent_id or new_parent_id in self._descendant_folder_ids(folder_id):
            raise ValueError("不能将文件夹移动到自身或其子文件夹中")
        if folder.parent_id == new_parent_id:
            return
        name = self._unique_folder_name(new_parent_id, folder.name, exclude_folder_id=folder_id)
        with self.transaction():
            self.conn.execute(
                "UPDATE folders SET parent_id = ?, name = ? WHERE id = ?",
                (new_parent_id, name, folder_id),
            )

    @_library_write()
    def delete_folder(self, folder_id: int) -> None:
        folder = self.get_folder(folder_id)
        if folder.parent_id is None:
            raise ValueError("根文件夹不能删除")
        with self.transaction():
            self.conn.execute("DELETE FROM folders WHERE id = ?", (folder_id,))

    def _unique_folder_name(
        self,
        parent_id: Optional[int],
        wanted: str,
        exclude_folder_id: Optional[int] = None,
    ) -> str:
        if parent_id is None and exclude_folder_id is None:
            rows = self.conn.execute("SELECT name FROM folders WHERE parent_id IS NULL")
        elif parent_id is None:
            rows = self.conn.execute(
                "SELECT name FROM folders WHERE parent_id IS NULL AND id <> ?",
                (exclude_folder_id,),
            )
        elif exclude_folder_id is None:
            rows = self.conn.execute("SELECT name FROM folders WHERE parent_id = ?", (parent_id,))
        else:
            rows = self.conn.execute(
                "SELECT name FROM folders WHERE parent_id = ? AND id <> ?",
                (parent_id, exclude_folder_id),
            )
        existing = {row["name"] for row in rows}
        if wanted not in existing:
            return wanted
        base = wanted
        index = 2
        while f"{base} ({index})" in existing:
            index += 1
        return f"{base} ({index})"

    def _item_name_parts(self, parts: StructuredFileName) -> tuple[str, StructuredFileName]:
        parts = normalize_structured_file_name(parts)
        return build_structured_file_name(parts), parts

    def _tags_for_item_ids(self, item_ids: Iterable[int]) -> dict[int, tuple[str, ...]]:
        unique_ids = list(dict.fromkeys(int(item_id) for item_id in item_ids))
        if not unique_ids:
            return {}
        collected: dict[int, list[str]] = {item_id: [] for item_id in unique_ids}
        for start in range(0, len(unique_ids), 500):
            chunk = unique_ids[start:start + 500]
            placeholders = ",".join("?" for _ in chunk)
            rows = self.conn.execute(
                f"""
                SELECT it.item_id, t.name
                FROM item_tags it
                JOIN tags t ON t.id = it.tag_id
                WHERE it.item_id IN ({placeholders})
                """,
                tuple(chunk),
            ).fetchall()
            for row in rows:
                collected[int(row["item_id"])].append(str(row["name"]))
        return {
            item_id: tuple(sorted(names, key=lambda name: (name.casefold(), name)))
            for item_id, names in collected.items()
        }

    def list_items(self, folder_id: int) -> list[Item]:
        items, _total = self.list_items_page(folder_id, 0, None)
        return items

    def list_items_page(
        self,
        folder_id: int,
        offset: int = 0,
        limit: int | None = 200,
    ) -> tuple[list[Item], int]:
        total = int(
            self.conn.execute("SELECT COUNT(*) AS count FROM items WHERE folder_id = ?", (folder_id,)).fetchone()["count"]
        )
        query = """
            SELECT i.id, i.folder_id, i.document_id, i.display_name, i.name_data, b.sha256, b.size, b.mime,
                   b.stored_path, d.updated_at
            FROM items i
            JOIN documents d ON d.id = i.document_id
            JOIN blobs b ON b.sha256 = d.current_hash
            WHERE i.folder_id = ?
            ORDER BY i.display_name
        """
        params: list[int] = [folder_id]
        if limit is not None:
            query += " LIMIT ? OFFSET ?"
            params.extend([max(0, int(limit)), max(0, int(offset))])
        rows = self.conn.execute(query, tuple(params)).fetchall()
        tags = self._tags_for_item_ids(int(row["id"]) for row in rows)
        return [self._item_from_row(row, tags.get(int(row["id"]), ())) for row in rows], total

    def get_item(self, item_id: int) -> Item:
        row = self.conn.execute(
            """
            SELECT i.id, i.folder_id, i.document_id, i.display_name, i.name_data, b.sha256, b.size, b.mime,
                   b.stored_path, d.updated_at
            FROM items i
            JOIN documents d ON d.id = i.document_id
            JOIN blobs b ON b.sha256 = d.current_hash
            WHERE i.id = ?
            """,
            (item_id,),
        ).fetchone()
        if row is None:
            raise ValueError(f"Item {item_id} does not exist")
        return self._item_from_row(row)

    def document_blob(self, document_id: int) -> DocumentBlob | None:
        """Resolve ``documents.current_hash`` to its local blob row, if present."""
        row = self.conn.execute(
            """
            SELECT b.sha256, b.stored_path, b.mime, b.size
            FROM documents AS d
            JOIN blobs AS b ON b.sha256 = d.current_hash
            WHERE d.id = ?
            """,
            (document_id,),
        ).fetchone()
        if row is None:
            return None
        return DocumentBlob(
            stored_path=managed_blob_path(self.blob_dir, row["stored_path"], row["sha256"]),
            mime=str(row["mime"]),
            size=int(row["size"]),
        )

    def _item_from_row(self, row: sqlite3.Row, tags: tuple[str, ...] | None = None) -> Item:
        name_parts, note = _parse_name_data(row["name_data"])
        return Item(
            id=row["id"],
            folder_id=row["folder_id"],
            document_id=row["document_id"],
            display_name=row["display_name"],
            name_parts=name_parts,
            note=note,
            tags=self.tag_names_for_item(int(row["id"])) if tags is None else tags,
            sha256=row["sha256"],
            size=row["size"],
            mime=row["mime"],
            stored_path=managed_blob_path(self.blob_dir, row["stored_path"], row["sha256"]),
            updated_at=row["updated_at"],
        )

    def _coerce_name_parts(
        self,
        value: StructuredFileName | str | None,
        fallback_name: str,
    ) -> StructuredFileName:
        if isinstance(value, StructuredFileName):
            return value
        return _legacy_name_parts(value if isinstance(value, str) else fallback_name)

    def add_local_file(
        self,
        source_path: Path,
        folder_id: int,
        name_parts: StructuredFileName | str | None = None,
        note: str = "",
        tags: Iterable[str] | str = (),
        *,
        _prepared: PreparedBlob | None = None,
        _preserve_existing_article: bool = False,
    ) -> int:
        source_path = Path(source_path)
        if source_path.is_symlink() or not source_path.is_file():
            raise ValueError("文件路径无效或为软链接")
        validate_supported_document(source_path)
        mime = mimetypes.guess_type(str(source_path))[0] or "application/octet-stream"
        extension = source_path.suffix.lower()
        if _prepared is None:
            prepared = self.prepare_blob(source_path)
            self.install_prepared_blob(prepared, mime, extension)
        else:
            # The caller already staged and registered this blob.
            prepared = _prepared
        blob_hash = prepared.sha256
        now = utc_now()

        try:
            with self.transaction():
                document_id = self._find_document_by_hash(blob_hash)
                if document_id is None:
                    cursor = self.conn.execute(
                        """
                        INSERT INTO documents(current_hash, original_name, created_at, updated_at)
                        VALUES(?, ?, ?, ?)
                        """,
                        (blob_hash, source_path.name, now, now),
                    )
                    document_id = int(cursor.lastrowid)
                parts = self._coerce_name_parts(name_parts, source_path.name)
                name, parts = self._item_name_parts(parts)
                cursor = self.conn.execute(
                    """
                    INSERT INTO items(
                        folder_id, document_id, display_name, name_data, created_at, updated_at,
                        main_title_norm, subtitle_norm, authors_norm
                    )
                    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (folder_id, document_id, name, _name_parts_to_json(parts, note), now, now, *_name_norms(parts)),
                )
                self._replace_item_tags(int(cursor.lastrowid), tags)
        except BaseException:
            self.release_unreferenced_blob(blob_hash)
            raise
        item_id = int(cursor.lastrowid)
        self._ensure_article_mirror(item_id, preserve_existing=_preserve_existing_article)
        return item_id

    def prepare_blob(self, source_path: Path) -> PreparedBlob:
        """Copy the source into the temp dir while hashing it, in a single read pass."""
        source_path = Path(source_path)
        temp_root = self.home / "tmp"
        temp_root.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256()
        size = 0
        temporary_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb",
                prefix=".bookmanager-import-",
                dir=temp_root,
                delete=False,
            ) as temporary:
                temporary_path = Path(temporary.name)
                with source_path.open("rb") as source:
                    while True:
                        chunk = source.read(1024 * 1024)
                        if not chunk:
                            break
                        digest.update(chunk)
                        size += len(chunk)
                        temporary.write(chunk)
                temporary.flush()
                os.fsync(temporary.fileno())
            try:
                temporary_path.chmod(0o600)
            except OSError:
                record_exception('store.permission_apply_failed', data_home=self.home)
            return PreparedBlob(digest.hexdigest(), size, temporary_path)
        except BaseException:
            if temporary_path is not None:
                temporary_path.unlink(missing_ok=True)
            raise

    def install_prepared_blob(self, prepared: PreparedBlob, mime: str, extension: str) -> Path:
        """Register a staged blob with short write transactions only.

        The long copy already happened in prepare_blob, so writers are blocked for
        milliseconds instead of the whole file copy.
        """
        existing = self.conn.execute(
            "SELECT stored_path FROM blobs WHERE sha256 = ?",
            (prepared.sha256,),
        ).fetchone()
        if existing is not None:
            stored_path = managed_blob_path(self.blob_dir, existing["stored_path"], prepared.sha256)
            if stored_path.exists():
                prepared.temp_path.unlink(missing_ok=True)
                return stored_path
            stored_path.parent.mkdir(parents=True, exist_ok=True)
            os.replace(prepared.temp_path, stored_path)
            with self.transaction():
                self.conn.execute(
                    "UPDATE blobs SET mime = ?, extension = ? WHERE sha256 = ?",
                    (mime, extension, prepared.sha256),
                )
            return stored_path

        stored_path = managed_blob_path(
            self.blob_dir,
            Path(os.path.abspath(self.blob_dir)) / prepared.sha256[:2] / f"{prepared.sha256}{extension}", prepared.sha256
        )
        stored_path.parent.mkdir(parents=True, exist_ok=True)
        os.replace(prepared.temp_path, stored_path)
        try:
            with self.transaction():
                self.conn.execute(
                    """
                    INSERT OR IGNORE INTO blobs(sha256, size, mime, extension, stored_path, created_at)
                    VALUES(?, ?, ?, ?, ?, ?)
                    """,
                    (prepared.sha256, prepared.size, mime, extension, str(stored_path), utc_now()),
                )
        except BaseException:
            stored_path.unlink(missing_ok=True)
            raise
        return stored_path

    def release_unreferenced_blob(self, blob_hash: str) -> None:
        """Drop a staged blob when its import failed and nothing references it yet."""
        try:
            with self.transaction():
                referenced = self.conn.execute(
                    "SELECT 1 FROM documents WHERE current_hash = ? LIMIT 1", (blob_hash,)
                ).fetchone()
                if referenced is not None:
                    return
                row = self.conn.execute("SELECT stored_path FROM blobs WHERE sha256 = ?", (blob_hash,)).fetchone()
                if row is None:
                    return
                stored_path = managed_blob_path(self.blob_dir, row["stored_path"], blob_hash)
                self.conn.execute("DELETE FROM blobs WHERE sha256 = ?", (blob_hash,))
            try:
                if not stored_path.is_symlink():
                    stored_path.unlink(missing_ok=True)
            except OSError:
                record_exception('store.blob_unlink_failed', data_home=self.home)
        except (ValueError, OSError, sqlite3.Error):
            record_exception('store.blob_release_failed', data_home=self.home)

    def _ensure_blob(self, source_path: Path, blob_hash: str, size: int, mime: str, extension: str, *, allow_rename: bool = True) -> Path:
        with self.transaction():
            return self._ensure_blob_in_transaction(source_path, blob_hash, size, mime, extension, allow_rename=allow_rename)

    def _ensure_blob_in_transaction(self, source_path: Path, blob_hash: str, size: int, mime: str, extension: str, *, allow_rename: bool = True) -> Path:
        existing = self.conn.execute(
            "SELECT stored_path FROM blobs WHERE sha256 = ?",
            (blob_hash,),
        ).fetchone()
        if existing is not None:
            stored_path = managed_blob_path(self.blob_dir, existing["stored_path"], blob_hash)
            if allow_rename and extension and stored_path.exists() and not stored_path.suffix:
                renamed_path = managed_blob_path(
            self.blob_dir,
                    stored_path.with_name(f"{stored_path.name}{extension}"), blob_hash
                )
                if not renamed_path.exists():
                    stored_path.rename(renamed_path)
                    stored_path = renamed_path
                    with self.transaction():
                        self.conn.execute(
                            "UPDATE blobs SET stored_path = ?, extension = ?, mime = ? WHERE sha256 = ?",
                            (str(stored_path), extension, mime, blob_hash),
                        )
            elif not stored_path.exists():
                _atomic_copy_verified(source_path, stored_path, blob_hash)
            return stored_path

        stored_path = managed_blob_path(
            self.blob_dir,
            Path(os.path.abspath(self.blob_dir)) / blob_hash[:2] / f"{blob_hash}{extension}", blob_hash
        )
        stored_path.parent.mkdir(parents=True, exist_ok=True)
        _atomic_copy_verified(source_path, stored_path, blob_hash)
        with self.transaction():
            self.conn.execute(
                """
                INSERT OR IGNORE INTO blobs(sha256, size, mime, extension, stored_path, created_at)
                VALUES(?, ?, ?, ?, ?, ?)
                """,
                (blob_hash, size, mime, extension, str(stored_path), utc_now()),
            )
        return stored_path

    def _find_document_by_hash(self, blob_hash: str) -> Optional[int]:
        row = self.conn.execute(
            "SELECT id FROM documents WHERE current_hash = ? ORDER BY id LIMIT 1", (blob_hash,)
        ).fetchone()
        return None if row is None else int(row["id"])

    @_library_write('创建镜像')
    def create_mirror(self, item_id: int, target_folder_id: int) -> int:
        # Import and automatic Article mirrors use mirror_item directly and
        # remain part of their enclosing operation rather than becoming undoable.
        return self.mirror_item(item_id, target_folder_id)

    @_library_write()
    def mirror_item(
        self,
        item_id: int,
        target_folder_id: int,
        name_parts: StructuredFileName | str | None = None,
        note: str | None = None,
        tags: Iterable[str] | str | None = None,
    ) -> int:
        item = self.get_item(item_id)
        parts = self._coerce_name_parts(name_parts, item.display_name) if name_parts is not None else item.name_parts
        now = utc_now()
        with self.transaction():
            name, parts = self._item_name_parts(parts)
            cursor = self.conn.execute(
                """
                INSERT INTO items(
                    folder_id, document_id, display_name, name_data, created_at, updated_at,
                    main_title_norm, subtitle_norm, authors_norm
                )
                VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    target_folder_id,
                    item.document_id,
                    name,
                    _name_parts_to_json(parts, item.note if note is None else note),
                    now,
                    now,
                    *_name_norms(parts),
                ),
            )
            self._replace_item_tags(int(cursor.lastrowid), item.tags if tags is None else tags)
        return int(cursor.lastrowid)

    def _ensure_article_mirror(self, item_id: int, *, preserve_existing: bool = False) -> int | None:
        item = self.get_item(item_id)
        if not any(tag.casefold() == "article" for tag in item.tags):
            return None

        articles_folder = next(
            (folder for folder in self.folders(1) if folder.name.casefold() == "articles"),
            None,
        )
        articles_folder_id = articles_folder.id if articles_folder is not None else self.create_folder(1, "Articles")
        if item.folder_id == articles_folder_id:
            return None

        row = self.conn.execute(
            "SELECT id FROM items WHERE folder_id = ? AND document_id = ? ORDER BY id LIMIT 1",
            (articles_folder_id, item.document_id),
        ).fetchone()
        if row is not None:
            article_item_id = int(row["id"])
            article_item = self.get_item(article_item_id)
            if not preserve_existing and not any(tag.casefold() == "article" for tag in article_item.tags):
                with self.transaction():
                    self._replace_item_tags(article_item_id, (*article_item.tags, "article"))
            return article_item_id
        return self.mirror_item(item.id, articles_folder_id)

    @_library_write('编辑条目')
    def rename_item(
        self,
        item_id: int,
        name_parts: StructuredFileName | str,
        note: str | None = None,
        tags: Iterable[str] | str | None = None,
    ) -> None:
        item = self.get_item(item_id)
        parts = self._coerce_name_parts(name_parts, item.display_name)
        if tags is not None:
            tags = normalize_tag_names(tags)
        if (parts == item.name_parts and (note is None or _normalize_note(note) == item.note)
                and (tags is None or {tag.casefold() for tag in tags} == {tag.casefold() for tag in item.tags})):
            return
        with self.transaction():
            name, parts = self._item_name_parts(parts)
            self.conn.execute(
                """
                UPDATE items
                SET display_name = ?, name_data = ?, updated_at = ?,
                    main_title_norm = ?, subtitle_norm = ?, authors_norm = ?
                WHERE id = ?
                """,
                (
                    name,
                    _name_parts_to_json(parts, item.note if note is None else note),
                    utc_now(),
                    *_name_norms(parts),
                    item_id,
                ),
            )
            if tags is not None:
                self._replace_item_tags(item_id, tags)
        self._ensure_article_mirror(item_id)

    @_library_write('删除条目')
    def delete_item(self, item_id: int) -> None:
        self.get_item(item_id)
        with self.transaction():
            self.conn.execute("DELETE FROM items WHERE id = ?", (item_id,))

    def delete_underlying_file(self, item_id: int) -> int:
        """Permanently remove a hash blob and every mirror that references it.

        The blob is first renamed to a temporary name in the same directory so a
        failed database transaction can restore it; the temporary file is only
        removed after the database commit succeeded.
        """
        if self.conn.in_transaction:
            raise ValueError("底层文件删除不能嵌套在事务中")
        renamed = False
        original_path = temporary_path = None
        try:
            # Acquire the write lock before resolving document identities. The
            # filesystem rename stays reversible until this transaction commits.
            with self.transaction():
                item = self.get_item(item_id)
                document_rows = self.conn.execute(
                    "SELECT id FROM documents WHERE current_hash = ?", (item.sha256,),
                ).fetchall()
                document_ids = [int(row["id"]) for row in document_rows]
                if not document_ids:
                    raise ValueError("未找到要删除的底层文档")
                placeholders = ",".join("?" for _ in document_ids)
                item_count = int(self.conn.execute(
                    f"SELECT COUNT(*) FROM items WHERE document_id IN ({placeholders})",
                    tuple(document_ids),
                ).fetchone()[0])
                original_path = item.stored_path
                temporary_path = original_path.with_name(f".bookmanager-tmp-{uuid.uuid4().hex}")
                try:
                    original_path.rename(temporary_path)
                    renamed = True
                except FileNotFoundError:
                    record_event('store.blob_already_missing', data_home=self.home)
                except OSError as exc:
                    raise ValueError(f"无法删除底层文件：{exc}") from exc
                self.conn.execute(
                    f"DELETE FROM items WHERE document_id IN ({placeholders})",
                    tuple(document_ids),
                )
                self.conn.execute(
                    f"DELETE FROM documents WHERE id IN ({placeholders})",
                    tuple(document_ids),
                )
                self.conn.execute("DELETE FROM blobs WHERE sha256 = ?", (item.sha256,))
        except BaseException:
            if renamed:
                try:
                    temporary_path.rename(original_path)
                except OSError as restore_error:
                    record_exception('store.blob_restore_failed', restore_error, data_home=self.home)
            raise

        if renamed:
            try:
                temporary_path.unlink()
            except FileNotFoundError:
                record_event('store.blob_already_missing', data_home=self.home)
            except OSError as exc:
                # Startup cleanup removes stale temporary files on the next launch.
                record_exception('store.blob_unlink_failed', exc, data_home=self.home)
        return item_count

    @_library_write('移动条目')
    def move_item(self, item_id: int, target_folder_id: int) -> None:
        item = self.get_item(item_id)
        self.get_folder(target_folder_id)
        if item.folder_id == target_folder_id:
            return
        name, parts = self._item_name_parts(item.name_parts)
        with self.transaction():
            self.conn.execute(
                """
                UPDATE items
                SET folder_id = ?, display_name = ?, name_data = ?, updated_at = ?,
                    main_title_norm = ?, subtitle_norm = ?, authors_norm = ?
                WHERE id = ?
                """,
                (
                    target_folder_id,
                    name,
                    _name_parts_to_json(parts, item.note),
                    utc_now(),
                    *_name_norms(parts),
                    item_id,
                ),
            )

    def replace_document_content(self, document_id: int, source_path: Path, *, expected_hash: str | None = None, copy_hash: str | None = None) -> int:
        source_path = Path(source_path)
        if source_path.is_symlink() or not source_path.is_file():
            raise ValueError("文件路径无效或为软链接")
        validate_supported_document(source_path)
        mime = mimetypes.guess_type(str(source_path))[0] or "application/octet-stream"
        extension = source_path.suffix.lower()
        prepared = self.prepare_blob(source_path)
        try:
            self.install_prepared_blob(prepared, mime, extension)
        except BaseException:
            prepared.temp_path.unlink(missing_ok=True)
            raise
        blob_hash = prepared.sha256
        now = utc_now()

        with self.transaction():
            if expected_hash is not None:
                current = self.conn.execute('SELECT current_hash FROM documents WHERE id=?', (document_id,)).fetchone()
                if not current or current[0] != expected_hash or blob_hash != copy_hash:
                    raise ValueError('打开副本与书库版本冲突；已保留副本，请从 open_cache 另存后处理。')
            existing_document_id = self._find_document_by_hash(blob_hash)
            if existing_document_id is not None and existing_document_id != document_id:
                self.conn.execute(
                    "UPDATE items SET document_id = ?, updated_at = ? WHERE document_id = ?",
                    (existing_document_id, now, document_id),
                )
                self.conn.execute("DELETE FROM documents WHERE id = ?", (document_id,))
                return existing_document_id

            self.conn.execute(
                "UPDATE documents SET current_hash = ?, updated_at = ? WHERE id = ?",
                (blob_hash, now, document_id),
            )
            self.conn.execute(
                "UPDATE items SET updated_at = ? WHERE document_id = ?",
                (now, document_id),
            )
        return document_id

    def _search_where(self, filters: tuple[str, str, str]) -> tuple[str, list[str]]:
        clauses: list[str] = []
        params: list[str] = []
        for column, needle in zip(("main_title_norm", "subtitle_norm", "authors_norm"), filters):
            if needle:
                clauses.append(f"{column} LIKE ? ESCAPE '\\'")
                params.append(_like_contains(needle))
        return (" AND ".join(clauses) if clauses else "1 = 1"), params

    def _item_select(self) -> str:
        return """
            SELECT i.id, i.folder_id, i.document_id, i.display_name, i.name_data, b.sha256, b.size, b.mime,
                   b.stored_path, d.updated_at
            FROM items i
            JOIN documents d ON d.id = i.document_id
            JOIN blobs b ON b.sha256 = d.current_hash
        """

    def search_unique_documents(
        self,
        main_title: str = "",
        subtitle: str = "",
        authors: str = "",
        limit: int = 500,
    ) -> tuple[list[tuple[str, Item]], bool]:
        limit = max(1, min(int(limit), 5000))
        filters = (main_title.strip().lower(), subtitle.strip().lower(), authors.strip().lower())
        where, params = self._search_where(filters)
        document_rows = self.conn.execute(
            f"SELECT DISTINCT document_id FROM items WHERE {where} ORDER BY document_id LIMIT 10001",
            tuple(params),
        ).fetchall()
        truncated = len(document_rows) > 10000
        document_ids = [int(row["document_id"]) for row in document_rows[:10000]]
        if not document_ids:
            return [], truncated

        placeholders = ",".join("?" for _ in document_ids)
        rows = self.conn.execute(
            self._item_select()
            + f" WHERE i.document_id IN ({placeholders}) ORDER BY i.display_name, i.id",
            tuple(document_ids),
        ).fetchall()
        tags = self._tags_for_item_ids(int(row["id"]) for row in rows)
        resolve_path = self._folder_path_lookup()
        grouped: dict[int, list[Item]] = {}
        for row in rows:
            item = self._item_from_row(row, tags.get(int(row["id"]), ()))
            grouped.setdefault(item.document_id, []).append(item)

        results: list[tuple[str, Item]] = []
        for mirrors in grouped.values():
            remaining = limit - len(results)
            if remaining <= 0:
                truncated = True
                break
            if len(mirrors) > remaining:
                truncated = True
            results.extend((resolve_path(item.folder_id), item) for item in mirrors[:remaining])
        return sorted(results, key=lambda result: (result[1].display_name.lower(), result[0].lower())), truncated

    def search_mirror_items(
        self,
        main_title: str = "",
        subtitle: str = "",
        authors: str = "",
        limit: int = 500,
    ) -> tuple[list[tuple[str, Item]], bool]:
        limit = max(1, min(int(limit), 5000))
        filters = (main_title.strip().lower(), subtitle.strip().lower(), authors.strip().lower())
        where, params = self._search_where(filters)
        rows = self.conn.execute(
            self._item_select() + f" WHERE {where} ORDER BY i.display_name LIMIT ?",
            tuple(params) + (limit + 1,),
        ).fetchall()
        truncated = len(rows) > limit
        rows = rows[:limit]
        tags = self._tags_for_item_ids(int(row["id"]) for row in rows)
        resolve_path = self._folder_path_lookup()
        results = [
            (resolve_path(int(row["folder_id"])), self._item_from_row(row, tags.get(int(row["id"]), ())))
            for row in rows
        ]
        return sorted(results, key=lambda result: (result[1].display_name.lower(), result[0].lower())), truncated

    def search_tagged_items(self, tag_query: str, limit: int = 500) -> tuple[list[tuple[str, Item]], bool]:
        limit = max(1, min(int(limit), 5000))
        query = tag_query.strip()
        if not query:
            return [], False
        rows = self.conn.execute(
            """
            SELECT DISTINCT i.id, i.folder_id, i.document_id, i.display_name, i.name_data, b.sha256, b.size,
                   b.mime, b.stored_path, d.updated_at
            FROM items i
            JOIN documents d ON d.id = i.document_id
            JOIN blobs b ON b.sha256 = d.current_hash
            JOIN item_tags it ON it.item_id = i.id
            JOIN tags t ON t.id = it.tag_id
            WHERE t.normalized_name LIKE ? ESCAPE '\\'
            ORDER BY i.display_name
            LIMIT ?
            """,
            (_like_contains(query.casefold()), limit + 1),
        ).fetchall()
        truncated = len(rows) > limit
        rows = rows[:limit]
        tags = self._tags_for_item_ids(int(row["id"]) for row in rows)
        resolve_path = self._folder_path_lookup()
        results = [
            (resolve_path(int(row["folder_id"])), self._item_from_row(row, tags.get(int(row["id"]), ())))
            for row in rows
        ]
        return sorted(results, key=lambda result: (result[1].display_name.lower(), result[0].lower())), truncated
