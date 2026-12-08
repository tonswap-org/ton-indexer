export const mainnetHostCases = {
  refuse: [
    'invalid', 'app.invalid', 'app.LOCAL.', 'LOCALDOMAIN.',
    'node.localdomain', 'svc.internal', 'home.arpa', 'api.Home.Arpa.',
    'localhost.', 'x.localhost', 'node', 'api..example',
    'api.example..', '.example', 'test.api.example', 'api.TESTNET.example.',
    '0.0.0.1', '10.1.2.3', '100.127.255.255', '127.255.255.255',
    '169.254.1.1', '172.31.255.255', '192.168.1.1', '[::]',
    '[::1]', '[fc00::5]', '[febf::5]', '[::ffff:127.0.0.1]',
  ],
  accept: [
    'example.org', 'api.example.org.', 'contest.example', 'testing.example',
    'testnet-news.example', 'notinvalid.example', 'invalid.example', 'somehome.arpa',
    '192.0.2.10', '203.0.113.7', '[2001:db8::1]', '[::ffff:192.0.2.10]',
  ],
} as const;
