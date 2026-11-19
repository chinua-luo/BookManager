import os
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[1]


class MacOSBootstrapTests(unittest.TestCase):
    def test_wrapper_checks_platform_and_delegates_arguments(self):
        source = (ROOT / 'start_macos.command').read_text(encoding='utf-8')
        self.assertIn('Darwin', source)
        self.assertIn('tools/bootstrap.py', source)
        self.assertIn('"$@"', source)

    @unittest.skipUnless(Path('/bin/bash').exists(), 'requires bash')
    def test_shell_syntax(self):
        result = subprocess.run(['/bin/bash', '-n', str(ROOT / 'start_macos.command')])
        self.assertEqual(result.returncode, 0)
