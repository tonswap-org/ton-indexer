"""Install a loopback-only, stateless copy of the qualified TON testnet indexer.

The ledger service stays running. No new binary, credential values, database,
public listener, proxy changes or signing capability are installed here.
"""
from hashlib import sha256
import fcntl
import json
import os
from pathlib import Path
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
    global SITE, BASE, PRIMARY, NAME, LOOP, RELEASE, ORIGIN, SHARED, VERIFY, MATERIALIZE, RULES, SEAL, PARENT
    global PROVIDER, PINS, NETWORK, VERIFY_JS, NODENAME, PRIMARY_PORT, READER_PORT, SERVICE_UID, WEB_USER
    global LEDGER, EGRESS
    SITE = site
    deployment, template = site['deployment'], site['revisions']['template']
    files, pins = site['pins']['files'], site['pins']
    BASE = Path(f'/etc/tonswap-{deployment}-r{template}')
    PRIMARY = f'tonswap-indexer-{deployment}-r{template}'
    NAME = f'tonswap-history-{deployment}-r{template}'
    LOOP = NAME + '-loopback'
    # The template revision runs the previous release; qualified_indexer switches the ledger to site['release'].
    RELEASE = site['previous']['manifestHash']
    ORIGIN = Path(site['paths']['origin'])
    SHARED = pins['origin']['shared']
    VERIFY = BASE / 'history-verify.cjs'
    MATERIALIZE = BASE / 'tonswap-materialize-systemd-credentials.py'
    RULES = BASE / 'history-loopback.py'
    SEAL = BASE / 'history-seal.py'
    PARENT = SYSTEM / (PRIMARY + '.service')
    PROVIDER = SYSTEM / (PRIMARY + '.service.d/20-provider-egress.conf')
    PINS = {
        PARENT: pins['units'][str(template)]['indexer'],
        PROVIDER: files['providerProfile'],
        MATERIALIZE: files['loader'],
        BASE / 'verify-testnet-stage.py': files['verifier'],
        Path(site['paths']['admission']): files['admission'],
    }
    NODENAME = site['host']['nodename']
    PRIMARY_PORT, READER_PORT = site['ports']['primary'], site['ports']['reader']
    SERVICE_UID, WEB_USER = site['users']['serviceUid'], site['users']['web']
    LEDGER = site['units']['ledger'].removesuffix('.service')
    EGRESS = site['units']['egress']
    require(all(type(v) is int for v in (PRIMARY_PORT, READER_PORT, SERVICE_UID, site['users']['webUid'])),
            'invalid ports or users')
    NETWORK = (NETWORK_SOURCE.replace('@TAG@', NAME)
               .replace('@WEB_TABLE@', site['firewall']['webTable'])
               .replace('@INDEXER_TABLE@', site['firewall']['indexerTable'])
               .replace('@WEB_UID@', str(site['users']['webUid']))
               .replace('@SERVICE_UID@', str(SERVICE_UID))
               .replace('@PRIMARY_PORT@', str(PRIMARY_PORT))
               .replace('@READER_PORT@', str(READER_PORT)))
    VERIFY_JS = (VERIFY_SOURCE.replace('@TEMPLATE_BUILD@', site['template']['build'])
                 .replace('@NETWORK@', site['network'])
                 .replace('@READER_PORT@', str(READER_PORT))
                 .replace('@DISK_GUARD@', site['paths']['diskGuard'].rstrip('/') + '/'))
    require('@' not in NETWORK + VERIFY_JS, 'unfilled reader template')


