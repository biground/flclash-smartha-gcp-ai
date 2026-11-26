import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createMockMihomoServer } from '../src/mock/mock-mihomo-server.mjs';
import { createAppServer } from '../src/server/index.mjs';
import { compileMihomoOverride } from '../src/override/index.mjs';
import { SCENARIO_IDS, DEFAULT_GROUP_NAMES } from '../src/contracts.mjs';

const SUB = SCENARIO_IDS.SUB_UPDATE;
const AI = SCENARIO_IDS.AI_AGY_CODEX;
const DAILY = SCENARIO_IDS.DAILY_NON_HK;
const HK = '🇭🇰 香港 01';
const COMPACT_HK = 'HK02';
const JP = '🇯🇵 日本 Tokyo';
const SG = '🇸🇬 新加坡';
const US = '🇺🇸 美国';
const INFO = ['剩余流量 100 GB', '套餐到期 2027'];
const NODES = [HK, COMPACT_HK, JP, SG, US];
const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const cliPath = join(projectRoot, 'bin', 'cli.mjs');
const execFileAsync = promisify(execFile);
const plain = value => JSON.parse(JSON.stringify(value));
const fixtureOrigins = new Set();
const nativeFetch = globalThis.fetch;
// Reject a regression before any request can escape the currently running fixtures.
globalThis.fetch = (input, options) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  assert.ok(fixtureOrigins.has(url.origin), `Non-fixture network request blocked: ${url.origin}`);
  return nativeFetch(input, options);
};

function rawAirportConfig() {
  return {
    proxies: [...NODES, ...INFO].map(name => ({ name, type: 'ss', server: 'node.invalid', port: 443 })),
    'proxy-groups': [{ name: '原始机场', type: 'select', proxies: NODES }],
    rules: ['GEOIP,LAN,DIRECT', 'PROCESS-NAME,old-app.exe,原始机场', 'PROCESS-PATH,/old/app,原始机场', 'MATCH,原始机场'],
  };
}

function executeOverride(script, input = rawAirportConfig()) {
  const context = vm.createContext({ input: structuredClone(input) });
  vm.runInContext(script, context, { timeout: 1000 });
  return plain(vm.runInContext('main(input)', context, { timeout: 1000 }));
}

// Convert actual generated groups to the shape returned by Mihomo's /proxies.
// Never widen member lists here: missing HK members must fail the real outage story.
function loadCompiledGroups(mock, compiled) {
  for (const proxy of compiled.proxies) mock.state.proxies[proxy.name] = { ...proxy, type: 'Shadowsocks' };
  mock.state.proxies.DIRECT = { name: 'DIRECT', type: 'Direct' };
  mock.state.proxies.REJECT = { name: 'REJECT', type: 'Reject' };
  for (const group of compiled['proxy-groups']) {
    mock.state.proxies[group.name] = {
      name: group.name, type: group.type === 'select' ? 'Selector' : group.type,
      all: [...group.proxies], now: group.proxies[0],
    };
  }
}

