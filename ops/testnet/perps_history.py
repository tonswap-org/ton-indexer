"""Route release-bound TON testnet reads. No secrets leave the origin.

inspect | markets (include charts) | isolate (Perps and fresh reads) | apply (shared worker) | revert
"""
from pathlib import Path
from hashlib import sha256
import fcntl
import json
import os
import stat
import subprocess
import sys
import tempfile

START = '        # TONSwap testnet Perps history begin\n'
END = '        # TONSwap testnet Perps history end\n'
FRESH = '/api/indexer/v1/readFresh'


def load_site(path):
    site = json.loads(Path(path).read_bytes())
    require(isinstance(site, dict) and site.get('schema') == 'tonswap-ops-site-v2', 'unknown site configuration')
    return site


def configure(site):
    global SITE, BASE, CONFIG, ORIGINAL, RELEASE, PERPS, PREFIX, HISTORY, PARENT, LOOPBACK, READER, SERVICE, CHARTS
    global READY, SYMBOLS, STANDARD, TIMING, DEPLOYMENT, T, REVISIONS, UNIT_PINS, MARKETS_SCRIPT, NODENAME, WEB_USER
    global PLATFORM_API, LEDGER, GLOBAL_ID, NETWORK
    SITE = site
    DEPLOYMENT, T = site['deployment'], site['revisions']['template']
    REVISIONS = tuple(sorted(site['revisions'].values()))
    BASE = Path(f'/etc/tonswap-{DEPLOYMENT}-r{T}')
    CONFIG = Path(site['paths']['origin'])
    ORIGINAL = site['pins']['origin']['original']
    # The template revision runs the previous release; qualified_indexer switches the ledger to site['release'].
    RELEASE = site['previous']['manifestHash']
    PERPS = site['perpsEngine']
    PREFIX = site['public']['originPrefix']
    HISTORY = '/api/indexer/v1/accounts/' + PERPS + '/original-transactions'
    PARENT = '    location ^~ ' + PREFIX + '/ {\n'
    LOOPBACK = f"127.0.0.1:{site['ports']['primary']}"
    READER = f"127.0.0.1:{site['ports']['reader']}"
    SERVICE = f'tonswap-history-{DEPLOYMENT}-r{T}'
    CHARTS = f'tonswap-market-{DEPLOYMENT}-r{T}'
    READY = Path('/run') / CHARTS
    SYMBOLS = tuple(site['markets']['pools'])
    STANDARD = site['paths']['accessLog']
    TIMING = site['paths']['timingLog']
    UNIT_PINS = {int(rev): pins for rev, pins in site['pins']['units'].items()}
    require(set(UNIT_PINS) == set(REVISIONS) and all(set(pins) == {'indexer', 'history', 'market'}
                                                     for pins in UNIT_PINS.values()), 'site pins do not cover every revision')
    MARKETS_SCRIPT = site['pins']['files']['historyMarkets']
    NODENAME, WEB_USER = site['host']['nodename'], site['users']['web']
    PLATFORM_API, LEDGER = site['units']['platformApi'], site['units']['ledger']
    NETWORK = site['network']
    GLOBAL_ID = {'testnet': -3, 'mainnet': -239}[NETWORK]


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def digest(text):
    return sha256(text.encode()).hexdigest()