# Only nginx may initiate this new web route. The indexer exception permits
# replies on this socket, never new outbound connections.
NETWORK_SOURCE = r'''from pathlib import Path
import re, subprocess, sys

tag = '@TAG@'
rules = {
    '@WEB_TABLE@': 'meta skuid @WEB_UID@ oifname "lo" ip daddr 127.0.0.1 tcp dport @READER_PORT@',
    '@INDEXER_TABLE@': 'meta skuid @SERVICE_UID@ oifname "lo" ct direction reply ct state established ip saddr 127.0.0.1 ip daddr 127.0.0.1 tcp sport @READER_PORT@',
}

def nft(*args, text=None):
    return subprocess.run(['/usr/sbin/nft', *args], check=True, input=text,
                          capture_output=True, text=True, timeout=8).stdout

def reconcile(add):
    edits = []
    for table, rule in rules.items():
        listing = nft('-a', 'list', 'chain', 'inet', table, 'output')
        rows = [s.strip() for s in listing.splitlines() if tag in s]
        expected = rule + ' accept comment "' + tag + '"'
        if rows:
            if len(rows) != 1 or not re.fullmatch(re.escape(expected) + r' # handle [0-9]+', rows[0]):
                raise RuntimeError('unexpected history socket policy')
            if not add:
                edits.append(f'delete rule inet {table} output handle ' + rows[0].split()[-1])
        elif add:
            if '@PRIMARY_PORT@' not in listing or '@READER_PORT@' in listing:
                raise RuntimeError('unexpected existing loopback policy')
            edits.append(f'insert rule inet {table} output ' + expected)
    return '\n'.join(edits) + '\n' if edits else ''

if __name__ == '__main__':
    if sys.argv[1:] not in (['up'], ['down']):
        raise ValueError('history loopback action')
    up = sys.argv[1] == 'up'
    batch = reconcile(up)
    if batch:
        nft('-c', '-f', '-', text=batch)
        nft('-f', '-', text=batch)
    if reconcile(up):
        raise RuntimeError('history socket policy verification failed')
'''

VERIFY_SOURCE = """'use strict';
const assert = require('node:assert/strict');
const {isIP} = require('node:net');
const root = process.cwd();
const load = name => require(root + '/dist/' + name + '.js');
const build = load('ledger/buildIdentity').authenticateLedgerBuild(root);
build.assertCurrent();
assert.equal(build.identity.sha256, '@TEMPLATE_BUILD@');
const c = load('config/index').loadConfig();
assert.equal(process.platform, 'linux');
assert([22, 24].includes(Number(process.versions.node.split('.')[0])));
assert.equal(c.mode, 'production');
assert.equal(c.network, '@NETWORK@');
assert.equal(c.host, '127.0.0.1');
assert.equal(c.port, @READER_PORT@);
assert(c.rateLimitEnabled && c.edgeKey && c.edgeKey.length >= 32);
assert(!c.enableWriteRpc && !c.databaseUrl && !c.adminToken);
assert(!c.snapshotPath && !c.snapshotOnExit && !c.snapshotAutosaveEnabled);
const manifest = load('config/releaseManifest').readCanonicalReleaseManifest(c.releaseManifestSource, c.network);
assert.equal(manifest.runtime.manifestHash, process.env.EXPECTED_MANIFEST_HASH);
assert.equal(c.diskGuardPath, '@DISK_GUARD@' + process.env.EXPECTED_MANIFEST_HASH);
const peers = load('data/liteserverPool').loadLiteserverPool(c.liteserverPool);
assert(peers.length && peers.every(peer => isIP(peer.host)));
console.log(JSON.stringify({state:'history_reader_verified', manifest:manifest.runtime.manifestHash, peers:peers.length}));
"""

def require(ok, msg):
    if not ok:
        raise RuntimeError(msg)


def run(*args, timeout=90):
    return subprocess.run(args, check=True, timeout=timeout, capture_output=True, text=True).stdout.strip()


def digest(value):
    return sha256(value.encode()).hexdigest()


