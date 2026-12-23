"""Exercise the real Nginx retry policy on ephemeral loopback sockets."""
import http.client
import http.server
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import perps_history as policy
import site_fixture

site_fixture.configure(policy)

MOUNT = policy.PREFIX
HISTORY = policy.HISTORY.replace(':', '%3A')
QUERY = '?limit=32&lt=116717203000024&hash=one%2Btwo%2Fthree%3D'
ADDRESS = MOUNT + HISTORY + QUERY
HEADERS = {'X-Edge-Check': 'allowed', 'X-TONSwap-Client-IP': '192.0.2.50',
           'X-TONSwap-Release': policy.RELEASE}


class Source(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.seen.append((self.command, self.path, self.headers))
        self.server.sequence.append(self.server.label)
        self.server.bodies.append(self.rfile.read(int(self.headers.get('Content-Length', 0))))
        code = self.server.responses.pop(0) if self.server.responses else 500
        if self.path.endswith('?delay'):
            time.sleep(4.25)
        self.send_response(code)
        self.send_header('X-TONSwap-Release', self.headers.get('X-TONSwap-Release', 'missing'))
        self.send_header('Cache-Control', 'no-store')
        if code in (429, 503, 504):
            self.send_header('Retry-After', '1')
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(f'result-{code}'.encode())

    do_HEAD = do_GET
    do_POST = do_GET
    do_PUT = do_GET
    do_DELETE = do_GET
    do_OPTIONS = do_GET

    def log_message(self, *args):
        pass


def silent_port(cls):
    """A loopback port that drops connection attempts, as a reader whose accept queue is
    full or whose process is stopped. macOS drops SYNs to a bound socket that never
    listens; Linux drops SYNs to a listener whose accept queue is full."""
    silent = socket.socket()
    cls.addClassCleanup(silent.close)
    silent.bind(('127.0.0.1', 0))
    port = silent.getsockname()[1]
    if sys.platform == 'darwin':
        return port
    silent.listen(0)
    for _ in range(64):
        probe = socket.socket()
        cls.addClassCleanup(probe.close)
        probe.settimeout(.3)
        try:
            probe.connect(('127.0.0.1', port))
        except socket.timeout:
            return port
    raise RuntimeError('could not make a loopback port that drops connection attempts')


class OriginTests(unittest.TestCase):
    isolated = False
    offline = False

    @classmethod
    def setUpClass(cls):
        home = tempfile.TemporaryDirectory()
        cls.addClassCleanup(home.cleanup)
        root = Path(home.name)
        def listen(label):
            server = http.server.HTTPServer(('127.0.0.1', 0), Source)
            server.label = label
            cls.addClassCleanup(server.server_close)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            cls.addClassCleanup(thread.join)
            cls.addClassCleanup(server.shutdown)
            return server
        cls.source = source = listen('shared')
        cls.reader = listen('reader') if cls.isolated else source
        target = f'127.0.0.1:{cls.reader.server_port}' if cls.isolated else None
        if cls.offline and getattr(cls, 'blackhole', False):
            target = f'127.0.0.1:{silent_port(cls)}'
        elif cls.offline:
            # A closed port refuses on every platform. A bound socket that never
            # listens refuses on Linux but drops the SYN on macOS.
            with socket.socket() as refused:
                refused.bind(('127.0.0.1', 0))
                target = f'127.0.0.1:{refused.getsockname()[1]}'
        backend = f'127.0.0.1:{source.server_port}'
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            cls.port = sock.getsockname()[1]
        cls.timing = root / 'timing.log'
        original = f"""server {{
    listen 127.0.0.1:{cls.port};
    location ^~ {MOUNT}/ {{
        location ~ ^{MOUNT}/api/indexer/v1/(metrics|debug|snapshot)(/|$) {{
            return 404;
        }}
        if ($http_x_edge_check != "allowed") {{ return 403; }}
        if ($http_x_tonswap_client_ip = "") {{ return 400; }}
        client_max_body_size 1m;
        proxy_pass http://{backend}/;
        proxy_http_version 1.1;
        proxy_set_header X-TONSwap-Release $http_x_tonswap_release;
        proxy_set_header X-Forwarded-Client $http_x_tonswap_client_ip;
        proxy_set_header X-Edge-Check "";
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_intercept_errors off;
        add_header X-Policy inherited always;
    }}
}}
"""
        cls.original = original
        cls.ready = root / 'ready'
        cls.ready.mkdir()
        rendered = policy.render(original, backend, str(root / 'access.log'), str(cls.timing),
                                 target, cls.ready if cls.isolated else None)
        config = root / 'nginx.conf'
        config.write_text(f"""daemon off;
worker_processes 1;
pid {root}/nginx.pid;
error_log {root}/error.log;
events {{ worker_connections 64; }}
http {{
    access_log off;
    client_body_temp_path {root}/body;
    proxy_temp_path {root}/proxy;
    fastcgi_temp_path {root}/fastcgi;
    uwsgi_temp_path {root}/uwsgi;
    scgi_temp_path {root}/scgi;
{rendered}
}}
""")
        binary = shutil.which('nginx') or '/usr/sbin/nginx'
        proc = subprocess.Popen([binary, '-p', str(root), '-c', str(config), '-e', 'stderr'])

        def stop():
            # Never leave a private nginx behind, even one that ignores SIGTERM.
            proc.terminate()
            try:
                proc.wait(timeout=6)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=6)
                raise
        cls.addClassCleanup(stop)
        for _ in range(100):
            if proc.poll() is not None:
                raise RuntimeError('isolated nginx failed to start')
            try:
                with socket.create_connection(('127.0.0.1', cls.port), timeout=.2):
                    return
            except OSError:
                time.sleep(.02)
        raise RuntimeError('nginx startup timeout')

    def send(self, codes, status, count, method='GET', address=ADDRESS, headers=HEADERS, body=None, chart=False):
        self.source.responses = self.reader.responses = list(codes)
        self.source.seen = self.reader.seen = []
        self.source.sequence = self.reader.sequence = []
        self.source.bodies = self.reader.bodies = []
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=6)
        try:
            client.request(method, address, body=body, headers=headers)
            res = client.getresponse()
            data = res.read()
            self.assertEqual(res.status, status, (method, codes, self.source.seen))
            self.assertEqual(len(self.source.seen), count)
            first = self.isolated and not self.offline and (
                method == 'GET' and (address.split('?')[0] == MOUNT + HISTORY or chart) or
                method == 'POST' and address.split('?')[0] == MOUNT + policy.FRESH)
            expected = ['reader' if first and i == 0 else 'shared' for i in range(count)]
            self.assertEqual(self.source.sequence, expected)
            self.assertEqual(self.source.bodies, [body or b''] * count)
            if count:
                self.assertEqual(res.getheader('X-Policy'), 'inherited')
                self.assertEqual(res.getheader('X-TONSwap-Release'), policy.RELEASE)
                self.assertEqual(res.getheader('Cache-Control'), 'no-store')
                for verb, url, sent in self.source.seen:
                    self.assertEqual(verb, method)
                    self.assertEqual(sent.get('X-Forwarded-Client'), HEADERS['X-TONSwap-Client-IP'])
                    self.assertIsNone(sent.get('X-Edge-Check'))
                    if address == ADDRESS:
                        self.assertEqual(url, HISTORY + QUERY)
                if method != 'HEAD':
                    self.assertEqual(data, f'result-{status}'.encode())
                if status in (429, 503, 504):
                    self.assertEqual(res.getheader('Retry-After'), '1')
        finally:
            client.close()

    def test_provenance_and_recovery(self):
        self.send([503, 200], 200, 2)
        self.send([200], 200, 1)
        self.send([503, 404], 404, 2)
        self.send([503, 429], 429, 2)
        self.assertIn('"503, 200"', self.timing.read_text())
        self.assertNotIn('hash=', self.timing.read_text())

    def test_persistent_failures(self):
        for _ in range(4):
            self.send([503, 503, 200], 503, 2)
        self.send([200], 200, 1)

    def test_late_failure_stays_visible(self):
        self.send([503, 200], 503, 1, address=MOUNT + HISTORY + '?delay')

    def test_no_other_retry(self):
        for code in (400, 403, 404, 409, 429, 500, 502, 504):
            self.send([code, 200], code, 1)
        for method in ('OPTIONS', 'HEAD', 'PUT', 'POST', 'DELETE'):
            self.send([503, 200], 503, 1, method=method)
        for path in (ADDRESS.replace(policy.PERPS[2:], '12345678' * 8), MOUNT + '/api/indexer/v1/readFresh',
                     MOUNT + '/api/indexer/v1/service-info'):
            self.send([503, 200], 503, 1, address=path)

    def test_existing_rules(self):
        self.send([], 403, 0, headers={})
        self.send([], 400, 0, headers={'X-Edge-Check': 'allowed'})
        self.send([], 404, 0, address=MOUNT + '/api/indexer/v1/metrics')

    def test_roll_back_and_drift(self):
        original = self.original.replace(f'127.0.0.1:{self.source.server_port}', policy.LOOPBACK)
        with patch.object(policy, 'ORIGINAL', policy.digest(original)):
            patched = policy.render(original)
            self.assertEqual(policy.versions(original), (original, patched))
            self.assertEqual(policy.versions(patched), (original, patched))
            isolated = policy.render(original, reader=policy.READER)
            self.assertEqual(policy.versions(isolated), (original, patched))
            charts = policy.render(original, reader=policy.READER, ready=policy.READY)
            self.assertEqual(policy.versions(charts), (original, patched))
            for bad in (original + '# drift', patched + '# drift', patched.replace('tries 2', 'tries 3'),
                        isolated.replace(policy.READER, policy.READER + '1'), isolated.replace('upstream error timeout;', 'upstream http_503;'), isolated.replace('proxy_connect_timeout 1s', 'proxy_connect_timeout 60s')):
                with self.assertRaises(RuntimeError):
                    policy.versions(bad)


