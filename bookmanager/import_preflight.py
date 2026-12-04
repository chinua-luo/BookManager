"""Internal POSIX descriptor-only preflight; not source identity authorization."""
from __future__ import annotations

import errno
import lzma
import os
import stat
import struct
import time
import zipfile
import zlib
from pathlib import Path
from typing import Callable

from .file_security import import_extension_allowed, MAX_ARCHIVE_UNCOMPRESSED_BYTES, MAX_ARCHIVE_MEMBER_BYTES

MAX_FILES = 10_000
MAX_FOLDERS = 5_000
MAX_DEPTH = 64
MAX_EPUB_BYTES = 64 * 1024 * 1024
MAX_EPUB_MEMBERS = 10_000
MAX_SECONDS = 120
MAX_RESULT_BYTES = 4 * 1024 * 1024


class PreflightCancelled(Exception):
    pass


class PreflightIncomplete(Exception):
    pass


def _capable() -> bool:
    return os.name == 'posix' and os.open in os.supports_dir_fd and os.scandir in os.supports_fd and all(hasattr(os, key) for key in ('O_NOFOLLOW', 'O_DIRECTORY', 'O_NONBLOCK'))


def _display(parts):
    return [part if part not in {'.', '..'} and len(part) <= 255 and not any(ord(c) < 32 or ord(c) == 127 or c in '/\\:' for c in part) else '名称不可显示' for part in parts]


def _validate(stream, suffix: str, size: int) -> None:
    if suffix == '.pdf':
        if stream.read(5) != b'%PDF-': raise ValueError('invalid')
    elif suffix in {'.djvu', '.djv'}:
        h = stream.read(12)
        if len(h) != 12 or not h.startswith(b'AT&TFORM') or h[8:] not in (b'DJVU', b'DJVM'): raise ValueError('invalid')
    elif suffix == '.epub':
        if size > MAX_EPUB_BYTES: raise PreflightIncomplete('byte_limit')
        stream.seek(max(0, size - 65557)); tail = stream.read(65557)
        pos = tail.rfind(b'PK\x05\x06')
        if pos < 0 or len(tail) - pos < 22: raise ValueError('invalid')
        _, disk, start_disk, disk_count, count, central_size, _, comment_len = struct.unpack_from('<4s4H2LH', tail, pos)
        if disk or start_disk or disk_count != count or pos + 22 + comment_len != len(tail): raise ValueError('invalid')
        if count == 0xffff or central_size == 0xffffffff or count > MAX_EPUB_MEMBERS or central_size > 4 * 1024 * 1024: raise PreflightIncomplete('archive_limit')
        try:
            with zipfile.ZipFile(stream) as archive:
                infos = archive.infolist()
                if len(infos) > MAX_EPUB_MEMBERS: raise PreflightIncomplete('member_limit')
                if sum(info.file_size for info in infos) > MAX_ARCHIVE_UNCOMPRESSED_BYTES or any(info.file_size > MAX_ARCHIVE_MEMBER_BYTES for info in infos): raise ValueError('invalid')
                # Encrypted members cannot be imported without a password; reject as
                # a document issue before zipfile attempts to read one.
                if any(info.flag_bits & 1 for info in infos): raise ValueError('invalid')
                mimetype = archive.getinfo('mimetype')
                try:
                    mimetype_data = archive.read(mimetype)
                except OSError as exc:
                    # CPython's bzip2 decompressor reports corrupt compressed data
                    # as this OSError; retain genuine OS errors as read failures.
                    if mimetype.compress_type == zipfile.ZIP_BZIP2 and exc.errno is None and str(exc) == 'Invalid data stream':
                        raise ValueError('invalid') from exc
                    raise
                if mimetype_data.strip() != b'application/epub+zip' or 'META-INF/container.xml' not in archive.namelist(): raise ValueError('invalid')
        # zipfile and its decompressors signal malformed, unsupported or encrypted
        # input through several exception types. Keep OS/resource failures outside
        # this boundary so they retain their existing batch/error semantics.
        except (zipfile.BadZipFile, zipfile.LargeZipFile, KeyError, NotImplementedError,
                RuntimeError, EOFError, UnicodeError, struct.error, zlib.error, lzma.LZMAError, OverflowError) as exc:
            raise ValueError('invalid') from exc
    else:
        stream.read(1)


