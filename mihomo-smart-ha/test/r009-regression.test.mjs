import './helpers/fixture-network-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { parseDocument } from 'yaml';
import { SubscriptionRelay, validateSubscriptionPayload } from '../src/core/sub-relay.mjs';
import { compileMihomoOverride, generateOverrideScript } from '../src/override/index.mjs';

const corpus = JSON.parse(await readFile(new URL('./fixtures/subscription-corpus.json', import.meta.url), 'utf8'));
const seed = 'proxies:\n - {name: old-LKG, type: ss, server: old.invalid, port: 443}\n';
const subscriptions = [{ id: 'a', url: 'https://airport.invalid/sub' }];
const offline = async () => { throw new Error('fixture offline'); };
const b64 = text => Buffer.from(text).toString('base64');

test('R011-N02: corpus IDs are globally unique and rejection reasons are explicit', () => {
  const samples = [...corpus.legal, ...corpus.invalid];
  assert.equal(new Set(samples.map(sample => sample.id)).size, samples.length);
  for (const sample of corpus.invalid) {
    assert.ok(['kernel_rejects', 'app_policy', 'unverified'].includes(sample.reason), sample.id);
  }
  for (const id of ['bad_port_1.5', 'bad_inline_port_1.5', 'r005_yaml_10', 'bad_port_"0x10000"']) {
    assert.equal(corpus.invalid.find(sample => sample.id === id).reason, 'app_policy', id);
  }
});

test('R011-N01: port hopping supports protocol-specific ranges and rejects invalid endpoints', () => {
  const yaml = fields => `proxies:\n - {name: JP, type: ${fields}}\n`;
  const inline = fields => `proxy-providers: {local: {type: inline, payload: [{name: JP, type: ${fields}}]}}`;
  for (const payload of [yaml, inline]) {
    for (const fields of [
      'hysteria2, server: hy.invalid, ports: "20000-30000", password: fixture',
      'hysteria2, server: hy.invalid, ports: "443,8443", password: fixture',
      'hysteria2, server: hy.invalid, ports: "[8443]-[443]/9000", port: 0, password: fixture',
      'hysteria2, server: hy.invalid, ports: "443", port: "0x0", password: fixture',
      'hysteria, server: hy.invalid, ports: "443,8443-9000", up: 10 Mbps, down: 20 Mbps',
    ]) assert.equal(validateSubscriptionPayload(payload(fields)).ok, true, fields);
    for (const fields of [
      'hysteria2, server: hy.invalid',
      'hysteria2, server: hy.invalid, ports: "nope"',
      'hysteria2, server: hy.invalid, ports: "+443"',
      'hysteria2, server: hy.invalid, port: 443, ports: "443-nope"',
      'hysteria2, server: hy.invalid, port: nope, ports: "443,8443"',
      `hysteria2, server: hy.invalid, ports: "${Array(29).fill('443').join(',')}"`,
      'hysteria, server: hy.invalid, ports: "443/8443"',
      'hysteria, server: hy.invalid, ports: "+443"',
      'hysteria, server: hy.invalid, ports: "443,,8443"',
      'hysteria, server: hy.invalid, ports: "443,8443", protocol: wechat-video',
      'hysteria, server: hy.invalid, ports: "443,8443", protocol: udp, obfs-protocol: faketcp',
      'tuic, server: hy.invalid, ports: "443,8443"',
      'ss, server: hy.invalid, ports: "443,8443"',
    ]) assert.equal(validateSubscriptionPayload(payload(fields)).ok, false, fields);
  }
});
async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mihomo-r009-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function diskSnapshot(cacheDir) {
  const files = await readdir(cacheDir);
  return {
    text: await readFile(join(cacheDir, files.find(file => file.endsWith('.txt'))), 'utf8'),
    meta: await readFile(join(cacheDir, files.find(file => file.endsWith('.meta.json'))), 'utf8'),
  };
}

