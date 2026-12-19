"""Offline release guard tests. Never contact a host, database or chain."""
import datetime
from hashlib import sha256
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import qualified_indexer as q
import market_reader as market
import perps_history as origin
import site_fixture

site_fixture.configure(q, origin, market)


class AdmissionTests(unittest.TestCase):
    def sample(self, rev=None, age=0):
        rev = q.C if rev is None else rev
        run = q.RUNS[rev]
        now = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=age)
        return dict(schema='tonswap-native-ledger-readiness-v1', ecosystem='ton', network=q.NETWORK,
                    chainId='ton:' + q.NETWORK, serviceId=q.SERVICE_ID,
                    publicBaseUrl=q.PUBLIC_BASE,
                    release=dict(manifestHash=run['manifestHash'], releaseId=run['releaseId']),
                    build=dict(sha256=run['build'], sqlSha256=run['sql']),
                    database=dict(manifestHash=run['manifestHash'], schema='tonswap_' + run['manifestHash'][:55]),
                    checkedAt=now.isoformat(timespec='milliseconds').replace('+00:00', 'Z'))

    def test_readiness_pins_both_revisions(self):
        for rev in (q.R, q.C):
            row = self.sample(rev)
            with patch.object(q, 'request', return_value=row) as request:
                self.assertEqual(q.assert_ledger(rev), row)
                # Asked with the revision's own release header.
                self.assertEqual(request.call_args.args, (q.PRIMARY_PORT, 'ledger/readiness', q.RUNS[rev]['manifestHash']))
                with self.assertRaises(RuntimeError):
                    q.assert_ledger(q.other(rev))

    def test_rejects_unrelated_or_stale_readiness(self):
        row = self.sample()
        for bad in [dict(row, schema='other'), dict(row, network='mainnet'), dict(row, extra=1),
                    dict(row, serviceId='localhost'), dict(row, publicBaseUrl='https://example.org'),
                    dict(row, release=dict(row['release'], releaseId='other')),
                    dict(row, build=dict(row['build'], sqlSha256='0' * 64)),
                    dict(row, database=dict(row['database'], schema='tonswap_' + q.RELEASE[:56])),
                    self.sample(age=62), self.sample(age=-12)]:
            with self.subTest(row=bad), patch.object(q, 'request', return_value=bad):
                with self.assertRaises(RuntimeError):
                    q.assert_ledger(q.C)

    def test_stage_requires_receipts_and_exact_payload(self):
        for key in ('CANDIDATE', 'PUBLISHER', 'RECEIPT', 'BINDING_SHA'):
            with self.subTest(key=key), patch.object(q, key, 'pending'):
                with self.assertRaisesRegex(RuntimeError, 'qualification pending'):
                    q.require_qualification()
        with patch.multiple(q, CANDIDATE='4'*64, PUBLISHER='1'*64, RECEIPT='2'*64, BINDING_SHA='3'*64):
            with self.assertRaisesRegex(RuntimeError, 'binding digest changed'):
                q.templates(b'{}', b'{}')

    def test_one_owner_required(self):
        first, second, third = origin.REVISIONS
        for states,rev in [(('active','inactive','inactive'),first), (('inactive','active','inactive'),second),
                           (('inactive','inactive','active'),third), (('active','active','inactive'),0),
                           (('inactive','active','failed'),second), (('failed','inactive','active'),third),
                           (('failed','failed','inactive'),0),
                           (('inactive','inactive','inactive'),0), (('deactivating','inactive','active'),0)]:
            with self.subTest(states=states), patch.object(origin,'run',side_effect=states):
                if rev:
                    self.assertEqual(origin.revision(),rev)
                else:
                    with self.assertRaises(RuntimeError):
                        origin.revision()

    def test_reader_cannot_access_either_database_credential(self):
        sample = (f'[Unit]\nDescription=History\n[Service]\nWorkingDirectory={q.ROOT/q.TEMPLATE_COMMIT}\n'
                  f'Environment=EXPECTED_MANIFEST_HASH={q.PREVIOUS_RELEASE}\nSocketBindAllow=ipv4:tcp:{q.READER_PORT}\n'
                  f'InaccessiblePaths=-/run/{q.unit("indexer",q.T)[:-8]}-secrets\n')
        with patch.object(q.Path, 'read_text', return_value=sample):
            unit = q.role_text('history')
            self.assertIn('Conflicts=' + q.unit('history',q.R), unit)
            for rev in (q.T,q.R,q.C):
                self.assertIn('-/run/' + q.unit('indexer',rev)[:-8] + '-secrets',unit)
        with patch.object(q.Path, 'read_text', return_value=sample + 'LoadCredential=database-url:input\n'):
            with self.assertRaises(RuntimeError):
                q.role_text('history')


