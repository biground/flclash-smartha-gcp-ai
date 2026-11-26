import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDefaultConfig, DEFAULT_GROUP_NAMES, SCENARIO_IDS } from '../src/contracts.mjs';
import * as core from '../src/core/index.mjs';

// Fail before any socket is opened if a regression accidentally uses a real controller
// or upstream URL. Only currently running fixture origins are allowed for fetch().
const nativeFetch = globalThis.fetch;
const fixtureOrigins = new Set();
globalThis.fetch = (input, options) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  assert.ok(fixtureOrigins.has(url.origin), `Test attempted non-fixture network request: ${url.origin}`);
  return nativeFetch(input, options);
};

const SUB = SCENARIO_IDS.SUB_UPDATE;
const AI = SCENARIO_IDS.AI_AGY_CODEX;
const DAILY = SCENARIO_IDS.DAILY_NON_HK;
const URLS = { sub: 'https://subscription.invalid/health', ai: 'https://openai.invalid/health',
  secondary: 'https://gemini.invalid/health', daily: 'https://daily.invalid/204' };
const JP = '🇯🇵 日本 / Tokyo 01';
const US = '🇺🇸 美国 #2';
const HK = '🇭🇰 香港 01';
const INFO = '剩余流量 100 GB';
const cacheKey = (id, url) => `${id}-${createHash('sha256').update(url).digest('hex')}`;

function requireCore(name) {
  assert.equal(typeof core[name], 'function', `${name} must be exported by src/core/index.mjs`);
  return core[name];
}

async function tempDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mihomo-ha-002-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function proxyFixture(current = JP, members = [JP, US, HK, INFO, 'DIRECT', 'Nested']) {
  const proxies = Object.fromEntries([JP, US, HK, INFO].map(name => [name, { name, type: 'Shadowsocks', history: [] }]));
  proxies.DIRECT = { name: 'DIRECT', type: 'Direct', history: [] };
  proxies.REJECT = { name: 'REJECT', type: 'Reject', history: [] };
  proxies.Nested = { name: 'Nested', type: 'URLTest', all: [JP, US], now: JP, history: [] };
  for (const groupName of Object.values(DEFAULT_GROUP_NAMES)) {
    proxies[groupName] = { name: groupName, type: 'Selector', all: [...members], now: current, history: [] };
  }
  return proxies;
}

async function mockFixture(t, options = {}) {
  const createMock = requireCore('createMockMihomoServer');
  const server = await createMock({ proxies: proxyFixture(options.current, options.members), ...options });
  fixtureOrigins.add(server.url);
  t.after(async () => { await server.closeAsync(); fixtureOrigins.delete(server.url); });
  assert.equal(server.address().address, '127.0.0.1');
  assert.ok(server.address().port > 0);
  return server;
}

function setDelays(server, values, urlList = Object.values(URLS), extra = {}) {
  for (const [name, delay] of Object.entries(values)) {
    for (const url of urlList) server.setProbe(name, url, typeof delay === 'number' ? { delay, ...extra } : delay);
  }
}

function engineFor(server, overrides = {}, options = {}) {
  const Engine = requireCore('SmartHaEngine');
  return new Engine({
    config: createDefaultConfig({
      mihomo: { controllerUrl: server.url, probeConcurrency: 2, probeTimeoutMs: 500 },
      scenarios: {
        [SUB]: { probeUrl: URLS.sub },
        [AI]: { probeUrl: URLS.ai, secondaryProbeUrl: URLS.secondary },
        [DAILY]: { probeUrl: URLS.daily },
      },
      ...overrides,
    }),
    ...options,
  });
}

test('core entry exports all integration modules', () => {
  for (const name of ['MihomoClient', 'SmartHaEngine', 'SubscriptionRelay',
    'discoverLocalControllers', 'validateSubscriptionPayload', 'createMockMihomoServer']) requireCore(name);
});

test('client authenticates, encodes Emoji/slashes and preserves the real controller response shape', async t => {
  const server = await mockFixture(t, { secret: 'test-only-secret' });
  setDelays(server, { [JP]: 37 });
  const Client = requireCore('MihomoClient');
  const client = new Client({ controllerUrl: server.url, secret: 'test-only-secret' });
  assert.equal(typeof (await client.getVersion()).version, 'string');
  assert.equal((await client.getProxies()).proxies[JP].type, 'Shadowsocks');
  assert.deepEqual(await client.probeNodeDelay(JP, { url: URLS.ai, timeoutMs: 500 }), { delay: 37, targetVerified: true });
  await client.selectGroupProxy(DEFAULT_GROUP_NAMES[AI], US);
  assert.equal(server.state.proxies[DEFAULT_GROUP_NAMES[AI]].now, US);
  assert.deepEqual(server.switchHistory.map(({ groupName, proxyName }) => [groupName, proxyName]), [[DEFAULT_GROUP_NAMES[AI], US]]);
  assert.equal(server.probeCounts[JP][URLS.ai], 1);
  assert.ok(server.requestHistory.some(({ path }) => path.includes(encodeURIComponent(JP))));
  await assert.rejects(new Client({ controllerUrl: server.url }).getProxies(), /401/);
  server.setProbe(JP, URLS.ai, { status: 502 });
  await assert.rejects(client.probeNodeDelay(JP, { url: URLS.ai, timeoutMs: 500 }), /502/);
  server.setProbe(JP, URLS.ai, { delay: 2, waitMs: 80 });
  await assert.rejects(client.probeNodeDelay(JP, { url: URLS.ai, timeoutMs: 10 }), /timeout|aborted/i);
  server.setProbe(JP, URLS.ai, { delay: -1 });
  await assert.rejects(client.probeNodeDelay(JP, { url: URLS.ai, timeoutMs: 500 }), /503/);
});

