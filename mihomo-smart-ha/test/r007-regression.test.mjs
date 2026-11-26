import './helpers/fixture-network-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import net from 'node:net';
import {
  createDefaultConfig, SCENARIO_IDS, DEFAULT_REGEX_PATTERNS, SmartHaEngine, MihomoClient,
  SubscriptionRelay, validateSubscriptionPayload, createMockMihomoServer,
  compileMihomoOverride, generateOverrideScript, filterCandidateNodes, createAppServer,
} from '../src/index.mjs';

const { SUB_UPDATE: SUB, AI_AGY_CODEX: AI, DAILY_NON_HK: DAILY } = SCENARIO_IDS;
const b64 = value => Buffer.from(value).toString('base64');
const uuid = 'd342d11e-d424-4583-b36e-524ab1f0afa4';
const YAML = 'proxies:\n  - {name: JP, type: ss, server: jp.invalid, port: 443, cipher: aes-128-gcm, password: fixture}\n';
const fixtures = JSON.parse(await readFile(new URL('./fixtures/r007-payloads.json', import.meta.url), 'utf8'));
const invalidFixtures = new Set(['original_bad_rules', 'original_bad_link', 'malformed_later_document']);
const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const flush = () => new Promise(resolve => setImmediate(resolve));
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mihomo-r007-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function mock(t, initial) {
  const server = await createMockMihomoServer(initial);
  t.after(() => server.closeAsync());
  return server;
}
async function api(t, engine) {
  const app = createAppServer(engine);
  await app.start(0);
  t.after(() => app.stop());
  return async patch => {
    const origin = `http://127.0.0.1:${app.getAddress().port}`;
    const response = await fetch(`${origin}/api/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(patch) });
    return { status: response.status, text: await response.text() };
  };
}
const graph = (members, config = createDefaultConfig()) => ({
  ...Object.fromEntries(members.map(name => [name, { name, type: 'Shadowsocks' }])),
  ...Object.fromEntries(Object.values(SCENARIO_IDS).map(id => [config.scenarios[id].groupName, { type: 'Selector', all: members, now: 'unset' }])),
});

test('R007 safety: sockets reject non-fixture destinations before connecting', () => {
  assert.throws(() => new net.Socket().connect(9097, '127.0.0.1'), /non-fixture/);
  assert.throws(() => new net.Socket().connect(443, 'example.com'), /non-fixture/);
});

test('R007-B01: Mock returns 200 positive delay for target 403/502 and exposes URL-specific alive/history', async t => {
  const server = await mock(t, { proxies: graph(['node / 🇯🇵']) });
  const name = 'node / 🇯🇵', target = 'https://probe.invalid/a?x=%2F';
  for (const [targetStatus, delay] of [[403, 5], [502, 10], [401, 200]]) {
    server.setProbe(name, target, { targetStatus, delay });
    const response = await fetch(`${server.url}/proxies/${encodeURIComponent(name)}/delay?${new URLSearchParams({ url: target, timeout: '500', expected: '200-204,401' })}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { delay });
    const detail = await (await fetch(`${server.url}/proxies/${encodeURIComponent(name)}`)).json();
    assert.equal(detail.alive, true, 'top-level alive only describes the transport');
    assert.equal(detail.extra[target].alive, targetStatus === 401);
    assert.equal(detail.extra[target].history.at(-1).delay, targetStatus === 401 ? delay : 0);
  }
  for (const status of [503, 504]) {
    server.setProbe(name, target, { status });
    const response = await fetch(`${server.url}/proxies/${encodeURIComponent(name)}/delay?${new URLSearchParams({ url: target, timeout: '500' })}`);
    assert.equal(response.status, status);
    await response.text();
  }
});