def head(rev):
    run = q.RUNS[rev]
    return {'release':{'manifestHash':run['manifestHash']},'network':'testnet',
            'readContext':{'source':'lite','head':{'seqno':123}},
            'results':[{'address':run['perps'],'account_state':'active','last_tx_lt':'15','last_tx_hash':'abc'}]}


class BackupTests(unittest.TestCase):
    def test_primary_must_serve_its_own_head_and_history(self):
        page=[{'transaction_id':{'lt':'15','hash':'abc'}}]
        for rev in (q.R, q.C):
            for check,port in [(q.backup,q.PRIMARY_PORT),(q.reader,q.READER_PORT)]:
                with self.subTest(port=port, rev=rev), patch.object(q,'request',side_effect=[head(rev),page]) as req:
                    self.assertEqual(check(rev),{'block':123,'rows':1})
                    self.assertEqual([item.args[0] for item in req.call_args_list],[port,port])
                    self.assertEqual([item.args[2] for item in req.call_args_list],[q.RUNS[rev]['manifestHash']]*2)
                    self.assertIn(q.RUNS[rev]['perps'].replace(':','%3A'),req.call_args_list[1].args[1])
                    self.assertIn('lt=15&hash=abc',req.call_args_list[1].args[1])
        # The other release's engine or release is refused.
        for rev in (q.R, q.C):
            with patch.object(q,'request',side_effect=[head(q.other(rev)),page]), self.assertRaises(RuntimeError):
                q.backup(rev)

    def test_cold_backup_is_not_ready(self):
        with patch.object(q,'request',side_effect=[head(q.C),None]):
            self.assertFalse(q.backup(q.C))

    def test_different_cursor_stops_switch(self):
        with patch.object(q,'request',side_effect=[head(q.C),[{'transaction_id':{'lt':'14','hash':'abc'}}]]):
            with self.assertRaisesRegex(RuntimeError,'head mismatch'):
                q.backup(q.C)


class TransitionTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.failure = None
        def call(name):
            def action(*args):
                self.events.append((name,*args))
                if self.failure == (name,*args):
                    self.failure = None
                    raise RuntimeError('simulated transition failure')
                return True
            return action
        for name in ('start_primary','start_reader','persist','status','assert_ledger','assert_process','covered','reader','backup'):
            self.enterContext(patch.object(q,name,side_effect=call(name)))
        self.enterContext(patch.object(q, 'protected', return_value={'nginx':'same'}))
        self.enterContext(patch.object(q, 'field', side_effect=lambda name,k:
                                       {'ActiveState': 'inactive', 'MainPID': '0'}.get(k, 'disabled')))

    def changes(self):
        return [e for e in self.events if e[0] in ('start_reader','start_primary','persist')]

    def test_warm_reader_before_ledger_and_enable_last(self):
        C, R = q.C, q.R
        q.switch(C)
        self.assertEqual(self.changes(), [('start_reader',C),('start_primary',C),('persist',C)])
        self.assertLess(self.events.index(('assert_ledger',R)),self.events.index(('start_reader',C)))
        self.assertLess(self.events.index(('covered',R)),self.events.index(('start_reader',C)))
        self.assertLess(self.events.index(('reader',C)),self.events.index(('persist',C)))
        self.assertLess(self.events.index(('start_primary',C)), self.events.index(('backup',C)))
        self.assertLess(self.events.index(('backup',C)), self.events.index(('persist',C)))

    def test_failed_warmup_leaves_primary_alone(self):
        C, R = q.C, q.R
        self.failure = ('start_reader',C)
        with self.assertRaisesRegex(RuntimeError, 'simulated'):
            q.switch(C)
        self.assertEqual(self.changes(), [('start_reader',C),('start_reader',R),('persist',R)])

    def test_restore_primary_before_readers_on_failure(self):
        C, R = q.C, q.R
        for failure in [('start_primary',C), ('backup',C), ('reader',C), ('persist',C), ('status',)]:
            self.events.clear()
            self.failure = failure
            with self.subTest(failure=failure), self.assertRaisesRegex(RuntimeError, 'simulated'):
                q.switch(C)
            self.assertEqual(self.changes()[-3:], [('start_primary',R),('start_reader',R),('persist',R)])

    def test_manual_rollback(self):
        q.switch(q.R)
        self.assertEqual(self.changes(), [('start_primary',q.R),('start_reader',q.R),('persist',q.R)])

    def test_never_start_second_writer_on_bound_port(self):
        with patch.object(q,'system') as system, patch.object(q,'run',return_value='LISTEN'), \
             patch.object(q,'field',side_effect=['inactive','0','inactive']):
            with self.assertRaisesRegex(RuntimeError,'still bound'):
                start_primary(q.C)
            system.assert_called_once_with('stop',q.unit('indexer',q.R))