test('discovery reads only supplied files, parses quoted secrets and never contacts the detected controller', async t => {
  const discover = requireCore('discoverLocalControllers');
  const server = await mockFixture(t);
  const dir = await tempDirectory(t);
  const vergeDir = join(dir, 'clash-verge');
  const flclashDir = join(dir, 'com.follow.clash');
  await mkdir(vergeDir);
  await mkdir(flclashDir);
  const configPath = join(vergeDir, 'config.yaml');
  const yaml = `\uFEFFexternal-controller: '0.0.0.0:${server.address().port}' # read-only\nsecret: "test#secret" # outside quotes\nother:\n  secret: should-not-override\n`;
  await writeFile(configPath, yaml);
  await writeFile(join(vergeDir, 'verge.yaml'), 'external-controller: "127.0.0.1:0"\n');
  await writeFile(join(flclashDir, 'config.yml'), `external-controller: ${server.url}\nsecret: ''\n`);
  await writeFile(join(dir, 'irrelevant.txt'), 'external-controller: 127.0.0.1:9097\n');
  const result = await discover({ searchDirs: [vergeDir, flclashDir, join(dir, 'missing')] });
  assert.equal(result.detected.length, 2);
  assert.deepEqual(result.detected.find(item => item.client === 'verge'), {
    client: 'verge', controllerUrl: server.url, hasSecret: true, secretValue: 'test#secret', configPath,
  });
  assert.equal(result.detected.find(item => item.client === 'flclash').hasSecret, false);
  assert.equal(await readFile(configPath, 'utf8'), yaml);
  assert.equal(server.requestHistory.length, 0);
  assert.equal(server.switchHistory.length, 0);
  // Default directory discovery is tested against a synthetic APPDATA, never the host's.
  const defaultDir = join(dir, 'io.github.clash-verge-rev.clash-verge-rev');
  await mkdir(defaultDir);
  await writeFile(join(defaultDir, 'config.yaml'), `external-controller: ${server.url}\n`);
  assert.ok((await discover({ env: { APPDATA: dir } })).detected.some(item => item.configPath.startsWith(defaultDir)));
  assert.equal(server.requestHistory.length, 0);
});

test('discovery preserves literal hash characters in plain secrets and escaped quotes in single-quoted secrets', async t => {
  const discover = requireCore('discoverLocalControllers');
  const server = await mockFixture(t);
  const dir = await tempDirectory(t);
  const configPath = join(dir, 'config.yaml');
  await writeFile(configPath, `external-controller: ${server.url}\nsecret: abc#123 # comment\n`);
  assert.equal((await discover({ searchDirs: [dir] })).detected[0].secretValue, 'abc#123');
  await writeFile(configPath, `external-controller: ${server.url}\nsecret: 'it''s # a secret'\n`);
  assert.equal((await discover({ searchDirs: [dir] })).detected[0].secretValue, "it's # a secret");
  assert.equal(server.requestHistory.length, 0);
});

test('discovery recognizes the Windows FlClash directory and skips secrets illegal in HTTP headers', async t => {
  const dir = await tempDirectory(t);
  const flclashDir = join(dir, 'com.follow', 'clash');
  const legacyDir = join(dir, 'com.follow.clash');
  await mkdir(flclashDir, { recursive: true });
  await mkdir(legacyDir);
  const configPath = join(flclashDir, 'config.yaml');
  await writeFile(configPath, 'external-controller: 127.0.0.1:12345\nsecret: "valid-secret"\n');
  await writeFile(join(legacyDir, 'config.yaml'), 'external-controller: 127.0.0.1:12346\nsecret: legacy\n');
  for (const [name, secret] of [['nul', '"bad\\u0000secret"'], ['newline', '"bad\\nsecret"'],
    ['tab', "'bad\tsecret'"], ['unicode', '"bad密钥"'], ['malformed', '"unterminated']]) {
    await writeFile(join(flclashDir, `${name}.yaml`), `external-controller: 127.0.0.1:12347\nsecret: ${secret}\n`);
  }
  const { detected } = await core.discoverLocalControllers({ env: { APPDATA: dir } });
  assert.deepEqual(detected.map(item => [item.client, item.configPath]), [
    ['flclash', configPath], ['flclash', join(legacyDir, 'config.yaml')],
  ]);
  assert.equal(detected[0].secretValue, 'valid-secret');
  const explicit = await core.discoverLocalControllers({ searchDirs: [flclashDir] });
  assert.equal(explicit.detected[0].client, 'flclash');
  const fromParent = await core.discoverLocalControllers({ searchDirs: [dir] });
  assert.equal(fromParent.detected.find(item => item.configPath === configPath).client, 'flclash');
});