class IsolatedTests(OriginTests):
    isolated = True

    def test_coverage_per_market(self):
        for symbol in policy.SYMBOLS:
            marker = self.ready / symbol
            url = MOUNT + '/api/indexer/v1/markets/spot%3A' + symbol + '-T3/candles?interval=1h&limit=320'
            self.send([200], 200, 1, address=url)
            marker.touch()
            try:
                self.send([200], 200, 1, address=url, chart=True)
                self.assertEqual(self.source.seen[0][1], url[len(MOUNT):])
                self.send([200], 200, 1, method='POST', address=url)
                self.send([200], 200, 1, address=url.replace(symbol + '-T3', 'XYZ-T3'))
                self.send([503, 200], 503, 1, address=url, chart=True)
                self.send([], 403, 0, address=url, headers={})
                self.send([], 400, 0, address=url, headers={'X-Edge-Check':'allowed'})
            finally:
                marker.unlink()
            self.send([200], 200, 1, address=url)

    def test_fresh_read(self):
        path = MOUNT + policy.FRESH
        for code in (200, 400, 409, 429, 500, 502, 503, 504):
            self.send([code, 200], code, 1, method='POST', address=path, body=b'{"calls":[]}')
        self.send([], 403, 0, method='POST', address=path, headers={})
        self.send([], 400, 0, method='POST', address=path, headers={'X-Edge-Check': 'allowed'})
        self.send([200], 200, 1, method='POST', address=path + 'Extra')