class FakeSystemd:
    """Units, their enablement and systemd's rule that stopping a failed unit leaves it failed."""
    def __init__(self, crash=()):
        self.crash, self.commands, self.clock, self.asked, self.schemas = set(crash), [], 0.0, [], set()
        self.units = {q.unit(k, r): ['active' if r == q.R else 'inactive', 'enabled' if r == q.R else 'disabled']
                      for k in ('indexer', 'history', 'market') for r in (q.T, q.R, q.C)}

    def system(self, *args):
        self.commands.append(args)
        verb, *names = [a for a in args if not a.startswith('--')]
        if verb == 'show':
            state, enabled = self.units[names[0]]
            return {'ActiveState': state, 'UnitFileState': enabled, 'SubState': 'running' if state == 'active' else 'dead',
                    'MainPID': '4242' if state == 'active' else '0', 'InvocationID': names[0], 'NRestarts': '0'}[names[2]]
        for name in names:
            if verb == 'start':
                self.units[name][0] = 'failed' if name in self.crash else 'active'
            elif verb == 'stop' and self.units[name][0] != 'failed':
                self.units[name][0] = 'inactive'
            elif verb == 'reset-failed' and self.units[name][0] == 'failed':
                self.units[name][0] = 'inactive'
            elif verb in ('enable', 'disable'):
                self.units[name][1] = verb + 'd'
        return ''

    def owner(self, kind='indexer'):
        live = [r for r in (q.R, q.C) if self.units[q.unit(kind, r)][0] == 'active']
        return live[0] if len(live) == 1 else None

    def request(self, port, path, release, body=None):
        """What the process on that port answers: nothing while none runs, 409 to another release's header
        (which request() turns into a refusal), else its own release's ledger, schema and engine."""
        rev = self.owner('indexer' if port == q.PRIMARY_PORT else 'history')
        if rev is None:
            return None
        run = q.RUNS[rev]
        self.asked.append((port, path.split('?')[0], release))
        q.require(release == run['manifestHash'], 'indexer status or manifest mismatch')
        if path == 'ledger/readiness':
            self.schemas.add(AdmissionTests.sample(None, rev)['database']['schema'])
            return AdmissionTests.sample(None, rev)
        if path == 'readFresh':
            return {'release': {'manifestHash': run['manifestHash']}, 'network': q.NETWORK,
                    'readContext': {'source': 'lite', 'head': {'seqno': 9}},
                    'results': [{'address': run['perps'], 'account_state': 'active', 'last_tx_lt': '15', 'last_tx_hash': 'h'}]}
        return [{'transaction_id': {'lt': '15', 'hash': 'h'}}]

    def tick(self):
        self.clock += 1
        return self.clock


class FailedCandidateTests(unittest.TestCase):
    """A candidate primary that crashes stays 'failed' after systemctl stop."""
    def setUp(self):
        self.host = FakeSystemd(crash={q.unit('indexer', q.C)})
        for name, value in (('system', self.host.system), ('run', lambda *a, **k: ''), ('request', self.host.request),
                            ('covered', lambda rev: True), ('protected', lambda: {'nginx': 'same'}),
                            ('assert_process', lambda kind, rev: q.require(self.host.units[q.unit(kind, rev)][0] == 'active', 'down'))):
            self.enterContext(patch.object(q, name, value))
        self.enterContext(patch.object(q.time, 'sleep', lambda s: None))
        self.enterContext(patch.object(q.time, 'monotonic', self.host.tick))
        self.enterContext(patch('builtins.print'))

    def test_rollback_after_a_crashed_candidate_restores_the_ledger_owner(self):
        with self.assertRaisesRegex(RuntimeError, 'no readiness'):
            q.switch(q.C)
        self.assertEqual(self.host.owner(), q.R)
        for kind in ('indexer', 'history', 'market'):
            self.assertEqual(self.host.units[q.unit(kind, q.R)], ['active', 'enabled'])
            self.assertIn(self.host.units[q.unit(kind, q.C)], (['inactive', 'disabled'], ['failed', 'disabled']))

    def test_switch_can_be_retried_after_a_failed_attempt(self):
        with self.assertRaises(RuntimeError):
            q.switch(q.C)
        self.host.crash.clear()
        q.switch(q.C)
        self.assertEqual(self.host.owner(), q.C)
        for kind in ('indexer', 'history', 'market'):
            self.assertEqual(self.host.units[q.unit(kind, q.C)], ['active', 'enabled'])
            self.assertEqual(self.host.units[q.unit(kind, q.R)][1], 'disabled')