test('dry-run bounds probe concurrency, filters pseudo/groups, computes independent recommendations and performs zero PUTs', async t => {
  const server = await mockFixture(t);
  setDelays(server, { [JP]: 100, [US]: 50, [HK]: 10 }, Object.values(URLS), { waitMs: 10 });
  const engine = engineFor(server);
  const state = await engine.runHealthCheckCycle();
  assert.equal(state.mode, 'dry-run');
  assert.equal(state.controllerConnected, true);
  assert.equal(state.lastError, null);
  assert.ok(!Number.isNaN(Date.parse(state.lastCycleAt)));
  assert.equal(state.scenarios[SUB].recommended, HK);
  assert.equal(state.scenarios[AI].recommended, US);
  assert.equal(state.scenarios[DAILY].recommended, US);
  assert.equal(server.switchHistory.length, 0);
  assert.ok(server.requestHistory.every(item => item.method === 'GET'));
  assert.ok(server.maxConcurrentProbes <= 2 && server.maxConcurrentProbes > 1);
  assert.equal(server.probeHistory.length, 12);
  assert.ok(server.probeHistory.every(item => [JP, US, HK].includes(item.nodeName)));
  for (const scene of Object.values(state.scenarios)) {
    assert.equal(scene.currentSelected, JP);
    assert.equal(scene.switchedCount, 0);
    for (const candidate of scene.candidates) {
      for (const key of ['name', 'isHk', 'healthy', 'quarantinedUntil', 'consecutiveFailures', 'lastDelayMs', 'ewmaDelayMs', 'score']) {
        assert.ok(Object.hasOwn(candidate, key), `missing contract field ${key}`);
      }
    }
  }
  state.scenarios[DAILY].recommended = 'mutated snapshot';
  assert.equal(engine.getState().scenarios[DAILY].recommended, US);
});

test('active explicit applySwitch false is an absolute no-write gate', async t => {
  const server = await mockFixture(t);
  setDelays(server, { [JP]: 200, [US]: 40, [HK]: 5 });
  const engine = engineFor(server, { mode: 'active' });
  const state = await engine.runHealthCheckCycle({ applySwitch: false });
  assert.equal(server.switchHistory.length, 0);
  assert.ok(server.requestHistory.every(item => item.method === 'GET'));
  assert.equal(state.scenarios[DAILY].recommended, US);
  assert.equal(state.scenarios[DAILY].currentSelected, JP);
});

test('active node failure switches in the first cycle, before reaching quarantine threshold, and touches only dedicated groups', async () => {
  const proxies = proxyFixture();
  const switches = [], probes = [];
  const client = {
    async getProxies() { return { proxies }; },
    async probeNodeDelay(name, { url }) {
      probes.push([name, url]);
      if (name === JP) throw new Error('fixture 504');
      return { delay: name === US ? 40 : 10, targetVerified: true };
    },
    async selectGroupProxy(groupName, proxyName) { switches.push({ groupName, proxyName }); },
  };
  const engine = engineFor({ url: 'http://127.0.0.1:1' }, { mode: 'active' }, { client });
  const state = await engine.runHealthCheckCycle();
  assert.equal(state.controllerConnected, true);
  assert.equal(state.lastError, null);
  assert.equal(state.scenarios[DAILY].currentSelected, US);
  assert.equal(state.scenarios[SUB].currentSelected, HK);
  assert.equal(state.scenarios[AI].currentSelected, US);
  assert.equal(switches.length, 3);
  assert.ok(switches.every(item => item.groupName !== DEFAULT_GROUP_NAMES.MAIN_ENTRY));
  assert.equal(probes.filter(([name, url]) => name === JP && url === URLS.daily).length, 1);
  assert.equal(state.scenarios[DAILY].candidates.find(item => item.name === JP).consecutiveFailures, 1);
});

test('controller read failure leaves current selection unknown and performs no probes or switches', async () => {
  const client = {
    async getProxies() { throw new Error('fixture controller unavailable'); },
    async probeNodeDelay() { assert.fail('no probes after failed controller read'); },
    async selectGroupProxy() { assert.fail('no switches after failed controller read'); },
  };
  const engine = engineFor({ url: 'http://127.0.0.1:1' }, { mode: 'active' }, { client });
  const state = await engine.runHealthCheckCycle();
  assert.equal(state.controllerConnected, false);
  assert.equal(state.lastError, 'fixture controller unavailable');
  assert.equal(state.scenarios[DAILY].currentSelected, null);
});

test('EWMA hysteresis requires both absolute and relative improvement; small jitter never switches', async t => {
  const server = await mockFixture(t);
  const engine = engineFor(server, { mode: 'active', hysteresis: { ewmaAlpha: 0.5, minImprovementMs: 35, minImprovementRatio: 0.15 } });
  setDelays(server, { [JP]: 200, [US]: 180, [HK]: 1 });
  let state = await engine.runHealthCheckCycle({ scenarioId: DAILY });
  assert.equal(state.scenarios[DAILY].recommended, JP);
  assert.equal(server.switchHistory.length, 0);
  setDelays(server, { [JP]: 200, [US]: 100 });
  state = await engine.runHealthCheckCycle({ scenarioId: DAILY });
  assert.equal(state.scenarios[DAILY].candidates.find(item => item.name === US).ewmaDelayMs, 140);
  assert.equal(state.scenarios[DAILY].currentSelected, US);
  assert.equal(server.switchHistory.length, 1);
  assert.equal(state.scenarios[AI].switchedCount, 0);
});

