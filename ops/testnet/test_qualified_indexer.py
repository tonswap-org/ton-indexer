"""Offline release guard tests. Never contact a host, database or chain."""
import datetime
import unittest
from unittest.mock import patch
import qualified_indexer as q
import perps_history as origin
import site_fixture

site_fixture.configure(q, origin)


class AdmissionTests(unittest.TestCase):
    def sample(self, rev=None, age=0):
        rev = q.C if rev is None else rev
        now = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=age)
        return dict(schema='tonswap-native-ledger-readiness-v1', ecosystem='ton', network=q.NETWORK,
                    chainId='ton:' + q.NETWORK, serviceId=q.SERVICE_ID,
                    publicBaseUrl=q.PUBLIC_BASE,
                    release=dict(manifestHash=q.RELEASE, releaseId=q.RELEASE_ID),
                    build=dict(sha256=q.BUILD if rev == q.C else q.PRIOR_BUILD, sqlSha256=q.SQL),
                    database=dict(manifestHash=q.RELEASE, schema='tonswap_' + q.RELEASE[:55]),
                    checkedAt=now.isoformat(timespec='milliseconds').replace('+00:00', 'Z'))

    def test_readiness_pins_both_revisions(self):
        for rev in (q.R, q.C):
            row = self.sample(rev)
            with patch.object(q, 'request', return_value=row):
                self.assertEqual(q.assert_ledger(rev), row)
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
                q.templates(b'{}')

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
                  f'Environment=EXPECTED_MANIFEST_HASH={q.RELEASE}\nSocketBindAllow=ipv4:tcp:{q.READER_PORT}\n'
                  f'InaccessiblePaths=-/run/{q.unit("indexer",q.T)[:-8]}-secrets\n')
        with patch.object(q.Path, 'read_text', return_value=sample):
            unit = q.role_text('history')
            self.assertIn('Conflicts=' + q.unit('history',q.R), unit)
            for rev in (q.T,q.R,q.C):
                self.assertIn('-/run/' + q.unit('indexer',rev)[:-8] + '-secrets',unit)
        with patch.object(q.Path, 'read_text', return_value=sample + 'LoadCredential=database-url:input\n'):
            with self.assertRaises(RuntimeError):
                q.role_text('history')


class BackupTests(unittest.TestCase):
    def setUp(self):
        self.head={'release':{'manifestHash':q.RELEASE},'network':'testnet',
                   'readContext':{'source':'lite','head':{'seqno':123}},
                   'results':[{'address':q.PERPS,
                               'account_state':'active','last_tx_lt':'15','last_tx_hash':'abc'}]}

    def test_primary_must_serve_its_own_head_and_history(self):
        page=[{'transaction_id':{'lt':'15','hash':'abc'}}]
        for check,port in [(q.backup,q.PRIMARY_PORT),(q.reader,q.READER_PORT)]:
            with self.subTest(port=port), patch.object(q,'request',side_effect=[self.head,page]) as req:
                self.assertEqual(check(),{'block':123,'rows':1})
                self.assertEqual([item.args[0] for item in req.call_args_list],[port,port])
                self.assertIn('lt=15&hash=abc',req.call_args_list[1].args[1])

    def test_cold_backup_is_not_ready(self):
        with patch.object(q,'request',side_effect=[self.head,None]):
            self.assertFalse(q.backup())

    def test_different_cursor_stops_switch(self):
        with patch.object(q,'request',side_effect=[self.head,[{'transaction_id':{'lt':'14','hash':'abc'}}]]):
            with self.assertRaisesRegex(RuntimeError,'head mismatch'):
                q.backup()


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
        self.assertLess(self.events.index(('reader',)),self.events.index(('persist',C)))
        self.assertLess(self.events.index(('start_primary',C)), self.events.index(('backup',)))
        self.assertLess(self.events.index(('backup',)), self.events.index(('persist',C)))

    def test_failed_warmup_leaves_primary_alone(self):
        C, R = q.C, q.R
        self.failure = ('start_reader',C)
        with self.assertRaisesRegex(RuntimeError, 'simulated'):
            q.switch(C)
        self.assertEqual(self.changes(), [('start_reader',C),('start_reader',R),('persist',R)])

    def test_restore_primary_before_readers_on_failure(self):
        C, R = q.C, q.R
        for failure in [('start_primary',C), ('backup',), ('reader',), ('persist',C), ('status',)]:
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
        self.crash, self.commands, self.clock = set(crash), [], 0.0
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

    def owner(self):
        live = [r for r in (q.R, q.C) if self.units[q.unit('indexer', r)][0] == 'active']
        return live[0] if len(live) == 1 else None

    def request(self, port, path, body=None):
        rev = self.owner()
        if rev is None:
            return None
        if path == 'ledger/readiness':
            return AdmissionTests.sample(None, rev)
        if path == 'readFresh':
            return {'release': {'manifestHash': q.RELEASE}, 'network': q.NETWORK,
                    'readContext': {'source': 'lite', 'head': {'seqno': 9}},
                    'results': [{'address': q.PERPS, 'account_state': 'active', 'last_tx_lt': '15', 'last_tx_hash': 'h'}]}
        return [{'transaction_id': {'lt': '15', 'hash': 'h'}}]

    def tick(self):
        self.clock += 1
        return self.clock


class FailedCandidateTests(unittest.TestCase):
    """A candidate primary that crashes stays 'failed' after systemctl stop."""
    def setUp(self):
        self.host = FakeSystemd(crash={q.unit('indexer', q.C)})
        for name, value in (('system', self.host.system), ('run', lambda *a, **k: ''), ('request', self.host.request),
                            ('covered', lambda: True), ('protected', lambda: {'nginx': 'same'}),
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

    def test_primary_and_reader_share_trust_state(self):
        q.runtime_settings({'indexer': self.unit(), 'history': self.unit('/var/lib/tonswap/snapshot/reader.json'), 'market': ''})
        for indexer, history, message in [
                (self.unit(None), self.unit(), 'indexer unit keeps no chain trust state'),
                (self.unit(), self.unit(None), 'history unit keeps no chain trust state'),
                (self.unit(), self.unit('/var/lib/other/reader.json'), 'different directories'),
                (self.unit('relative/ledger.json'), self.unit(), 'indexer unit keeps no chain trust state')]:
            with self.subTest(message=message), self.assertRaisesRegex(RuntimeError, message):
                q.runtime_settings({'indexer': indexer, 'history': history, 'market': ''})

    def test_stop_timeout_outlasts_an_orderly_stop(self):
        for stop in ('35', '90s', '2min', 'infinity'):
            q.runtime_settings({'indexer': self.unit(stop=stop), 'history': self.unit(), 'market': ''})
        for stop, message in (('20', 'too early'), ('34s', 'too early'), ('1h', 'unrecognized')):
            with self.subTest(stop=stop), self.assertRaisesRegex(RuntimeError, message):
                q.runtime_settings({'indexer': self.unit(), 'history': self.unit(stop=stop), 'market': ''})

    def test_preflight_applies_the_runtime_checks(self):
        with patch.multiple(q, verify_artifact=lambda: None, stage_verifier=lambda: 'indexer',
                            role_text=lambda role: 'Conflicts=' + q.unit(role, q.R) + '\n' + (self.unit(None) if role == 'indexer' else self.unit())):
            with self.assertRaisesRegex(RuntimeError, 'indexer unit keeps no chain trust state'):
                q.preflight()