start_primary=q.start_primary
if __name__ == '__main__':
    unittest.main()


class RolloutSettingsTests(unittest.TestCase):
    """The fixed indexer proves the key-block chain on its first start (about five minutes on testnet)."""

    def unit(self, snapshot='/var/lib/tonswap/snapshot/ledger.json', stop=None):
        text = '[Service]\nEnvironment=NODE_ENV=production SNAPSHOT_PATH=' + snapshot + '\n' if snapshot else '[Service]\n'
        return text + ('TimeoutStopSec=' + stop + '\n' if stop else '')

    def test_first_start_waits_for_the_configured_budget(self):
        clock = [0.0]
        def sleep(seconds):
            clock[0] += seconds
        ready = lambda: clock[0] >= 357
        with patch.object(q.time, 'monotonic', side_effect=lambda: clock[0]), patch.object(q.time, 'sleep', side_effect=sleep):
            self.assertTrue(q.wait_for(ready))
        self.assertEqual(q.READINESS, 600)
        bad = dict(site_fixture.SITE)
        for value in (None, 10, 3601, '600', 600.0):
            with self.subTest(value=value), self.assertRaisesRegex(RuntimeError, 'readinessSeconds'):
                q.configure({k: v for k, v in bad.items() if k != 'readinessSeconds'} if value is None else dict(bad, readinessSeconds=value))
        q.configure(site_fixture.SITE)

    def test_primary_keeps_trust_state_and_the_reader_stays_stateless(self):
        # The reader as history_reader renders it: no snapshot path (its verifier refuses one) and nothing writable.
        q.runtime_settings({'indexer': self.unit(), 'history': self.unit(None), 'market': ''})
        for indexer, message in [(self.unit(None), 'indexer unit keeps no chain trust state'),
                                 (self.unit('relative/ledger.json'), 'indexer unit keeps no chain trust state')]:
            with self.subTest(indexer=indexer), self.assertRaisesRegex(RuntimeError, message):
                q.runtime_settings({'indexer': indexer, 'history': self.unit(None), 'market': ''})

    def test_stop_timeout_outlasts_an_orderly_stop(self):
        for stop in ('35', '90s', '2min', 'infinity'):
            q.runtime_settings({'indexer': self.unit(stop=stop), 'history': self.unit(), 'market': ''})
        for stop, message in (('20', 'too early'), ('34s', 'too early'), ('1h', 'unrecognized')):
            with self.subTest(stop=stop), self.assertRaisesRegex(RuntimeError, message):
                q.runtime_settings({'indexer': self.unit(), 'history': self.unit(stop=stop), 'market': ''})

    def test_preflight_applies_the_runtime_checks(self):
        with patch.multiple(q, verify_artifact=lambda: None, stage_verifier=lambda: 'indexer',
                            role_text=lambda role: 'Conflicts=' + q.unit(role, q.R) + '\n' + self.unit(None)):
            with self.assertRaisesRegex(RuntimeError, 'indexer unit keeps no chain trust state'):
                q.preflight()
        # A stateless reader passes the runtime checks; preflight goes on to the admission check.
        with patch.multiple(q, verify_artifact=lambda: None, stage_verifier=lambda: 'indexer',
                            service_run=lambda *a, **k: '{"state": "refused"}',
                            role_text=lambda role: 'Conflicts=' + q.unit(role, q.R) + '\n' + (self.unit() if role == 'indexer' else self.unit(None))), \
                patch('builtins.print'):
            with self.assertRaisesRegex(RuntimeError, 'admission unavailable'):
                q.preflight()


def candidate_site(**release):
    site = json.loads(json.dumps(site_fixture.SITE))
    site['release'].update(release)
    return site