test('hysteresis retains a healthy current node when only one improvement threshold is met', async t => {
  for (const [currentDelay, fasterDelay, minImprovementMs, minImprovementRatio] of [[200, 160, 35, 0.3], [100, 80, 35, 0.15]]) {
    const server = await mockFixture(t);
    setDelays(server, { [JP]: currentDelay, [US]: fasterDelay, [HK]: 1 });
    const engine = engineFor(server, { mode: 'active', hysteresis: { ewmaAlpha: 1, minImprovementMs, minImprovementRatio } });
    await engine.runHealthCheckCycle({ scenarioId: DAILY });
    assert.equal(server.switchHistory.length, 0);
  }
});

test('AI requires both probes: Google-only and OpenAI-only exits are rejected independently of daily health', async t => {
  const server = await mockFixture(t);
  setDelays(server, { [JP]: 10, [US]: 40, [HK]: 5 });
  server.setProbe(JP, URLS.ai, { status: 502 });
  server.setProbe(HK, URLS.secondary, { status: 504 });
  const state = await engineFor(server).runHealthCheckCycle();
  assert.equal(state.scenarios[AI].recommended, US);
  assert.equal(state.scenarios[AI].candidates.find(item => item.name === JP).healthy, false);
  assert.equal(state.scenarios[AI].candidates.find(item => item.name === HK).healthy, false);
  assert.equal(state.scenarios[DAILY].candidates.find(item => item.name === JP).healthy, true);
  assert.equal(server.probeCounts[JP][URLS.secondary], 1);
});

test('quarantine skips regular probes, exponentially backs off to cap and resets on forced recovery', async t => {
  const server = await mockFixture(t);
  let now = Date.parse('2026-01-01T00:00:00Z');
  const engine = engineFor(server, { hysteresis: { failureThreshold: 2, baseCooldownSec: 10, maxCooldownSec: 25 } }, { now: () => now });
  setDelays(server, { [JP]: { status: 504 }, [US]: 40, [HK]: 10 });
  const cycle = options => engine.runHealthCheckCycle({ scenarioId: DAILY, ...options });
  await cycle();
  let state = await cycle();
  const candidate = () => state.scenarios[DAILY].candidates.find(item => item.name === JP);
  assert.equal(candidate().quarantinedUntil, new Date(now + 10_000).toISOString());
  assert.equal(state.quarantinedNodes.find(item => item.name === JP).failures, 2);
  const count = server.probeCounts[JP][URLS.daily];
  now += 5000;
  state = await cycle();
  assert.equal(server.probeCounts[JP][URLS.daily], count);
  assert.equal(candidate().consecutiveFailures, 2);
  now += 5000;
  state = await cycle();
  assert.equal(candidate().quarantinedUntil, new Date(now + 20_000).toISOString());
  now += 20_000;
  state = await cycle();
  assert.equal(candidate().quarantinedUntil, new Date(now + 25_000).toISOString());
  setDelays(server, { [JP]: 20 });
  state = await cycle({ force: true });
  assert.equal(candidate().healthy, true);
  assert.equal(candidate().consecutiveFailures, 0);
  assert.equal(candidate().quarantinedUntil, null);
});

test('all-quarantined pool gets half-open probes without waiting, preventing deadlock', async t => {
  const server = await mockFixture(t);
  setDelays(server, { [JP]: { status: 504 }, [US]: { status: 502 }, [HK]: { status: 504 } });
  const engine = engineFor(server, { mode: 'active', hysteresis: { failureThreshold: 1 } });
  let state = await engine.runHealthCheckCycle({ scenarioId: AI });
  assert.equal(state.scenarios[AI].recommended, null);
  assert.equal(server.switchHistory.length, 0);
  assert.equal(state.quarantinedNodes.length, 3);
  setDelays(server, { [US]: 30 });
  state = await engine.runHealthCheckCycle({ scenarioId: AI });
  assert.equal(state.scenarios[AI].currentSelected, US);
  assert.equal(state.scenarios[AI].candidates.find(item => item.name === US).consecutiveFailures, 0);
});

test('all-quarantined pool also half-opens HK when it is the only recovered exit', async t => {
  const server = await mockFixture(t);
  setDelays(server, { [JP]: { status: 504 }, [US]: { status: 502 }, [HK]: { status: 504 } });
  const engine = engineFor(server, { mode: 'active', hysteresis: { failureThreshold: 1 } });
  await engine.runHealthCheckCycle({ scenarioId: DAILY });
  setDelays(server, { [HK]: 15 });
  const state = await engine.runHealthCheckCycle({ scenarioId: DAILY });
  assert.equal(state.scenarios[DAILY].currentSelected, HK);
  assert.equal(state.scenarios[DAILY].recommended, HK);
});