def render(original, backend=None, standard=None, timing=None, reader=None, ready=None):
    """Select the first peer for the two stateless reads. Keep the original
    worker for failover. Omitting reader reproduces the previous deployment."""
    backend, standard, timing = backend or LOOPBACK, standard or STANDARD, timing or TIMING
    require(original.count(PARENT) == 1 and START not in original, 'unexpected indexer mount')
    parent = original.split(PARENT)[1].split('\n    }')[0]
    # A nested location inherits proxy headers and body limits but nginx
    # rewrite directives (the two admission checks) must be repeated.
    guards = [s.strip() for s in parent.splitlines() if s.startswith('        if (')]
    require(len(guards) == 2 and 'return 403;' in guards[0] and 'return 400;' in guards[1],
            'unexpected origin admission checks')
    require('proxy_pass http://' + backend + '/;' in parent and 'proxy_cache off;' in parent
            and 'proxy_intercept_errors off;' in parent, 'unexpected upstream')
    http = f"""# TONSwap testnet. One retry on HTTP 503 for the PerpsEngine GET only.
upstream tonswap_perps_read {{
    server {reader or backend} max_fails=0;
    server {backend} backup max_fails=0;
}}
map $request_method $tonswap_perps_peer {{
    default {backend};
    GET tonswap_perps_read;
}}
log_format tonswap_perps_timing '$msec $status "$upstream_status" "$upstream_response_time"';

"""
    # Only the exact GET may retry 503. A refused connection can fail over, and so can
    # a connection the reader never accepts (a full accept queue or a stopped process):
    # nginx counts that as 'timeout', after its own 60 s default. The POST has no
    # response retry. In particular, never set non_idempotent. The retry budget of
    # 4.1 s still keeps a slow response from being sent again.
    connect = '            proxy_connect_timeout 1s;\n' if reader else ''
    if reader:
        http = http.rstrip() + f"""
map $request_method $tonswap_fresh_peer {{
    default {backend};
    POST tonswap_perps_read;
}}

"""
    child = START + f"""        location = {PREFIX}{HISTORY} {{
            {guards[0]}
            {guards[1]}
            access_log {standard};
            access_log {timing} tonswap_perps_timing;
            proxy_pass http://$tonswap_perps_peer{HISTORY.replace(':', '%3A')}$is_args$args;
{connect}            proxy_next_upstream {'error timeout ' if reader else ''}http_503;
            proxy_next_upstream_tries 2;
            proxy_next_upstream_timeout 4100ms;
        }}
"""
    if reader:
        child += f"""        location = {PREFIX}{FRESH} {{
            {guards[0]}
            {guards[1]}
            proxy_pass http://$tonswap_fresh_peer{FRESH}$is_args$args;
{connect}            proxy_next_upstream error timeout;
            proxy_next_upstream_tries 2;
            proxy_next_upstream_timeout 4100ms;
        }}
"""
    if ready:
        require(reader and Path(ready).is_absolute(), 'missing chart reader')
        # Only the exact release markets get a readiness flag. A missing flag,
        # cold start or stopped monitor leaves the request with the ledger worker.
        for symbol in SYMBOLS:
            path = f'/api/indexer/v1/markets/spot:{symbol}-T3/candles'
            child += f"""        location = {PREFIX}{path} {{
            {guards[0]}
            {guards[1]}
            set $tonswap_chart_peer {backend};
            if (-f {ready}/{symbol}) {{ set $tonswap_chart_peer $tonswap_perps_peer; }}
            proxy_pass http://$tonswap_chart_peer{path.replace(':', '%3A')}$is_args$args;
{connect}            proxy_next_upstream error timeout;
            proxy_next_upstream_tries 2;
            proxy_next_upstream_timeout 4100ms;
        }}
"""
    return http + original.replace(PARENT, PARENT + child + END)


def versions(current):
    if digest(current) == ORIGINAL:
        return current, render(current)
    require(current.count(START) == current.count(END) == 1, 'unexpected origin version')
    _, sep, remainder = current.partition('\n\n')
    require(bool(sep), 'missing header')
    original = remainder.split(START)[0] + remainder.split(END)[1]
    require(digest(original) == ORIGINAL and current in (render(original), render(original, reader=READER),
            render(original, reader=READER, ready=READY)),
            'origin config changed')
    return original, render(original)


def run(*args):
    return subprocess.run(args, capture_output=True, check=True, timeout=30, text=True).stdout


def replace(path, before, after):
    require(path.read_text() == before, 'concurrent config change')
    with tempfile.NamedTemporaryFile('w', dir=path.parent, prefix='.' + path.name + '.', delete=False) as tmp:
        try:
            tmp.write(after)
            tmp.flush()
            os.fsync(tmp.fileno())
        except BaseException:
            os.unlink(tmp.name)
            raise
    try:
        os.replace(tmp.name, path)
    except BaseException:
        os.unlink(tmp.name)
        raise
    directory = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def revision():
    active = []
    for rev in REVISIONS:
        state = run('systemctl', 'show', f'tonswap-indexer-{DEPLOYMENT}-r{rev}.service',
                    '-p', 'ActiveState', '--value').strip()
        # A crashed revision stays 'failed' after it is stopped; it owns nothing.
        require(state in ('active', 'inactive', 'failed'), 'ledger owner is changing or unavailable')
        if state == 'active':
            active.append(rev)
    require(len(active) == 1, 'expected one active ledger owner')
    return active[0]


