"""Readiness for the three testnet candle markets on the release-bound reader."""
from hashlib import sha256
from pathlib import Path
import fcntl
import json
import os
import stat
import subprocess
import sys
import time

SYSTEM = Path('/etc/systemd/system')
# Every file and directory this script trusts belongs to root.
OWNER = 0


def load_site(path):
    site = json.loads(Path(path).read_bytes())
    require(isinstance(site, dict) and site.get('schema') == 'tonswap-ops-site-v2', 'unknown site configuration')
    return site


def configure(site):
    global SITE, BASE, SCRIPT, NAME, READER, UNIT, ORIGIN, PREVIOUS, READY, SYMBOLS, CHECKS, SERVICE, NODENAME
    SITE = site
    deployment, template = site['deployment'], site['revisions']['template']
    BASE = Path(f'/etc/tonswap-{deployment}-r{template}')
    SCRIPT = BASE / 'history-markets.py'
    NAME = f'tonswap-market-{deployment}-r{template}'
    READER = f'tonswap-history-{deployment}-r{template}'
    UNIT = SYSTEM / (NAME + '.service')
    ORIGIN = Path(site['paths']['origin'])
    PREVIOUS = site['pins']['origin']['isolated']
    READY = Path('/run') / NAME
    markets = site['markets']
    SYMBOLS = tuple(markets['pools'])
    # The layout of the original monitor, whose file digest the release pins.
    pools = '{\n' + ',\n'.join(f"    {symbol!r}: ({address!r}, {int(decimals)},\n{' ' * (len(repr(symbol)) + 7)}{candles!r})"
                                for symbol, (address, decimals, candles) in markets['pools'].items()) + '\n}'
    CHECKS = (CHECKS_SOURCE.replace('@READY@', str(READY)).replace('@RELEASE@', site['previous']['manifestHash'])
              .replace('@THROUGH@', str(int(markets['through']))).replace('@MARKETS@', pools)
              .replace('@NETWORK@', site['network']).replace('@READER_PORT@', str(int(site['ports']['reader']))))
    SERVICE = SERVICE_SOURCE.format(NAME=NAME, READER=READER, SCRIPT=SCRIPT, WEB=site['users']['web'])
    require('@' not in CHECKS, 'unfilled market template')
    NODENAME = site['host']['nodename']


# No chart content is served by this process. The pins are the
# audit's independently checked daily candles through the configured time.
CHECKS_SOURCE = r'''from pathlib import Path
import hashlib, http.client, json, time, urllib.parse

ready = Path('@READY@')
release = '@RELEASE@'
through = @THROUGH@
markets = @MARKETS@


def query(symbol):
    pool, decimals, _ = markets[symbol]
    return dict(market_address=pool, asset_symbol=symbol, quote_symbol='T3',
                asset_decimals=decimals, quote_decimals=9, interval='1d', from_utime=1, to_utime=through)


def matches(symbol, status, manifest, data):
    if (status != 200 or manifest != release or data.get('network') != '@NETWORK@'
            or data.get('history_complete') is not True or data.get('market_key') != 'spot:' + symbol + '-T3'
            or any(data.get(k) != v for k, v in query(symbol).items())):
        return False
    rows = data.get('candles')
    return (isinstance(rows, list) and data.get('candle_count') == len(rows)
            and hashlib.sha256(json.dumps(rows, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
            == markets[symbol][2])


def check(symbol):
    client = http.client.HTTPConnection('127.0.0.1', @READER_PORT@, timeout=5)
    try:
        path = '/api/indexer/v1/markets/spot%3A' + symbol + '-T3/candles?'
        client.request('GET', path + urllib.parse.urlencode(dict(query(symbol), limit=1000)),
                       headers={'X-TONSwap-Release': release})
        r = client.getresponse()
        return matches(symbol, r.status, r.getheader('X-TONSwap-Release'), json.loads(r.read(1048576)))
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException):
        return False
    finally:
        client.close()


def refresh():
    complete = True
    for symbol in markets:
        marker = ready / symbol
        available = check(symbol)
        if not available:
            complete = False
        if available != marker.is_file():
            if available:
                marker.touch(mode=0o600, exist_ok=False)
            else:
                marker.unlink(missing_ok=True)
            print(symbol, 'ready' if available else 'warming', flush=True)
    return complete


if __name__ == '__main__':
    while True:
        time.sleep(60 if refresh() else 5)
'''
SERVICE_SOURCE = """[Unit]
Description=TONSwap testnet chart coverage check
After={READER}.service
BindsTo={READER}.service
PartOf={READER}.service
[Service]
User={WEB}
Group={WEB}
RuntimeDirectory={NAME}
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=no
UMask=0077
ExecStart=/usr/bin/python3 -I -B {SCRIPT}
Restart=on-failure
RestartSec=5
RestrictAddressFamilies=AF_INET
IPAddressDeny=any
IPAddressAllow=127.0.0.1
SocketBindDeny=any
NoNewPrivileges=yes
CapabilityBoundingSet=
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
PrivateDevices=yes
MemoryMax=64M
TasksMax=4
[Install]
WantedBy={READER}.service
"""


