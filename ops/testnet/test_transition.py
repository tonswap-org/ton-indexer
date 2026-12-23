"""Offline tests of transition.sh. A fake ssh records what would leave this machine;
the host half runs against a temporary /run with systemd-run recorded, never executed."""
from hashlib import sha256
import base64
import json
import os
from pathlib import Path, PosixPath
import pathlib
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import site_fixture

HERE = Path(__file__).resolve().parent
FAKE_SSH = r'''#!/usr/bin/env python3
import json, os, sys
log = os.environ['FAKE_SSH_LOG']
calls = sorted(os.listdir(log))
data = sys.stdin.read()
with open(os.path.join(log, f'{len(calls):02d}.json'), 'w') as out:
    json.dump({'argv': sys.argv[1:], 'stdin': data}, out)
if 'def active' in data:
    print(json.dumps({'action': os.environ['FAKE_SSH_ACTION']}))
sys.exit(int(os.environ.get('FAKE_SSH_EXIT', '0')))
'''


class TransitionScriptTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.root = Path(home.name)
        (self.root / 'bin').mkdir()
        (self.root / 'log').mkdir()
        ssh = self.root / 'bin' / 'ssh'
        ssh.write_text(FAKE_SSH)
        ssh.chmod(0o755)
        self.site = self.root / 'site.json'
        self.write_site(site_fixture.SITE)

    def write_site(self, site):
        self.site.write_text(json.dumps(site, indent=2) + '\n')

    def transition(self, *args, action=None):
        env = dict(os.environ, PATH=f'{self.root / "bin"}:{os.environ["PATH"]}', FAKE_SSH_LOG=str(self.root / 'log'),
                   FAKE_SSH_ACTION=action or (args[2] if len(args) > 2 else ''))
        return subprocess.run(['bash', str(HERE / 'transition.sh'), *args], env=env, capture_output=True, text=True, timeout=60)

    def calls(self):
        return [json.loads(p.read_text()) for p in sorted((self.root / 'log').iterdir())]

    def test_ships_script_and_site_and_follows_the_job(self):
        result = self.transition(str(self.site), 'qualified_indexer', 'switch')
        self.assertEqual(result.returncode, 0, result.stderr)
        install, follow = self.calls()
        host = site_fixture.SITE['host']['ssh']
        self.assertEqual(install['argv'][:-1], ['-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=20', host])
        command = shlex.split(install['argv'][-1])
        self.assertEqual(command[:6], ['sudo', '-n', 'python3', '-I', '-B', '-'])
        run_id, action, digest, site_digest, manifest_digest = command[6:]
        self.assertRegex(run_id, '^tonswap-' + re.escape(site_fixture.SITE['deployment']) + r'-qualified-indexer-switch-\d{8}T\d{6}Z-\d+$')
        self.assertEqual(action, 'switch')
        self.assertEqual(digest, sha256((HERE / 'qualified_indexer.py').read_bytes()).hexdigest())
        self.assertEqual(site_digest, sha256(self.site.read_bytes()).hexdigest())
        self.assertEqual(manifest_digest, 'none')
        self.assertIn(base64.b64encode((HERE / 'qualified_indexer.py').read_bytes()).decode(), install['stdin'])
        self.assertIn(base64.b64encode(self.site.read_bytes()).decode(), install['stdin'])
        compile(install['stdin'], 'install', 'exec')
        self.assertEqual(shlex.split(follow['argv'][-1])[6:], [run_id, 'switch'])
        self.assertIn('Host job ' + run_id, result.stdout)

    def test_refuses_before_any_connection(self):
        manifest = self.root / 'manifest.json'
        manifest.write_text('{}')
        binding = base64.b64encode(b'{}').decode()
        for args in (('qualified_indexer', 'deploy'), ('history_reader', 'switch'), ('other', 'inspect'),
                     ('qualified_indexer', 'stage'), ('qualified_indexer', 'stage', 'not base64!', str(manifest)),
                     ('qualified_indexer', 'stage', binding), ('qualified_indexer', 'stage', binding, str(self.root / 'absent.json')),
                     ('qualified_indexer', 'switch', binding, str(manifest)), ('perps_history', 'inspect', 'extra')):
            with self.subTest(args=args):
                result = self.transition(str(self.site), *args)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(self.calls(), [])
        for key, value in (('ssh', 'host; rm -rf /'), ('nodename', 'a b'), ('ssh', '-oProxyCommand=x')):
            with self.subTest(key=key):
                site = json.loads(json.dumps(site_fixture.SITE))
                site['host'][key] = value
                self.write_site(site)
                result = self.transition(str(self.site), 'perps_history', 'inspect')
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.calls(), [])
        site = json.loads(json.dumps(site_fixture.SITE))
        site['deployment'] = "x'$(id)"
        self.write_site(site)
        self.assertNotEqual(self.transition(str(self.site), 'perps_history', 'inspect').returncode, 0)
        self.assertEqual(self.calls(), [])

    def test_stage_passes_the_public_binding_and_ships_the_manifest(self):
        binding = base64.b64encode(b'{"binding":1}').decode()
        manifest = self.root / 'manifest.json'
        manifest.write_bytes(b'{"manifestHash": "candidate"}\n')
        result = self.transition(str(self.site), 'qualified_indexer', 'stage', binding, str(manifest))
        self.assertEqual(result.returncode, 0, result.stderr)
        install = self.calls()[0]
        command = shlex.split(install['argv'][-1])
        self.assertEqual(command[-2:], [sha256(manifest.read_bytes()).hexdigest(), binding])
        self.assertIn(base64.b64encode(manifest.read_bytes()).decode(), install['stdin'])
        # On the host the manifest becomes a file of the job, passed after the binding.
        folder, started = self.host_half(site_fixture.SITE['host']['nodename'], install=install)
        self.assertEqual((folder / 'manifest.json').read_bytes(), manifest.read_bytes())
        (job,) = started
        self.assertEqual(job[-5:], [str(folder / 'run.py'), str(folder / 'site.json'), 'stage', binding, str(folder / 'manifest.json')])
        with self.assertRaises(AssertionError):
            self.host_half(site_fixture.SITE['host']['nodename'], install=install, tamper=4)

    def follow(self, lines):
        """Run the shipped follow program on a finished job whose result holds lines."""
        self.assertEqual(self.transition(str(self.site), 'perps_history', 'inspect').returncode, 0)
        follow = self.calls()[-1]
        argv = shlex.split(follow['argv'][-1])[6:]
        run = self.root / 'run'
        (run / argv[0]).mkdir(parents=True)
        (run / argv[0] / 'result').write_text(''.join(line + '\n' for line in lines))

        class Redirected(PosixPath):
            def __new__(cls, *parts):
                path = PosixPath(*parts)
                return PosixPath(run, *path.parts[2:]) if path.parts[:2] == ('/', 'run') else path
        finished = subprocess.CompletedProcess([], 3)
        with patch.object(pathlib, 'Path', Redirected), patch.object(sys, 'argv', ['-', *argv]), \
             patch.object(subprocess, 'run', lambda args: finished), patch('builtins.print'):
            exec(compile(follow['stdin'], 'follow', 'exec'), {'__name__': '__main__'})

    def test_follow_requires_the_final_record_of_the_action(self):
        self.follow(['progress', json.dumps({'action': 'inspect', 'manifest': 'x'})])
        for lines in ([], ['progress'], [json.dumps({'action': 'inspect'}), 'Traceback'], [json.dumps({'action': 'apply'})]):
            with self.subTest(lines=lines), self.assertRaises((SystemExit, ValueError)):
                self.follow(lines)

    def host_half(self, nodename, tamper=None, install=None):
        """Run the shipped host program against a temporary /run, recording systemd-run."""
        if install is None:
            self.assertEqual(self.transition(str(self.site), 'market_reader', 'inspect').returncode, 0)
            install = self.calls()[-2]
        argv = shlex.split(install['argv'][-1])[6:]
        if tamper:
            argv[tamper] = '0' * 64
        run = self.root / 'run'
        run.mkdir(exist_ok=True)
        if (run / argv[0]).exists():
            shutil.rmtree(run / argv[0])

        class Redirected(PosixPath):
            def __new__(cls, *parts):
                path = PosixPath(*parts)
                return PosixPath(run, *path.parts[2:]) if path.parts[:2] == ('/', 'run') else path
        started = []
        with patch.object(pathlib, 'Path', Redirected), patch.object(sys, 'argv', ['-', *argv]), \
             patch.object(os, 'uname', lambda: os.uname_result(('Linux', nodename, '6', '#1', 'x86_64'))), \
             patch.object(subprocess, 'run', lambda args, check: started.append(args)), patch.object(os, 'umask'):
            exec(compile(install['stdin'], 'install', 'exec'), {'__name__': '__main__'})
        return run / argv[0], started

    def test_host_half_writes_both_files_and_starts_one_job(self):
        folder, started = self.host_half(site_fixture.SITE['host']['nodename'])
        self.assertEqual((folder / 'run.py').read_bytes(), (HERE / 'market_reader.py').read_bytes())
        self.assertEqual((folder / 'site.json').read_bytes(), self.site.read_bytes())
        (job,) = started
        self.assertEqual(job[:2], ['systemd-run', '--quiet'])
        self.assertEqual(job[-3:], [str(folder / 'run.py'), str(folder / 'site.json'), 'inspect'])

    def test_host_half_refuses_another_host_or_changed_payload(self):
        with self.assertRaises(AssertionError):
            self.host_half('another-host')
        for index in (2, 3, 4):
            with self.subTest(index=index), self.assertRaises(AssertionError):
                self.host_half(site_fixture.SITE['host']['nodename'], tamper=index)


if __name__ == '__main__':
    unittest.main()
