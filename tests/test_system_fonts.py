import unittest
from unittest.mock import patch
from bookmanager.system_fonts import font_families


class SystemFontTests(unittest.TestCase):
    def test_unsupported_platform_returns_empty_list(self):
        with patch('bookmanager.system_fonts.sys.platform', 'win32'):
            self.assertEqual(font_families(), [])

    def test_macos_returns_sorted_unique_names(self):
        import sys
        if sys.platform != 'darwin':
            self.skipTest('CoreText is only available on macOS')
        names = font_families()
        self.assertIsInstance(names, list)
        self.assertEqual(len(names), len(set(names)))
        self.assertEqual(names, sorted(names, key=str.casefold))
        self.assertTrue(all(isinstance(name, str) and 0 < len(name) <= 256 for name in names))


if __name__ == '__main__':
    unittest.main()