def run(*args):
    return subprocess.run(args, check=True, text=True, capture_output=True, timeout=45).stdout.strip()


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def write_new(path, data):
    """Create path holding data. A write killed halfway leaves only the partial sibling, which
    the next attempt replaces, never a short file at path."""
    partial = path.with_name('.' + path.name + '.partial')
    if os.path.lexists(partial):
        partial.unlink()
    fd = os.open(partial, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write(data.encode() if isinstance(data, str) else data)
            out.flush()
            os.fchmod(out.fileno(), 0o444)
            os.fsync(out.fileno())
        require(not os.path.lexists(path), 'file appeared during the stage: ' + path.name)
        os.rename(partial, path)
    except BaseException:
        partial.unlink(missing_ok=True)
        raise
    directory = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def enabled():
    try:
        run('systemctl', 'is-enabled', '--quiet', NAME + '.service')
        return True
    except subprocess.CalledProcessError:
        return False


def main(action):
    require(action in ('stage', 'inspect', 'remove'), 'invalid action')
    require(os.uname().nodename == NODENAME and os.geteuid() == 0, 'wrong host')
    os.umask(0o077)
    lock = os.open(BASE, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    files = {SCRIPT: CHECKS, UNIT: SERVICE}
    # Files are written one at a time, each atomically: an interrupted stage leaves a subset.
    present = [path for path in files if os.path.lexists(path)]
    for path, value in files.items():
        require(path.parent.resolve() == path.parent and path.parent.stat().st_uid == OWNER
                and not path.parent.stat().st_mode & 0o022, 'unexpected directory')
        if path in present:
            st = path.lstat()
            require(st.st_uid == OWNER and st.st_nlink == 1 and stat.S_ISREG(st.st_mode)
                    and stat.S_IMODE(st.st_mode) == 0o444 and path.read_text() == value, 'files changed')
    installed = len(present) == len(files)
    if action != 'inspect':
        require(sha256(ORIGIN.read_bytes()).hexdigest() == PREVIOUS, 'restore isolate policy first')
    if action == 'stage':
        run('systemctl', 'is-active', '--quiet', READER)
        # The files of an interrupted stage belong to this one and go with it on failure.
        created = [] if installed else list(present)
        # A failed stage leaves the monitor as it found it: never enabled by this attempt.
        was_enabled = installed and enabled()
        try:
            if not installed:
                require(not os.path.lexists(READY), 'unexpected marker directory')
                for path, value in files.items():
                    if path in present:
                        continue
                    write_new(path, value)
                    created.append(path)
                run('systemd-analyze', 'verify', str(UNIT))
                run('systemctl', 'daemon-reload')
            run('systemctl', 'enable', '--now', NAME + '.service')
            installed = True
            for _ in range(30):
                if all((READY / s).is_file() for s in SYMBOLS):
                    break
                time.sleep(2)
            else:
                raise RuntimeError('insufficient coverage')
        except BaseException:
            if not was_enabled and os.path.lexists(UNIT):
                run('systemctl', 'disable', '--now', NAME + '.service')
            if created:
                for path in created:
                    path.unlink()
                run('systemctl', 'daemon-reload')
            raise
    elif action == 'remove' and present:
        if UNIT in present:
            run('systemctl', 'disable', '--now', NAME + '.service')
        for path in present:
            path.unlink()
        run('systemctl', 'daemon-reload')
        installed = False
    if installed:
        run('systemctl', 'is-active', '--quiet', NAME)
        run('systemctl', 'is-enabled', '--quiet', NAME)
    print(json.dumps(dict(action=action, installed=installed,
                          ready=[s for s in SYMBOLS if (READY / s).is_file()],
                          files={str(p): sha256(data.encode()).hexdigest() for p, data in files.items()})))


if __name__ == '__main__':
    require(len(sys.argv) == 3, 'usage: market_reader.py SITE.json stage|inspect|remove')
    configure(load_site(sys.argv[1]))
    main(sys.argv[2])
