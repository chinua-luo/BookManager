from __future__ import annotations

import importlib.util
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parent.parent / 'tools' / 'build-acceptance.py'
spec = importlib.util.spec_from_file_location('acceptance_build', SCRIPT)
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


class AcceptanceBuildTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name).resolve()
        self.project = root / 'project'
        self.electron = self.project / 'electron'
        self.deps = self.electron / 'node_modules'
        (self.deps / 'vite' / 'bin').mkdir(parents=True)
        self.poison = root / 'external'
        (self.poison / 'sneaky').mkdir(parents=True)
        (self.poison / 'sneaky' / 'index.js').write_text('module.exports = true')
        self.hook = root / 'hook.cjs'
        self.injected = root / 'INJECTED'
        self.hook.write_text(f"require('fs').writeFileSync({json.dumps(str(self.injected))}, 'bad')")
        self.node = shutil.which('node')
        if not self.node: self.skipTest('Node unavailable')

    def test_scrubs_node_path_and_options_and_bypasses_pnpm_shim(self):
        vite = self.deps / 'vite' / 'bin' / 'vite.js'
        vite.write_text("""const fs = require('fs'); const Module = require('module');
let escaped = false; try { require.resolve('sneaky'); escaped = true } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e }
fs.writeFileSync('probe.json', JSON.stringify({ escaped, home: process.env.HOME,
  nodePath: process.env.NODE_PATH || null, options: process.env.NODE_OPTIONS || null,
  argv: process.argv.slice(2), globalPaths: Module.globalPaths }));
""")
        shim = self.deps / '.bin' / 'vite'
        shim.parent.mkdir()
        shim.write_text('#!/bin/sh\nexit 97\n'); shim.chmod(0o755)
        with mock.patch.dict(os.environ, {'NODE_PATH': str(self.poison), 'NODE_OPTIONS': '--require=' + str(self.hook),
                                         'HOME': str(self.poison), 'NODE_COMPILE_CACHE': str(self.poison)}):
            builder.build(self.project, node=self.node)
        data = json.loads((self.electron / 'probe.json').read_text())
        self.assertFalse(data['escaped'])
        self.assertIsNone(data['nodePath']); self.assertIsNone(data['options'])
        self.assertEqual(data['argv'], ['build'])
        self.assertTrue(Path(data['home']).is_relative_to(self.project))
        self.assertFalse(self.injected.exists())
        self.assertNotIn(str(self.poison), data['globalPaths'])
        self.assertFalse(Path(data['home']).exists())

    def test_external_vite_symlink_rejected(self):
        entry = self.deps / 'vite' / 'bin' / 'vite.js'
        external = self.poison / 'entry.js'; external.write_text('throw Error("must not run")')
        entry.symlink_to(external)
        with self.assertRaisesRegex(ValueError, 'Vite'):
            builder.build(self.project, node=self.node)

    def test_root_and_relative_project_rejected(self):
        with self.assertRaises(ValueError): builder.build(Path('/'), node=self.node)
        with self.assertRaises(ValueError): builder.build(Path('relative'), node=self.node)


if __name__ == '__main__': unittest.main()