// Independent transport model keeps this test red on ca24a3f even though that
// revision's Mock incorrectly responds with 503 for an unexpected target status.
for (const mode of ['dry-run', 'active']) test(`R007-B01: kernel semantics recommend good401 (200ms) over blocked403 (5ms) and blocked502 (10ms) in ${mode}`, async () => {
  const config = createDefaultConfig({ mode, hysteresis: { failureThreshold: 1 } });
  const members = ['blocked403', 'blocked502', 'good401'];
  const proxies = graph(members, config), puts = [], calls = [], extra = {};
  const client = new MihomoClient({ controllerUrl: 'http://kernel.invalid', fetcher: async (input, options = {}) => {
    const url = new URL(input), name = decodeURIComponent(url.pathname.split('/')[2] ?? '');
    if (options.method === 'PUT') { puts.push(JSON.parse(options.body).name); return new Response(null, { status: 204 }); }
    if (url.pathname === '/proxies') return Response.json({ proxies });
    if (!url.pathname.endsWith('/delay')) return Response.json({ ...proxies[name], extra: extra[name] });
    const target = url.searchParams.get('url');
    const delay = name === 'good401' ? 200 : name === 'blocked403' ? 5 : 10;
    const alive = target === config.scenarios[AI].secondaryProbeUrl || name === 'good401';
    extra[name] ??= {};
    extra[name][target] = { alive, history: [{ time: new Date().toISOString(), delay: alive ? delay : 0 }] };
    calls.push({ expected: url.searchParams.get('expected'), delay, alive });
    return Response.json({ delay });
  } });
  const state = await new SmartHaEngine({ config, client }).runHealthCheckCycle({ scenarioId: AI });
  assert.equal(state.scenarios[AI].recommended, 'good401');
  assert.deepEqual(state.scenarios[AI].candidates.filter(node => node.healthy).map(node => node.name), ['good401']);
  assert.ok(state.quarantinedNodes.every(node => /target status not expected/.test(node.reason)));
  assert.ok(calls.some(call => !call.alive && call.delay > 0));
  assert.deepEqual(puts, mode === 'active' ? ['good401'] : []);
});

test('R007-B01: faithful Mock integration switches only to good401 and dry-run performs zero PUT', async t => {
  for (const mode of ['dry-run', 'active']) {
    const config = createDefaultConfig({ mode });
    const server = await mock(t, { proxies: graph(['blocked403', 'blocked502', 'good401'], config) });
    config.mihomo.controllerUrl = server.url;
    for (const [name, targetStatus, delay] of [['blocked403', 403, 5], ['blocked502', 502, 10], ['good401', 401, 200]]) {
      server.setProbe(name, config.scenarios[AI].probeUrl, { targetStatus, delay });
      server.setProbe(name, config.scenarios[AI].secondaryProbeUrl, { targetStatus: 200, delay });
    }
    const state = await new SmartHaEngine({ config }).runHealthCheckCycle({ scenarioId: AI });
    assert.equal(state.scenarios[AI].recommended, 'good401');
    assert.deepEqual(server.switchHistory.map(item => item.proxyName), mode === 'active' ? ['good401'] : []);
  }
});

test('R007-B01: missing extra/exact URL fails closed by default and opt-out marks targetVerified false in state', async () => {
  assert.equal(createDefaultConfig().mihomo.requireTargetVerification, true);
  for (const detail of [{}, { extra: {} }, { extra: { 'https://probe.invalid/': { alive: true } } }]) {
    for (const requireTargetVerification of [true, false]) {
      const client = new MihomoClient({ controllerUrl: 'http://old.invalid', requireTargetVerification,
        fetcher: async input => Response.json(input.includes('/delay?') ? { delay: 15 } : detail) });
      const pending = client.probeNodeDelay('node', { url: 'https://probe.invalid' });
      if (requireTargetVerification) await assert.rejects(pending, /target verification unavailable/i);
      else assert.deepEqual(await pending, { delay: 15, targetVerified: false });
    }
  }
  const client = new MihomoClient({ controllerUrl: 'http://old.invalid', requireTargetVerification: false,
    fetcher: async input => Response.json(new URL(input).pathname === '/proxies' ? { proxies: graph(['node']) } : input.includes('/delay?') ? { delay: 15 } : {}) });
  const state = await new SmartHaEngine({ client }).runHealthCheckCycle({ scenarioId: AI });
  assert.equal(state.scenarios[AI].candidates[0].targetVerified, false);
});

