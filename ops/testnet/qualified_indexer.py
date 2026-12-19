"""Install and switch one release-bound testnet indexer and its read services.

Run through the release host's existing authenticated deployment channel
(transition.sh). Every host-, site- and release-specific value comes from the
site configuration (site.example.json). The ledger, proxy, firewall,
certificates, worker and platform API stay put.

Usage: qualified_indexer.py SITE.json preflight|stage|verify|switch|rollback|status [binding-base64]
"""
from pathlib import Path
from hashlib import sha256
import datetime
import fcntl
import http.client
import json
import os
import re
import runpy
import stat
import subprocess
import sys
import time

SYS = Path('/etc/systemd/system')
VERIFIER = 'verify-testnet-stage.py'
LOADER = 'tonswap-materialize-systemd-credentials.py'
PROFILE = '20-provider-egress.conf'
DIGEST = re.compile('[a-f0-9]{64}')
NAME = re.compile('[a-z0-9][a-z0-9.@_-]*')


def load_site(path):
    """The site configuration, refused unless it names every value this script uses."""
    site = json.loads(Path(path).read_bytes())
    require(isinstance(site, dict) and site.get('schema') == 'tonswap-ops-site-v1', 'unknown site configuration')
    return site


def configure(site):
    global SITE, DEPLOYMENT, T, R, C, OLD, ROLLBACK, NEW, ROOT, EDGE, EDGE_SHA, RELEASE, RELEASE_ID, STAGE_SCHEMA
    global PREVIOUS, PRIOR_BUILD, TEMPLATE_COMMIT, COMMIT, TEMPLATE_BUILD, BUILD, SQL, TREE, ROSTER, BUILD_FILE
    global CANDIDATE, RECEIPT, BINDING_SHA, PUBLISHER, TEMPLATE, READY, ADMISSION, DROP, GUARDS, WATCHED, LOOPBACK
    global LEDGER, NODENAME, LOCK, SERVICE_USER, NODE, PRIMARY_PORT, READER_PORT, NETWORK, SERVICE_ID, PUBLIC_BASE
    global PERPS, SYMBOLS, PINS, READINESS
    SITE = site
    rel, tpl, paths, units, pins = site['release'], site['template'], site['paths'], site['units'], site['pins']
    DEPLOYMENT = site['deployment']
    T, R, C = (site['revisions'][k] for k in ('template', 'rollback', 'candidate'))
    require(NAME.fullmatch(DEPLOYMENT) and len({T, R, C}) == 3 and all(type(v) is int and 0 < v < 100 for v in (T, R, C)),
            'invalid deployment or revisions')
    OLD, ROLLBACK, NEW = (Path(f'/etc/tonswap-{DEPLOYMENT}-r{rev}') for rev in (T, R, C))
    ROOT = Path(paths['releases'])
    EDGE = Path(paths['origin'])
    EDGE_SHA = pins['origin']['binarySwitch']
    RELEASE, RELEASE_ID, STAGE_SCHEMA = rel['manifestHash'], rel['releaseId'], rel['stageSchema']
    PREVIOUS, PRIOR_BUILD = rel['previousCommit'], rel['previousBuild']
    COMMIT, BUILD, SQL, TREE, ROSTER, BUILD_FILE = (rel[k] for k in ('commit', 'build', 'sql', 'tree', 'roster', 'buildFile'))
    # Filled only after both native CLI qualifications pass. No mock mode.
    CANDIDATE, RECEIPT, BINDING_SHA, PUBLISHER = (rel[k] for k in ('candidate', 'receipt', 'binding', 'publisher'))
    TEMPLATE = tpl
    TEMPLATE_COMMIT, TEMPLATE_BUILD = tpl['commit'], tpl['build']
    READY = Path('/run') / unit('market', T)[:-8]
    ADMISSION = Path(paths['admission'])
    DROP = SYS / (units['current'] + '.d') / PROFILE
    LOOPBACK, LEDGER = units['loopback'], units['ledger']
    GUARDS = ('nginx.service', units['platformApi'], LEDGER, units['current'],
              unit('history', T)[:-8] + '-loopback.service', LOOPBACK)
    WATCHED = tuple(units['watched'])
    NODENAME, LOCK = site['host']['nodename'], Path(paths['lock'])
    SERVICE_USER, NODE = site['users']['service'], paths['node']
    PRIMARY_PORT, READER_PORT = site['ports']['primary'], site['ports']['reader']
    NETWORK, SERVICE_ID, PUBLIC_BASE = site['network'], site['public']['serviceId'], site['public']['baseUrl']
    PERPS, SYMBOLS = site['perpsEngine'], tuple(site['markets']['pools'])
    # A cold indexer proves the key-block chain from its trust anchor before it has a head: about five minutes on
    # testnet. Readiness waits must cover that first start; once the trust state exists a start takes seconds.
    READINESS = site.get('readinessSeconds')
    require(type(READINESS) is int and 30 <= READINESS <= 3600, 'readinessSeconds must be 30..3600')
    for value in (RELEASE, PRIOR_BUILD, TEMPLATE_BUILD, BUILD, SQL, TREE, ROSTER, BUILD_FILE, EDGE_SHA,
                  *(tpl[k] for k in ('tree', 'buildFile', 'receipt', 'candidate'))):
        require(DIGEST.fullmatch(value), 'invalid release digest')
    named = {
        'rollbackStage': ROLLBACK/'indexer-stage.json',
        'admission': ADMISSION,
        'providerProfile': DROP,
        'verifier': OLD/VERIFIER,
        'loader': OLD/LOADER,
        'verifyRuntime': OLD/'verify-runtime.cjs',
        'historySeal': OLD/'history-seal.py',
        'historyVerify': OLD/'history-verify.cjs',
        'historyMarkets': OLD/'history-markets.py',
        'templateStage': OLD/'indexer-stage.json',
        'templateBinding': OLD/'ledger-binding.json',
    }
    files = pins['files']
    require(set(files) == set(named) and set(pins['units'][str(T)]) == {'indexer', 'history', 'market'},
            'site pins do not cover the template inputs')
    PINS = {path: files[key] for key, path in named.items()}
    PINS.update({SYS/unit(kind, T): pins['units'][str(T)][kind] for kind in ('indexer', 'history', 'market')})