test('daily falls back to HK only during non-HK outage, then immediately returns despite huge hysteresis and cooldown', async t => {
  const server = await mockFixture(t);
  setDelays(server, { [JP]: { status: 504 }, [US]: { status: 504 }, [HK]: 5 });
  const engine = engineFor(server, { mode: 'active', hysteresis: { failureThreshold: 1, minImprovementMs: 10_000 } });
  let state = await engine.runHealthCheckCycle({ scenarioId: DAILY });
  assert.equal(state.scenarios[DAILY].currentSelected, HK);
  setDelays(server, { [US]: 500 });
  state = await engine.runHealthCheckCycle({ scenarioId: DAILY });
  assert.equal(state.scenarios[DAILY].currentSelected, US);
  assert.deepEqual(server.switchHistory.map(item => item.proxyName), [HK, US]);
});

test('daily never recommends HK if fallback disabled, while subscription permits HK and can use subscription origin', async t => {
  const server = await mockFixture(t);
  setDelays(server, { [JP]: { status: 504 }, [US]: { status: 502 }, [HK]: 10 });
  const config = createDefaultConfig({ filters: { allowHkFallbackWhenAllNonHkDead: false } });
  const engine = engineFor(server, { filters: config.filters });
  assert.equal((await engine.runHealthCheckCycle({ scenarioId: DAILY })).scenarios[DAILY].recommended, null);
  await engine.updateConfig({ scenarios: { [SUB]: { probeUrl: '', subscriptions: [{ id: 'airport', url: 'https://airport.invalid/sub?token=private', enabled: true }] } } });
  setDelays(server, { [HK]: 10 }, ['https://airport.invalid']);
  const state = await engine.runHealthCheckCycle({ scenarioId: SUB });
  assert.equal(state.scenarios[SUB].recommended, HK);
  assert.ok(server.probeHistory.some(item => item.url === 'https://airport.invalid'));
});

test('candidate pool respects direct selector members and never writes to missing or non-selector groups', async t => {
  const server = await mockFixture(t, { members: [JP, 'Nested', INFO, 'DIRECT'] });
  setDelays(server, { [JP]: 100, [US]: 1, [HK]: 1 });
  const engine = engineFor(server, { mode: 'active' });
  let state = await engine.runHealthCheckCycle({ scenarioId: DAILY });
  assert.deepEqual(state.scenarios[DAILY].candidates.map(item => item.name), [JP]);
  delete server.state.proxies[DEFAULT_GROUP_NAMES[DAILY]];
  state = await engine.runHealthCheckCycle({ scenarioId: DAILY });
  assert.equal(state.scenarios[DAILY].currentSelected, null);
  assert.equal(state.scenarios[DAILY].recommended, US);
  assert.equal(server.switchHistory.length, 0);
  server.state.proxies[DEFAULT_GROUP_NAMES[DAILY]] = { name: DEFAULT_GROUP_NAMES[DAILY], type: 'URLTest', all: [JP, US], now: JP };
  state = await engine.runHealthCheckCycle({ scenarioId: DAILY });
  assert.equal(state.scenarios[DAILY].recommended, US);
  assert.equal(state.scenarios[DAILY].currentSelected, JP);
  assert.equal(server.switchHistory.length, 0);
  assert.ok(server.requestHistory.every(item => item.method === 'GET'));
});

test('default AI secondary probe uses the Gemini homepage', () => {
  assert.equal(createDefaultConfig().scenarios[AI].secondaryProbeUrl,
    'https://gemini.google.com/');
});

for (const legacyUrl of [
  'https://generativelanguage.googleapis.com/$discovery/rest',
  'https://generativelanguage.googleapis.com/$discovery/rest?version=v1beta',
]) test(`legacy AI probe snapshot ${legacyUrl} migrates and clears its breakers before the first health check`, async t => {
  const storagePath = join(await tempDirectory(t), 'runtime.json');
  const now = Date.parse('2026-01-01T00:00:00Z');
  const until = new Date(now + 1_800_000).toISOString();
  const updatedUrl = 'https://gemini.google.com/';
  const failedNode = name => ({ name, isHk: false, healthy: false, targetVerified: false,
    quarantinedUntil: until, consecutiveFailures: 50, lastDelayMs: null, ewmaDelayMs: null,
    score: null, lastFailureReason: 'probe 2: target status not expected' });
  const aiHealth = Object.fromEntries([JP, US].map(name => [name, failedNode(name)]));
  const dailyHealth = { [JP]: { ...failedNode(JP), consecutiveFailures: 3, lastFailureReason: 'daily failure' } };
  const config = createDefaultConfig({ scenarios: { [AI]: { secondaryProbeUrl: legacyUrl } } });
  await writeFile(storagePath, JSON.stringify({ schemaVersion: 1, config,
    state: { scenarios: { [AI]: { recommended: JP, candidates: Object.values(aiHealth) },
      [DAILY]: { candidates: Object.values(dailyHealth) } },
    quarantinedNodes: [
      ...Object.values(aiHealth).map(node => ({ name: node.name, until, reason: `${AI}: ${node.lastFailureReason}`, failures: 50 })),
      { name: JP, until, reason: `${DAILY}: daily failure`, failures: 3 },
    ] },
    health: { [AI]: aiHealth, [DAILY]: dailyHealth },
  }));

  const probes = [];
  const client = {
    async getProxies() { return { proxies: proxyFixture(JP, [JP, US]) }; },
    async probeNodeDelay(name, options) {
      probes.push({ name, ...options });
      if (options.url === legacyUrl) throw new Error('target status not expected');
      return { delay: name === JP ? 20 : 40, targetVerified: true };
    },
    async selectGroupProxy() { assert.fail('dry-run must not switch a real or fixture node'); },
  };
  const Engine = requireCore('SmartHaEngine');
  const engine = new Engine({ storagePath, client, now: () => now });
  assert.equal(engine.getConfig().scenarios[AI].secondaryProbeUrl, updatedUrl);
  assert.deepEqual(Object.keys(engine.health[AI]), []);
  assert.deepEqual(engine.getState().scenarios[AI].candidates, []);
  assert.equal(engine.getState().scenarios[AI].recommended, null);
  assert.deepEqual(engine.health[DAILY], dailyHealth);
  assert.deepEqual(engine.getState().quarantinedNodes,
    [{ name: JP, until, reason: `${DAILY}: daily failure`, failures: 3 }]);

  const state = await engine.runHealthCheckCycle({ scenarioId: AI });
  assert.equal(state.scenarios[AI].recommended, JP);
  assert.equal(state.scenarios[AI].candidates.length, 2);
  for (const node of state.scenarios[AI].candidates) {
    assert.equal(node.healthy, true);
    assert.equal(node.consecutiveFailures, 0);
    assert.equal(node.quarantinedUntil, null);
    assert.ok(probes.some(probe => probe.name === node.name && probe.url === config.scenarios[AI].probeUrl));
    assert.ok(probes.some(probe => probe.name === node.name && probe.url === updatedUrl && probe.expectedStatus === '200-204'));
  }
  const persisted = JSON.parse(await readFile(storagePath, 'utf8'));
  assert.equal(persisted.config.scenarios[AI].secondaryProbeUrl, updatedUrl);
  const restarted = new Engine({ storagePath, client, now: () => now });
  assert.deepEqual(restarted.health[AI], engine.health[AI]);
  assert.deepEqual(restarted.health[DAILY], dailyHealth);
});