test('R007-B01: false alive and latest zero/malformed history cannot pass even with opt-out', async () => {
  const target = 'https://probe.invalid';
  for (const state of [
    { alive: false, history: [{ delay: 10 }] },
    { alive: true, history: [{ delay: 10 }, { delay: 0 }] },
    { alive: true, history: [] }, { alive: true, history: null }, { alive: true, history: [{ delay: -1 }] },
    { alive: true, history: [{ delay: '10' }] }, { history: [{ delay: 10 }] },
  ]) {
    const client = new MihomoClient({ controllerUrl: 'http://model.invalid', requireTargetVerification: false,
      fetcher: async input => Response.json(input.includes('/delay?') ? { delay: 10 } : { extra: { [target]: state } }) });
    await assert.rejects(client.probeNodeDelay('node', { url: target }), /target status not expected|history|verification/i);
  }
  const client = new MihomoClient({ controllerUrl: 'http://model.invalid', fetcher: async input =>
    Response.json(input.includes('/delay?') ? { delay: 10 } : { extra: { [target]: { alive: true, history: [{ delay: 0 }, { delay: 10 }] } } }) });
  assert.deepEqual(await client.probeNodeDelay('node', { url: target }), { delay: 10, targetVerified: true });
});

test('R007-B01: lock spans delay and detail for same (node,url), releases after failure, permits other pairs', async () => {
  const entered = gate(), release = gate(), calls = [];
  const target = 'https://probe.invalid', other = 'https://other.invalid';
  let first = true, alive = true;
  const client = new MihomoClient({ controllerUrl: 'http://model.invalid', fetcher: async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/delay')) {
      calls.push(`delay:${url.searchParams.get('expected')}`);
      alive = url.searchParams.get('expected') !== '403';
      return Response.json({ delay: 10 });
    }
    calls.push('detail');
    if (first) { first = false; entered.resolve(); await release.promise; }
    return Response.json({ extra: { [target]: { alive }, [other]: { alive: true } } });
  } });
  const a = client.probeNodeDelay('node', { url: target, expectedStatus: '200' });
  await Promise.race([entered.promise, a.then(() => assert.fail('positive delay returned without reading extra'))]);
  const b = client.probeNodeDelay('node', { url: target, expectedStatus: '403' });
  const rejected = assert.rejects(b, /target status not expected/);
  await flush();
  assert.deepEqual(calls, ['delay:200', 'detail']);
  await client.probeNodeDelay('other-node', { url: other, expectedStatus: '200' });
  release.resolve();
  assert.equal((await a).targetVerified, true);
  await rejected;
  assert.equal((await client.probeNodeDelay('node', { url: target, expectedStatus: '200' })).targetVerified, true);
});

test('R007-B01/N03: shared contract rejects conflicting expectations and invalid verification flag with REST 400', async t => {
  const engine = new SmartHaEngine({ client: {} }), request = await api(t, engine);
  for (const patch of [
    { scenarios: { [AI]: { secondaryProbeUrl: createDefaultConfig().scenarios[AI].probeUrl } } },
    { scenarios: { [DAILY]: { probeUrl: createDefaultConfig().scenarios[AI].probeUrl } } },
    { mihomo: { requireTargetVerification: 'false' } },
  ]) {
    assert.throws(() => new SmartHaEngine({ config: patch, client: {} }), /conflict|requireTargetVerification/i);
    assert.throws(() => compileMihomoOverride({}, createDefaultConfig(patch)), /conflict|requireTargetVerification/i);
    assert.throws(() => generateOverrideScript(patch), /conflict|requireTargetVerification/i);
    assert.equal((await request(patch)).status, 400);
  }
});

for (const [name, payload] of Object.entries(fixtures)) test(`R007-B02/B03 fixture: ${name}`, () => {
  const result = validateSubscriptionPayload(payload);
  assert.equal(result.ok, !invalidFixtures.has(name), `${name}: ${JSON.stringify(result)}`);
  if (result.ok) assert.equal(result.nodeCount, 1);
});

