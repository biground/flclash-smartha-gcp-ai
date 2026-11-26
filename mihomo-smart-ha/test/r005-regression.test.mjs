import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createDefaultConfig, SCENARIO_IDS, DEFAULT_GROUP_NAMES, DEFAULT_REGEX_PATTERNS, RESERVED_GROUP_NAMES,
  SmartHaEngine, MihomoClient, SubscriptionRelay, validateSubscriptionPayload,
  compileMihomoOverride, generateOverrideScript, filterCandidateNodes, createAppServer,
  createMockMihomoServer, createSmartHaRuntime,
} from '../src/index.mjs';

const { SUB_UPDATE: SUB, AI_AGY_CODEX: AI, DAILY_NON_HK: DAILY } = SCENARIO_IDS;
const IDS = [SUB, AI, DAILY];
const YAML = 'proxies:\n  - {name: JP01, type: ss, server: jp.invalid, port: 443}\n';
const b64 = text => Buffer.from(text).toString('base64');
const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const flush = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));
const nativeFetch = globalThis.fetch;
const origins = new Set();
globalThis.fetch = (input, options) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  assert.ok(origins.has(url.origin), `R005 blocked non-fixture request: ${url.origin}`);
  return nativeFetch(input, options);
};
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mihomo-r005-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function proxies(members = ['JP01', 'HK01']) {
  return {
    ...Object.fromEntries(members.map(name => [name, { name, type: 'Shadowsocks' }])),
    ...Object.fromEntries(IDS.map(id => [DEFAULT_GROUP_NAMES[id], { type: 'Selector', all: members, now: members[0] }])),
  };
}
async function mock(t, initial = {}) {
  const server = await createMockMihomoServer({ proxies: proxies(), ...initial });
  origins.add(server.url);
  t.after(async () => { await server.closeAsync(); origins.delete(server.url); });
  return server;
}
async function appFor(t, runtime) {
  const app = createAppServer(runtime);
  await app.start(0);
  const origin = `http://127.0.0.1:${app.getAddress().port}`;
  origins.add(origin);
  t.after(async () => { await app.stop(); origins.delete(origin); });
  return async (path, method = 'GET', body) => {
    const response = await fetch(`${origin}${path}`, { method, headers: { 'Content-Type': 'application/json', Origin: origin },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
}

test('R005-B01: Core and REST reject every illegal Header secret without reflecting credentials', async t => {
  const engine = new SmartHaEngine({ client: {} });
  const request = await appFor(t, engine);
  for (const char of ['\r', '\n', '\0', '\t', '\x01', '\x08', '\x0b', '\x1f', '\x7f', '\u0100']) {
    const secret = `006-synthetic${char}header-secret`;
    assert.throws(() => new MihomoClient({ controllerUrl: 'http://controller.invalid', secret }), /secret|密钥|Header/i);
    assert.throws(() => new SmartHaEngine({ config: { mihomo: { secret } }, client: {} }), /secret|密钥|Header/i);
    await assert.rejects(engine.updateConfig({ mihomo: { secret } }), /secret|密钥|Header/i);
    const response = await request('/api/config', 'PUT', { mihomo: { secret } });
    assert.equal(response.status, 400);
    assert.ok(!response.text.includes('006-synthetic'));
  }
});

test('R005-B01: Client, controller, probe, switch and scheduler errors redact secret and Bearer tokens in state and snapshots', async t => {
  const secret = '006-whole-synthetic-secret';
  const message = `bad header ${secret}; Bearer unrelated-token`;
  const safe = text => { assert.ok(!text.includes(secret)); assert.ok(!text.includes('unrelated-token')); };
  const client = new MihomoClient({ controllerUrl: 'http://controller.invalid', secret, fetcher: async () => { throw new Error(message); } });
  await assert.rejects(client.getProxies(), error => { safe(error.stack); return true; });
  const storagePath = join(await temp(t), 'runtime.json');
  const stub = { getProxies: async () => { throw new Error(message); }, probeNodeDelay: async () => { throw new Error(message); }, selectGroupProxy: async () => { throw new Error(message); } };
  const engine = new SmartHaEngine({ config: { mode: 'active', mihomo: { secret }, hysteresis: { failureThreshold: 1 } }, client: stub, storagePath });
  safe(JSON.stringify(await engine.runHealthCheckCycle()));
  const request = await appFor(t, engine);
  safe((await request('/api/state')).text);
  stub.getProxies = async () => ({ proxies: proxies() });
  safe(JSON.stringify(await engine.runHealthCheckCycle()));
  let saved = JSON.parse(await readFile(storagePath, 'utf8'));
  safe(JSON.stringify({ state: saved.state, health: saved.health }));
  stub.probeNodeDelay = async () => ({ delay: 10 });
  // Start from a group member that is not a candidate to exercise the switch error.
  stub.getProxies = async () => ({ proxies: {
    ...proxies(), [DEFAULT_GROUP_NAMES[DAILY]]: { type: 'Selector', all: ['JP01', 'HK01'], now: 'unavailable' },
  } });
  safe(JSON.stringify(await engine.runHealthCheckCycle()));
  engine.runHealthCheckCycle = async () => { throw new Error(message); };
  engine.startScheduler();
  await flush();
  await engine.stopScheduler();
  safe(JSON.stringify(engine.getState()));
});

test('R005-B02: Content-Length and streamed decoded bytes are bounded, cancelled, and preserve LKG', async t => {
  const cacheDir = await temp(t);
  const relay = new SubscriptionRelay({ cacheDir, maxPayloadBytes: 256, subscriptions: [{ id: 'a', url: 'https://a.invalid/sub' }], fetcher: async () => new Response(YAML) });
  await relay.fetchSubscription('a');
  let cancelled = 0, pulled = 0;
  const oversized = length => new Response(new ReadableStream({ pull(controller) { pulled++; if (pulled > 4) controller.close(); else controller.enqueue(new Uint8Array(200)); }, cancel() { cancelled++; } }),
    { headers: length ? { 'Content-Length': length } : {} });
  for (const length of ['1099511627776', null, '1']) {
    pulled = 0;
    const result = await relay.fetchSubscription('a', { fetcher: async () => oversized(length) });
    assert.equal(result.fromCache, true);
    assert.equal(result.content, YAML);
    assert.match(result.warning, /limit|large|超限/i);
    assert.ok(pulled < 5, 'stream must stop promptly');
  }
  assert.equal(cancelled, 3);
  const result = await relay.fetchSubscription('a', { fetcher: async () => '字'.repeat(100) });
  assert.equal(result.fromCache, true, 'count UTF-8 bytes rather than JS code units');
});

test('R005-B02: Oversized local cache and metadata are rejected before unbounded reading', async t => {
  const cacheDir = await temp(t);
  const relay = new SubscriptionRelay({ cacheDir, maxPayloadBytes: 256, fetcher: async () => YAML });
  await relay.fetchSubscription('a', { url: 'https://a.invalid' });
  const files = await readdir(cacheDir);
  const content = files.find(name => name.endsWith('.txt'));
  const metadata = files.find(name => name.endsWith('.meta.json'));
  await writeFile(join(cacheDir, metadata), 'x'.repeat(70 * 1024));
  const recovered = await relay.fetchSubscription('a', { url: 'https://a.invalid', fetcher: async () => { throw new Error('offline'); } });
  assert.equal(recovered.content, YAML, 'oversized metadata is ignored, bounded valid txt remains recoverable');
  await writeFile(join(cacheDir, content), YAML + '#'.repeat(1024));
  const result = await relay.fetchSubscription('a', { url: 'https://a.invalid', fetcher: async () => { throw new Error('offline'); } });
  assert.equal(result.ok, false);
});

test('R005-B02: Global relay concurrency is bounded across distinct subscription IDs', async t => {
  const held = gate(), entered = gate();
  let active = 0, peak = 0, started = 0;
  const relay = new SubscriptionRelay({ cacheDir: await temp(t), maxConcurrentFetches: 2, fetcher: async () => {
    active++; started++; peak = Math.max(peak, active); if (started === 2) entered.resolve();
    await held.promise; active--; return YAML;
  } });
  const requests = Array.from({ length: 6 }, (_, i) => relay.fetchSubscription(`s${i}`, { url: 'https://fixture.invalid' }));
  await entered.promise;
  await flush();
  const beforeRelease = started;
  held.resolve();
  assert.ok((await Promise.all(requests)).every(item => item.ok));
  assert.equal(beforeRelease, 2);
  assert.equal(peak, 2);
});

const badYaml = [
  YAML + 'rules: [\n', YAML + 'rules: {a: [b}\n', YAML + 'rules: ["unfinished]\n',
  YAML + "rules: ['unfinished]\n", YAML + 'garbage without colon\n',
  YAML + 'rules:\n  -\n', YAML + 'dns:\n  enhanced-mode: fake-ip\n    bad: indentation\n',
  YAML.replace('port: 443', 'port: 0'), YAML.replace('port: 443', 'port: 65536'),
  YAML.replace('port: 443', 'port: 1.5'), YAML.replace(', port: 443', ''),
  YAML.replace('name: JP01', 'name: ""'), YAML.replace('server: jp.invalid', 'server: ""'),
  YAML.replace('type: ss, ', ''), YAML.replace('server: jp.invalid, ', ''),
  YAML + 'proxy-providers: {a: {type: http, url: https://provider.invalid}\n',
  YAML + 'rules: [MATCH,DIRECT]\ntrailing garbage\n',
  YAML + 'rules:\n  -\n  - MATCH,DIRECT\n', YAML.replace('type: ss', 'type: nonsense'),
  YAML.replace('server: jp.invalid', 'server: 999.999.999.999'),
];
const badLinks = ['ss://garbage', 'vmess://eyJ2IjoiMiJ9', 'vmess://garbage', 'ssr://garbage',
  'vmess://' + b64(JSON.stringify({ add: 'vmess.invalid', port: '443' })),
  'vless://user@:443', 'trojan://pw@host.invalid:0', 'hy2://pw@host.invalid:65536',
  'hysteria://host.invalid', 'hysteria2://host.invalid:no', 'tuic://id:pw@host.invalid',
  'socks5://host.invalid:0', 'ss://YWVzOnB3', 'ss://' + b64('aes:pw@host.invalid:0')];

test('R005-B03: Entire YAML structure and every proxy field reject all R005 corruption examples', () => {
  for (const text of badYaml) assert.equal(validateSubscriptionPayload(text).ok, false, text);
  assert.equal(validateSubscriptionPayload(YAML).ok, true);
  assert.equal(validateSubscriptionPayload(YAML + 'dns:\n  nameserver:\n').ok, true, 'null is legal YAML, not syntax corruption');
  assert.equal(validateSubscriptionPayload('proxies: [\n {name: "JP, 01", type: ss, server: jp.invalid, port: 443}\n]\nrules:\n - MATCH,DIRECT\n').ok, true);
});

test('R005-B03: Share links decode actual protocols and require a host and valid port', () => {
  for (const text of badLinks) assert.equal(validateSubscriptionPayload(b64(text)).ok, false, text);
  const links = [
    'vmess://' + b64(JSON.stringify({ ps: 'JP', id: 'd342d11e-d424-4583-b36e-524ab1f0afa4', add: 'vmess.invalid', port: '443' })),
    'ss://YWVzOnB3@ss.invalid:443#JP', 'ss://' + b64('aes-128-gcm:password@ss.invalid:443').replace(/=+$/, ''),
    'ssr://' + b64('ssr.invalid:443:origin:aes-128-cfb:plain:cHc/?'),
    ...['vless', 'trojan', 'hysteria', 'hysteria2', 'hy2', 'tuic', 'socks5'].map(scheme => `${scheme}://user@host.invalid:443`),
  ];
  assert.equal(validateSubscriptionPayload(b64(links.join('\n'))).nodeCount, links.length);
});

test('R005-B03: Every corrupt payload leaves the last good disk snapshot usable after restart', async t => {
  const cacheDir = await temp(t), url = 'https://airport.invalid/sub';
  const relay = new SubscriptionRelay({ cacheDir, fetcher: async () => YAML });
  await relay.fetchSubscription('a', { url });
  for (const payload of [...badYaml, ...badLinks.map(b64)]) {
    const result = await relay.fetchSubscription('a', { url, fetcher: async () => payload });
    assert.equal(result.fromCache, true, payload);
    assert.equal(result.content, YAML);
  }
  const restarted = new SubscriptionRelay({ cacheDir, fetcher: async () => { throw new Error('offline'); } });
  assert.equal((await restarted.fetchSubscription('a', { url })).content, YAML);
});

// v1.19.34 parser.go adds explicit proxies as a compatible provider; groupbase.go
// applies exclude-filter to ALL merged provider members, then inserts empty-fallback.
function expandGroups(compiled, providerNodes) {
  const result = { DIRECT: { type: 'Direct' }, REJECT: { type: 'Reject' } };
  for (const name of providerNodes) result[name] = { name, type: 'Shadowsocks' };
  for (const group of compiled['proxy-groups']) {
    const members = [...group.proxies, ...(group.use ?? []).flatMap(() => providerNodes)];
    const filter = group['exclude-filter'] ? new RegExp(group['exclude-filter'].replace(/^\(\?i\)/, ''), 'i') : null;
    let all = [...new Set(members)].filter(name => !filter?.test(name));
    if (!all.length) all = [group['empty-fallback'] ?? 'COMPATIBLE'];
    result[group.name] = { type: group.type === 'select' ? 'Selector' : group.type, all, now: all[0] };
  }
  return result;
}
function liveExit(expanded, name, alive) {
  if (expanded[name]?.all) return expanded[name].all.map(ref => liveExit(expanded, ref, alive)).find(Boolean) ?? null;
  return alive.includes(name) ? name : null;
}
const providerConfig = { 'proxy-providers': { p: { type: 'http', url: 'https://provider.invalid' } } };

test('R005-B04: Provider expansion retains main selectors and fallback chains for JP+HK and HK-only, including strict mode', async () => {
  for (const allow of [true, false]) for (const nodes of [['JP01', 'HK01'], ['HK01']]) {
    const app = createDefaultConfig({ mode: 'active', filters: { allowHkFallbackWhenAllNonHkDead: allow }, hysteresis: { failureThreshold: 1 } });
    for (const client of ['direct', 'universal', 'verge', 'flclash']) {
      let compiled;
      if (client === 'direct') compiled = compileMihomoOverride(providerConfig, app).config;
      else { const ctx = vm.createContext({}); vm.runInContext(generateOverrideScript(app, client).script, ctx); compiled = plain(ctx.main(providerConfig)); }
      const expanded = expandGroups(compiled, nodes);
      for (const id of [AI, DAILY]) {
        const main = compiled['proxy-groups'].find(group => group.name === app.scenarios[id].groupName);
        assert.equal(main['empty-fallback'], 'REJECT');
        assert.ok(expanded[main.name].all.includes(main.proxies[0]));
        assert.ok(expanded[main.proxies[0]].all.length);
        assert.equal(expanded[main.name].all.includes('HK01'), allow);
        if (allow) {
          assert.equal(liveExit(expanded, main.proxies[0], nodes), nodes[0]);
          assert.equal(liveExit(expanded, main.proxies[0], ['HK01']), 'HK01');
          if (nodes.length === 2) assert.equal(liveExit(expanded, main.proxies[0], ['JP01', 'HK01']), 'JP01');
        }
        if (!allow) assert.deepEqual(filterCandidateNodes([main.proxies[0]], app.filters).hkNodes, []);
      }
      // R007 core_override_security: all 16 exported/provider combinations also
      // pass through the real engine for healthy -> HK-only -> recovery cycles.
      let alive = nodes;
      const engine = new SmartHaEngine({ config: app, client: {
        getProxies: async () => ({ proxies: expanded }),
        probeNodeDelay: async name => { if (!alive.includes(name)) throw new Error('offline'); return { delay: name === 'HK01' ? 5 : 50 }; },
        selectGroupProxy: async (group, name) => { expanded[group].now = name; },
      } });
      const expected = nodes.length === 2 ? ['JP01', allow ? 'HK01' : null, 'JP01'] : Array(3).fill(allow ? 'HK01' : null);
      const observed = { [AI]: [], [DAILY]: [] };
      for (const live of [nodes, ['HK01'], nodes]) {
        alive = live;
        const state = await engine.runHealthCheckCycle({ force: true });
        for (const id of [AI, DAILY]) observed[id].push(state.scenarios[id].recommended);
      }
      for (const id of [AI, DAILY]) assert.deepEqual(observed[id], expected, `${client} ${id} allow=${allow}`);
    }
  }
});

test('R005-B04: Provider-only Mock integration prefers JP, degrades to HK, and restores JP through generated selectors', async t => {
  for (const nodes of [['JP01', 'HK01'], ['HK01']]) {
    const config = createDefaultConfig({ mode: 'active', hysteresis: { failureThreshold: 1 } });
    const compiled = compileMihomoOverride(providerConfig, config).config;
    const server = await mock(t, { proxies: expandGroups(compiled, nodes) });
    const engine = new SmartHaEngine({ config: { ...config, mihomo: { ...config.mihomo, controllerUrl: server.url } } });
    for (const name of nodes) server.setProbe(name, '*', { delay: name === 'HK01' ? 5 : 50 });
    let state = await engine.runHealthCheckCycle();
    for (const id of [AI, DAILY]) assert.equal(state.scenarios[id].currentSelected, nodes[0]);
    if (nodes.length === 2) {
      server.setProbe('JP01', '*', { status: 503 });
      state = await engine.runHealthCheckCycle();
      for (const id of [AI, DAILY]) assert.equal(state.scenarios[id].currentSelected, 'HK01');
      server.setProbe('JP01', '*', { delay: 100 });
      state = await engine.runHealthCheckCycle();
      for (const id of [AI, DAILY]) assert.equal(state.scenarios[id].currentSelected, 'JP01');
    }
  }
});

test('R005-B05: stopScheduler cancels cycles queued behind config persistence and drains before returning', async () => {
  const entered = gate(), held = gate();
  let gets = 0, writes = 0;
  const engine = new SmartHaEngine({ config: { mode: 'active' }, client: {
    getProxies: async () => { gets++; return { proxies: proxies() }; }, probeNodeDelay: async () => ({ delay: 5 }), selectGroupProxy: async () => { writes++; },
  } });
  engine.persist = async () => { entered.resolve(); await held.promise; };
  const update = engine.updateConfig({});
  await entered.promise;
  engine.startScheduler();
  let stopped = false;
  const stopping = engine.stopScheduler().then(() => { stopped = true; });
  await flush();
  const returnedBeforeDrain = stopped;
  held.resolve();
  await Promise.all([update, stopping]);
  await flush();
  assert.equal(returnedBeforeDrain, false);
  assert.equal(gets, 0);
  assert.equal(writes, 0);
});

test('R005-B05: stopScheduler vetoes writes from a running cycle and supports a new scheduler generation', async () => {
  const held = gate(), entered = gate(); let writes = 0;
  const engine = new SmartHaEngine({ config: { mode: 'active' }, client: {
    getProxies: async () => { entered.resolve(); await held.promise; return { proxies: proxies() }; },
    probeNodeDelay: async name => ({ delay: name === 'HK01' ? 5 : 50 }), selectGroupProxy: async () => { writes++; },
  } });
  engine.startScheduler(); await entered.promise;
  const stopping = engine.stopScheduler(); held.resolve(); await stopping;
  assert.equal(writes, 0);
  engine.startScheduler(); await flush(); await engine.stopScheduler();
  assert.ok(writes > 0);
});

test('R005-B06: All local rule containers remove process variants and cascading dangling sub-rule/Rule-Set references', () => {
  const input = { ...providerConfig,
    rules: ['SUB-RULE,(DOMAIN-SUFFIX,example.com),legacy', 'SUB-RULE,(NETWORK,TCP),empty', 'RULE-SET,processset,DIRECT', 'RULE-SET,mixed,DIRECT', 'MATCH,DIRECT'],
    'sub-rules': { legacy: ['PROCESS-NAME,app,DIRECT', 'PROCESS-PATH-REGEX,.*exe,DIRECT', 'DOMAIN,keep.invalid,DIRECT'], empty: ['PROCESS-NAME-REGEX,app,DIRECT'],
      nested: ['SUB-RULE,(NETWORK,TCP),empty'] },
    'rule-providers': { processset: { type: 'inline', behavior: 'classical', payload: ['PROCESS-PATH,/app'] },
      mixed: { type: 'inline', behavior: 'classical', payload: ['PROCESS-NAME-REGEX,app', 'DOMAIN,keep.invalid'] },
      remote: { type: 'http', behavior: 'classical', url: 'https://rules.invalid/a' } },
  };
  const direct = compileMihomoOverride(input, createDefaultConfig());
  assert.ok(direct.summary.warnings.some(w => /sub-rule/i.test(w)));
  assert.ok(direct.summary.warnings.some(w => /provider|payload/i.test(w)));
  for (const client of ['direct', 'universal', 'verge', 'flclash']) {
    const context = vm.createContext({});
    if (client !== 'direct') vm.runInContext(generateOverrideScript({}, client).script, context);
    const config = client === 'direct' ? direct.config : plain(context.main(input));
    assert.doesNotMatch(JSON.stringify(config), /PROCESS-(?:NAME|PATH)/i);
    assert.equal(config['sub-rules'].empty, undefined);
    assert.equal(config['sub-rules'].nested, undefined);
    assert.ok(config.rules.every(rule => !/,(empty|processset)$|RULE-SET,processset,/.test(rule)));
    assert.deepEqual(config['rule-providers'].mixed.payload, ['DOMAIN,keep.invalid']);
    assert.deepEqual(config['rule-providers'].remote, input['rule-providers'].remote);
  }
});

test('R005-B07: Mock models target status independently, expected reaches /delay, and zero delay is failure', async t => {
  const server = await mock(t);
  const client = new MihomoClient({ controllerUrl: server.url });
  const url = 'https://openai.invalid/models';
  server.setProbe('JP01', url, { delay: 12, targetStatus: 403 });
  assert.deepEqual(await client.probeNodeDelay('JP01', { url }), { delay: 12, targetVerified: true });
  await assert.rejects(client.probeNodeDelay('JP01', { url, expectedStatus: '200-204,401' }), /target status not expected/);
  assert.deepEqual(await client.probeNodeDelay('JP01', { url, expectedStatus: '403' }), { delay: 12, targetVerified: true });
  server.setProbe('JP01', url, { delay: 12, targetStatus: 401 });
  assert.deepEqual(await client.probeNodeDelay('JP01', { url, expectedStatus: '200-204,401' }), { delay: 12, targetVerified: true });
  const zero = new MihomoClient({ controllerUrl: server.url, fetcher: async () => Response.json({ delay: 0 }) });
  await assert.rejects(zero.probeNodeDelay('JP01', { url }), /delay/i);
  const engine = new SmartHaEngine({ client: { getProxies: async () => ({ proxies: proxies() }), probeNodeDelay: async () => ({ delay: 0 }) } });
  const state = await engine.runHealthCheckCycle({ applySwitch: false });
  assert.ok(IDS.every(id => state.scenarios[id].recommended === null && state.scenarios[id].candidates.every(node => !node.healthy)));
});

test('R005-B07: AI rejects fast 403/502 and Google 401 while real OpenAI 401 plus Google 200 wins', async t => {
  const members = ['blocked403', 'blocked502', 'google401', 'good401', 'good200', 'zero'];
  const server = await mock(t, { proxies: proxies(members) });
  const config = createDefaultConfig({ mihomo: { controllerUrl: server.url } });
  const scene = config.scenarios[AI];
  for (const name of members) {
    server.setProbe(name, scene.probeUrl, { delay: name === 'good200' ? 100 : 5, targetStatus: name === 'blocked403' ? 403 : name === 'blocked502' ? 502 : name === 'good200' ? 200 : 401 });
    server.setProbe(name, scene.secondaryProbeUrl, { delay: name === 'good200' ? 100 : 5, targetStatus: name === 'google401' ? 401 : 200 });
  }
  server.setProbe('zero', scene.probeUrl, { delay: 0 });
  const state = await new SmartHaEngine({ config }).runHealthCheckCycle({ scenarioId: AI });
  assert.equal(state.scenarios[AI].recommended, 'good401');
  assert.deepEqual(state.scenarios[AI].candidates.filter(node => node.healthy).map(node => node.name).sort(), ['good200', 'good401']);
  assert.ok(server.probeHistory.every(item => item.expected === (item.url === scene.probeUrl ? '200-204,401' : '200-204')));
});

test('R005-B07: Defaults, custom status criteria and generated url-test/fallback groups share expected-status', () => {
  const defaults = createDefaultConfig();
  assert.equal(defaults.scenarios[SUB].expectedStatus, '200-399');
  assert.equal(defaults.scenarios[AI].expectedStatus, '200-204,401');
  assert.equal(defaults.scenarios[AI].secondaryExpectedStatus, '200-204');
  assert.equal(defaults.scenarios[DAILY].expectedStatus, '200-204');
  for (const client of ['direct', 'universal', 'verge', 'flclash']) {
    const app = createDefaultConfig({ scenarios: { [AI]: { expectedStatus: '200,401' } } });
    const context = vm.createContext({});
    if (client !== 'direct') vm.runInContext(generateOverrideScript(app, client).script, context);
    const config = client === 'direct' ? compileMihomoOverride(providerConfig, app).config : plain(context.main(providerConfig));
    for (const id of IDS) {
      const main = config['proxy-groups'].find(group => group.name === app.scenarios[id].groupName);
      const automatic = config['proxy-groups'].find(group => group.name === main.proxies[0]);
      assert.equal(automatic['expected-status'], app.scenarios[id].expectedStatus);
      for (const name of automatic.type === 'fallback' && id !== SUB ? automatic.proxies : []) {
        assert.equal(config['proxy-groups'].find(group => group.name === name)['expected-status'], app.scenarios[id].expectedStatus);
      }
    }
  }
});

test('R005-B08: HTML permits an empty secondary URL and the real form handler saves/reloads it through REST', async t => {
  const html = await readFile(new URL('../src/web/index.html', import.meta.url), 'utf8');
  const input = id => html.match(new RegExp(`<input\\b[^>]*\\bid="${id}"[^>]*>`, 'i'))?.[0];
  assert.ok(input('ai-secondary-url'));
  assert.doesNotMatch(input('ai-secondary-url'), /\brequired(?:\s|=|>)/i);
  assert.match(input('ai-probe-url'), /\brequired(?:\s|=|>)/i);
  const engine = new SmartHaEngine({ client: {} });
  const request = await appFor(t, engine);
  class Element {
    constructor() { this.value = ''; this.children = []; this.dataset = {}; this.listeners = {}; this.classList = { add() {}, remove() {}, toggle() {} }; }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    setAttribute() {}
    querySelector() { return null; }
  }
  const elements = new Map();
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    querySelectorAll: () => [], createElement: () => new Element(), createTextNode: () => new Element(),
  };
  const saved = gate(), savedAgain = gate(); let writes = 0;
  const context = { document, location: { port: '0' }, window: {}, navigator: {}, URL, Date, console,
    setInterval() {}, setTimeout() {}, clearTimeout() {},
    fetch: async (path, options = {}) => {
      const response = await request(path, options.method, options.body ? JSON.parse(options.body) : undefined);
      if (options.method === 'PUT') { writes++; saved.resolve(); if (writes === 2) savedAgain.resolve(); }
      return { ok: response.status === 200, json: async () => JSON.parse(response.text) };
    },
  };
  vm.runInNewContext(await readFile(new URL('../src/web/app.js', import.meta.url), 'utf8'), context);
  for (let i = 0; i < 20 && !elements.get('ai-probe-url')?.value; i++) await flush();
  assert.ok(elements.get('ai-secondary-url').value);
  elements.get('ai-secondary-url').value = '';
  elements.get('ai-form').listeners.submit({ preventDefault() {}, submitter: new Element() });
  await saved.promise;
  assert.equal(engine.getConfig().scenarios[AI].secondaryProbeUrl, '');
  await flush();
  assert.equal(elements.get('ai-secondary-url').value, '');
  vm.runInNewContext(await readFile(new URL('../src/web/app.js', import.meta.url), 'utf8'), context);
  await flush();
  // Saving other AI options after the optional probe has been disabled still works.
  elements.get('agy-preset').checked = false;
  elements.get('ai-form').listeners.submit({ preventDefault() {}, submitter: new Element() });
  await savedAgain.promise;
  assert.equal(engine.getConfig().scenarios[AI].enableBuiltInAgyDomains, false);
});

test('R005-B09/R007-N04: raw and generated HK patterns compile with Go regexp; this is not a regexp2 runtime test', async t => {
  const hk = ['HK01', '[HK] 01', 'US-HKG02', 'VIP_HK_1', 'Node-HK', 'Hong-Kong 01', 'Hong_Kong', 'Hong.Kong', 'Hong\u00a0Kong', '🇭🇰 01'];
  const others = ['Tashkent UZ 01', 'Ashkelon IL 01', '港澳台专线-台湾', '连云港-日本专线', 'Hong\tKong'];
  const result = filterCandidateNodes([...hk, ...others], createDefaultConfig().filters);
  assert.deepEqual(result.hkNodes, hk);
  assert.deepEqual(result.nonHkNodes, others);
  assert.doesNotMatch(DEFAULT_REGEX_PATTERNS.HK_NODE, /\(\?(?:[=!]|<[=!])/);
  const dir = await temp(t), path = join(dir, 'regex.go');
  const inputPath = join(dir, 'regex.json');
  const generated = compileMihomoOverride(providerConfig).config['proxy-groups'].find(group => group.type === 'url-test' && group.url === createDefaultConfig().scenarios[DAILY].probeUrl)['exclude-filter'];
  await writeFile(inputPath, JSON.stringify({ patterns: ['(?i)' + DEFAULT_REGEX_PATTERNS.HK_NODE, generated], hk, others }));
  await writeFile(path, 'package main\nimport("encoding/json";"os";"regexp")\nfunc main(){var x struct{Patterns,Hk,Others []string}; b,_:=os.ReadFile(os.Args[1]); if json.Unmarshal(b,&x)!=nil{panic("json")}; for _,p:=range x.Patterns{r:=regexp.MustCompile(p); for _,s:=range x.Hk{if !r.MatchString(s){panic(s)}};for _,s:=range x.Others{if r.MatchString(s){panic(s)}}}}\n');
  await promisify(execFile)('go', ['run', path, inputPath], { timeout: 60000,
    env: { ...process.env, GOTOOLCHAIN: 'local', GOWORK: 'off', GOPROXY: 'off' } });
});

test('R005-N01: Different URL requests never join flights or inherit each other\'s LKG', async t => {
  const held = gate(), entered = gate(), url = 'https://old.invalid/sub';
  const relay = new SubscriptionRelay({ cacheDir: await temp(t), subscriptions: [{ id: 'a', url }], fetcher: async () => { entered.resolve(); await held.promise; return YAML; } });
  const old = relay.fetchSubscription('a'); await entered.promise;
  relay.subscriptions = [{ id: 'a', url: 'https://new.invalid/sub' }];
  const current = relay.fetchSubscription('a', { fetcher: async () => { throw new Error('offline'); } });
  held.resolve();
  assert.notEqual(current, old);
  assert.equal((await current).ok, false);
  assert.equal((await old).ok, false, 'old in-flight response is revoked after URL edit');
  assert.equal((await relay.fetchSubscription('a', { fetcher: async () => YAML.replace('JP01', 'NEW') })).ok, true);
  assert.equal((await relay.fetchSubscription('a', { fetcher: async () => { throw new Error('offline'); } })).content.includes('NEW'), true);
});

test('R005-N01: In-place subscription URL edits also revoke old in-flight responses', async t => {
  const entered = gate(), held = gate();
  const item = { id: 'a', url: 'https://old.invalid' };
  const relay = new SubscriptionRelay({ cacheDir: await temp(t), subscriptions: [item], fetcher: async () => { entered.resolve(); await held.promise; return YAML; } });
  const pending = relay.fetchSubscription('a'); await entered.promise;
  item.url = 'https://new.invalid'; held.resolve();
  assert.equal((await pending).ok, false);
});

test('R005-N01: REST rejects disabled/deleted subscriptions with a seeded LKG, and URL edits cannot reuse old cache', async t => {
  const server = await mock(t);
  server.setSubscription('/a', YAML);
  const dataDir = await temp(t);
  const sub = { id: 'a', name: 'A', url: server.url + '/a', enabled: true };
  const runtime = createSmartHaRuntime({ dataDir, client: {}, config: { scenarios: { [SUB]: { subscriptions: [sub] } } } });
  const request = await appFor(t, runtime);
  assert.equal((await request('/sub/a')).status, 200);
  for (const subscriptions of [[{ ...sub, enabled: false }], [], [{ ...sub, url: server.url + '/new-offline' }]]) {
    assert.equal((await request('/api/config', 'PUT', { scenarios: { [SUB]: { subscriptions } } })).status, 200);
    assert.notEqual((await request('/sub/a')).status, 200);
  }
});

test('R005-N02: Overlapping scenario/full requests supplement missing coverage while read-only requests veto all joined writes', async () => {
  for (const secondId of [DAILY, undefined]) {
    const held = gate(), entered = gate(), probed = [];
    const engine = new SmartHaEngine({ config: { mode: 'active' }, client: {
      getProxies: async () => { entered.resolve(); await held.promise; return { proxies: proxies() }; },
      probeNodeDelay: async (_name, { url }) => { probed.push(url); return { delay: 10 }; },
      selectGroupProxy: async () => assert.fail('read-only overlap must veto writes'),
    } });
    const first = engine.runHealthCheckCycle({ scenarioId: AI }); await entered.promise;
    const second = engine.runHealthCheckCycle({ scenarioId: secondId, applySwitch: false });
    held.resolve(); await Promise.all([first, second]);
    const config = engine.getConfig();
    assert.ok(probed.includes(config.scenarios[DAILY].probeUrl));
    if (!secondId) assert.ok(probed.includes(config.scenarios[SUB].probeUrl));
  }
});

test('R005-N03: Core, REST, direct override and standalone scripts reject unsafe timeout, controller and reserved names consistently', async t => {
  const engine = new SmartHaEngine({ client: {} });
  const request = await appFor(t, engine);
  const internal = RESERVED_GROUP_NAMES;
  const invalid = [
    ...[0, 30001, 32768, 120000].map(probeTimeoutMs => ({ mihomo: { probeTimeoutMs } })),
    ...['http://controller.invalid/?q=x', 'http://controller.invalid/#fragment'].map(controllerUrl => ({ mihomo: { controllerUrl } })),
    ...internal.map(groupName => ({ scenarios: { [AI]: { groupName } } })),
    { scenarios: { [AI]: { expectedStatus: '403-garbage' } } },
  ];
  for (const patch of invalid) {
    await assert.rejects(engine.updateConfig(patch));
    const response = await request('/api/config', 'PUT', patch);
    assert.equal(response.status, 400, JSON.stringify(patch));
    assert.throws(() => compileMihomoOverride(providerConfig, createDefaultConfig(patch)));
    assert.throws(() => generateOverrideScript(patch));
  }
  for (const probeTimeoutMs of [1, 30000]) {
    assert.equal((await request('/api/config', 'PUT', { mihomo: { probeTimeoutMs } })).status, 200);
    assert.doesNotThrow(() => compileMihomoOverride(providerConfig, createDefaultConfig({ mihomo: { probeTimeoutMs } })));
  }
});