def render_unit(source, provider):
    require(digest(source) == PINS[PARENT] and digest(provider) == PINS[PROVIDER], 'unit changed')
    lines = []
    for line in source.splitlines():
        if line.startswith(('LoadCredential=database-url:', 'LoadCredential=admin-token:',
                            'Environment=INDEXER_DATABASE_URL_FILE=', 'Environment=INDEXER_ADMIN_TOKEN_FILE=',
                            'Environment=SNAPSHOT_', 'ReadWritePaths=')):
            continue
        if line == '[Service]':
            lines += [f'Requires={LOOP}.service', f'After={LOOP}.service']
        if line.startswith('Description='):
            line = 'Description=TONSwap testnet original transaction reader'
        if line.startswith('ExecStartPre=') and str(MATERIALIZE) in line:
            line = f'ExecStartPre=/usr/bin/python3 -I -B {SEAL}'
        if line.startswith('ExecStartPre=') and 'verify-runtime.cjs' in line:
            line = line.replace(str(BASE / 'verify-runtime.cjs'), str(VERIFY))
        if line.startswith(('Environment=PORT=', 'SocketBindAllow=')):
            line = line.replace(str(PRIMARY_PORT), str(READER_PORT))
        lines.append(line.replace(PRIMARY + '-secrets', NAME + '-secrets'))
    text = '\n'.join(lines) + '\n'
    require('database-url' not in text and 'admin-token' not in text
            and text.count('LoadCredential=') == 1 and 'LoadCredential=edge-key:' in text
            and text.count('ExecStartPre=') == 4 and f'SocketBindAllow=ipv4:tcp:{READER_PORT}' in text
            and f'Environment=PORT={READER_PORT}' in text and 'Environment=HOST=127.0.0.1' in text
            and 'Environment=EXPECTED_MANIFEST_HASH=' + RELEASE in text
            and 'Environment=INDEXER_ENABLE_WRITE_RPC=false' in text and str(SEAL) in text
            and str(VERIFY) in text and 'ReadWritePaths=' not in text, 'unsupported reader inputs')
    return (text + '\n[Service]\nInaccessiblePaths=-/run/' + PRIMARY + '-secrets'
            ' -/run/' + LEDGER + '\n' + provider)


def render_files():
    for path, h in PINS.items():
        require(sha256(path.read_bytes()).hexdigest() == h, 'release inputs changed')
    unit = render_unit(PARENT.read_text(), PROVIDER.read_text())
    net = f"""[Unit]
Description=TONSwap testnet history loopback routing
Requires={EGRESS} nftables.service
After={EGRESS} nftables.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/python3 -I -B {RULES} up
ExecStop=/usr/bin/python3 -I -B {RULES} down
NoNewPrivileges=yes
CapabilityBoundingSet=CAP_NET_ADMIN
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
RestrictAddressFamilies=AF_UNIX AF_NETLINK
"""
    files = {RULES: NETWORK, VERIFY: VERIFY_JS, SYSTEM / (LOOP+'.service'): net,
             SYSTEM / (NAME+'.service'): unit}
    pins = {**{str(path): h for path, h in PINS.items()},
            **{str(path): digest(data) for path, data in files.items()}}
    files[SEAL] = f"""from pathlib import Path
import hashlib, os, runpy, stat
if os.getuid() != {SERVICE_UID} or not __debug__:
    raise RuntimeError('wrong reader identity')
for name, h in {pins!r}.items():
    path = Path(name)
    st = path.stat()
    if st.st_uid != 0 or st.st_mode & 0o022 or not stat.S_ISREG(st.st_mode) or hashlib.sha256(path.read_bytes()).hexdigest() != h:
        raise RuntimeError('history reader input changed')
if Path('{SYSTEM}/{NAME}.service.d').exists():
    raise RuntimeError('unexpected history drop-in')
helper = runpy.run_path('{MATERIALIZE}')
helper['materialize']({SERVICE_UID}, ['edge-key'], '{NAME}', Path('/run/{NAME}-secrets'))
"""
    return files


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


def validate(path, text):
    st = path.lstat()
    require(path.resolve(strict=True) == path and st.st_uid == OWNER and st.st_nlink == 1
            and stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o444
            and path.read_text() == text, 'reader files changed')


