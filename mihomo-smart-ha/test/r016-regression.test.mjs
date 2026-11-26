import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { compileMihomoOverride, generateOverrideScript } from '../src/override/index.mjs';
import { DEFAULT_GROUP_NAMES, SCENARIO_IDS } from '../src/contracts.mjs';

const DAILY = DEFAULT_GROUP_NAMES[SCENARIO_IDS.DAILY_NON_HK];
const AI = DEFAULT_GROUP_NAMES[SCENARIO_IDS.AI_AGY_CODEX];
const sub = DEFAULT_GROUP_NAMES[SCENARIO_IDS.SUB_UPDATE];
const json = value => JSON.parse(JSON.stringify(value));
const find = (config, name) => config['proxy-groups'].find(group => group.name === name);

function assertNoCycles(config) {
  const edges = new Map();
  for (const node of config.proxies ?? []) edges.set(node.name, [node['dialer-proxy']].filter(Boolean));
  for (const [name, provider] of Object.entries(config['proxy-providers'] ?? {})) {
    edges.set(`provider:${name}`, [provider.proxy, provider['dialer-proxy'], ...(provider.payload ?? []).map(node => node['dialer-proxy'])].filter(Boolean));
  }
  for (const group of config['proxy-groups'] ?? []) edges.set(group.name, [...(group.proxies ?? []), ...(group.use ?? []).map(name => `provider:${name}`)]);
  function visit(name, path = []) {
    assert.ok(!path.includes(name), `cycle: ${[...path, name].join(' -> ')}`);
    for (const next of edges.get(name) ?? []) visit(next, [...path, name]);
  }
  for (const name of edges.keys()) visit(name);
}

test('R016 legacy selectors are hidden and their rules/DNS detours are taken over without cycles across recompilation', () => {
  const input = {
    dns: {
      nameserver: ['https://dns.cloudflare.com/dns-query#节点选择', 'https://dns.google/dns-query#节点选择&h3=true', 'https://doh.pub/dns-query#DIRECT'],
      'nameserver-policy': { 'geosite:google': 'https://dns.google/dns-query#节点选择', 'rule-set:cn': ['https://doh.pub/dns-query'] },
    },
    proxies: [{ name: 'JP', type: 'ss', 'dialer-proxy': '上游' }, { name: 'US', type: 'ss' }],
    'proxy-providers': {
      via: { type: 'http', url: 'https://provider.invalid', proxy: '下载链' },
      inline: { type: 'inline', payload: [{ name: 'inline node', 'dialer-proxy': '内联上游' }] },
    },
    'proxy-groups': [
      { name: '节点选择', type: 'select', proxies: ['US', AI, DAILY, 'US'], use: ['via', 'inline'] },
      { name: '上游', type: 'select', proxies: ['DIRECT'] },
      { name: '下载链', type: 'select', proxies: ['DIRECT'] },
      { name: '内联上游', type: 'select', proxies: ['DIRECT'] },
      { name: 'other', type: 'url-test', proxies: ['US'] },
    ],
    'rule-providers': {
      Proxy: { type: 'file', behavior: 'classical', path: './proxy.yaml' },
      'overseas-ai': { type: 'file', behavior: 'classical', path: './overseas-ai.list' },
    },
    rules: ['RULE-SET,overseas-ai,节点选择', 'RULE-SET,Proxy,节点选择', 'IP-CIDR,8.8.8.8/32,节点选择,no-resolve', 'MATCH,节点选择'],
  };
  for (const kind of ['native', 'verge', 'flclash']) {
    const script = kind === 'native' ? null : generateOverrideScript({}, kind).script;
    const compile = data => script ? json(vm.runInNewContext(`${script}\nmain(input)`, { input: data })) : compileMihomoOverride(data, {}).config;
    const once = compile(input);
    assert.deepEqual(find(once, '节点选择'), { name: '节点选择', type: 'select', proxies: [DAILY, AI], hidden: true });
    assert.deepEqual(find(once, '上游').proxies, ['DIRECT']);
    assert.deepEqual(find(once, '下载链').proxies, ['DIRECT']);
    assert.deepEqual(find(once, '内联上游').proxies, ['DIRECT']);
    assert.deepEqual(find(once, 'other').proxies, ['US']);
    assert.ok(once.rules.includes(`RULE-SET,overseas-ai,${AI}`));
    assert.ok(once.rules.includes(`RULE-SET,Proxy,${DAILY}`));
    assert.ok(once.rules.includes(`IP-CIDR,8.8.8.8/32,${DAILY},no-resolve`));
    assert.deepEqual(once.dns.nameserver, [`https://dns.cloudflare.com/dns-query#${DAILY}`, `https://dns.google/dns-query#${DAILY}&h3=true`, 'https://doh.pub/dns-query#DIRECT']);
    assert.equal(once.dns['nameserver-policy']['geosite:google'], `https://dns.google/dns-query#${DAILY}`);
    assertNoCycles(once);
    const twice = compile(once);
    assert.deepEqual(twice, once, kind);
    assertNoCycles(twice);
  }
});

test('R016 authenticated local CONNECT relay and proxy transport use only fixture listeners', async () => {
  const fixture = fileURLToPath(new URL('./helpers/r016-proxy-integration.mjs', import.meta.url));
  const cert = fileURLToPath(new URL('./fixtures/r016-localhost-cert.pem', import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [fixture], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert }, timeout: 30000,
  });
  assert.match(stdout, /R016 proxy integration passed/);
  assert.doesNotMatch(stderr, /UnhandledPromiseRejection/);
});