test('R009 unified legal corpus: every payload validates, delivers online, updates LKG and survives offline restart/cold start', async t => {
  const root = await temporary(t);
  for (const [i, sample] of corpus.legal.entries()) await t.test(sample.id, async () => {
    const validation = validateSubscriptionPayload(sample.payload);
    assert.equal(validation.ok, true, JSON.stringify(validation));
    assert.equal(validation.nodeCount, sample.nodeCount);
    assert.equal(validation.providerCount, sample.providerCount);
    const cacheDir = join(root, String(i));
    const relay = new SubscriptionRelay({ cacheDir, subscriptions, fetcher: async () => new Response(seed) });
    assert.equal((await relay.fetchSubscription('a')).content, seed);
    const online = await relay.fetchSubscription('a', { fetcher: async () => new Response(sample.payload) });
    assert.equal(online.ok, true);
    assert.equal(online.fromCache, false, 'legal subscription must replace old LKG');
    assert.equal(online.content, sample.payload);
    assert.equal(online.warning, undefined, 'LKG persistence must succeed');
    const saved = await diskSnapshot(cacheDir), meta = JSON.parse(saved.meta);
    assert.equal(saved.text, sample.payload);
    assert.equal(meta.sha256, createHash('sha256').update(sample.payload).digest('hex'));
    assert.equal(meta.nodeCount, sample.nodeCount);
    assert.equal(meta.providerCount, sample.providerCount);
    const restored = await new SubscriptionRelay({ cacheDir, subscriptions, fetcher: offline }).fetchSubscription('a');
    assert.equal(restored.ok, true);
    assert.equal(restored.fromCache, true);
    assert.equal(restored.content, sample.payload);
    const cold = await new SubscriptionRelay({ cacheDir: join(root, 'cold-' + i), subscriptions, fetcher: async () => sample.payload }).fetchSubscription('a');
    assert.equal(cold.ok, true);
    assert.equal(cold.fromCache, false);
    assert.equal(cold.content, sample.payload);
  });
});

test('R009 unified invalid corpus: every payload rejects, preserves LKG bytes/metadata and cannot seed a cold cache', async t => {
  const root = await temporary(t);
  for (const [i, sample] of corpus.invalid.entries()) await t.test(sample.id, async () => {
    assert.equal(validateSubscriptionPayload(sample.payload).ok, false, sample.id);
    const cacheDir = join(root, String(i));
    const relay = new SubscriptionRelay({ cacheDir, subscriptions, fetcher: async () => seed });
    await relay.fetchSubscription('a');
    const before = await diskSnapshot(cacheDir);
    const rejected = await relay.fetchSubscription('a', { fetcher: async () => new Response(sample.payload) });
    assert.equal(rejected.ok, true, 'existing valid LKG remains available');
    assert.equal(rejected.fromCache, true);
    assert.equal(rejected.content, seed);
    assert.deepEqual(await diskSnapshot(cacheDir), before);
    const restored = await new SubscriptionRelay({ cacheDir, subscriptions, fetcher: offline }).fetchSubscription('a');
    assert.equal(restored.fromCache, true);
    assert.equal(restored.content, seed);
    const cold = await new SubscriptionRelay({ cacheDir: join(root, 'cold-' + i), subscriptions, fetcher: async () => sample.payload }).fetchSubscription('a');
    assert.equal(cold.ok, false);
  });
});

test('R009-B01: yaml core scalars stay bool/int; quoted optional scalars and inline providers stay compatible', () => {
  const sample = corpus.legal.find(sample => sample.id === 'core_bool_int_fields');
  const doc = parseDocument(sample.payload, { customTags: [], resolveKnownTags: false, merge: true });
  const proxy = doc.toJS().proxies[0];
  assert.equal(proxy.port, '443');
  assert.equal(proxy.udp, true);
  assert.equal(proxy.tls, true);
  assert.equal(proxy.alterId, 0);
  assert.equal(validateSubscriptionPayload(sample.payload).ok, true);
});