def unit(kind, rev=None):
    return f'tonswap-{kind}-{DEPLOYMENT}-r{C if rev is None else rev}.service'


def other(rev):
    """The revision a switch to rev retires: the candidate and the rollback replace each other."""
    require(rev in (R, C), 'unknown revision')
    return C if rev == R else R


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def run(*args, timeout=120):
    return subprocess.run(args, check=True, capture_output=True, text=True, timeout=timeout).stdout.strip()


def system(*args):
    return run('systemctl', *args)


def check_file(p):
    s = p.lstat()
    require(p.resolve(strict=True) == p and stat.S_ISREG(s.st_mode) and s.st_uid == 0 and s.st_nlink == 1
            and not s.st_mode & 0o022, 'unsafe file ' + p.name)
    return sha256(p.read_bytes()).hexdigest()


def checked_dir(p):
    if not os.path.lexists(p):
        p.mkdir()
        p.chmod(0o755)
    s = p.lstat()
    require(stat.S_ISDIR(s.st_mode) and p.resolve(strict=True) == p and s.st_uid == 0
            and stat.S_IMODE(s.st_mode) == 0o755, 'unexpected directory ' + p.name)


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


def put(p, data):
    if not os.path.lexists(p):
        write_new(p, data)
    require(check_file(p) == sha256(data).hexdigest(), 'stage changed ' + p.name)


def replace_once(text, before, after):
    require(text.count(before) == 1, 'unrecognized source template')
    return text.replace(before, after)


def verify_artifact():
    # Use the already sealed file and symlink verifier to compare every byte.
    check = runpy.run_path(str(OLD/VERIFIER))
    check['ROOTS']['indexer'] = ROOT/COMMIT
    check['TREES']['indexer'] = TREE
    require(check['roster']('indexer') == ROSTER and check_file(ROOT/COMMIT/'dist/build-id.json') == BUILD_FILE,
            'artifact identity mismatch')
    require(json.loads((ROOT/COMMIT/'dist/build-id.json').read_bytes())['sha256'] == BUILD, 'wrong build')