def scan(source: str, *, cancelled: Callable[[], bool] = lambda: False,
         progress: Callable[[int, int], None] = lambda _files, _folders: None) -> dict:
    if not _capable(): raise PreflightIncomplete('unsupported_platform')
    start = time.monotonic(); entries = []; directories = []; examined = 0; folders = 0; result_bytes = 0
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, 'O_CLOEXEC', 0)

    def check():
        if cancelled(): raise PreflightCancelled()
        if time.monotonic() - start > MAX_SECONDS: raise PreflightIncomplete('time_limit')

    def record(parts, reason):
        nonlocal examined, result_bytes
        examined += 1
        if examined > MAX_FILES: raise PreflightIncomplete('file_limit')
        components = _display(parts)
        result_bytes += sum(len(part.encode('utf-8', errors='replace')) * 6 for part in components) + len(components) * 4 + 128
        if result_bytes > MAX_RESULT_BYTES: raise PreflightIncomplete('result_limit')
        entries.append({'components': components, 'reason': reason})
        progress(examined, folders)
        check()

    def source_error(parts, exc):
        # Resource exhaustion affects the batch, not just one source.
        if exc.errno in {errno.EMFILE, errno.ENFILE, errno.ENOMEM}:
            raise PreflightIncomplete('read_error') from exc
        record(parts, 'read_error')

    def file_entry(fd, name, parts):
        try:
            check()
            try: info = os.fstat(fd)
            except OSError as exc: source_error(parts, exc); return
            if not stat.S_ISREG(info.st_mode): record(parts, 'read_error'); return
            suffix = Path(name).suffix.lower()
            if not import_extension_allowed(Path(name)): record(parts, 'unsupported_format' if suffix else 'no_extension'); return
            try:
                with os.fdopen(os.dup(fd), 'rb') as stream: _validate(stream, suffix, info.st_size)
                reason = None
            except OSError as exc:
                source_error(parts, exc); return
            except ValueError: reason = 'invalid_document'
            record(parts, reason)
        finally:
            os.close(fd)

    def directory(fd, parts):
        nonlocal folders
        folders += 1
        if folders > MAX_FOLDERS or len(parts) > MAX_DEPTH: raise PreflightIncomplete('folder_limit')
        nonlocal result_bytes
        components = _display(parts)
        result_bytes += sum(len(part.encode('utf-8', errors='replace')) * 6 for part in components) + len(components) * 4 + 64
        if result_bytes > MAX_RESULT_BYTES: raise PreflightIncomplete('result_limit')
        directories.append(components)
        progress(examined, folders); check()
        try:
            with os.scandir(fd) as iterator:
                for entry in iterator:
                    check(); name = entry.name
                    if name in ('.', '..') or '/' in name or '\x00' in name: raise PreflightIncomplete('invalid_name')
                    child = (*parts, name)
                    try: mode = entry.stat(follow_symlinks=False).st_mode
                    except OSError as exc: raise PreflightIncomplete('read_error') from exc
                    if stat.S_ISDIR(mode):
                        try: childfd = os.open(name, flags | os.O_DIRECTORY, dir_fd=fd)
                        except OSError as exc: raise PreflightIncomplete('read_error') from exc
                        try: directory(childfd, child)
                        finally: os.close(childfd)
                    elif stat.S_ISREG(mode):
                        try: filefd = os.open(name, flags, dir_fd=fd)
                        except OSError as exc: source_error(child, exc); continue
                        file_entry(filefd, name, child)
                    else: record(child, 'read_error')
        except OSError as exc:
            raise PreflightIncomplete('read_error') from exc

    check()
    try: rootfd = os.open(source, flags)
    except OSError as exc:
        source_error((Path(source).name,), exc)
        return {'entries': entries, 'directories': [], 'examined': examined, 'folderCount': folders}
    try:
        try: mode = os.fstat(rootfd).st_mode
        except OSError as exc:
            # The opened root could be a directory: without its type, traversal
            # completeness cannot be established safely for the whole batch.
            raise PreflightIncomplete('read_error') from exc
        else:
            if stat.S_ISDIR(mode): directory(rootfd, ())
            elif stat.S_ISREG(mode):
                try: filefd = os.dup(rootfd)
                except OSError as exc: source_error((Path(source).name,), exc)
                else: file_entry(filefd, Path(source).name, (Path(source).name,))
            else: record((Path(source).name,), 'read_error')
        check()
        entries.sort(key=lambda entry: (entry['components'], entry['reason'] or ''))
        return {'entries': entries, 'directories': sorted(directories), 'examined': examined, 'folderCount': folders}
    finally: os.close(rootfd)