async function runtimeApi() {
  const api = await import('../src/index.mjs').catch(error => assert.fail(`Unified runtime entry missing: ${error.code}`));
  assert.equal(typeof api.createSmartHaRuntime, 'function');
  return api;
}

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'mihomo-ha-004-'));
  const cleanup = [];
  let mock, runtime, app;
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    await app?.stop();
    await runtime?.stopScheduler();
    if (mock) { await mock.closeAsync(); fixtureOrigins.delete(mock.url); }
    await rm(dataDir, { recursive: true, force: true });
  });
  mock = await createMockMihomoServer({ secret: 'fixture-controller-secret' });
  fixtureOrigins.add(mock.url);
  assert.equal(mock.address().address, '127.0.0.1');
  const urls = Object.fromEntries(['sub', 'ai', 'secondary', 'daily'].map(key => [key, `${mock.url}/probe/${key}`]));
  const api = await runtimeApi();
  const discoveryDir = join(dataDir, 'discovery');
  const options = { dataDir, discoveryOptions: { searchDirs: [
    { path: join(discoveryDir, 'clash-verge'), client: 'verge' },
    { path: join(discoveryDir, 'FlClash'), client: 'flclash' }, discoveryDir,
  ] }, config: {
    mihomo: { controllerUrl: mock.url, secret: 'fixture-controller-secret', probeConcurrency: 3, probeTimeoutMs: 500 },
    hysteresis: { failureThreshold: 1 },
    scenarios: { [SUB]: { probeUrl: urls.sub }, [AI]: { probeUrl: urls.ai, secondaryProbeUrl: urls.secondary }, [DAILY]: { probeUrl: urls.daily } },
  } };
  runtime = api.createSmartHaRuntime(options);
  app = createAppServer(runtime);
  await app.start(0, '127.0.0.1');
  assert.equal(app.getAddress().address, '127.0.0.1');
  const url = `http://127.0.0.1:${app.getAddress().port}`;
  fixtureOrigins.add(url);
  t.after(() => fixtureOrigins.delete(url));
  const request = (path, method = 'GET', body) => new Promise((resolveRequest, reject) => {
    const req = http.request(`${url}${path}`, { method, headers: { 'Content-Type': 'application/json', Origin: url } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolveRequest({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  return { api, dataDir, mock, runtime, app, urls, request, options, cleanup };
}

function healthyProbes(mock, urls) {
  const profiles = { [HK]: [5, 5, 5, 5], [COMPACT_HK]: [6, 6, 6, 6], [JP]: [60, 10, { status: 502 }, 15], [SG]: [40, 50, 55, 30], [US]: [80, 90, 95, 70] };
  for (const [name, values] of Object.entries(profiles)) {
    Object.values(urls).forEach((url, index) => mock.setProbe(name, url, values[index]));
  }
}

test('Mock full stack: live override, dry-run, targeted active switching, explosion and non-HK recovery, LKG relay', async t => {
  const { dataDir, mock, runtime, urls, request, api, options } = await fixture(t);
  assert.equal(runtime.getConfig().mode, 'dry-run');
  assert.equal(mock.requestHistory.length, 0, 'construction and HTTP startup must be offline');
  const cpaRules = ['cpa.company.example', 'DOMAIN,relay.company.example', 'DOMAIN-KEYWORD,CoDex'];
  const updated = await request('/api/config', 'PUT', { scenarios: { [AI]: { customDomains: cpaRules, ruleSets: [
    { name: 'ai_classical', url: `${mock.url}/rules/ai.yaml`, behavior: 'classical', format: 'yaml' },
  ] }, [SUB]: { subscriptionDomains: ['airport.company.example'] } } });
  assert.equal(updated.status, 200, updated.text);
  assert.doesNotMatch(updated.text, /fixture-controller-secret/);
  const response = await request('/override.js?client=verge');
  assert.equal(response.status, 200);
  assert.doesNotMatch(response.text, /PROCESS-(NAME|PATH)|fixture-controller-secret/);
  const compiled = executeOverride(response.text);
  assert.deepEqual(compiled, plain(compileMihomoOverride(rawAirportConfig(), runtime.getConfig()).config));
  for (const id of [SUB, AI, DAILY]) {
    const group = compiled['proxy-groups'].find(item => item.name === DEFAULT_GROUP_NAMES[id]);
    assert.equal(group.type, 'select');
    assert.ok(INFO.every(name => !group.proxies.includes(name)));
  }
  const aiGroup = DEFAULT_GROUP_NAMES[AI];
  for (const rule of [`DOMAIN-SUFFIX,cpa.company.example,${aiGroup}`, `DOMAIN,relay.company.example,${aiGroup}`,
    `DOMAIN-KEYWORD,codex,${aiGroup}`, `RULE-SET,ai_classical,${aiGroup}`, `DOMAIN-SUFFIX,openai.com,${aiGroup}`,
    `DOMAIN-SUFFIX,gemini.google.com,${aiGroup}`, `DOMAIN-SUFFIX,airport.company.example,${DEFAULT_GROUP_NAMES[SUB]}`]) {
    assert.ok(compiled.rules.includes(rule), rule);
  }
  assert.ok(compiled.rules.every(rule => !/PROCESS-(NAME|PATH)/i.test(rule)));
  assert.equal(compiled.rules.at(-1), `MATCH,${DEFAULT_GROUP_NAMES.MAIN_ENTRY}`);
  loadCompiledGroups(mock, compiled);
  healthyProbes(mock, urls);

  let state = await runtime.runHealthCheckCycle();
  assert.equal(state.controllerConnected, true);
  assert.equal(state.scenarios[SUB].recommended, HK);
  assert.equal(state.scenarios[DAILY].recommended, JP);
  assert.equal(state.scenarios[AI].recommended, SG);
  assert.equal(state.scenarios[AI].candidates.find(node => node.name === JP).healthy, false);
  const manual = await request('/api/probe', 'POST', { applySwitch: true });
  assert.equal(manual.status, 200, manual.text);
  assert.deepEqual(mock.switchHistory, [], 'dry-run and manual probe must perform zero writes');
  assert.ok(mock.requestHistory.every(item => item.method === 'GET'));
  assert.ok(mock.maxConcurrentProbes <= 3);
  assert.ok(mock.probeHistory.every(item => NODES.includes(item.nodeName)));

  assert.equal((await request('/api/mode', 'POST', { mode: 'active' })).status, 200);
  state = await runtime.runHealthCheckCycle();
  assert.equal(state.lastError, null);
  assert.deepEqual(mock.switchHistory, [
    { groupName: DEFAULT_GROUP_NAMES[SUB], proxyName: HK },
    { groupName: aiGroup, proxyName: SG },
    { groupName: DEFAULT_GROUP_NAMES[DAILY], proxyName: JP },
  ]);
  // Even active mode's manual probe must never apply a new recommendation.
  mock.setProbe(SG, urls.ai, { status: 502 });
  mock.setProbe(SG, urls.secondary, { delay: 55, waitMs: 750 });
  const activeProbe = await request('/api/probe', 'POST', { scenarioId: AI, applySwitch: true });
  assert.equal(activeProbe.status, 200);
  assert.match(JSON.parse(activeProbe.text).quarantinedNodes.find(node => node.name === SG).reason, /probe 2:.*timeout/i);
  assert.equal(mock.switchHistory.length, 3);
  state = await runtime.runHealthCheckCycle();
  assert.equal(state.scenarios[AI].currentSelected, US, 'current AI exit fails over on the next normal cycle');

  for (const name of [JP, SG, US]) for (const url of Object.values(urls)) mock.setProbe(name, url, { status: 502 });
  state = await runtime.runHealthCheckCycle();
  assert.equal(state.scenarios[DAILY].currentSelected, HK);
  assert.equal(state.scenarios[DAILY].degraded, true);
  assert.equal(state.scenarios[AI].currentSelected, HK);
  assert.equal(state.lastError, null);
  healthyProbes(mock, urls);
  state = await runtime.runHealthCheckCycle(); // No force flag and no cooldown wait.
  assert.equal(state.scenarios[DAILY].currentSelected, JP);
  assert.equal(state.scenarios[DAILY].degraded, false);
  assert.equal(state.scenarios[DAILY].lastSwitchReason, 'non-hk-restored');
  assert.equal(state.scenarios[AI].currentSelected, SG);
  assert.ok(mock.switchHistory.every(item => [SUB, AI, DAILY].some(id => item.groupName === DEFAULT_GROUP_NAMES[id])));
  assert.equal(mock.state.proxies[DEFAULT_GROUP_NAMES.MAIN_ENTRY].now, DEFAULT_GROUP_NAMES[DAILY]);

  const yaml = 'proxies:\n  - {name: 日本订阅节点, type: ss, server: jp.invalid, port: 443}\n  - {name: 新加坡订阅节点, type: ss, server: sg.invalid, port: 443}\n';
  mock.setSubscription('/airport', yaml);
  const subscription = { id: 'main-airport', name: '主力机场', url: `${mock.url}/airport`, enabled: true };
  const save = () => request('/api/config', 'PUT', { scenarios: { [SUB]: { subscriptions: [subscription] } } });
  assert.equal((await save()).status, 200);
  const online = await request('/sub/main-airport');
  assert.equal(online.status, 200, online.text);
  assert.equal(online.headers['x-smartha-from-cache'], 'false');
  assert.equal(online.text, yaml);
  const cacheKey = `main-airport-${createHash('sha256').update(subscription.url).digest('hex')}`;
  const cachePath = join(dataDir, 'sub-cache', `${cacheKey}.txt`);
  assert.equal(await readFile(cachePath, 'utf8'), yaml);
  assert.equal(JSON.parse(await readFile(join(dataDir, 'sub-cache', `${cacheKey}.meta.json`), 'utf8')).nodeCount, 2);
  mock.setSubscription('/airport', { status: 502, contentType: 'text/html', body: '<html><title>Cloudflare 502</title>Bad Gateway</html>' });
  const cached = await request('/sub/main-airport');
  assert.equal(cached.status, 200, cached.text);
  assert.equal(cached.headers['x-smartha-from-cache'], 'true');
  assert.equal(cached.text, yaml);
  assert.equal(await readFile(cachePath, 'utf8'), yaml);
  // Editing an existing URL must update the live relay as well as engine config.
  const replacement = yaml.replace('日本订阅节点', '新版日本节点');
  mock.setSubscription('/airport-v2', replacement);
  subscription.url = `${mock.url}/airport-v2`;
  assert.equal((await save()).status, 200);
  assert.equal((await request('/sub/main-airport')).text, replacement);
  assert.equal((await runtime.fetchSubscriptionRelay('main-airport', { fetcher: async () => yaml })).content, yaml);
  const restored = api.createSmartHaRuntime({ dataDir, discoveryOptions: options.discoveryOptions });
  assert.equal(restored.getConfig().mode, 'active');
  assert.deepEqual(restored.getConfig().scenarios[AI].customDomains, cpaRules);
  assert.equal((await restored.fetchSubscriptionRelay('main-airport')).content, replacement);
  await restored.stopScheduler();
  assert.equal((await request('/api/state')).status, 200);
});

test('Runtime allows a single AI probe and partial default updates, with sanitized filesystem-only discovery', async t => {
  const { runtime, mock, urls, request, dataDir, api } = await fixture(t);
  loadCompiledGroups(mock, compileMihomoOverride(rawAirportConfig(), runtime.getConfig()).config);
  healthyProbes(mock, urls);
  let response = await request('/api/config', 'PUT', { scenarios: { [AI]: { secondaryProbeUrl: '' } } });
  assert.equal(response.status, 200, response.text);
  response = await request('/api/config', 'PUT', { mihomo: { probeConcurrency: 2 } });
  assert.equal(response.status, 200, response.text);
  const before = mock.probeHistory.length;
  const state = await runtime.runHealthCheckCycle({ scenarioId: AI });
  assert.equal(state.scenarios[AI].recommended, JP);
  assert.ok(mock.probeHistory.slice(before).every(item => item.url === urls.ai));
  assert.deepEqual(mock.switchHistory, []);
  const discoveryDir = join(dataDir, 'discovery');
  await mkdir(discoveryDir);
  const path = join(discoveryDir, 'config.yaml');
  const yaml = `external-controller: ${mock.url}\nsecret: 'discovery-test-secret'\n`;
  await writeFile(path, yaml);
  const requestCount = mock.requestHistory.length;
  for (const result of [await runtime.discoverLocalControllers(), await api.discoverLocalControllers({ searchDirs: [discoveryDir] }),
    JSON.parse((await request('/api/discover')).text)]) {
    assert.equal(result.detected.length, 1);
    assert.equal(result.detected[0].hasSecret, true);
    assert.equal(result.detected[0].controllerUrl, mock.url);
    assert.ok(!('secretValue' in result.detected[0]));
    assert.doesNotMatch(JSON.stringify(result), /discovery-test-secret/);
  }
  assert.equal(mock.requestHistory.length, requestCount);
  assert.equal(await readFile(path, 'utf8'), yaml);
  for (const name of ['createDefaultConfig', 'mergeConfig', 'generateOverrideScript', 'compileMihomoOverride',
    'MihomoClient', 'SmartHaEngine', 'SubscriptionRelay', 'validateSubscriptionPayload', 'createAppServer', 'createMockMihomoServer']) {
    assert.equal(typeof api[name], 'function', `${name} root export`);
  }
  // An older snapshot may have classified compact HK names as non-HK. Recompute
  // identity flags from today's policy rather than trusting persisted health flags.
  const snapshotPath = join(dataDir, 'runtime.json');
  const snapshot = JSON.parse(await readFile(snapshotPath, 'utf8'));
  snapshot.health[AI][COMPACT_HK].isHk = false;
  await writeFile(snapshotPath, JSON.stringify(snapshot));
  const restored = api.createSmartHaRuntime({ dataDir });
  const recovered = await restored.runHealthCheckCycle({ scenarioId: AI });
  assert.equal(recovered.scenarios[AI].recommended, JP);
  assert.equal(recovered.scenarios[AI].candidates.find(node => node.name === COMPACT_HK).isHk, true);
  await restored.stopScheduler();
});

test('discovery apply selects the exact client configuration, persists its secret and authenticates without exposing it over HTTP', async t => {
  const { runtime, mock, urls, request, dataDir, api } = await fixture(t);
  const vergeDir = join(dataDir, 'discovery', 'clash-verge');
  const flDir = join(dataDir, 'discovery', 'FlClash');
  await mkdir(vergeDir, { recursive: true });
  await mkdir(flDir, { recursive: true });
  const vergePath = join(vergeDir, 'config.yaml');
  const flPath = join(flDir, 'config.yaml');
  await writeFile(vergePath, `external-controller: ${mock.url}\nsecret: ''\n`);
  await writeFile(flPath, `external-controller: ${mock.url}\nsecret: 'fixture-controller-secret'\n`);
  await runtime.updateConfig({ mihomo: { secret: '' } });
  loadCompiledGroups(mock, compileMihomoOverride(rawAirportConfig(), runtime.getConfig()).config);
  healthyProbes(mock, urls);
  const checked = async (...args) => {
    const response = await request(...args);
    assert.doesNotMatch(response.text, /fixture-controller-secret|secretValue/);
    return response;
  };
  const list = JSON.parse((await checked('/api/discover')).text).detected;
  assert.deepEqual(list.map(item => [item.client, item.configPath]), [['verge', vergePath], ['flclash', flPath]]);
  const missing = await checked('/api/discover/apply', 'POST', { configPath: `${flPath}.missing` });
  assert.equal(missing.status, 404);
  assert.equal(mock.requestHistory.length, 0);
  const applied = await checked('/api/discover/apply', 'POST', { configPath: flPath, client: 'verge' });
  assert.equal(applied.status, 200, applied.text);
  const body = JSON.parse(applied.text);
  assert.deepEqual(body.applied, { client: 'flclash', controllerUrl: mock.url, hasSecret: true, configPath: flPath });
  assert.equal(body.config.mihomo.secret, '');
  assert.equal(body.config.mihomo.hasSecret, true);
  assert.equal(body.config.mode, 'dry-run');
  assert.equal(mock.requestHistory.length, 0, 'discovery and import are filesystem-only');
  const state = await runtime.runHealthCheckCycle();
  assert.equal(state.controllerConnected, true, state.lastError);
  assert.ok(mock.requestHistory.some(item => item.path === '/proxies'));
  assert.deepEqual(mock.switchHistory, []);
  await checked('/api/config');
  await checked('/api/state');
  await checked('/api/probe', 'POST', {});
  const restored = api.createSmartHaRuntime({ dataDir, discoveryOptions: { searchDirs: [] } });
  assert.equal(restored.getConfig().mihomo.secret, 'fixture-controller-secret');
  const emptyApp = createAppServer(restored);
  await emptyApp.start(0, '127.0.0.1');
  t.after(() => emptyApp.stop());
  const emptyOrigin = `http://127.0.0.1:${emptyApp.getAddress().port}`;
  fixtureOrigins.add(emptyOrigin);
  t.after(() => fixtureOrigins.delete(emptyOrigin));
  const empty = await fetch(`${emptyOrigin}/api/discover/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: emptyOrigin }, body: '{}' });
  assert.equal(empty.status, 404);
  const emptyText = await empty.text();
  assert.equal(JSON.parse(emptyText).error, '未发现匹配的本机客户端控制器配置');
  assert.doesNotMatch(emptyText, /fixture-controller-secret|secretValue/);
  const cleared = await checked('/api/discover/apply', 'POST', { client: 'verge' });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(JSON.parse(cleared.text).applied.configPath, vergePath);
  assert.equal(runtime.getConfig().mihomo.secret, '');
  assert.equal(JSON.parse(cleared.text).config.mihomo.hasSecret, false);
  assert.equal((await runtime.applyDiscoveredController({}, { searchDirs: [] })).ok, false);
  const first = await checked('/api/discover/apply', 'POST', {});
  assert.equal(JSON.parse(first.text).applied.configPath, vergePath);
  assert.equal(runtime.getConfig().mode, 'dry-run');
  await runtime.updateConfig({ mode: 'active' });
  const overridden = await runtime.applyDiscoveredController({}, { searchDirs: [{ path: flDir, client: 'flclash' }] });
  assert.equal(overridden.applied.configPath, flPath);
  assert.equal(runtime.getConfig().mode, 'active', 'import preserves an existing mode as well');
});

test('CLI start auto-discovers in temporary APPDATA, honors preferred client and continues without a match', async t => {
  const { dataDir, mock } = await fixture(t);
  const { runCli } = await import('../bin/cli.mjs');
  const appData = join(dataDir, 'isolated-appdata');
  const verge = join(appData, 'clash-verge');
  const flclash = join(appData, 'com.follow', 'clash');
  await mkdir(verge, { recursive: true });
  await mkdir(flclash, { recursive: true });
  await writeFile(join(verge, 'config.yaml'), `external-controller: ${mock.url}\nsecret: 'verge-test-secret'\n`);
  await writeFile(join(flclash, 'config.yaml'), `external-controller: ${mock.url}\nsecret: 'fixture-controller-secret'\n`);
  const original = process.env.APPDATA;
  let handle;
  let output = '';
  const stdout = { write(text) { output += text; } };
  const args = ['start', '--data-dir', join(dataDir, 'cli-auto'), '--port', '0', '--no-scheduler', '--auto-discover'];
  try {
    process.env.APPDATA = appData;
    handle = await runCli([...args, '--prefer-client', 'flclash'], { stdout });
    assert.equal(handle.runtime.getConfig().mihomo.secret, 'fixture-controller-secret');
    assert.equal(handle.runtime.getConfig().mode, 'dry-run');
    assert.match(output, /flclash/i);
    assert.ok(output.includes(mock.url));
    assert.doesNotMatch(output, /fixture-controller-secret|verge-test-secret/);
    assert.equal(mock.requestHistory.length, 0);
    await handle.close();
    output = '';
    handle = await runCli(args, { stdout });
    assert.equal(handle.runtime.getConfig().mihomo.secret, 'verge-test-secret');
    await handle.close();
    process.env.APPDATA = join(dataDir, 'empty-appdata');
    output = '';
    handle = await runCli(args, { stdout });
    assert.match(output, /未.*发现/);
    assert.equal(handle.runtime.getConfig().mihomo.secret, 'verge-test-secret');
    assert.equal(handle.app.server.listening, true);
    await handle.close();
    await assert.rejects(runCli([...args, '--prefer-client', 'bad'], { stdout }), /prefer-client/);
    assert.equal(mock.requestHistory.length, 0);
  } finally {
    await handle?.close();
    if (original === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = original;
  }
});

test('CLI help, export and doctor subprocesses are offline and use temporary data only', async t => {
  const { dataDir, runtime, mock } = await fixture(t);
  await runtime.updateConfig({ scenarios: { [AI]: { customDomains: ['cli-cpa.example'] } } });
  const guard = join(dataDir, 'no-network.mjs');
  await writeFile(guard, 'globalThis.fetch = () => { throw new Error("CLI read-only command attempted network I/O"); };\n');
  const env = { ...process.env, APPDATA: join(dataDir, 'appdata') };
  const invoke = args => execFileAsync(process.execPath, ['--import', pathToFileURL(guard).href, cliPath, ...args], { cwd: projectRoot, env, timeout: 10000 });
  const beforeFiles = await readdir(dataDir);
  for (const args of [['--help'], ['-h'], ['help']]) {
    const result = await invoke(args);
    assert.match(result.stdout, /用法|使用/);
    for (const command of ['start', 'export-override', 'doctor']) assert.ok(result.stdout.includes(command));
  }
  const exported = await invoke(['export-override', '--client', 'flclash', '--data-dir', dataDir]);
  const compiled = executeOverride(exported.stdout);
  assert.ok(compiled.rules.includes(`DOMAIN-SUFFIX,cli-cpa.example,${DEFAULT_GROUP_NAMES[AI]}`));
  assert.doesNotMatch(exported.stdout, /PROCESS-(NAME|PATH)|fixture-controller-secret/);
  const out = join(dataDir, 'exports', 'verge.js');
  await invoke(['export-override', '--client', 'verge', '--data-dir', dataDir, '--out', out]);
  assert.ok(executeOverride(await readFile(out, 'utf8'))['proxy-groups'].length > 0);
  const discoveryDir = join(env.APPDATA, 'FlClash');
  await mkdir(discoveryDir, { recursive: true });
  const yamlPath = join(discoveryDir, 'config.yaml');
  const yaml = `external-controller: ${mock.url}\nsecret: 'doctor-fixture-secret'\n`;
  await writeFile(yamlPath, yaml);
  const snapshot = await readFile(join(dataDir, 'runtime.json'), 'utf8');
  const diagnosed = await invoke(['doctor', '--data-dir', dataDir]);
  assert.match(diagnosed.stdout, /flclash/i);
  assert.ok(diagnosed.stdout.includes(mock.url));
  assert.match(diagnosed.stdout, /密钥/);
  assert.doesNotMatch(diagnosed.stdout + diagnosed.stderr, /doctor-fixture-secret|fixture-controller-secret/);
  assert.equal(await readFile(yamlPath, 'utf8'), yaml);
  assert.equal(await readFile(join(dataDir, 'runtime.json'), 'utf8'), snapshot);
  assert.equal(mock.requestHistory.length, 0);
  assert.deepEqual(beforeFiles.filter(name => name.endsWith('.json')), ['runtime.json']);
  for (const args of [['export-override', '--client', 'bad'], ['start', '--mode', 'bad'], ['--port', '-1'], ['--unknown']]) {
    await assert.rejects(invoke([...args, '--data-dir', dataDir]), error => error.code !== 0);
  }
});

test('CLI start preserves saved mode, supports port zero/no scheduler, and drains signal shutdown', async t => {
  const { dataDir, mock, cleanup } = await fixture(t);
  const { runCli } = await import('../bin/cli.mjs').catch(error => assert.fail(`CLI entry missing: ${error.code}`));
  assert.equal(typeof runCli, 'function');
  const cliDir = join(dataDir, 'cli runtime with spaces');
  const sigintBefore = new Set(process.listeners('SIGINT'));
  const sigtermBefore = new Set(process.listeners('SIGTERM'));
  let output = '';
  const stdout = { write(text) { output += text; } };
  let handle;
  cleanup.push(() => handle?.close());
  const start = async (extra = []) => {
    output = '';
    handle = await runCli(['--data-dir', cliDir, '--port', '0', '--no-scheduler', ...extra], { stdout });
    assert.equal(handle.app.getAddress().address, '127.0.0.1');
    assert.ok(output.includes(`http://127.0.0.1:${handle.app.getAddress().port}`));
    return handle;
  };
  await start(['--controller', mock.url, '--secret', 'fixture-controller-secret']);
  assert.match(output, /🛡️ DRY-RUN \(只读观测，不切节点\)/);
  assert.equal(handle.runtime.getConfig().mode, 'dry-run');
  assert.equal(handle.runtime.getConfig().mihomo.controllerUrl, mock.url);
  assert.equal(mock.requestHistory.length, 0);
  const origin = `http://127.0.0.1:${handle.app.getAddress().port}`;
  fixtureOrigins.add(origin);
  t.after(() => fixtureOrigins.delete(origin));
  const updated = await fetch(`${origin}/api/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ hysteresis: { minImprovementMs: 40 } }) });
  assert.equal(updated.status, 200, await updated.text());
  const snapshotPath = join(cliDir, 'runtime.json');
  assert.equal(JSON.parse(await readFile(snapshotPath, 'utf8')).config.mode, 'dry-run');
  await handle.close();
  await handle.close();
  await start(['--mode', 'active']);
  assert.match(output, /⚡ ACTIVE \(自动高可用接管\)/);
  await handle.close();
  await start();
  assert.equal(handle.runtime.getConfig().mode, 'active', 'omitted --mode preserves saved consent');
  assert.match(output, /⚡ ACTIVE/);
  assert.doesNotMatch(output, /fixture-controller-secret/);
  const signalHandlers = process.listeners('SIGTERM').filter(listener => !sigtermBefore.has(listener));
  assert.equal(signalHandlers.length, 1);
  signalHandlers[0]();
  await handle.close();
  assert.equal(handle.app.server.listening, false);
  assert.deepEqual(new Set(process.listeners('SIGINT')), sigintBefore);
  assert.deepEqual(new Set(process.listeners('SIGTERM')), sigtermBefore);
  assert.equal(mock.requestHistory.length, 0);
  await start(['--mode', 'dry-run']);
  assert.equal(handle.runtime.getConfig().mode, 'dry-run');
  const interruptHandlers = process.listeners('SIGINT').filter(listener => !sigintBefore.has(listener));
  assert.equal(interruptHandlers.length, 1);
  interruptHandlers[0]();
  await handle.close();
});

test('CLI scheduler survives an unavailable Mock controller and keeps the Web panel reachable', async t => {
  const { dataDir, mock, cleanup } = await fixture(t);
  const { runCli } = await import('../bin/cli.mjs').catch(error => assert.fail(`CLI entry missing: ${error.code}`));
  mock.removeAllListeners('request');
  mock.on('request', (_req, res) => { res.writeHead(503); res.end('fixture unavailable'); });
  let output = '';
  const handle = await runCli(['start', '--data-dir', join(dataDir, 'offline'), '--port', '0', '--controller', mock.url], {
    stdout: { write(text) { output += text; } },
  });
  cleanup.push(() => handle.close());
  const deadline = Date.now() + 3000;
  while (!handle.runtime.getState().lastCycleAt && Date.now() < deadline) await sleep(5);
  assert.ok(handle.runtime.getState().lastCycleAt);
  assert.equal(handle.runtime.getState().controllerConnected, false);
  assert.match(handle.runtime.getState().lastError, /503/);
  const origin = `http://127.0.0.1:${handle.app.getAddress().port}`;
  fixtureOrigins.add(origin);
  t.after(() => fixtureOrigins.delete(origin));
  const initialHealth = await fetch(`${origin}/api/health`);
  assert.equal(initialHealth.status, 200);
  await initialHealth.text();
  assert.match(output, /DRY-RUN/);
  assert.deepEqual(mock.switchHistory, []);
  mock.removeAllListeners('request');
  mock.on('request', req => req.socket.destroy());
  const disconnected = await handle.runtime.runHealthCheckCycle();
  assert.equal(disconnected.controllerConnected, false);
  assert.ok(disconnected.lastError);
  const health = await fetch(`${origin}/api/health`);
  assert.equal(health.status, 200);
  await health.text();
  await handle.close();
});