class NewManifestTests(unittest.TestCase):
    """A switch moves the ledger to the candidate's manifest: its own schema, header, engine and markets, while the
    previous release's stay as they were for a rollback."""

    def tearDown(self):
        q.configure(site_fixture.SITE)

    def test_same_manifest_is_refused(self):
        with self.assertRaisesRegex(RuntimeError, 'previous release manifest'):
            q.configure(candidate_site(manifestHash=site_fixture.SITE['previous']['manifestHash']))

    def test_each_revision_runs_its_own_release(self):
        prev, rel = site_fixture.SITE['previous'], site_fixture.SITE['release']
        self.assertEqual(q.RUNS[q.R], dict(manifestHash=prev['manifestHash'], releaseId=prev['releaseId'], commit=prev['commit'],
                                           build=prev['build'], sql=prev['sql'], perps=site_fixture.SITE['perpsEngine'],
                                           symbols=tuple(site_fixture.SITE['markets']['pools'])))
        self.assertEqual(q.RUNS[q.C], dict(manifestHash=rel['manifestHash'], releaseId=rel['releaseId'], commit=rel['commit'],
                                           build=rel['build'], sql=rel['sql'], perps=rel['perpsEngine'], symbols=tuple(rel['markets']['pools'])))
        self.assertNotEqual(q.schema(q.RUNS[q.R]['manifestHash']), q.schema(q.RUNS[q.C]['manifestHash']))
        self.assertEqual(len(q.schema(q.RELEASE)), 63)
        for bad in (dict(releaseId='Other'), dict(perpsEngine='0:xyz'), dict(manifestSha256='pending')):
            with self.subTest(bad=bad), self.assertRaises(RuntimeError):
                q.configure(candidate_site(**bad))

    def manifest(self, **changes):
        m = {'manifestHash': q.RELEASE, 'releaseId': q.RELEASE_ID, 'globalId': -3,
             'contracts': {'PerpsEngine': {'address': q.RUNS[q.C]['perps']}}, 'services': {'indexer': q.PUBLIC_BASE}}
        m.update(changes)
        return (json.dumps(m, indent=2) + '\n').encode()

    def test_stage_takes_exactly_the_pinned_candidate_manifest(self):
        data = self.manifest()
        with patch.object(q, 'MANIFEST_SHA', sha256(data).hexdigest()):
            self.assertEqual(q.candidate_manifest(data), data)
            with self.assertRaisesRegex(RuntimeError, 'digest changed'):
                q.candidate_manifest(data + b' ')
        for wrong in (self.manifest(manifestHash=q.PREVIOUS_RELEASE), self.manifest(releaseId='testnet-other-000000000000'),
                      self.manifest(globalId=-239), self.manifest(contracts={'PerpsEngine': {'address': site_fixture.SITE['perpsEngine']}}),
                      self.manifest(contracts={}), b'not json'):
            with self.subTest(wrong=wrong), patch.object(q, 'MANIFEST_SHA', sha256(wrong).hexdigest()):
                with self.assertRaisesRegex(RuntimeError, 'does not name the candidate'):
                    q.candidate_manifest(wrong)

    def test_units_and_verifier_name_the_candidate_manifest(self):
        unit = (f'[Unit]\nDescription=Indexer\n[Service]\nWorkingDirectory={q.ROOT/q.TEMPLATE_COMMIT}\n'
                f'Environment=EXPECTED_MANIFEST_HASH={q.PREVIOUS_RELEASE}\n'
                f'Environment=INDEXER_DISK_GUARD_PATH=/var/lib/guard/{q.PREVIOUS_RELEASE}\n'
                f'Environment=INDEXER_RELEASE_MANIFEST={q.OLD}/release-manifest.json\n'
                f'LoadCredential=database-url:{q.OLD}/database-url\n')
        with patch.object(q.Path, 'read_text', return_value=unit):
            text = q.role_text('indexer')
        self.assertNotIn(q.PREVIOUS_RELEASE, text)
        for line in ('Environment=EXPECTED_MANIFEST_HASH=' + q.RELEASE, 'INDEXER_DISK_GUARD_PATH=/var/lib/guard/' + q.RELEASE,
                     f'INDEXER_RELEASE_MANIFEST={q.NEW}/release-manifest.json', f'LoadCredential=database-url:{q.OLD}/database-url'):
            self.assertIn(line, text)
        # A template unit of another release is not a model for this switch.
        with patch.object(q.Path, 'read_text', return_value=unit.replace(q.PREVIOUS_RELEASE, q.RELEASE)), \
                self.assertRaisesRegex(RuntimeError, 'release settings changed'):
            q.role_text('indexer')
        verifier = '\n'.join([q.TEMPLATE_COMMIT, q.TEMPLATE_BUILD, *(q.TEMPLATE[k] for k in ('tree', 'buildFile', 'receipt', 'candidate')),
                              f"MANIFEST = '{q.PREVIOUS_RELEASE}'", 'def verify(k):', '  pass\n'])
        with patch.object(q.Path, 'read_text', return_value=verifier):
            rendered = q.stage_verifier()
        self.assertIn(f"MANIFEST = '{q.RELEASE}'", rendered)
        self.assertNotIn(q.PREVIOUS_RELEASE, rendered)

    def test_chart_monitor_checks_the_candidate_markets(self):
        # The template's monitor is market_reader's, for the previous release and its markets.
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        old = Path(home.name)
        (old / 'history-markets.py').write_text(market.CHECKS)
        self.assertIn(f"release = '{q.PREVIOUS_RELEASE}'", market.CHECKS)
        with patch.object(q, 'OLD', old):
            rendered = q.markets_script()
        expected_site = json.loads(json.dumps(site_fixture.SITE))
        expected_site['previous']['manifestHash'] = q.RELEASE
        expected_site['markets'] = site_fixture.SITE['release']['markets']
        try:
            market.configure(expected_site)
            expected = market.CHECKS
        finally:
            market.configure(site_fixture.SITE)
        self.assertEqual(rendered, expected)
        self.assertNotEqual(rendered, market.CHECKS)
        (old / 'history-markets.py').write_text(market.CHECKS.replace(q.PREVIOUS_RELEASE, '0' * 64))
        with patch.object(q, 'OLD', old), self.assertRaisesRegex(RuntimeError, 'unrecognized chart monitor'):
            q.markets_script()

    def test_only_stage_takes_the_binding_and_the_manifest(self):
        for args in (('stage', 'YmluZA=='), ('stage', None, 'manifest.json'), ('switch', 'YmluZA==', 'manifest.json'),
                     ('verify', None, 'manifest.json')):
            with self.subTest(args=args), self.assertRaisesRegex(RuntimeError, 'only stage'):
                q.main(*args)