def role_text(kind):
    text = (SYS/unit(kind,T)).read_text()
    if kind == 'market':
        # Reuse the existing nginx readiness path, owned by only one service.
        text = text.replace(unit('history',T), unit('history'))
    else:
        text = text.replace(TEMPLATE_COMMIT, COMMIT).replace(f'-r{T}-secrets', f'-r{C}-secrets')
        require('WorkingDirectory=' + str(ROOT/COMMIT) in text and 'Environment=EXPECTED_MANIFEST_HASH=' + RELEASE in text,
                'release settings changed')
        if kind == 'indexer':
            text = replace_once(text, '[Service]', f'Requires={LOOPBACK}\nAfter={LOOPBACK}\n[Service]')
        else:
            # Every primary must remain inaccessible while this reader warms
            # on the rollback revision and while it serves traffic during a rollback.
            current = '-/run/' + unit('indexer')[:-8] + '-secrets'
            text = replace_once(text, current, ' '.join('-/run/' + unit('indexer', rev)[:-8] + '-secrets' for rev in (C, R, T)))
            require('database-url' not in text and 'admin-token' not in text and
                    f'SocketBindAllow=ipv4:tcp:{READER_PORT}' in text, 'reader separation changed')
    text = text.replace(str(OLD)+'/', str(NEW)+'/')
    # Keep the same systemd credential source. No database secret is copied.
    if kind == 'indexer':
        text = replace_once(text, 'LoadCredential=database-url:'+str(NEW)+'/database-url',
                            'LoadCredential=database-url:'+str(OLD)+'/database-url')
    # The history role contains a second [Unit] for the provider profile.
    return replace_once(text, '[Unit]\nDescription=', '[Unit]\nConflicts=' + unit(kind,R) + ' ' + unit(kind,T) +
                        '\nAfter=' + unit(kind,R) + ' ' + unit(kind,T) + '\nDescription=')


def stage_verifier():
    text = (OLD/VERIFIER).read_text()
    for a,b in [(TEMPLATE_COMMIT, COMMIT), (TEMPLATE_BUILD, BUILD), (TEMPLATE['tree'], TREE),
                (TEMPLATE['buildFile'], BUILD_FILE), (TEMPLATE['receipt'], RECEIPT), (TEMPLATE['candidate'], CANDIDATE)]:
        text = replace_once(text, a, b)
    text = text.replace(f'{DEPLOYMENT}-r{T}', f'{DEPLOYMENT}-r{C}')
    return replace_once(text, 'def verify(k):', "def verify(k):\n assert k=='indexer'")


def require_qualification():
    require(all(re.fullmatch('[a-f0-9]{64}', s) for s in (CANDIDATE, RECEIPT, BINDING_SHA, PUBLISHER)), 'qualification pending')


