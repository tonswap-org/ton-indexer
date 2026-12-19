"""An install killed in the middle of writing a file must not block the next attempt.
The child process dies (os._exit) halfway through a write, as on SIGKILL, power loss or a
dropped SSH session; the parent then runs the same step again."""
from hashlib import sha256
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import history_reader as reader
import market_reader as market
import qualified_indexer as q
import site_fixture

site_fixture.configure(reader, market, q)
HERE = Path(__file__).resolve().parent
CHILD = r'''
import io, os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import site_fixture, {module} as m
site_fixture.configure(m)

class Dying:
    """Write half of the data, then die without any cleanup."""
    def __init__(self, f):
        self.f = f
    def write(self, data):
        self.f.write(data[:len(data) // 2])
        self.f.flush()
        os._exit(9)
    def __getattr__(self, name):
        return getattr(self.f, name)
    def __enter__(self):
        return self
    def __exit__(self, *exc):
        return self.f.__exit__(*exc)

real_open, real_fdopen = io.open, os.fdopen
io.open = lambda *a, **k: Dying(real_open(*a, **k))
os.fdopen = lambda *a, **k: Dying(real_fdopen(*a, **k))
m.{writer}(Path(sys.argv[2]), {data})
'''


def owned_by_runner(p):
    """qualified_indexer.check_file without its root-ownership rule, which a test cannot meet."""
    s = p.lstat()
    q.require(p.resolve(strict=True) == p and stat.S_ISREG(s.st_mode) and s.st_nlink == 1
              and not s.st_mode & 0o022, 'unsafe file ' + p.name)
    return sha256(p.read_bytes()).hexdigest()


class KilledWriteTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.dir = Path(home.name).resolve()

    def kill_during(self, module, writer, path, data):
        child = subprocess.run([sys.executable, '-B', '-c', CHILD.format(module=module, writer=writer, data=repr(data)),
                                str(HERE), str(path)], capture_output=True, text=True, timeout=60)
        self.assertEqual(child.returncode, 9, child.stderr)

    def test_stage_file_written_again_after_a_killed_write(self):
        path, data = self.dir / 'ledger-binding.json', b'{"binding": "' + b'x' * 4096 + b'"}'
        self.kill_during('qualified_indexer', 'put', path, data)
        with patch.object(q, 'check_file', owned_by_runner):
            q.put(path, data)
        self.assertEqual(path.read_bytes(), data)
        self.assertEqual(stat.S_IMODE(path.lstat().st_mode), 0o444)
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), [path.name])

    def test_reader_files_written_again_after_a_killed_write(self):
        for module, name in ((reader, 'history-seal.py'), (market, 'history-markets.py')):
            with self.subTest(module=module.__name__):
                path, text = self.dir / name, 'print("seal")\n' * 400
                self.kill_during(module.__name__, 'write_new', path, text)
                module.write_new(path, text)
                self.assertEqual(path.read_text(), text)
                self.assertEqual(stat.S_IMODE(path.lstat().st_mode), 0o444)
                self.assertEqual([p.name for p in self.dir.iterdir() if p.name.endswith('.partial')], [])
                with self.assertRaises(RuntimeError):
                    module.write_new(path, text)


if __name__ == '__main__':
    unittest.main()


class HostDirs:
    """The reader's host paths under a temporary root, owned by the test runner."""
    def __init__(self, case, module):
        home = tempfile.TemporaryDirectory()
        case.addCleanup(home.cleanup)
        root = Path(home.name).resolve()
        self.base, self.system = root / 'base', root / 'system'
        for d in (self.base, self.system):
            d.mkdir()
            d.chmod(0o755)
        self.origin = root / 'origin.conf'
        self.origin.write_text('origin\n')
        (self.base / 'release-manifest.json').write_text('{"manifestHash": "%s"}' % reader.RELEASE)
        self.commands = []
        case.enterContext(patch.object(module, 'OWNER', os.getuid()))
        case.enterContext(patch.object(os, 'geteuid', lambda: 0))
        case.enterContext(patch.object(os, 'uname', lambda: os.uname_result(('Linux', module.NODENAME, '6', '#1', 'x86_64'))))
        case.enterContext(patch.object(module, 'BASE', self.base))
        case.enterContext(patch.object(module, 'ORIGIN', self.origin))
        case.enterContext(patch.object(module, 'run', self.run))
        case.enterContext(patch('builtins.print'))

    def run(self, *args, **kwargs):
        self.commands.append(args)
        return ''


def seal(path, text):
    path.write_text(text)
    path.chmod(0o444)