class ManifestSwitchTests(unittest.TestCase):
    """Switch to the candidate's manifest, roll back to the previous one and switch again, on a host whose processes
    answer only their own release (409 otherwise) and serve their own schema."""

    def setUp(self):
        self.host = FakeSystemd()
        for name, value in (('system', self.host.system), ('run', lambda *a, **k: ''), ('request', self.host.request),
                            ('covered', lambda rev: True), ('protected', lambda: {'nginx': 'same'}),
                            ('assert_process', lambda kind, rev: q.require(self.host.units[q.unit(kind, rev)][0] == 'active', 'down'))):
            self.enterContext(patch.object(q, name, value))
        self.enterContext(patch.object(q.time, 'sleep', lambda s: None))
        self.enterContext(patch.object(q.time, 'monotonic', self.host.tick))
        self.enterContext(patch('builtins.print'))

    def serving(self):
        return {kind: self.host.owner(kind) for kind in ('indexer', 'history', 'market')}

    def test_switch_rollback_and_switch_again(self):
        prev, cand = q.RUNS[q.R]['manifestHash'], q.RUNS[q.C]['manifestHash']
        q.switch(q.C)
        self.assertEqual(self.serving(), {'indexer': q.C, 'history': q.C, 'market': q.C})
        self.assertEqual(self.host.schemas, {q.schema(prev), q.schema(cand)})
        # Every question after the switch went to the candidate with the candidate's header.
        after = self.host.asked[[a[1] for a in self.host.asked].index('readFresh'):]
        self.assertTrue(after and all(release == cand for _, _, release in after))

        self.host.asked.clear()
        q.switch(q.R)
        self.assertEqual(self.serving(), {'indexer': q.R, 'history': q.R, 'market': q.R})
        self.assertEqual({release for _, _, release in self.host.asked}, {prev})
        self.assertEqual(self.host.units[q.unit('indexer', q.C)], ['inactive', 'disabled'])

        q.switch(q.C)
        self.assertEqual(self.serving(), {'indexer': q.C, 'history': q.C, 'market': q.C})
        # Nothing but units was ever touched: no schema is renamed or dropped by a switch or a rollback.
        verbs = {next(a for a in args if not a.startswith('--')) for args in self.host.commands}
        self.assertLessEqual(verbs, {'show', 'start', 'stop', 'enable', 'disable', 'daemon-reload', 'reset-failed', 'is-active'})