def templates(binding):
    require_qualification()
    require(sha256(binding).hexdigest() == BINDING_SHA, 'binding digest changed')
    supplied = json.loads(binding)
    prior = json.loads((OLD/'ledger-binding.json').read_bytes())
    prior.update(receiptSha256=RECEIPT, candidateHash=CANDIDATE, indexerCommit=COMMIT,
                 build={'sha256': BUILD, 'sqlSha256': SQL})
    require(prior == supplied, 'release or qualification mismatch')
    files = {
        NEW/'ledger-binding.json': binding,
        NEW/'release-manifest.json': (OLD/'release-manifest.json').read_bytes(),
        NEW/VERIFIER: stage_verifier().encode(),
        NEW/LOADER: replace_once((OLD/LOADER).read_text(), unit('indexer',T)[:-8],unit('indexer')[:-8]).encode(),
        NEW/'history-markets.py': (OLD/'history-markets.py').read_bytes(),
    }
    for name in ('verify-runtime.cjs', 'history-verify.cjs'):
        files[NEW/name] = replace_once((OLD/name).read_text(), TEMPLATE_BUILD, BUILD).encode()
    for role in ('indexer','history','market'):
        files[SYS/unit(role)] = role_text(role).encode()
    pins = {str(p): sha256(data).hexdigest() for p,data in files.items()}
    pins.update({str(p): check_file(p) for p in (ADMISSION,DROP,SYS/LEDGER,
                                                 OLD/'history-loopback.py',SYS/(unit('history',T)[:-8]+'-loopback.service'))})
    seal = (OLD/'history-seal.py').read_text().replace(str(OLD), str(NEW))
    seal = seal.replace(unit('history',T)[:-8], unit('history')[:-8])
    line, = [s for s in seal.splitlines() if s.startswith('for name, h in ')]
    seal = replace_once(seal, line, f'for name, h in {pins!r}.items():')
    files[NEW/'history-seal.py'] = seal.encode()
    pins[str(NEW/'history-seal.py')] = sha256(seal.encode()).hexdigest()
    package = dict(schema=STAGE_SCHEMA,indexerCommit=COMMIT,manifestHash=RELEASE,
                   mode='indexer',files=pins,roster=ROSTER)
    files[NEW/'indexer-stage.json'] = (json.dumps(package,sort_keys=True,indent=2)+'\n').encode()
    return files


def validate_sources():
    for p,h in PINS.items():
        require(check_file(p) == h, 'pinned input changed ' + p.name)
    require(check_file(EDGE) == EDGE_SHA, 'origin routing changed')
    require(json.loads((OLD/'release-manifest.json').read_bytes())['manifestHash'] == RELEASE, 'unexpected release')
    for source in (OLD,ROLLBACK):
        for name,digest in json.loads((source/'indexer-stage.json').read_bytes())['files'].items():
            require(check_file(Path(name)) == digest,'previous stage changed')
    for kind in ('history','indexer','market'):
        require(field(unit(kind,T),'ActiveState')=='inactive' and field(unit(kind,T),'UnitFileState')=='disabled',
                'template service still in use')
    for svc in GUARDS:
        require(system('is-active',svc) == 'active', 'dependency unavailable ' + svc)


def service_run(*argv, cwd):
    return subprocess.run(['runuser','-u',SERVICE_USER,'--',*argv], cwd=cwd,
                          capture_output=True,text=True,check=True,timeout=100).stdout


def stop_seconds(value):
    m = re.fullmatch(r'(\d+)(s|sec|min)?', value)
    if value == 'infinity':
        return float('inf')
    require(m is not None, 'unrecognized TimeoutStopSec ' + value)
    return int(m.group(1)) * (60 if m.group(2) == 'min' else 1)


def runtime_settings(texts):
    """The candidate primary and reader must share chain trust state, so the reader's first start proves the
    key-block chain once and the primary adopts it instead of walking it again while the ledger is down; and their
    stop timeout must outlast a ready indexer's orderly stop (about 15 s, worker deadline 20 s, supervisor 30 s)."""
    dirs = set()
    for role in ('indexer', 'history'):
        found = re.findall(r'^Environment=.*?\bSNAPSHOT_PATH=([^\s"]+)', texts[role], re.M)
        require(len(found) == 1 and found[0].startswith('/'),
                role + ' unit keeps no chain trust state (SNAPSHOT_PATH): each start would prove the key-block chain again')
        dirs.add(os.path.dirname(found[0]))
        for value in re.findall(r'^TimeoutStopSec=(\S+)$', texts[role], re.M):
            require(stop_seconds(value) >= 35, role + ' unit stops a ready indexer too early (TimeoutStopSec=' + value + ', needs 35 s)')
    require(len(dirs) == 1, 'primary and reader keep chain trust state in different directories: '
            'the primary would prove the key-block chain again while the ledger is down')


