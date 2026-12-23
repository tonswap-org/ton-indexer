"""The origin config replacement leaves nothing behind when it fails."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import perps_history as origin
import site_fixture

site_fixture.configure(origin)


class ReplaceTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.dir = Path(home.name)
        self.config = self.dir / 'origin.conf'
        self.config.write_text('before\n')

    def test_replaces_the_whole_file(self):
        origin.replace(self.config, 'before\n', 'after\n')
        self.assertEqual(self.config.read_text(), 'after\n')
        self.assertEqual([p.name for p in self.dir.iterdir()], ['origin.conf'])

    def test_failed_rename_or_write_leaves_no_temporary_file(self):
        failures = [patch.object(os, 'replace', side_effect=OSError('rename refused')),
                    patch.object(os, 'fsync', side_effect=OSError('disk full'))]
        for failure in failures:
            with self.subTest(failure=failure.attribute), failure, self.assertRaises(OSError):
                origin.replace(self.config, 'before\n', 'after\n')
            self.assertEqual(self.config.read_text(), 'before\n')
            self.assertEqual([p.name for p in self.dir.iterdir()], ['origin.conf'])

    def test_refuses_a_concurrent_change(self):
        with self.assertRaisesRegex(RuntimeError, 'concurrent config change'):
            origin.replace(self.config, 'other\n', 'after\n')


if __name__ == '__main__':
    unittest.main()