test('only the exact legacy snapshot URL is migrated; custom values and startup overrides are respected', async t => {
  const storagePath = join(await tempDirectory(t), 'runtime.json');
  const now = Date.parse('2026-01-01T00:00:00Z');
  const until = new Date(now + 1_800_000).toISOString();
  const legacyUrl = 'https://generativelanguage.googleapis.com/$discovery/rest';
  const customUrl = 'https://example.invalid/custom-ai-probe';
  const failed = { name: JP, quarantinedUntil: until, consecutiveFailures: 50, lastFailureReason: 'failure' };
  const Engine = requireCore('SmartHaEngine');
  for (const url of [customUrl, 'https://gemini.google.com/', `${legacyUrl}?version=v1`, '']) {
    const config = createDefaultConfig({ scenarios: { [AI]: { secondaryProbeUrl: url } } });
    await writeFile(storagePath, JSON.stringify({ schemaVersion: 1, config, health: { [AI]: { [JP]: failed } } }));
    const engine = new Engine({ storagePath, client: {}, now: () => now });
    assert.equal(engine.getConfig().scenarios[AI].secondaryProbeUrl, url);
    assert.deepEqual(engine.health[AI][JP], failed);
  }
  const config = createDefaultConfig({ scenarios: { [AI]: { secondaryProbeUrl: legacyUrl } } });
  await writeFile(storagePath, JSON.stringify({ schemaVersion: 1, config, health: { [AI]: { [JP]: failed } } }));
  const overridden = new Engine({ storagePath, client: {}, now: () => now,
    config: { scenarios: { [AI]: { secondaryProbeUrl: customUrl } } } });
  assert.equal(overridden.getConfig().scenarios[AI].secondaryProbeUrl, customUrl);
  assert.deepEqual(Object.keys(overridden.health[AI]), []);
});

test('engine snapshots persist config and breaker state, validate updates, and expose detached copies', async t => {
  const server = await mockFixture(t);
  const dir = await tempDirectory(t);
  const storagePath = join(dir, 'runtime.json');
  setDelays(server, { [JP]: { status: 504 }, [US]: 50, [HK]: 20 });
  const engine = engineFor(server, { hysteresis: { failureThreshold: 1 } }, { storagePath });
  await engine.runHealthCheckCycle({ scenarioId: DAILY });
  await engine.updateConfig({ hysteresis: { minImprovementMs: 42 } });
  const Engine = requireCore('SmartHaEngine');
  const restored = new Engine({ storagePath });
  assert.equal(restored.getConfig().hysteresis.minImprovementMs, 42);
  assert.equal(restored.getState().scenarios[DAILY].candidates.find(item => item.name === JP).consecutiveFailures, 1);
  const config = restored.getConfig();
  config.mode = 'active';
  assert.equal(restored.getConfig().mode, 'dry-run');
  await assert.rejects(restored.updateConfig({ mihomo: { probeConcurrency: 0 } }), /probeConcurrency/);
  await assert.rejects(restored.updateConfig({ filters: { hkRegex: '[' } }), /hkRegex/);
  await assert.rejects(restored.updateConfig({ mode: 'something' }), /mode/);
  await assert.rejects(restored.updateConfig({ scenarios: { [AI]: { groupName: DEFAULT_GROUP_NAMES.MAIN_ENTRY } } }), /groupName/);
  assert.equal(restored.getConfig().mihomo.probeConcurrency, 2);
  assert.equal(JSON.parse(await readFile(storagePath, 'utf8')).config.hysteresis.minImprovementMs, 42);
});