def preflight():
    verify_artifact()
    units, texts = {}, {}
    for role in ('indexer','history','market'):
        text = texts[role] = role_text(role)
        require('Conflicts=' + unit(role,R) in text, 'simultaneous service risk')
        units[role] = sha256(text.encode()).hexdigest()
    runtime_settings(texts)
    print(json.dumps({'unitDigests': units}), flush=True)
    require('indexer' in stage_verifier(), 'failed verifier rendering')
    production = json.loads(service_run('/usr/bin/python3','-I','-B', str(ADMISSION),'indexer',cwd='/'))
    require(production['state'] == 'sealed_production_admission_verified','admission unavailable')
    # Validate the compiled identity under the same service account. No RPC or database connection.
    runner = NODE
    code = """const b=require('./dist/ledger/buildIdentity.js').authenticateLedgerBuild(process.cwd());
b.assertCurrent(); console.log(b.identity.sha256);"""
    require(service_run(runner,'-e',code,cwd=ROOT/COMMIT).strip()==BUILD,'compiled artifact rejected')


def install_or_verify(install=False, binding=None):
    require_qualification()
    if install:
        import base64
        data = base64.b64decode(binding, validate=True)
    else:
        data = (NEW/'ledger-binding.json').read_bytes()
    files = templates(data)
    if install:
        checked_dir(NEW)
        for p,content in files.items():
            put(p,content)
    for p,content in files.items():
        require(check_file(p) == sha256(content).hexdigest(), 'proposed stage changed')
    drop = SYS/(unit('indexer')+'.d')
    profile = drop/PROFILE
    if install:
        checked_dir(drop)
        if not os.path.lexists(profile):
            profile.symlink_to(DROP)
    require(profile.resolve(strict=True)==DROP and list(drop.iterdir())==[profile], 'provider profile mismatch')
    if install:
        run('systemd-analyze','verify',*[str(SYS/unit(k)) for k in ('indexer','history','market')])
        system('daemon-reload')
    for k in ('indexer','history','market'):
        require(system('show',unit(k),'-p','FragmentPath','--value')==str(SYS/unit(k)), 'unit shadowed')
        require(system('show',unit(k),'-p','DropInPaths','--value')==(str(profile) if k=='indexer' else ''), 'unit changed')
        require(system('show',unit(k),'-p','NeedDaemonReload','--value')=='no','manager configuration stale')
    result = json.loads(service_run('/usr/bin/python3','-I','-B',str(NEW/VERIFIER),'indexer',cwd=ROOT/COMMIT))
    require(result['stage']=='sealed' and result['indexer']==COMMIT and result['manifestHash']==RELEASE, 'seal failed')


def lock():
    require(__debug__ and os.geteuid()==0 and os.uname().nodename==NODENAME, 'wrong host or flags')
    os.umask(0o077)
    for path in (OLD,LOCK):
        flags=os.O_RDONLY | os.O_DIRECTORY if path==OLD else os.O_WRONLY | os.O_CREAT
        fd=os.open(path, flags|os.O_NOFOLLOW,0o600)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)



def field(service, prop):
    return system('show',service,'-p',prop,'--value')


def protected():
    return {s: (field(s,'ActiveState'),field(s,'InvocationID'))
            for s in GUARDS+WATCHED}


def wait_for(check, seconds=None):
    until = time.monotonic()+(READINESS if seconds is None else seconds)
    while True:
        try:
            result = check()
            if result:
                return result
        except (http.client.HTTPException, OSError, ValueError):
            pass
        if time.monotonic() >= until:
            raise RuntimeError('no readiness for '+check.__name__)
        time.sleep(1)


def request(port, path, body=None):
    c=http.client.HTTPConnection('127.0.0.1',port,timeout=15)
    try:
        method = 'GET' if body is None else 'POST'
        c.request(method, '/api/indexer/v1/'+path, body=None if body is None else json.dumps(body),
                  headers={'x-tonswap-release':RELEASE,'Content-Type':'application/json'})
        response=c.getresponse()
        raw=response.read()
        if response.status in (503,504):
            return None
        require(response.status==200 and response.getheader('x-tonswap-release')==RELEASE,
                'indexer status or manifest mismatch')
        return json.loads(raw)
    finally:
        c.close()