def probe():
    run('systemctl', 'is-active', '--quiet', NAME)
    info = json.loads(run('runuser', '-u', WEB_USER, '--', 'curl', '--noproxy', '*',
                          '-fsS', '--max-time', '5', f'http://127.0.0.1:{READER_PORT}/api/indexer/v1/service-info'))
    require(info['release']['manifestHash'] == RELEASE, 'reader release changed')


def stop():
    # An interrupted stage may have written only some files: act on those it wrote.
    for name in (NAME, LOOP):
        if os.path.lexists(SYSTEM / (name + '.service')):
            run('systemctl', 'stop', name + '.service')
    if os.path.lexists(RULES):
        run('/usr/bin/python3', '-I', '-B', str(RULES), 'down')


def main(action):
    require(action in ('inspect', 'stage', 'enable', 'remove'), 'unknown action')
    require(os.geteuid() == 0 and os.uname().nodename == NODENAME, 'wrong host')
    os.umask(0o077)
    for path in (BASE, SYSTEM):
        require(path.resolve(strict=True) == path and path.stat().st_uid == OWNER
                and not path.stat().st_mode & 0o022, 'unexpected directory')
    lock = os.open(BASE, os.O_DIRECTORY | os.O_RDONLY)
    fcntl.flock(lock, fcntl.LOCK_NB | fcntl.LOCK_EX)
    files = render_files()
    # Files are written one at a time, each atomically: an interrupted stage leaves a subset.
    present = [p for p in files if os.path.lexists(p)]
    for p in present:
        validate(p, files[p])
    installed = len(present) == len(files)
    if action != 'inspect' and action != 'enable':
        require(sha256(ORIGIN.read_bytes()).hexdigest() == SHARED, 'restore shared origin first')
    if action == 'remove' and present:
        if os.path.lexists(SYSTEM / (NAME + '.service')):
            run('systemctl', 'disable', NAME + '.service')
        stop()
        for path in present:
            path.unlink()
        run('systemctl', 'daemon-reload')
        installed = False
    elif action in ('stage', 'enable'):
        run('systemctl', 'is-active', '--quiet', PRIMARY)
        require(json.loads((BASE / 'release-manifest.json').read_text())['manifestHash'] == RELEASE,
                'wrong manifest')
        if action == 'stage' and not installed:
            require(not run('ss', '-Hltn', f'sport = :{READER_PORT}'), 'reader socket busy')
            # The files of an interrupted stage belong to this one and go with it on failure.
            made = list(present)
            loaded = False
            try:
                for p, text in files.items():
                    if p in present:
                        continue
                    write_new(p, text)
                    made.append(p)
                    validate(p, text)
                run('systemd-analyze', 'verify', str(SYSTEM / (NAME + '.service')),
                    str(SYSTEM / (LOOP + '.service')))
                run('systemctl', 'daemon-reload')
                loaded = True
                require(not run('systemctl', 'show', NAME, '-p', 'DropInPaths', '--value'),
                        'unexpected reader overrides')
                run('systemctl', 'start', NAME)
                for attempt in range(30):
                    try:
                        probe()
                        break
                    except subprocess.CalledProcessError:
                        if attempt == 29:
                            raise
                        time.sleep(.5)
                installed = True
            except BaseException:
                if loaded:
                    stop()
                for p in made:
                    p.unlink()
                run('systemctl', 'daemon-reload')
                raise
        require(installed, 'stage the history reader first')
        probe()
        if action == 'enable':
            run('systemctl', 'enable', NAME + '.service')
            run('systemctl', 'is-enabled', '--quiet', NAME)
    print(json.dumps(dict(action=action, installed=installed, manifest=RELEASE,
                          files={str(p): digest(v) for p, v in files.items()})))


if __name__ == '__main__':
    require(len(sys.argv) == 3, 'usage: history_reader.py SITE.json inspect|stage|enable|remove')
    configure(load_site(sys.argv[1]))
    main(sys.argv[2])

