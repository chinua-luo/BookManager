import importlib.util
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / 'tools' / 'copy-acceptance-deps.py'
spec = importlib.util.spec_from_file_location('acceptance_dependency_copy', SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class DependencyCopyTest(unittest.TestCase):
    def test_independent_files_and_internal_links(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source, destination = root / 'source', root / 'copy'
            source.mkdir()
            (source / 'package').mkdir()
            (source / 'package' / 'file').write_text('original')
            (source / 'local').symlink_to('package', target_is_directory=True)
            module.copy_dependencies(source, destination)
            self.assertTrue((destination / 'local').is_symlink())
            (destination / 'local' / 'file').write_text('modified')
            self.assertEqual((source / 'package' / 'file').read_text(), 'original')
            self.assertNotEqual((source / 'package' / 'file').stat().st_ino, (destination / 'package' / 'file').stat().st_ino)

    def test_external_symlink_and_overlapping_destinations_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source, destination = root / 'source', root / 'copy'
            source.mkdir()
            (root / 'outside').mkdir()
            (source / 'bad').symlink_to(root / 'outside', target_is_directory=True)
            with self.assertRaisesRegex(ValueError, 'external link'):
                module.copy_dependencies(source, destination)
            with self.assertRaises(ValueError):
                module.copy_dependencies(source, source / 'nested')
            with self.assertRaises(FileExistsError):
                module.copy_dependencies(source, destination)
            (source / 'bad').unlink()
            (source / 'dangling').symlink_to('../../missing')
            with self.assertRaisesRegex(ValueError, 'external link'):
                module.copy_dependencies(source, root / 'another-copy')


if __name__ == '__main__':
    unittest.main()