def assert_ledger(rev):
    def ledger():
        value=request(PRIMARY_PORT,'ledger/readiness')
        if not value:
            return False
        stamp=datetime.datetime.fromisoformat(value['checkedAt'].replace('Z','+00:00'))
        age=(datetime.datetime.now(datetime.timezone.utc)-stamp).total_seconds()
        require(set(value)=={'schema','ecosystem','network','chainId','serviceId','publicBaseUrl',
                            'release','build','database','checkedAt'}
                and value['schema']=='tonswap-native-ledger-readiness-v1' and value['network']==NETWORK
                and value['chainId']=='ton:'+NETWORK and value['ecosystem']=='ton'
                and value['serviceId']==SERVICE_ID
                and value['publicBaseUrl']==PUBLIC_BASE
                and value['release']=={'manifestHash':RELEASE,'releaseId':RELEASE_ID}
                and value['build']=={'sha256': BUILD if rev==C else PRIOR_BUILD, 'sqlSha256':SQL}
                and value['database']=={'manifestHash':RELEASE,'schema':'tonswap_'+RELEASE[:55]}
                and value['checkedAt']==stamp.isoformat(timespec='milliseconds').replace('+00:00','Z')
                and value['checkedAt'].endswith('Z') and -5<=age<=60, 'ledger identity, schema or timestamp changed')
        return value
    return wait_for(ledger)


def history_at(port):
    from urllib.parse import urlencode
    address = PERPS
    state=request(port,'readFresh',{'calls':[{'kind':'account','address':address}]})
    if not state:
        return False
    require(state['release']['manifestHash']==RELEASE and state['network']==NETWORK
            and state['readContext']['source']=='lite','incorrect reader release')
    row,=state['results']
    require(row['address']==address and row['account_state']=='active','unexpected engine')
    key={'lt':row['last_tx_lt'],'hash':row['last_tx_hash']}
    page=request(port,'accounts/'+address.replace(':','%3A')+'/original-transactions?'+urlencode({'limit':32,**key}))
    if page is None:
        return False
    require(1<=len(page)<=32 and page[0]['transaction_id']==key,'original page head mismatch')
    return {'block':state['readContext']['head']['seqno'],'rows':len(page)}


def reader():
    return history_at(READER_PORT)


def backup():
    # This route receives public traffic on reader failure. A healthy database
    # alone cannot demonstrate that the primary has connected to a lite peer.
    return history_at(PRIMARY_PORT)


def covered():
    return all((READY / symbol).is_file() for symbol in SYMBOLS)


def assert_process(kind,rev):
    name=unit(kind,rev)
    require(field(name,'ActiveState')=='active' and field(name,'SubState')=='running', name+' is unavailable')
    if kind!='market':
        pid=int(field(name,'MainPID'))
        require(pid>1 and Path(f'/proc/{pid}/cwd').resolve(strict=True)==ROOT/(COMMIT if rev==C else PREVIOUS),
                'running release directory mismatch')


def status():
    for kind in ('indexer','history','market'):
        for r in (R,C):
            name=unit(kind,r)
            print(json.dumps({'unit':name,'state':field(name,'ActiveState'),
                              'enabled':field(name,'UnitFileState'),'restarts':field(name,'NRestarts')}),flush=True)
    rev=C if field(unit('indexer',C),'ActiveState')=='active' else R
    for k in ('indexer','history','market'):
        assert_process(k,rev)
        require(field(unit(k,other(rev)),'ActiveState') in ('inactive','failed'), 'release overlap')
    db=assert_ledger(rev)
    print(json.dumps({'reader':wait_for(reader),'backup':wait_for(backup),'markets':wait_for(covered),'ledger':db,
                      'runningCommit':COMMIT if rev==C else PREVIOUS}),flush=True)


def persist(rev):
    names=lambda r: [unit(s,r) for s in ('history','market','indexer')]
    system('--no-reload','disable',*names(other(rev)))
    system('--no-reload','enable',*names(rev))
    system('daemon-reload')
    for name in names(rev):
        require(field(name,'UnitFileState')=='enabled', 'new service not enabled')
    for name in names(other(rev)):
        require(field(name,'UnitFileState')=='disabled','old service still enabled')