// All scheme labels in v1.19.34 common/convert/converter.go's outer switch.
test('R009-B04: all 18 converter schemes have a standalone legal subscription', () => {
  const schemes = ['hysteria', 'hysteria2', 'hy2', 'hysteria2+realm', 'hy2+realm', 'tuic', 'trojan',
    'vless', 'vmess', 'ss', 'ssr', 'socks', 'socks5', 'socks5h', 'http', 'https', 'anytls', 'mierus'];
  for (const scheme of schemes) {
    const sample = corpus.legal.find(sample => Buffer.from(sample.payload, 'base64').toString().startsWith(scheme + '://'));
    assert.ok(sample, scheme + ' fixture');
    assert.equal(validateSubscriptionPayload(sample.payload).ok, true, scheme);
  }
});

test('R009-B02: standard/raw/URL-safe SSR, CRLF and noncanonical trailing bits follow Go base64 decoders', () => {
  const ssr = 'ssr.invalid:443:origin:aes-128-cfb:plain:cHc/?remarks=JP?X';
  for (const encoding of ['base64', 'base64url']) for (const padded of [true, false]) {
    let inner = Buffer.from(ssr).toString(encoding);
    inner = padded ? inner.padEnd(Math.ceil(inner.length / 4) * 4, '=') : inner.replace(/=+$/, '');
    const outer = b64('ssr://' + inner);
    assert.equal(validateSubscriptionPayload(outer).ok, true, encoding + '/' + padded);
    assert.equal(validateSubscriptionPayload(outer.replace(/.{40}/g, '$&\r\n')).ok, true);
  }
  for (const sample of corpus.legal.filter(sample => /noncanonical|ssr_.*(?:escape|padding|utf8)/.test(sample.id))) {
    assert.equal(validateSubscriptionPayload(sample.payload).ok, true, sample.id);
  }
});

test('R009-B02: large legal Base64 subscriptions stay within the byte limit without regexp stack overflow', () => {
  const payload = b64('#'.repeat(512 * 1024) + '\ntrojan://pw@trojan.invalid:443#JP');
  assert.equal(validateSubscriptionPayload(payload).nodeCount, 1);
});

const reportedRules = [
  'AND,((PROCESS-NAME,fixture.exe),(NETWORK,TCP)),DIRECT',
  'OR,((PROCESS-PATH,/fixture),(DOMAIN,example.com)),DIRECT',
  'NOT,((PROCESS-NAME-REGEX,fixture.*)),DIRECT',
  'PROCESS-NAME-WILDCARD,fixture*,DIRECT',
  'PROCESS-PATH-WILDCARD,/fixture*,DIRECT',
];
// Complete leaf types: v1.19.34 rules/parser.go lines 57-73;
// rules/common/process.go lines 30-39 and rules/common/uid.go lines 41-49 call FindProcess.
// https://github.com/MetaCubeX/mihomo/blob/v1.19.34/rules/parser.go
// https://github.com/MetaCubeX/mihomo/blob/v1.19.34/rules/common/process.go
// https://github.com/MetaCubeX/mihomo/blob/v1.19.34/rules/common/uid.go
const kernelProcessTypes = ['PROCESS-NAME', 'PROCESS-PATH', 'PROCESS-NAME-REGEX', 'PROCESS-PATH-REGEX',
  'PROCESS-NAME-WILDCARD', 'PROCESS-PATH-WILDCARD', 'UID'];
