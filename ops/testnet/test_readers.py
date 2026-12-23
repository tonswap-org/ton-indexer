"""Offline tests for the target host's two generated Python helpers."""
import copy
from hashlib import sha256
import json
from pathlib import Path
import tempfile
import unittest

import history_reader as reader
import market_reader as market
import perps_history as origin
import site_fixture

site_fixture.configure(reader, market, origin)


def module(text):
    scope = {'__name__': 'test_helper'}
    exec(compile(text, 'generated-helper.py', 'exec'), scope)
    return scope


class CoverageTests(unittest.TestCase):
    def setUp(self):
        self.checks = module(market.CHECKS)
        self.body = dict(self.checks['query']('TS'), network='testnet', market_key='spot:TS-T3',
                         candles=[], candle_count=0, history_complete=True)

    def matches(self, response, status=200, manifest=origin.RELEASE):
        return self.checks['matches']('TS', status, manifest, response)

    def test_empty_requires_complete_coverage(self):
        self.assertTrue(self.matches(self.body))
        self.assertFalse(self.matches(self.body, 503))
        self.assertFalse(self.matches(self.body, manifest='0'*64))
        for key, value in [('history_complete', False), ('network', 'mainnet'), ('market_key', 'spot:USDC-T3'),
                           ('interval', '1h'), ('market_address', 'other'), ('asset_decimals', 6),
                           ('to_utime', 10), ('candle_count', 1), ('candles', None)]:
            with self.subTest(key=key):
                self.assertFalse(self.matches(dict(self.body, **{key: value})))

    def test_reject_changed_and_missing_rows(self):
        for symbol in ('USDT', 'USDC'):
            body = dict(self.checks['query'](symbol), network='testnet', market_key='spot:' + symbol + '-T3',
                        candles=[], candle_count=0, history_complete=True)
            self.assertFalse(self.checks['matches'](symbol, 200, origin.RELEASE, body))
        body = dict(self.body, candles=[{'volume': 1}], candle_count=1)
        self.assertFalse(self.matches(body))
        raw = json.dumps(body['candles'], sort_keys=True, separators=(',', ':')).encode()
        pool, decimals, _ = self.checks['markets']['TS']
        self.checks['markets']['TS'] = pool, decimals, sha256(raw).hexdigest()
        self.assertTrue(self.matches(body))
        changed = copy.deepcopy(body)
        changed['candles'][0]['volume'] += 1
        self.assertFalse(self.matches(changed))

    def test_marker_removal_and_recovery(self):
        with tempfile.TemporaryDirectory() as path:
            good = {'USDT', 'TS'}
            self.checks.update(ready=Path(path), check=lambda symbol: symbol in good, print=lambda *a, **kw: None)
            refresh = self.checks['refresh']
            self.assertFalse(refresh())
            self.assertEqual({p.name for p in Path(path).iterdir()}, good)
            good.add('USDC')
            self.assertTrue(refresh())
            good.remove('USDT')
            self.assertFalse(refresh())
            self.assertEqual({p.name for p in Path(path).iterdir()}, good)
            good.clear()
            self.assertFalse(refresh())
            self.assertEqual(list(Path(path).iterdir()), [])

    def test_bound_to_same_release(self):
        self.assertEqual(self.checks['release'], reader.RELEASE)
        self.assertEqual(reader.RELEASE, origin.RELEASE)
        self.assertEqual(market.READER, origin.SERVICE)
        self.assertEqual(market.READY, self.checks['ready'])
        self.assertEqual(market.READY, origin.READY)
        self.assertEqual(set(self.checks['markets']), set(origin.SYMBOLS))
        with self.assertRaisesRegex(RuntimeError, 'unit changed'):
            reader.render_unit('[Service]', '')


class LoopbackTests(unittest.TestCase):
    def setUp(self):
        self.net = module(reader.NETWORK)
        self.tables = {table: f'existing testnet port {reader.PRIMARY_PORT}' for table in self.net['rules']}
        self.net['nft'] = lambda *args: self.tables[args[-2]]

    def test_only_loopback_and_owned_rules(self):
        up = self.net['reconcile'](True)
        self.assertEqual(up.count('insert rule'), 2)
        self.assertEqual(up.count('oifname "lo"'), 2)
        self.assertEqual(up.count('ip daddr 127.0.0.1'), 2)
        self.assertIn('ct direction reply ct state established', up)
        self.assertIn(f'tcp dport {reader.READER_PORT}', up)
        self.assertIn(f'tcp sport {reader.READER_PORT}', up)
        self.assertEqual(self.net['reconcile'](False), '')
        for handle, (table, rule) in enumerate(self.net['rules'].items(), 80):
            self.tables[table] += f'\n{rule} accept comment "{self.net["tag"]}" # handle {handle}'
        self.assertEqual(self.net['reconcile'](True), '')
        down = self.net['reconcile'](False)
        self.assertEqual(len(down.splitlines()), 2)
        self.assertIn('handle 80', down)
        self.assertIn('handle 81', down)
        self.assertNotIn(str(reader.PRIMARY_PORT), down)

    def test_drift_and_collisions_stop_the_change(self):
        table = next(iter(self.tables))
        for row in ('', f'unowned {reader.READER_PORT} and {reader.PRIMARY_PORT}', 'changed ' + self.net['tag']):
            self.tables[table] = row
            with self.assertRaises(RuntimeError):
                self.net['reconcile'](True)


if __name__ == '__main__':
    unittest.main(verbosity=2)