test('R007-B02: Relay delivers anchors online, updates existing LKG, accepts cold start and preserves it after malformed rules', async t => {
  const server = await mock(t, { subscriptions: { '/sub': YAML } });
  const subscriptions = [{ id: 'a', url: `${server.url}/sub` }], cacheDir = await temp(t);
  const relay = new SubscriptionRelay({ subscriptions, cacheDir });
  assert.equal((await relay.fetchSubscription('a')).content, YAML);
  for (const anchor of [fixtures.anchor_other_section, fixtures.anchor_proxy_groups, fixtures.anchor_merge]) {
    server.setSubscription('/sub', anchor);
    const online = await relay.fetchSubscription('a');
    assert.equal(online.ok, true);
    assert.equal(online.fromCache, false);
    assert.equal(online.content, anchor);
    assert.equal(await readFile(join(cacheDir, (await readdir(cacheDir)).find(file => file.endsWith('.txt'))), 'utf8'), anchor);
    const cold = new SubscriptionRelay({ subscriptions, cacheDir: await temp(t) });
    assert.equal((await cold.fetchSubscription('a')).ok, true);
  }
  server.setSubscription('/sub', fixtures.original_bad_rules);
  const retained = await relay.fetchSubscription('a');
  assert.equal(retained.fromCache, true);
  assert.equal(retained.content, fixtures.anchor_merge);
  server.setSubscription('/sub', { status: 503 });
  assert.equal((await new SubscriptionRelay({ subscriptions, cacheDir }).fetchSubscription('a')).content, fixtures.anchor_merge);
});

test('R007-B02: YAML rejects duplicate keys, alias bombs, custom tags and invalid node/provider shapes', () => {
  const bomb = YAML + 'a: &a [x, x, x, x, x, x, x, x, x, x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\n';
  for (const payload of [
    YAML + 'proxies: []', 'proxy-providers: {a: {type: file, path: ./a}}\nproxy-providers: {}',
    bomb, YAML + 'x: !run evil', YAML + 'x: !!js/function function(){}', '- one\n- two',
    YAML.replace('port: 443', 'port: "not-a-port"'), YAML.replace('type: ss', 'type: direct'),
    YAML.replace('type: ss', 'type: reject'), YAML.replace('type: ss', 'type: select'),
    'proxy-providers: {a: {type: http, url: ftp://bad.invalid}}', 'proxy-providers: {a: null}',
    YAML + 'proxy-providers: null', 'proxies: null\nproxy-providers: {a: {type: file, path: ./a}}',
  ]) assert.equal(validateSubscriptionPayload(payload).ok, false, payload);
  for (const payload of ['proxy-providers: {a: {type: file, path: ./a}}',
    'proxy-providers: {a: {type: http, url: https://p.invalid/sub}}',
    'proxy-providers:\n  a:\n    type: inline\n    payload:\n      - {name: JP, type: ss, server: jp.invalid, port: 443}']) assert.equal(validateSubscriptionPayload(payload).ok, true, payload);
});

