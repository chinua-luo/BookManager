from __future__ import annotations

import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parent.parent / 'tools' / 'launch-acceptance-electron.py'
spec = importlib.util.spec_from_file_location('acceptance_electron_launcher', SCRIPT)
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class AcceptanceElectronLauncherTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name).resolve()
        self.project, self.library, self.profile = (root / x for x in ('project', 'library', 'profile'))
        for directory in (self.project, self.library, self.profile): directory.mkdir()
        self.deps = self.project / 'electron' / 'node_modules'
        self.package = self.deps / 'electron'
        self.package.mkdir(parents=True)
        self.env = {'BOOKMANAGER_PROJECT_DIR': str(self.project), 'BOOKMANAGER_DATA_HOME': str(self.library),
                    'BOOKMANAGER_ACCEPTANCE_USER_DATA': str(self.profile)}

    def resolve(self, env=None):
        return launcher.resolve_offline_electron(self.project, self.env if env is None else env, platform='darwin')

    def runtime(self):
        (self.package / 'path.txt').write_text('Electron.app/Contents/MacOS/Electron')
        app = self.package / 'dist' / 'Electron.app' / 'Contents'
        exe = app / 'MacOS' / 'Electron'
        framework = app / 'Frameworks' / 'Electron Framework.framework' / 'Versions' / 'A'
        for component in (exe, app / 'Info.plist', framework / 'Electron Framework', framework / 'Resources' / 'icudtl.dat'):
            component.parent.mkdir(parents=True, exist_ok=True)
            component.write_text('synthetic')
        exe.chmod(0o755)
        return exe, framework

    def test_missing_runtime_stops_without_install_or_execution(self):
        with mock.patch('os.execve', side_effect=AssertionError('should not execute')) as execute:
            with self.assertRaisesRegex(launcher.AcceptanceLaunchError, '不要自动下载'):
                self.resolve()
        execute.assert_not_called()
        self.assertFalse((self.package / 'dist').exists())

    def test_valid_shape_is_in_copied_dependency_tree(self):
        exe, _ = self.runtime()
        self.assertEqual(self.resolve(), exe)

    def test_launch_child_environment_clears_node_injection(self):
        exe, _ = self.runtime()
        env = {**self.env, 'NODE_PATH': '/external', 'NODE_COMPILE_CACHE': '/external/cache',
               'NODE_V8_COVERAGE': '/external/coverage'}
        with mock.patch.dict('os.environ', env, clear=True), \
             mock.patch('sys.argv', ['launcher', str(self.project)]), \
             mock.patch.object(launcher, 'resolve_offline_electron', return_value=exe), \
             mock.patch('os.execve') as execute:
            launcher.main()
        executable, args, child_env = execute.call_args.args
        self.assertEqual(executable, str(exe))
        self.assertEqual(args, [str(exe), str(self.project / 'electron')])
        for key in ('NODE_PATH', 'NODE_OPTIONS', 'NODE_COMPILE_CACHE', 'NODE_V8_COVERAGE'):
            self.assertNotIn(key, child_env)
        self.assertEqual(child_env['BOOKMANAGER_DATA_HOME'], str(self.library))
        self.assertEqual(child_env['HOME'], str(self.profile))

    def test_missing_framework_and_unsafe_marker_rejected(self):
        exe, framework = self.runtime()
        (framework / 'Resources' / 'icudtl.dat').unlink()
        with self.assertRaises(launcher.AcceptanceLaunchError): self.resolve()
        (framework / 'Resources' / 'icudtl.dat').write_text('synthetic')
        (self.package / 'path.txt').write_text('../outside')
        with self.assertRaises(launcher.AcceptanceLaunchError): self.resolve()
        (self.package / 'path.txt').write_text('Electron.app/Contents/MacOS/Electron')
        exe.unlink()
        outside = self.project.parent / 'outside'
        outside.write_text('synthetic')
        exe.symlink_to(outside)
        with self.assertRaises(launcher.AcceptanceLaunchError): self.resolve()

    def test_root_overlap_and_unsafe_environment_fail_before_launch(self):
        self.runtime()
        for key in self.env:
            with self.subTest(key=key), self.assertRaises(launcher.AcceptanceLaunchError):
                self.resolve({**self.env, key: '/'})
        for key in ('BOOKMANAGER_DATA_HOME', 'BOOKMANAGER_ACCEPTANCE_USER_DATA'):
            with self.subTest(key=key), self.assertRaises(launcher.AcceptanceLaunchError):
                self.resolve({**self.env, key: str(self.project)})
        with self.assertRaises(launcher.AcceptanceLaunchError): self.resolve({**self.env, 'ELECTRON_RUN_AS_NODE': '1'})
        for key in ('NODE_OPTIONS', 'PYTHONPATH', 'PYTHONHOME', 'BOOK_MANAGER_HOME', 'BOOKMANAGER_PYTHON'):
            with self.subTest(key=key), self.assertRaises(launcher.AcceptanceLaunchError):
                self.resolve({**self.env, key: 'unexpected'})


if __name__ == '__main__': unittest.main()
