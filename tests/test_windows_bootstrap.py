from pathlib import Path
import os
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'start_windows.bat'


class WindowsBootstrapContractTests(unittest.TestCase):
    def test_wrapper_checks_python_and_delegates_arguments(self):
        source = SCRIPT.read_text(encoding='utf-8')
        self.assertIn('where py', source)
        self.assertIn('tools\\bootstrap.py', source)
        self.assertIn('%*', source)
        self.assertIn('exit /b %RESULT%', source)

    @unittest.skipUnless(os.name == 'nt', 'requires Windows cmd.exe')
    def test_invalid_option_exits_nonzero_without_installing(self):
        with tempfile.TemporaryDirectory() as temp:
            result = subprocess.run([os.environ.get('COMSPEC', 'cmd.exe'), '/d', '/c',
                                     str(SCRIPT), '--invalid'], cwd=temp,
                                    capture_output=True, text=True, timeout=15)
        self.assertNotEqual(result.returncode, 0)