def verify_host(isolated=False, markets=False, rev=None):
    rev = T if rev is None else rev
    service = f'tonswap-history-{DEPLOYMENT}-r{rev}'
    charts = f'tonswap-market-{DEPLOYMENT}-r{rev}'
    base = Path(f'/etc/tonswap-{DEPLOYMENT}-r{rev}')
    primary = f'tonswap-indexer-{DEPLOYMENT}-r{rev}'
    for unit in ('nginx', primary, PLATFORM_API.removesuffix('.service'), LEDGER.removesuffix('.service')):
        run('systemctl', 'is-active', '--quiet', unit)
    if rev != T:
        require(digest(Path('/etc/systemd/system', primary + '.service').read_text()) ==
                UNIT_PINS[rev]['indexer'], 'indexer unit changed')
    manifest = json.loads((base / 'release-manifest.json').read_bytes())
    require(manifest['manifestHash'] == RELEASE and manifest['globalId'] == GLOBAL_ID
            and manifest['contracts']['PerpsEngine']['address'] == PERPS, 'wrong testnet deployment')
    info = json.loads(run('curl', '--noproxy', '*', '--max-time', '20', '-fsS',
                          'http://' + LOOPBACK + '/api/indexer/v1/service-info'))
    require(info['release']['manifestHash'] == RELEASE, 'active indexer mismatch')
    if isolated:
        run('systemctl', 'is-active', '--quiet', service)
        run('systemctl', 'is-enabled', '--quiet', service)
        require(digest(Path('/etc/systemd/system', service + '.service').read_text()) == UNIT_PINS[rev]['history'],
                'reader unit changed')
        args = ('runuser', '-u', WEB_USER, '--', 'curl', '--noproxy', '*', '--max-time',
                '10', '-fsS', '-H', 'X-TONSwap-Release: ' + RELEASE)
        fresh = json.loads(run(*args, '--json', json.dumps({'calls': [{'kind': 'account', 'address': PERPS}]}),
                               'http://' + READER + FRESH))
        require(fresh['release']['manifestHash'] == RELEASE and fresh['network'] == NETWORK
                and fresh['readContext']['source'] == 'lite', 'reader manifest mismatch')
        row, = fresh['results']
        require(row['account_state'] == 'active' and row['address'] == PERPS, 'reader account mismatch')
        page = json.loads(run(*args, '-G', '--data-urlencode', 'limit=1', '--data-urlencode',
                              'lt=' + row['last_tx_lt'], '--data-urlencode', 'hash=' + row['last_tx_hash'],
                              'http://' + READER + HISTORY.replace(':', '%3A')))
        require(len(page) == 1 and page[0]['transaction_id'] ==
                {'lt': row['last_tx_lt'], 'hash': row['last_tx_hash']}, 'reader cursor mismatch')
    if markets:
        run('systemctl', 'is-active', '--quiet', charts)
        run('systemctl', 'is-enabled', '--quiet', charts)
        require(digest((base / 'history-markets.py').read_text()) == MARKETS_SCRIPT
                and digest(Path('/etc/systemd/system', charts + '.service').read_text()) == UNIT_PINS[rev]['market'],
                'market readiness check changed')
        for symbol in SYMBOLS:
            run('runuser', '-u', WEB_USER, '--', 'test', '-f', str(READY / symbol))


def reload_config():
    run('nginx', '-t', '-q')
    run('systemctl', 'reload', 'nginx')
    run('systemctl', 'is-active', '--quiet', 'nginx')


def main(action):
    require(action in ('inspect', 'apply', 'isolate', 'markets', 'revert'), 'invalid action')
    require(os.geteuid() == 0 and os.uname().nodename == NODENAME, 'wrong host')
    os.umask(0o077)
    require(BASE.resolve(strict=True) == BASE and CONFIG.resolve(strict=True) == CONFIG, 'path changed')
    lock = os.open(BASE, os.O_DIRECTORY | os.O_RDONLY)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    st = CONFIG.stat()
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == 0
            and stat.S_IMODE(st.st_mode) == 0o600, 'unexpected config file')
    current = CONFIG.read_text()
    original, patched = versions(current)
    isolated = render(original, reader=READER)
    markets = render(original, reader=READER, ready=READY)
    require(versions(patched) == versions(isolated) == versions(markets) == (original, patched), 'reversal failed')
    desired = {'inspect': current, 'apply': patched, 'isolate': isolated, 'markets': markets, 'revert': original}[action]
    rev = revision()
    # The binary transition pins the current origin config for safe rollback.
    require(rev == T or desired == current, 'restore the template revision before changing the origin routes')
    if action != 'revert':
        verify_host(desired in (isolated, markets), desired == markets, rev)
        run('nginx', '-t', '-q')
    if current == desired and action != 'inspect':
        # A prior attempt may have stopped between replacing the file and
        # asking nginx to reload. An explicit apply or revert reconciles it.
        reload_config()
    elif current != desired:
        try:
            replace(CONFIG, current, desired)
            reload_config()
            if action != 'revert':
                verify_host(desired in (isolated, markets), desired == markets, rev)
            require(CONFIG.read_text() == desired, 'config drift')
        except BaseException:
            if CONFIG.read_text() == desired:
                replace(CONFIG, desired, current)
                reload_config()
            raise
    print(json.dumps(dict(action=action, revision=rev, active=desired != original, isolated=desired in (isolated, markets),
                          markets=desired == markets, marketsCandidate=digest(markets),
                          sha256=digest(desired), original=ORIGINAL, shared=digest(patched),
                          candidate=digest(isolated), manifest=RELEASE)))


if __name__ == '__main__':
    require(len(sys.argv) == 3, 'usage: perps_history.py SITE.json inspect|apply|isolate|markets|revert')
    configure(load_site(sys.argv[1]))
    main(sys.argv[2])