class InterruptedReaderStageTests(unittest.TestCase):
    def setUp(self):
        self.host = HostDirs(self, reader)
        h = self.host
        self.files = {h.base / 'history-loopback.py': 'rules\n', h.base / 'history-verify.cjs': 'verify\n',
                      h.system / (reader.LOOP + '.service'): 'loop\n', h.system / (reader.NAME + '.service'): 'unit\n',
                      h.base / 'history-seal.py': 'seal\n'}
        for name, value in (('SYSTEM', h.system), ('RULES', h.base / 'history-loopback.py'),
                            ('SHARED', sha256(b'origin\n').hexdigest()), ('render_files', lambda: dict(self.files)),
                            ('probe', lambda: h.commands.append(('probe',)))):
            self.enterContext(patch.object(reader, name, value))
        # A stage killed after writing the first two files.
        for path, text in list(self.files.items())[:2]:
            seal(path, text)

    def test_remove_after_an_interrupted_stage(self):
        reader.main('remove')
        self.assertEqual([p for p in self.files if p.exists()], [])
        self.assertEqual(self.host.commands, [('/usr/bin/python3', '-I', '-B', str(self.host.base / 'history-loopback.py'), 'down'),
                                              ('systemctl', 'daemon-reload')])

    def test_stage_completes_an_interrupted_stage(self):
        reader.main('stage')
        for path, text in self.files.items():
            self.assertEqual(path.read_text(), text)
        self.assertIn(('systemctl', 'start', reader.NAME), self.host.commands)
        self.assertEqual(self.host.commands[-1], ('probe',))

    def test_failed_stage_removes_the_interrupted_files_too(self):
        def failing(*args, **kwargs):
            self.host.commands.append(args)
            if args[:2] == ('systemctl', 'start'):
                raise subprocess.CalledProcessError(1, args)
            return ''
        with patch.object(reader, 'run', failing), self.assertRaises(subprocess.CalledProcessError):
            reader.main('stage')
        self.assertEqual([p for p in self.files if p.exists()], [])


class InterruptedMarketStageTests(unittest.TestCase):
    def setUp(self):
        self.host = h = HostDirs(self, market)
        self.script, self.unit = h.base / 'history-markets.py', h.system / (market.NAME + '.service')
        self.ready = h.base / 'ready'
        for name, value in (('SCRIPT', self.script), ('UNIT', self.unit), ('READY', self.ready),
                            ('PREVIOUS', sha256(b'origin\n').hexdigest())):
            self.enterContext(patch.object(market, name, value))
        seal(self.script, market.CHECKS)

    def test_remove_after_an_interrupted_stage(self):
        market.main('remove')
        self.assertFalse(self.script.exists())
        self.assertEqual(self.host.commands, [('systemctl', 'daemon-reload')])

    def test_stage_completes_an_interrupted_stage(self):
        def enable(*args, **kwargs):
            self.host.commands.append(args)
            if 'enable' in args:
                self.ready.mkdir()
                for symbol in market.SYMBOLS:
                    (self.ready / symbol).touch()
            return ''
        with patch.object(market, 'run', enable):
            market.main('stage')
        self.assertEqual(self.unit.read_text(), market.SERVICE)
        self.assertIn(('systemctl', 'enable', '--now', market.NAME + '.service'), self.host.commands)


class FailedMarketStageTests(unittest.TestCase):
    """A stage that fails must not leave behind a monitor it enabled."""
    def setUp(self):
        self.host = h = HostDirs(self, market)
        self.script, self.unit = h.base / 'history-markets.py', h.system / (market.NAME + '.service')
        for name, value in (('SCRIPT', self.script), ('UNIT', self.unit), ('READY', h.base / 'ready'),
                            ('PREVIOUS', sha256(b'origin\n').hexdigest())):
            self.enterContext(patch.object(market, name, value))
        self.enterContext(patch.object(market.time, 'sleep', lambda s: None))
        self.enabled = False

    def run_host(self, *args, **kwargs):
        self.host.commands.append(args)
        if args[:2] == ('systemctl', 'is-enabled') and not self.enabled:
            raise subprocess.CalledProcessError(1, args)
        if args[:3] == ('systemctl', 'enable', '--now'):
            self.enabled = True
        if args[:3] == ('systemctl', 'disable', '--now'):
            self.enabled = False
        return ''

    def test_installed_but_disabled_monitor_is_disabled_again(self):
        seal(self.script, market.CHECKS)
        seal(self.unit, market.SERVICE)
        with patch.object(market, 'run', self.run_host), self.assertRaisesRegex(RuntimeError, 'insufficient coverage'):
            market.main('stage')
        self.assertFalse(self.enabled)
        self.assertTrue(self.script.exists() and self.unit.exists())

    def test_enabled_monitor_stays_enabled(self):
        seal(self.script, market.CHECKS)
        seal(self.unit, market.SERVICE)
        self.enabled = True
        with patch.object(market, 'run', self.run_host), self.assertRaisesRegex(RuntimeError, 'insufficient coverage'):
            market.main('stage')
        self.assertTrue(self.enabled)

    def test_new_install_is_removed(self):
        with patch.object(market, 'run', self.run_host), self.assertRaisesRegex(RuntimeError, 'insufficient coverage'):
            market.main('stage')
        self.assertFalse(self.enabled)
        self.assertFalse(self.script.exists() or self.unit.exists())