class OfflineTests(unittest.TestCase):
    isolated = offline = True
    setUpClass = classmethod(OriginTests.setUpClass.__func__)
    send = OriginTests.send

    def test_refused_loopback(self):
        self.send([200], 200, 1)
        self.send([503, 200], 503, 1)
        self.send([200], 200, 1, method='POST', address=MOUNT + policy.FRESH, body=b'{"calls":[]}')


class SilentReaderTests(unittest.TestCase):
    """A reader that never answers the connection must fail over within the retry budget."""
    isolated = offline = blackhole = True
    setUpClass = classmethod(OriginTests.setUpClass.__func__)
    send = OriginTests.send

    def timed(self, *args, **kwargs):
        start = time.monotonic()
        self.send(*args, **kwargs)
        return time.monotonic() - start

    def test_fails_over_within_the_retry_budget(self):
        self.assertLess(self.timed([200], 200, 1), 4.1)
        self.assertLess(self.timed([200], 200, 1, method='POST', address=MOUNT + policy.FRESH, body=b'{"calls":[]}'), 4.1)
        marker = self.ready / policy.SYMBOLS[0]
        marker.touch()
        try:
            url = MOUNT + '/api/indexer/v1/markets/spot%3A' + policy.SYMBOLS[0] + '-T3/candles?interval=1h&limit=320'
            self.assertLess(self.timed([200], 200, 1, address=url), 4.1)
        finally:
            marker.unlink()


if __name__ == '__main__':
    unittest.main(verbosity=2)