def start_reader(rev):
    # Drop coverage markers first. nginx stays on the previous ledger worker
    # for candles and can fail over an unopened reader connection.
    system('stop',unit('market',other(rev)),unit('history',other(rev)))
    if field(unit('market',rev),'ActiveState')!='active':
        require(not READY.exists(), 'unexpected prior coverage markers')
    system('start',unit('history',rev))
    system('start',unit('market',rev))
    observation=wait_for(reader)
    wait_for(covered,150)
    for kind in ('market','history'):
        assert_process(kind,rev)
    print(json.dumps({'readerReady':rev,**observation}),flush=True)


def stopped(name):
    # Stopping a crashed unit leaves it 'failed'; either way no process remains.
    return field(name,'ActiveState') in ('inactive','failed') and field(name,'MainPID')=='0'


def start_primary(rev):
    # Both workers use the same snapshot and database. Never run both.
    old=unit('indexer',other(rev))
    system('stop',old)
    require(stopped(old), 'previous ledger owner still running')
    if field(unit('indexer',rev),'ActiveState')!='active':
        require(not run('ss','-Hltn',f'sport = :{PRIMARY_PORT}'), 'ledger port still bound')
    system('start',unit('indexer',rev))
    db=assert_ledger(rev)
    assert_process('indexer',rev)
    print(json.dumps({'ledgerReady':rev,'build':db['build'],'time':db['checkedAt']}),flush=True)


def switch(rev):
    previous=other(rev)
    prior=protected()
    if rev==C:
        for k in ('indexer','history','market'):
            name=unit(k,C)
            require(stopped(name) and field(name,'UnitFileState')=='disabled', 'replacement already activated')
            if field(name,'ActiveState')=='failed':
                # A previous attempt crashed: clear its failure and start limit so this retry can start it.
                system('reset-failed',name)
                print(json.dumps({'resetFailed':name}),flush=True)
            assert_process(k,previous)
        assert_ledger(previous)
        wait_for(covered)
    if rev==R:
        # Leave the candidate reader available until the rollback ledger is ready.
        # The original reader sandbox does not cover the candidate primary.
        start_primary(R)
        start_reader(R)
        persist(R)
        status()
        require(protected()==prior,'unrelated unit changed during rollback')
        return
    changed_primary=False
    try:
        start_reader(rev)
        require(protected()==prior,'unrelated unit changed before ledger switch')
        changed_primary=True
        start_primary(rev)
        wait_for(backup)
        wait_for(reader)
        wait_for(covered)
        require(protected()==prior,'unrelated service changed during update')
        persist(rev)
        status()
    except BaseException:
        if rev==C:
            print('Readiness check failed. Restoring previous release.',flush=True)
            if changed_primary:
                start_primary(R)
            start_reader(R)
            persist(R)
            status()
        raise



def main(action, binding=None):
    require(action in ('preflight','stage','verify','switch','rollback','status'), 'unknown action')
    require((binding is not None) == (action == 'stage'), 'only stage takes the ledger binding')
    lock()
    validate_sources()
    if action in ('preflight','stage'):
        preflight()
    if action in ('stage','verify','switch'):
        install_or_verify(action=='stage', binding)
    if action in ('switch','rollback'):
        switch(C if action=='switch' else R)
    if action=='status':
        status()
    print(json.dumps({'action':action,'manifest':RELEASE,'candidateBuild':BUILD,'candidateCommit':COMMIT,
                      'deploymentReceiptSha256':RECEIPT,'publisherReceiptSha256':PUBLISHER,'time':
                      datetime.datetime.now(datetime.timezone.utc).isoformat()}),flush=True)


if __name__=='__main__':
    require(len(sys.argv) in (3, 4), 'usage: qualified_indexer.py SITE.json ACTION [binding-base64]')
    configure(load_site(sys.argv[1]))
    main(*sys.argv[2:])

