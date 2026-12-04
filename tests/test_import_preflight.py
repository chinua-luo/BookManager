from __future__ import annotations

import errno
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from bookmanager import import_preflight as p
from bookmanager.preflight_jobs import PreflightJobs


@unittest.skipUnless(p._capable(), 'descriptor operations unavailable')
class PreflightTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / 'input'
        self.root.mkdir()

    def test_mixed_empty_and_supported_formats(self):
        self.assertEqual(p.scan(str(self.root))['entries'], [])
        (self.root / 'ok.TXT').write_text('ok')
        (self.root / 'bad.pdf').write_bytes(b'not a pdf')
        (self.root / 'other.sh').write_text('not scanned')
        (self.root / 'none').write_text('not scanned')
        with zipfile.ZipFile(self.root / 'ok.epub', 'w') as z:
            z.writestr('mimetype', 'application/epub+zip')
            z.writestr('META-INF/container.xml', '<container/>')
        result = p.scan(str(self.root))
        reasons = {entry['components'][0]: entry['reason'] for entry in result['entries']}
        self.assertEqual(reasons, {'ok.TXT':None,'bad.pdf':'invalid_document','other.sh':'unsupported_format','none':'no_extension','ok.epub':None})
        self.assertEqual(result['examined'], 5)
        self.assertNotIn(str(self.root), str(result))

    def test_preview_includes_empty_nested_directories_without_source_path(self):
        (self.root / 'empty' / 'nested').mkdir(parents=True)
        result = p.scan(str(self.root))
        self.assertEqual(result['directories'], [[], ['empty'], ['empty', 'nested']])
        self.assertNotIn(str(self.root), str(result))

    def test_execution_revalidates_file_after_preview(self):
        from bookmanager.importing import import_file
        from bookmanager.naming import infer_structured_file_name
        from bookmanager.store import LibraryStore
        source = self.root / 'book.pdf'; source.write_bytes(b'%PDF-test')
        self.assertIsNone(p.scan(str(source))['entries'][0]['reason'])
        source.write_bytes(b'not a PDF')
        store = LibraryStore(Path(self.tmp.name) / 'isolated-library', run_maintenance=False)
        try:
            before = store.conn.execute('SELECT COUNT(*) FROM items').fetchone()[0]
            with self.assertRaisesRegex(ValueError, "PDF 文件头无效"):
                import_file(store, source, [1], infer_structured_file_name(source.name), '', [], 'recheck-1')
            self.assertEqual(store.conn.execute('SELECT COUNT(*) FROM items').fetchone()[0], before)
        finally:
            store.close()

    def test_mixed_missing_unreadable_and_valid_roots_continue_in_source_order(self):
        good = self.root / 'ok.txt'; good.write_text('ok')
        denied = self.root / 'denied.txt'; denied.write_text('secret')
        missing = self.root / 'missing.txt'
        original_open = os.open
        def open_source(path, flags, *args, **kwargs):
            if path == str(denied): raise PermissionError('private error detail')
            return original_open(path, flags, *args, **kwargs)
        for sources, expected in [([good, missing, denied], [None, 'read_error', 'read_error']), ([missing, good, denied], ['read_error', None, 'read_error'])]:
            jobs = PreflightJobs(); jobs.register('mixed', [str(x) for x in sources]); jobs.jobs['mixed']['state'] = 'running'
            with patch.object(p, '_capable', return_value=True), patch.object(p.os, 'open', side_effect=open_source): jobs._run('mixed')
            result = jobs.snapshot('mixed')
            self.assertEqual(result['state'], 'done')
            self.assertEqual([r['entries'][0]['reason'] for r in result['result']], expected)
            self.assertNotIn(str(self.root), str(result)); self.assertNotIn('private error detail', str(result))

    def test_resource_exhaustion_fails_entire_batch(self):
        good = self.root / 'ok.txt'; good.write_text('ok')
        blocked = self.root / 'blocked.txt'; blocked.write_text('ok')
        original_open = os.open
        def fail_open(path, flags, *args, **kwargs):
            if path == str(blocked): raise OSError(errno.EMFILE, 'too many files')
            return original_open(path, flags, *args, **kwargs)
        jobs = PreflightJobs(); jobs.register('mixed', [str(good), str(blocked)]); jobs.jobs['mixed']['state'] = 'running'
        with patch.object(p, '_capable', return_value=True), patch.object(p.os, 'open', side_effect=fail_open): jobs._run('mixed')
        result = jobs.snapshot('mixed')
        self.assertEqual(result['state'], 'failed'); self.assertIsNone(result['result'])

    def test_directory_iteration_failure_discards_other_complete_results(self):
        good = self.root / 'ok.txt'; good.write_text('ok')
        folder = self.root / 'unreadable'; folder.mkdir(); (folder / 'child.txt').write_text('ok')
        def fail_scandir(fd):
            raise PermissionError('private')
        jobs = PreflightJobs(); jobs.register('mixed', [str(good), str(folder)]); jobs.jobs['mixed']['state'] = 'running'
        with patch.object(p, '_capable', return_value=True), patch.object(p.os, 'scandir', side_effect=fail_scandir): jobs._run('mixed')
        result = jobs.snapshot('mixed')
        self.assertEqual(result['state'], 'failed'); self.assertEqual(result['reason'], 'read_error'); self.assertIsNone(result['result'])
        self.assertNotIn(str(self.root), str(result))

    def test_cancel_limit_and_unsupported_platform_fail_closed(self):
        (self.root / 'one.txt').write_text('one')
        with self.assertRaises(p.PreflightCancelled): p.scan(str(self.root), cancelled=lambda: True)
        with patch.object(p, 'MAX_FILES', 0), self.assertRaises(p.PreflightIncomplete): p.scan(str(self.root))
        with patch.object(p, '_capable', return_value=False), self.assertRaisesRegex(p.PreflightIncomplete, 'unsupported_platform'): p.scan(str(self.root))

    def test_swap_leaf_to_outside_symlink_is_never_read(self):
        victim = self.root / 'victim.txt'; victim.write_text('inside')
        outside = Path(self.tmp.name) / 'sentinel.txt'; outside.write_text('outside')
        orig_open = os.open
        def swap(name, flags, *args, **kwargs):
            if name == 'victim.txt' and kwargs.get('dir_fd') is not None:
                victim.unlink(); victim.symlink_to(outside)
            return orig_open(name, flags, *args, **kwargs)
        with patch.object(p, '_capable', return_value=True), patch.object(p.os, 'open', side_effect=swap), patch.object(p, '_validate', wraps=p._validate) as validate:
            result = p.scan(str(self.root))
        self.assertEqual(result['entries'][0]['reason'], 'read_error')
        validate.assert_not_called()

    def test_swap_child_directory_to_outside_symlink_does_not_scan_it(self):
        child = self.root / 'sub'; child.mkdir()
        outside = Path(self.tmp.name) / 'outside'; outside.mkdir()
        (outside / 'secret.txt').write_text('sentinel')
        original_open = os.open
        def swap(name, flags, *args, **kwargs):
            if name == 'sub' and kwargs.get('dir_fd') is not None:
                child.rmdir(); child.symlink_to(outside, target_is_directory=True)
            return original_open(name, flags, *args, **kwargs)
        with patch.object(p, '_capable', return_value=True), patch.object(p.os, 'open', side_effect=swap), patch.object(p, '_validate', wraps=p._validate) as validate:
            with self.assertRaises(p.PreflightIncomplete): p.scan(str(self.root))
        validate.assert_not_called()

    def test_symlink_and_fifo_are_not_opened_as_files(self):
        outside = Path(self.tmp.name) / 'outside.txt'; outside.write_text('secret')
        (self.root / 'link.txt').symlink_to(outside)
        os.mkfifo(self.root / 'pipe.txt')
        with patch.object(p, '_validate', wraps=p._validate) as validate:
            result = p.scan(str(self.root))
        self.assertEqual([x['reason'] for x in result['entries']], ['read_error', 'read_error'])
        validate.assert_not_called()