function compile(client, input) {
  if (client === 'direct') return compileMihomoOverride(input);
  const context = vm.createContext({ input });
  const { script } = generateOverrideScript({}, client);
  assert.doesNotMatch(script, /\bimport\s|\brequire\s*\(/);
  vm.runInContext(script, context, { timeout: 1000 });
  const config = context.main(input);
  const summary = vm.runInContext('engine.compileMihomoOverride(input, appConfig).summary', context);
  return JSON.parse(JSON.stringify({ config, summary }));
}

for (const client of ['direct', 'universal', 'verge', 'flclash']) {
  test(`R009-B03 ${client}: all five reported rules are removed from all three containers`, () => {
    const input = { rules: [...reportedRules, 'MATCH,DIRECT'], 'sub-rules': { local: [...reportedRules] },
      'rule-providers': { local: { type: 'inline', behavior: 'classical', payload: reportedRules.map(rule => rule.replace(/,DIRECT$/, '')) } } };
    const { config, summary } = compile(client, input);
    assert.doesNotMatch(JSON.stringify(config), /PROCESS-/i);
    assert.equal(config['sub-rules'].local, undefined);
    assert.equal(config['rule-providers'].local, undefined);
    assert.equal(summary.warnings.filter(warning => /Removed a disallowed/.test(warning)).length, 15);
    assert.deepEqual(input['sub-rules'].local, reportedRules, 'input remains unmodified');
  });
  test(`R009-B03 ${client}: seven kernel types, future types, nested logic and malformed parentheses; domain data survives`, () => {
    const nestedNot = 'NOT,((PROCESS-PATH-WILDCARD,/fixture*))';
    const nestedAnd = `AND,((NETWORK,TCP),(${nestedNot}))`;
    const bad = [...kernelProcessTypes.map(type => ' ' + type.toLowerCase() + ',fixture,DIRECT'),
      'pRoCeSs-FUTURE,fixture,DIRECT',
      `OR,((DOMAIN,example.com),(${nestedAnd})),DIRECT`,
      'SUB-RULE,(PROCESS-NAME,fixture),local',
      'AND,((DOMAIN,example.com),(PROCESS-NAME,broken),DIRECT',
      'OR,(DOMAIN,process-name.com,DIRECT',
    ];
    const good = ['DOMAIN,process-name.com,DIRECT', 'DOMAIN,+.process-name.example.com,DIRECT',
      'AND,((DOMAIN,process-name.com),(NETWORK,TCP)),DIRECT',
      'OR,((DOMAIN,process-path.com),(NOT,((DOMAIN,process-name.com)))),DIRECT',
      'AND,((DOMAIN-REGEX,foo(process-name)\\.com),(NETWORK,TCP)),DIRECT',
      'OR,(DOMAIN,example.com,DIRECT',
    ];
    const domains = { type: 'inline', behavior: 'domain', payload: ['+.process-name.example.com'] };
    const input = { rules: [...bad, ...good], 'sub-rules': { local: [...bad, ...good] },
      'rule-providers': { domains, local: { type: 'inline', behavior: 'classical', payload: [...bad, ...good] } } };
    const { config, summary } = compile(client, input);
    for (const rule of bad) {
      assert.ok(!config.rules.includes(rule), rule);
      assert.ok(!config['sub-rules'].local.includes(rule), rule);
      assert.ok(!config['rule-providers'].local.payload.includes(rule), rule);
    }
    for (const rule of good) assert.ok(config.rules.includes(rule), rule);
    assert.deepEqual(config['sub-rules'].local, good);
    assert.deepEqual(config['rule-providers'].local.payload, good);
    assert.deepEqual(config['rule-providers'].domains, domains);
    assert.ok(summary.warnings.some(warning => /malformed.*logic|logic.*malformed/i.test(warning)));
  });
  test(`R011-B01 ${client}: UID leaves and nested conditions are removed in all local containers`, () => {
    const bad = ['UID,1000,DIRECT', 'uId,1000,DIRECT',
      'AND,((UID,1000),(NETWORK,TCP)),DIRECT',
      'NOT,((OR,((UID,0),(DOMAIN,a.com)))),DIRECT',
      'SUB-RULE,(UID,1000),local',
      'SUB-RULE,(AND,((DOMAIN,a.com),(uId,1000))),local',
      'OR,((DOMAIN,a.com),(UID,1000),DIRECT'];
    const good = ['DOMAIN,uid.example.com,DIRECT', 'DOMAIN-SUFFIX,uid-1000.example,DIRECT',
      'AND,((DOMAIN,uid.example.com),(NETWORK,TCP)),DIRECT'];
    const input = { rules: [...bad, ...good], 'sub-rules': { local: [...bad, ...good] },
      'rule-providers': { local: { type: 'inline', behavior: 'classical', payload: [...bad, ...good] } } };
    const { config } = compile(client, input);
    for (const rules of [config.rules, config['sub-rules'].local, config['rule-providers'].local.payload]) {
      for (const rule of bad) assert.ok(!rules.includes(rule), rule);
      for (const rule of good) assert.ok(rules.includes(rule), rule);
    }
  });
}