const badVmess = 'vmess://' + b64(JSON.stringify({ add: 'vmess.invalid', port: '443' }));
for (const [name, record] of Object.entries({ missing_ps_id: { add: 'vmess.invalid', port: 443 },
  numeric_ps: { ps: 1, add: 'vmess.invalid', port: 443, id: uuid }, missing_id: { ps: 'JP', add: 'vmess.invalid', port: 443 },
  missing_add: { ps: 'JP', id: uuid, port: 443 }, bad_port: { ps: 'JP', id: uuid, add: 'vmess.invalid', port: 0 } })) {
  test(`R007-B03: rejects non-convertible VMess ${name}`, () => assert.equal(validateSubscriptionPayload(b64('vmess://' + b64(JSON.stringify(record)))).ok, false));
}
test('R007-B03: real protocol forms, queries, SIP002 plugin and IPv6 are counted; skipped lines are not counted', () => {
  const links = [
    'vmess://' + b64(JSON.stringify({ v: '2', ps: 'JP', add: 'vmess.invalid', port: '443', id: uuid, aid: '0', net: 'ws', type: 'none', tls: 'tls', path: '/ws' })),
    `vmess://${uuid}@vmess.invalid:443?type=ws&security=tls#JP`,
    'ss://' + b64('aes-128-gcm:pw').replace(/=+$/, '') + '@ss.invalid:443/?plugin=v2ray-plugin%3Bmode%3Dwebsocket#JP',
    'ss://' + b64('aes-128-gcm:pw@[2001:db8::1]:443').replace(/=+$/, '') + '#IPv6',
    'ssr://' + b64('ssr.invalid:443:origin:aes-128-cfb:plain:cHc/?remarks=SlA'),
    `vless://${uuid}@[2001:db8::1]:443?encryption=none&security=tls&type=ws&path=%2Fws#JP`,
    'trojan://pw@trojan.invalid:443?security=tls#JP',
    'hysteria://hy.invalid:443?auth=pw&upmbps=10&downmbps=20#JP',
    'hysteria2://pw@hy.invalid:443?obfs=salamander&obfs-password=pw#JP',
    'hy2://pw@hy.invalid#JP',
    `tuic://${uuid}:pw@tuic.invalid:443?congestion_control=bbr#JP`,
    'tuic://token@tuic.invalid:443#JP',
    'socks://socks.invalid:1080#JP', 'socks5://dXNlcjpwdw@socks.invalid:1080#JP',
    'socks5h://socks.invalid:1080#JP', 'https://http.invalid:8443#JP',
  ];
  for (const link of links) assert.equal(validateSubscriptionPayload(b64(link)).nodeCount, 1, link);
  assert.equal(validateSubscriptionPayload(b64([...links, badVmess, 'ss://garbage', 'unknown://abc'].join('\n'))).nodeCount, links.length);
});
test('R007-B03: malformed credentials and SSR missing /? cannot produce a usable node', () => {
  for (const link of ['vless://host.invalid:443', 'trojan://host.invalid:443', 'hy2://host.invalid:443',
    'tuic://host.invalid:443', 'ssr://' + b64('ssr.invalid:443:origin:aes-128-cfb:plain:cHc/'),
    'ssr://' + b64('[2001:db8::1]:443:origin:aes-128-cfb:plain:cHc/?'), 'ss://YWVz@ss.invalid:443',
    'ss://:pw@ss.invalid:443', 'ss://aes-128-gcm:@ss.invalid:443']) {
    assert.equal(validateSubscriptionPayload(b64(link)).ok, false, link);
  }
});
test('R007-B03: converter URI skip conditions, base64 VLESS authority and Hysteria2 port hopping', () => {
  for (const link of [
    `vless://${uuid}@${b64('vless.invalid:443').replace(/=+$/, '')}?type=ws&ed=123`,
    'hy2://pw@hy.invalid:443,8443-8445?mport=443#JP',
    'http://http.invalid:80#JP', 'https://http.invalid:443#JP',
  ]) assert.equal(validateSubscriptionPayload(b64(link)).nodeCount, 1, link);
  for (const link of [
    `vless://${uuid}@vless.invalid:443?type=ws&ed=no`,
    `vmess://${uuid}@vmess.invalid:443?type=httpupgrade&ed=9223372036854775808`,
    'hy2://pw@hy.invalid:443,65536', 'ssr://' + b64('ssr.invalid:443:origin:aes-128-cfb:plain:cHc/?bad=%zz'),
  ]) assert.equal(validateSubscriptionPayload(b64(link)).ok, false, link);
});
test('R007-B03: residual_sharelink_lkg bad VMess never replaces good LKG, including offline restart', async t => {
  const cacheDir = await temp(t), subscriptions = [{ id: 'a', url: 'https://airport.invalid/sub' }];
  const relay = new SubscriptionRelay({ cacheDir, subscriptions, fetcher: async () => YAML });
  assert.equal((await relay.fetchSubscription('a')).fromCache, false);
  const bad = await relay.fetchSubscription('a', { fetcher: async () => b64(badVmess) });
  assert.equal(bad.fromCache, true);
  assert.equal(bad.content, YAML);
  const offline = await new SubscriptionRelay({ cacheDir, subscriptions, fetcher: async () => { throw new Error('offline'); } }).fetchSubscription('a');
  assert.equal(offline.fromCache, true);
  assert.equal(offline.content, YAML);
});