class PreflightJobTests(unittest.TestCase):
    def test_early_cancel_and_reuse(self):
        calls = []
        jobs = PreflightJobs(scanner=lambda *args, **kw: calls.append(args), limit=1)
        jobs.register('one', ['/private/secret'])
        with self.assertRaises(ValueError): jobs.register('two', ['/private/other'])
        jobs.cancel('one'); jobs.start('one')
        self.assertEqual(jobs.snapshot('one')['state'], 'cancelled'); self.assertEqual(calls, [])
        self.assertTrue(jobs.release('one'))
        with self.assertRaises(ValueError): jobs.register('one', ['/private/secret'])

    def test_cancel_during_scan_does_not_publish_late_success(self):
        jobs = None
        def scanner(_source, *, cancelled, progress):
            progress(1, 0)
            jobs.cancel('one')
            return {'examined':1, 'folderCount':0, 'entries':[]}
        jobs = PreflightJobs(scanner=scanner)
        jobs.register('one', ['/private/secret']); jobs.jobs['one']['state'] = 'running'
        jobs._run('one')
        result = jobs.snapshot('one')
        self.assertEqual(result['state'], 'cancelled'); self.assertIsNone(result['result']); self.assertNotIn('/private', str(result))
        self.assertTrue(jobs.release('one'))

    def test_release_running_job_retires_after_worker_exits(self):
        jobs = None
        def scanner(_source, *, cancelled, progress):
            self.assertFalse(jobs.release('one'))
            self.assertTrue(cancelled())
            raise p.PreflightCancelled()
        jobs = PreflightJobs(scanner=scanner, limit=1)
        jobs.register('one', ['/private/one']); jobs.jobs['one']['state'] = 'running'
        jobs._run('one')
        with self.assertRaises(KeyError): jobs.snapshot('one')
        jobs.register('two', ['/private/two'])
        with self.assertRaises(ValueError): jobs.register('one', ['/private/one'])

    def test_limits_apply_across_sources_during_scan(self):
        def scanner(source, *, cancelled, progress):
            count = 9000 if source == 'one' else 1001
            progress(count, 0)
            return {'examined': count, 'folderCount': 0, 'entries': []}
        jobs = PreflightJobs(scanner=scanner)
        jobs.register('one', ['one', 'two']); jobs.jobs['one']['state'] = 'running'
        jobs._run('one')
        result = jobs.snapshot('one')
        self.assertEqual(result['state'], 'failed')
        self.assertEqual(result['reason'], 'file_limit')
        self.assertEqual(result['examined'], 9000)
        self.assertIsNone(result['result'])

    def test_failure_omits_exception_and_paths(self):
        def scanner(*args, **kwargs): raise OSError('/private/secret')
        jobs=PreflightJobs(scanner=scanner); jobs.register('one',['/private/secret']); jobs.jobs['one']['state']='running'; jobs._run('one')
        result=jobs.snapshot('one'); self.assertEqual(result['state'],'failed'); self.assertEqual(result['reason'],'read_error'); self.assertNotIn('/private', str(result))


if __name__ == '__main__': unittest.main()