test('scheduler and concurrent manual calls share a single flight; read-only call vetoes pending switching', async t => {
  const server = await mockFixture(t);
  setDelays(server, { [JP]: 200, [US]: 10, [HK]: 5 }, Object.values(URLS), { waitMs: 15 });
  const engine = engineFor(server, { mode: 'active' });
  const first = engine.runHealthCheckCycle({ scenarioId: DAILY });
  const second = engine.runHealthCheckCycle({ scenarioId: DAILY, applySwitch: false });
  assert.deepEqual(await first, await second);
  assert.equal(server.probeHistory.length, 3);
  assert.equal(server.switchHistory.length, 0);
  await engine.updateConfig({ mode: 'dry-run', mihomo: { checkIntervalSec: 0.01 } });
  engine.startScheduler();
  engine.startScheduler();
  await sleep(80);
  await engine.stopScheduler();
  const count = server.probeHistory.length;
  await sleep(35);
  assert.equal(server.probeHistory.length, count);
  assert.ok(server.maxConcurrentProbes <= 2);
  assert.equal(server.switchHistory.length, 0);
});

test('controller failures are reflected in runtime status and scheduler does not leak rejected promises', async t => {
  const server = await mockFixture(t, { secret: 'not-configured-in-engine' });
  const engine = engineFor(server);
  const state = await engine.runHealthCheckCycle();
  assert.equal(state.controllerConnected, false);
  assert.match(state.lastError, /401/);
  assert.equal(server.switchHistory.length, 0);
});

test('config updates serialize patches and changing to dry-run vetoes writes already being probed', async t => {
  const server = await mockFixture(t);
  setDelays(server, { [JP]: 200, [US]: 10, [HK]: 5 }, Object.values(URLS), { waitMs: 10 });
  const engine = engineFor(server, { mode: 'active' });
  const cycle = engine.runHealthCheckCycle({ scenarioId: DAILY });
  const changeMode = engine.updateConfig({ mode: 'dry-run' });
  const changeThreshold = engine.updateConfig({ hysteresis: { minImprovementMs: 47 } });
  await Promise.all([cycle, changeMode, changeThreshold]);
  assert.equal(engine.getConfig().mode, 'dry-run');
  assert.equal(engine.getState().mode, 'dry-run');
  assert.equal(engine.getConfig().hysteresis.minImprovementMs, 47);
  assert.equal(server.switchHistory.length, 0);
  assert.ok(server.requestHistory.every(item => item.method === 'GET'));
});

const YAML_SUB = 'proxies:\n  - name: "Tokyo"\n    type: ss\n    server: example.invalid\n    port: 443\n  - { name: US, type: trojan, server: us.invalid, port: 443 }\n';
const BASE64_SUB = Buffer.from(`vmess://${Buffer.from(JSON.stringify({ ps: 'JP', id: 'd342d11e-d424-4583-b36e-524ab1f0afa4', add: 'host.invalid', port: 443 })).toString('base64')}\nvless://user@host.invalid:443#US\ntrojan://password@host.invalid:443\nss://YWVzOnB3@host.invalid:443\nhysteria2://pw@host.invalid:443\ntuic://id:pw@host.invalid:443\n`).toString('base64');

test('subscription validation counts Clash YAML/base64 links/providers and rejects HTML, empty nodes and error JSON', () => {
  const validate = requireCore('validateSubscriptionPayload');
  assert.equal(validate(YAML_SUB).ok, true);
  assert.equal(validate(YAML_SUB).nodeCount, 2);
  assert.equal(validate(BASE64_SUB).nodeCount, 6);
  assert.equal(validate('proxies: [{name: "A", type: ss, server: a.invalid, port: 443}, {name: "B", type: trojan, server: b.invalid, port: 443}]').nodeCount, 2);
  assert.equal(validate('proxy-providers:\n  airport:\n    type: http\n    url: https://airport.invalid/sub\n').ok, true);
  for (const raw of ['', '  ', '<!doctype html><html>Cloudflare 502 Bad Gateway</html>',
    'proxies: []\n', 'proxies:\n# nothing\n', 'proxies:\n  - error: forbidden\n',
    'proxy-providers: {}\n', 'proxy-providers:\n', '{"message":"token expired"}',
    'proxies:\n  # - name: not-a-node\n', 'cGxhaW4gZXJyb3I=',
    Buffer.from('vmess://ok\n<html>login</html>').toString('base64')]) {
    assert.equal(validate(raw).ok, false, `must reject ${JSON.stringify(raw)}`);
  }
});

test('subscription validation blocks duplicate node-pool keys which could override healthy nodes with an empty pool', () => {
  const validate = requireCore('validateSubscriptionPayload');
  for (const key of ['proxies', '"proxies"', "'proxies'"]) {
    assert.equal(validate(`${YAML_SUB}\n${key}: []\n`).ok, false, `duplicate ${key} must fail closed`);
  }
  assert.equal(validate('proxy-providers:\n  a:\n    type: http\n    url: https://airport.invalid/sub\nproxy-providers: {}\n').ok, false);
});