test('R007-N01/N04: precise HK markers, explicit separators including NBSP, no bare 港 or whitespace shorthand', () => {
  const hk = ['香港 01', '🇭🇰 01', 'HK01', 'US-HKG02', 'Hong Kong', 'Hong.Kong', 'Hong_Kong', 'Hong-Kong', 'Hong\u00a0Kong'];
  const others = ['港澳台专线-台湾', '连云港-日本专线', 'Tashkent UZ 01', 'Ashkelon IL 01', 'Hong\tKong'];
  const result = filterCandidateNodes([...hk, ...others]);
  assert.deepEqual(result.hkNodes, hk);
  assert.deepEqual(result.nonHkNodes, others);
  assert.doesNotMatch(DEFAULT_REGEX_PATTERNS.HK_NODE, /\\s|\(\?(?:[=!]|<[=!])/);
  for (const client of ['universal', 'verge', 'flclash']) {
    const context = vm.createContext({});
    vm.runInContext(generateOverrideScript({}, client).script, context);
    const output = context.main({ 'proxy-providers': { p: { type: 'http', url: 'https://p.invalid' } } });
    const group = output['proxy-groups'].find(item => item.url === createDefaultConfig().scenarios[DAILY].probeUrl && item.type === 'url-test');
    const regex = new RegExp(group['exclude-filter'].replace(/^\(\?i\)/, ''), 'i');
    for (const name of hk) assert.equal(regex.test(name), true, name);
    for (const name of others) assert.equal(regex.test(name), false, name);
  }
});
test('R007-N04: separator semantics use an explicit set, including NBSP and excluding tabs/newlines', () => {
  assert.doesNotMatch(DEFAULT_REGEX_PATTERNS.HK_NODE, /\\s|\(\?(?:[=!]|<[=!])/);
  const regex = new RegExp(DEFAULT_REGEX_PATTERNS.HK_NODE, 'i');
  for (const separator of ['', ' ', '.', '_', '-', '\u00a0']) assert.equal(regex.test(`Hong${separator}Kong`), true);
  for (const separator of ['\t', '\n', '\u2003']) assert.equal(regex.test(`Hong${separator}Kong`), false);
});

test('R007-N02: only rule type tokens are removed; domain payloads and references survive in direct and exported compilers', async t => {
  const input = { proxies: [], rules: ['DOMAIN,+.process-name.example.com,DIRECT', 'RULE-SET,domains,DIRECT', 'RULE-SET,classical,DIRECT', 'PROCESS-PATH-REGEX,.*exe,DIRECT'],
    'sub-rules': { mixed: ['PROCESS-NAME-REGEX,app,DIRECT', 'DOMAIN,process-path.example.com,DIRECT'] },
    'rule-providers': { domains: { type: 'inline', behavior: 'domain', payload: ['+.process-name.example.com', '+.process-path.example.com'] },
      classical: { type: 'inline', behavior: 'classical', payload: [' PROCESS-NAME,app', 'DOMAIN,+.process-name.example.com'] } } };
  for (const client of ['direct', 'universal', 'verge', 'flclash']) {
    let config;
    if (client === 'direct') config = compileMihomoOverride(input).config;
    else { const context = vm.createContext({}); const { script } = generateOverrideScript({}, client);
      assert.doesNotMatch(script, /\bimport\s|\brequire\s*\(/);
      vm.runInContext(script, context); config = JSON.parse(JSON.stringify(context.main(input))); }
    assert.deepEqual(config['rule-providers'].domains, input['rule-providers'].domains);
    assert.deepEqual(config['rule-providers'].classical.payload, ['DOMAIN,+.process-name.example.com']);
    assert.deepEqual(config['sub-rules'].mixed, ['DOMAIN,process-path.example.com,DIRECT']);
    assert.ok(config.rules.includes('RULE-SET,domains,DIRECT'));
    assert.ok(config.rules.includes('DOMAIN,+.process-name.example.com,DIRECT'));
    assert.ok(!config.rules.some(rule => rule.startsWith('PROCESS-')));
  }
  const request = await api(t, new SmartHaEngine({ client: {} }));
  assert.equal((await request({ scenarios: { [AI]: { customDomains: ['process-name.example.com'] } } })).status, 200);
});

test('R007-N03: expectedStatus accepts 28 comma/slash/mixed ranges, rejects 29 with explicit REST 400', async t => {
  const request = await api(t, new SmartHaEngine({ client: {} }));
  for (const key of ['expectedStatus', 'secondaryExpectedStatus']) for (const sep of [',', '/', ',/']) {
    const ranges = count => Array.from({ length: count }, (_, i) => '200' + (i + 1 < count ? sep[i % sep.length] : '')).join('');
    const patch = value => ({ scenarios: { [AI]: { [key]: value } } });
    for (const count of [28, 29]) {
      const config = createDefaultConfig(patch(ranges(count)));
      const response = await request(patch(ranges(count)));
      if (count === 28) {
        assert.doesNotThrow(() => new SmartHaEngine({ config, client: {} }));
        assert.doesNotThrow(() => compileMihomoOverride({}, config));
        assert.doesNotThrow(() => generateOverrideScript(config));
        assert.equal(response.status, 200);
      } else {
        assert.throws(() => new SmartHaEngine({ config, client: {} }), /28/);
        assert.throws(() => compileMihomoOverride({}, config), /28/);
        assert.throws(() => generateOverrideScript(config), /28/);
        assert.equal(response.status, 400);
        assert.match(response.text, /28/);
      }
    }
  }
});

test('R007 reproductions.original_B02_exact_size: 4194410 bytes advertised as 1TiB rejected before pulling/text()', async t => {
  const payload = YAML + '#' + 'x'.repeat(4194410 - Buffer.byteLength(YAML) - 1);
  assert.equal(Buffer.byteLength(payload), 4194410);
  let pulls = 0, cancels = 0, textCalls = 0;
  const response = new Response(new ReadableStream({ pull(c) { pulls++; c.enqueue(Buffer.from(payload)); c.close(); }, cancel() { cancels++; } }, { highWaterMark: 0 }),
    { headers: { 'Content-Length': '1099511627776' } });
  response.text = async () => { textCalls++; return payload; };
  const relay = new SubscriptionRelay({ cacheDir: await temp(t), fetcher: async () => response });
  assert.equal((await relay.fetchSubscription('a', { url: 'https://a.invalid' })).ok, false);
  assert.deepEqual({ pulls, cancels, textCalls }, { pulls: 0, cancels: 1, textCalls: 0 });
});
test('R007 reproductions.relay_memory: bounded streams cancel in at most 2 pulls and never call whole-body text()', async t => {
  const relay = new SubscriptionRelay({ cacheDir: await temp(t), maxPayloadBytes: 256, fetcher: async () => YAML });
  const options = { url: 'https://airport.invalid/sub' };
  await relay.fetchSubscription('a', options);
  for (const contentLength of ['1099511627776', null, '1']) {
    let pulls = 0, cancels = 0, textCalls = 0;
    const response = new Response(new ReadableStream({ pull(c) { pulls++; if (pulls === 100) c.close(); else c.enqueue(new Uint8Array(200)); }, cancel() { cancels++; } }, { highWaterMark: 0 }),
      { headers: contentLength ? { 'Content-Length': contentLength } : {} });
    response.text = async () => { textCalls++; throw new Error('whole-body read forbidden'); };
    const result = await relay.fetchSubscription('a', { ...options, fetcher: async () => response });
    assert.equal(result.fromCache, true); assert.equal(result.content, YAML);
    assert.equal(cancels, 1); assert.equal(textCalls, 0); assert.ok(pulls <= 2);
  }
});

test('R007 reproductions.scheduler_races: 40 rounds of 61 overlapping requests drain, cover every scene and veto writes', async () => {
  for (let iteration = 0; iteration < 40; iteration++) {
    const entered = gate(), held = gate(), seen = []; let cycles = 0, puts = 0;
    const config = createDefaultConfig({ mode: 'active' });
    const engine = new SmartHaEngine({ config, client: {
      getProxies: async () => { cycles++; if (cycles === 1) { entered.resolve(); await held.promise; } return { proxies: graph(['JP'], config) }; },
      probeNodeDelay: async (_name, { url }) => { seen.push(url); return { delay: 10 }; }, selectGroupProxy: async () => { puts++; },
    } });
    const first = engine.runHealthCheckCycle({ scenarioId: AI }); await entered.promise;
    const followups = Array.from({ length: 60 }, (_, i) => engine.runHealthCheckCycle({ scenarioId: [DAILY, undefined, SUB][i % 3], applySwitch: false }));
    const updating = iteration % 2 ? engine.updateConfig({ hysteresis: { minImprovementMs: 40 } }) : Promise.resolve();
    engine.startScheduler(); const stop = engine.stopScheduler(); held.resolve();
    await Promise.all([first, ...followups, updating, stop]); await flush();
    for (const scene of Object.values(config.scenarios)) assert.ok(seen.includes(scene.probeUrl));
    assert.equal(puts, 0); assert.ok(cycles <= 4); assert.equal(engine.pendingUpdates, 0);
    assert.equal(engine.scheduledTasks.size, 0); assert.equal(engine.cyclePromise, null);
  }
});
