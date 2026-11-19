import tempfile
import os
import unittest
from pathlib import Path
from unittest import mock
from types import SimpleNamespace

from tools import bootstrap as b


class BootstrapTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        electron = root / 'electron'
        (electron / 'src').mkdir(parents=True)
        (electron / 'src' / 'main.js').write_text('first')
        (root / 'requirements.txt').write_text('pypdf')
        (electron / 'package.json').write_text('{}')
        (electron / 'pnpm-lock.yaml').write_text('lock')
        env = root / '.venv'
        python = env / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
        python.parent.mkdir(parents=True)
        python.touch()
        patches = {'ROOT': root, 'ELECTRON': electron, 'ENV': env,
                   'STATE': env / 'state.json', 'LOCK': root / '.lock'}
        for key, value in patches.items():
            patcher = mock.patch.object(b, key, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.calls = []
        def fake_run(args, *, cwd=root, capture=False):
            self.calls.append(args)
            if args[:2] == ['node', '--version']:
                return 'v22.12.0\n'
            if args[-1] == '--version':
                return 'Python 3.12\n'
            if '-c' in args:
                return '{"packages": [["pypdf", "6.0"]], "pypdf": true}\n'
            if 'install' in args and '--frozen-lockfile' in args:
                binary = electron / 'node_modules/.bin' / ('electron.cmd' if os.name == 'nt' else 'electron')
                binary.parent.mkdir(parents=True, exist_ok=True)
                binary.touch()
                vite = electron / 'node_modules/vite/bin/vite.js'
                vite.parent.mkdir(parents=True, exist_ok=True)
                vite.touch()
            if args[-1] == 'build':
                (electron / 'dist').mkdir(exist_ok=True)
                (electron / 'dist/index.html').write_text('built')
            return ''
        patcher = mock.patch.object(b, 'run', side_effect=fake_run)
        patcher.start(); self.addCleanup(patcher.stop)
        patcher = mock.patch.object(b.subprocess, 'run', return_value=SimpleNamespace(returncode=0))
        patcher.start(); self.addCleanup(patcher.stop)

    def count(self, word):
        return sum(word in call for call in self.calls)

    def test_reuse_force_and_input_output_invalidation(self):
        b.prepare()
        b.prepare()
        self.assertEqual(self.count('install'), 2)
        self.assertEqual(self.count('build'), 1)
        b.prepare(force=True)
        self.assertEqual(self.count('build'), 2)
        (b.ELECTRON / 'src/main.js').write_text('changed')
        b.prepare()
        self.assertEqual(self.count('build'), 3)
        (b.ELECTRON / 'dist/index.html').unlink()
        b.prepare()
        self.assertEqual(self.count('build'), 4)
        (b.ROOT / 'requirements.txt').write_text('other')
        b.prepare()
        self.assertEqual(self.count('build'), 4)
        self.assertEqual(self.count('install'), 3)

    def test_shared_renderer_module_change_rebuilds(self):
        shared = b.ELECTRON / 'user-errors.mjs'
        shared.write_text('old')
        b.prepare()
        shared.write_text('new')
        b.prepare()
        self.assertEqual(self.count('build'), 2)

    def test_dependency_change_reinstalls_and_rebuilds(self):
        b.prepare()
        (b.ELECTRON / 'pnpm-lock.yaml').write_text('new lock')
        b.prepare()
        self.assertEqual(self.count('install'), 3)
        self.assertEqual(self.count('build'), 2)

    def test_lock_does_not_remove_a_live_or_stale_owner(self):
        b.LOCK.mkdir()
        with mock.patch.object(b.time, 'sleep'):
            with self.assertRaisesRegex(RuntimeError, '锁超时'):
                b.prepare()
        self.assertTrue(b.LOCK.is_dir())
        self.assertFalse(self.calls)

    def test_failed_install_prevents_build_and_state_update(self):
        original = b.run.side_effect
        def fail(args, **kwargs):
            if '--frozen-lockfile' in args:
                raise RuntimeError('install failed')
            return original(args, **kwargs)
        b.run.side_effect = fail
        with self.assertRaisesRegex(RuntimeError, 'install failed'):
            b.prepare()
        self.assertFalse(b.STATE.exists())
        self.assertEqual(self.count('build'), 0)
        self.assertFalse(b.LOCK.exists())

    def test_failed_build_does_not_record_success(self):
        original = b.run.side_effect
        def fail(args, **kwargs):
            if args[-1] == 'build':
                raise RuntimeError('build failed')
            return original(args, **kwargs)
        b.run.side_effect = fail
        with self.assertRaisesRegex(RuntimeError, 'build failed'):
            b.prepare()
        self.assertFalse(b.STATE.exists())
        self.assertFalse(b.LOCK.exists())