test('subscription validation accepts multiline flow YAML but requires canonical base64 padding', () => {
  const validate = requireCore('validateSubscriptionPayload');
  assert.equal(validate('proxies: [\n  {name: "Tokyo, JP", type: ss, server: jp.invalid, port: 443},\n  {name: US, type: trojan, server: us.invalid, port: 443}\n]\n').nodeCount, 2);
  assert.equal(validate('c3M6Ly9h==').ok, false); // Decodes to ss://a, but the extra == is invalid padding.
});

test('relay tries channels in order, persists valid content and falls back to Last-Known-Good after dirty HTML/timeouts', async t => {
  const Relay = requireCore('SubscriptionRelay');
  const server = await mockFixture(t);
  const cacheDir = await tempDirectory(t);
  server.setSubscription('/sub', { body: YAML_SUB });
  const attempts = [];
  const relay = new Relay({ cacheDir, subscriptions: [{ id: 'airport', url: `${server.url}/sub` }], channels: [
    { name: 'proxy', fetcher: async () => { attempts.push('proxy'); throw new Error('proxy unavailable'); } },
    { name: 'direct', fetcher: async (url, options) => { attempts.push('direct'); return fetch(url, options); } },
  ] });
  const fresh = await relay.fetchSubscription('airport');
  assert.equal(fresh.ok, true);
  assert.equal(fresh.content, YAML_SUB);
  assert.equal(fresh.nodeCount, 2);
  assert.equal(fresh.fromCache, false);
  assert.equal(fresh.source, 'direct');
  assert.deepEqual(attempts, ['proxy', 'direct']);
  assert.ok(!Number.isNaN(Date.parse(fresh.updatedAt)));
  const key = cacheKey('airport', `${server.url}/sub`);
  assert.equal(await readFile(join(cacheDir, `${key}.txt`), 'utf8'), YAML_SUB);
  assert.equal(JSON.parse(await readFile(join(cacheDir, `${key}.meta.json`), 'utf8')).nodeCount, 2);
  server.setSubscription('/sub', { body: '<html>Cloudflare gateway error</html>' });
  let cached = await relay.fetchSubscription('airport');
  assert.equal(cached.source, 'cache-fallback');
  assert.equal(cached.fromCache, true);
  assert.equal(cached.content, fresh.content);
  assert.equal(cached.updatedAt, fresh.updatedAt);
  assert.ok(cached.warning);
  // A new instance proves this is disk recovery rather than an in-memory cache.
  const restarted = new Relay({ cacheDir, fetcher: async () => { throw new Error('timeout'); } });
  cached = await restarted.fetchSubscription('airport', { url: `${server.url}/sub` });
  assert.equal(cached.content, YAML_SUB);
  assert.equal(cached.fromCache, true);
  assert.equal(await readFile(join(cacheDir, `${key}.txt`), 'utf8'), YAML_SUB);
});

test('relay native HTTP timeout, empty/invalid online payload and corrupt cache cannot replace a good snapshot', async t => {
  const Relay = requireCore('SubscriptionRelay');
  const server = await mockFixture(t);
  const cacheDir = await tempDirectory(t);
  const relay = new Relay({ cacheDir, timeoutMs: 10 });
  server.setSubscription('/sub', { body: BASE64_SUB });
  const seeded = await relay.fetchSubscription('base64', { url: `${server.url}/sub`, timeoutMs: 500 });
  assert.equal(seeded.nodeCount, 6, JSON.stringify(seeded));
  for (const reply of [{ body: '', status: 200 }, { body: 'proxies: []' }, { body: YAML_SUB, waitMs: 70 }, { body: YAML_SUB, status: 502 }]) {
    server.setSubscription('/sub', reply);
    const result = await relay.fetchSubscription('base64', { url: `${server.url}/sub` });
    assert.equal(result.ok, true);
    assert.equal(result.fromCache, true);
    assert.equal(result.content, BASE64_SUB);
  }
  server.setSubscription('/sub', { body: '<html>login</html>' });
  assert.equal((await relay.fetchSubscription('no-history', { url: `${server.url}/sub` })).ok, false);
  await writeFile(join(cacheDir, `${cacheKey('base64', `${server.url}/sub`)}.txt`), '<html>corrupt cache</html>');
  assert.equal((await relay.fetchSubscription('base64', { url: `${server.url}/sub` })).ok, false);
  const before = await readdir(cacheDir);
  const badId = await relay.fetchSubscription('../../escape', { url: `${server.url}/sub` });
  assert.equal(badId.ok, false);
  assert.deepEqual(await readdir(cacheDir), before);
});

test('relay bounds even injected non-cooperating fetchers and serves valid cache', async t => {
  const Relay = requireCore('SubscriptionRelay');
  const server = await mockFixture(t);
  server.setSubscription('/sub', { body: YAML_SUB });
  const cacheDir = await tempDirectory(t);
  const relay = new Relay({ cacheDir });
  await relay.fetchSubscription('slow', { url: `${server.url}/sub` });
  const result = await relay.fetchSubscription('slow', {
    url: `${server.url}/sub`, timeoutMs: 15,
    channels: [{ name: 'stalled', fetcher: () => new Promise(() => {}) }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.fromCache, true);
  assert.match(result.warning, /timeout/i);
});
