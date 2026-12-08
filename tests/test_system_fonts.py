import unittest
from unittest.mock import patch
from bookmanager.system_fonts import font_families, resolve_font_family, localized_font_families


class SystemFontTests(unittest.TestCase):
    def test_unsupported_platform_returns_empty_list(self):
        with patch('bookmanager.system_fonts.sys.platform', 'win32'):
            self.assertEqual(font_families(), [])

    def test_unsupported_and_unlisted_names_are_rejected(self):
        with patch('bookmanager.system_fonts.sys.platform', 'win32'):
            self.assertEqual(resolve_font_family('Arial'), [])
        with patch('bookmanager.system_fonts.sys.platform', 'darwin'), patch('bookmanager.system_fonts.font_families', return_value=['Arial']):
            self.assertEqual(resolve_font_family('Not installed'), [])

    def test_installed_kai_families_resolve_to_face_names(self):
        import sys
        if sys.platform != 'darwin':
            self.skipTest('CoreText is only available on macOS')
        names = font_families()
        checked = 0
        for family in ('Kai', 'Kaiti SC', 'Kaiti TC'):
            if family in names:
                candidates = resolve_font_family(family)
                self.assertIn(family, candidates)
                self.assertGreaterEqual(len(candidates), 2)
                checked += 1
        if not checked:
            self.skipTest('Kai font families are not installed')

    def test_localized_names_are_bounded_to_known_families(self):
        import sys
        if sys.platform != 'darwin':
            self.assertEqual(localized_font_families(), {})
            return
        labels = localized_font_families()
        self.assertTrue(set(labels).issubset(set(font_families())))
        self.assertTrue(all(isinstance(label, str) and 0 < len(label) <= 256 for label in labels.values()))
        if labels.get('Kaiti SC'):
            self.assertIn('楷', labels['Kaiti SC'])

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
