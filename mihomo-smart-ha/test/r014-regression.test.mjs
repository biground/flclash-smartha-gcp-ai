import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { leaseChildFixturePort } from './helpers/fixture-network-guard.mjs';
import { parse, stringify } from 'yaml';
import { createSmartHaRuntime, createAppServer, createDefaultConfig } from '../src/index.mjs';
import { SubscriptionRelay, validateSubscriptionPayload } from '../src/core/sub-relay.mjs';
import { compileMihomoOverride, generateOverrideScript } from '../src/override/index.mjs';
import { runCli } from '../bin/cli.mjs';
import { extractSubscriptionNodes } from '../src/core/sub-merger.mjs';
import { resolveStartupDir, stopDaemon } from '../src/core/autostart.mjs';

const b64 = text => Buffer.from(text).toString('base64');
const node = (name = '日本 01') => ({ name, type: 'ss', server: 'node.invalid', port: 443, cipher: 'aes-128-gcm', password: 'fixture' });
async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'smartha-014-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const execute = (script, input) => JSON.parse(JSON.stringify(vm.runInNewContext(`${script}\nmain(input)`, { input }, { timeout: 2000 })));

test('R014 /sub/all merges fresh YAML and Base64, independently recovers LKG and degrades missing sources', async t => {
  const root = await temporary(t);
  let broken = false, hanging = false, fresh = '日本 01', seenAgent;
  const upstream = http.createServer((req, res) => {
    seenAgent = req.headers['user-agent'];
    if (hanging && req.url === '/b') {
      const timer = setTimeout(() => res.end('fixture timeout'), 2000);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    if ((broken && req.url === '/b') || req.url === '/missing') { res.writeHead(502); return res.end('<html>bad gateway</html>'); }
    res.end(req.url === '/a' ? stringify({ proxies: [node(fresh), { ...node('链式'), 'dialer-proxy': fresh }],
      'proxy-providers': { more: { type: 'http', url: 'https://provider.invalid/sub' } } }) : b64('trojan://fixture@node.invalid:443#日本 01'));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const subscriptions = ['a', 'b', 'missing'].map(id => ({ id, name: '主力', url: `http://127.0.0.1:${upstream.address().port}/${id}`, enabled: true }));
  const runtime = createSmartHaRuntime({ dataDir: root, config: { scenarios: { sub_update: { subscriptions } } }, relayOptions: { timeoutMs: 500 } });
  const app = createAppServer(runtime);
  await app.start(0);
  t.after(() => app.stop());
  const url = `http://127.0.0.1:${app.getAddress().port}`;
  const first = await fetch(`${url}/sub/all`);
  assert.equal(first.status, 200, await first.clone().text());
  assert.match(first.headers.get('content-type'), /text\/yaml/);
  assert.equal(first.headers.get('x-smartha-node-count'), '3');
  assert.equal(first.headers.get('x-smartha-degraded-sources'), 'missing');
  assert.equal(seenAgent, 'clash.meta/v1.19.34');
  const config = parse(await first.text());
  assert.deepEqual(config.proxies.map(p => p.name), ['[主力] 日本 01', '[主力] 链式', '[主力] 日本 01 #2']);
  assert.equal(config.proxies[1]['dialer-proxy'], '[主力] 日本 01');
  assert.deepEqual(config['proxy-providers'].a_more.override, { 'additional-prefix': '[主力] ' });
  assert.deepEqual(config['proxy-groups'][0].use, ['a_more']);
  assert.deepEqual(config.rules, ['GEOIP,LAN,DIRECT', 'GEOIP,CN,DIRECT', 'MATCH,PROXY']);
  const compiled = compileMihomoOverride(config, {}).config;
  assert.deepEqual(compiled['proxy-groups'].find(group => group.type === 'url-test').use, ['a_more'], 'merged providers must participate alongside static nodes');
  broken = true; fresh = '日本 最新';
  const fallback = await fetch(`${url}/sub/all`);
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers.get('x-smartha-from-cache'), 'true');
  const content = await fallback.text();
  assert.ok(validateSubscriptionPayload(content).ok);
  assert.deepEqual(parse(content).proxies.map(p => p.name), ['[主力] 日本 最新', '[主力] 链式', '[主力] 日本 01']);
  hanging = true;
  const timedOut = await fetch(`${url}/sub/all`);
  assert.equal(timedOut.status, 200);
  assert.equal(timedOut.headers.get('x-smartha-from-cache'), 'true');
  assert.equal(validateSubscriptionPayload(await timedOut.text()).ok, true);
  await runtime.updateConfig({ scenarios: { sub_update: { subscriptions: [subscriptions[2]] } } });
  assert.equal((await fetch(`${url}/sub/all`)).status, 502);
  await runtime.updateConfig({ scenarios: { sub_update: { subscriptions: [] } } });
  const empty = await fetch(`${url}/sub/all`);
  assert.equal(empty.status, 400);
  assert.match(await empty.text(), /尚未配置已启用的订阅源/);
});

test('R014 reserves all in relay, shared contracts and REST; callers can override the UA', async t => {
  const cacheDir = await temporary(t);
  const sub = { id: 'ALL', name: '机场', url: 'https://fixture.invalid/sub', enabled: true };
  const relay = new SubscriptionRelay({ cacheDir, subscriptions: [sub], fetcher: async () => stringify({ proxies: [node()] }) });
  const result = await relay.fetchSubscription('ALL');
  assert.equal(result.ok, false);
  assert.match(result.warning, /all.*保留路径/);
  assert.throws(() => compileMihomoOverride({}, { scenarios: { sub_update: { subscriptions: [sub] } } }), /all.*保留路径/);
  let agent;
  relay.subscriptions = [{ ...sub, id: 'a' }];
  await relay.fetchSubscription('a', { headers: { 'User-Agent': 'fixture-custom' }, fetcher: async (_url, options) => {
    agent = new Headers(options.headers).get('user-agent'); return stringify({ proxies: [node()] });
  } });
  assert.equal(agent, 'fixture-custom');
});

test('R014 CN direct guard is idempotent and preserves earlier rules in engine and VM', () => {
  const original = ['DOMAIN,game.qq.com,DIRECT', 'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve', 'DOMAIN-SUFFIX,old.invalid,PROXY'];
  for (const existing of [[], ['geoip,cn,direct,no-resolve']]) {
    const input = { proxies: [node()], rules: [...original, ...existing, 'MATCH,PROXY'] };
    for (const config of [compileMihomoOverride(input, {}).config, execute(generateOverrideScript({}).script, input)]) {
      assert.deepEqual(config.rules.filter(rule => original.includes(rule)), original);
      const cn = config.rules.filter(rule => /^geoip,cn,direct(?:,no-resolve)?$/i.test(rule));
      assert.equal(cn.length, 1);
      assert.ok(config.rules.indexOf(cn[0]) < config.rules.findIndex(rule => rule.startsWith('MATCH,')));
    }
  }
});

test('R014 standalone VM injects all enabled HTTP providers, uses mixed pools and never binds itself', () => {
  const subscriptions = [
    { id: 'a', name: '主力', url: 'https://a.invalid/sub?token=fixture-a', enabled: true },
    { id: 'b', name: '备用', url: 'https://b.invalid/sub?token=fixture-b' },
    { id: 'off', name: '禁用', url: 'https://off.invalid/secret', enabled: false },
  ];
  const app = createDefaultConfig({ scenarios: { sub_update: { subscriptions } } });
  const { script } = generateOverrideScript(app, 'flclash', { standalone: true });
  assert.match(script, /WARNING: Standalone multi-subscription mode/);
  assert.ok(script.includes(subscriptions[0].url));
  assert.ok(!script.includes(subscriptions[2].url));
  const input = { proxies: [node()], rules: ['MATCH,DIRECT'] };
  const config = execute(script, input);
  const providers = config['proxy-providers'];
  assert.deepEqual(Object.keys(providers), ['smartha_sub_a', 'smartha_sub_b']);
  for (const [i, provider] of Object.values(providers).entries()) {
    assert.equal(provider.type, 'http');
    assert.equal(provider.url, subscriptions[i].url);
    assert.equal(provider.path, `./proxy_providers/smartha_${subscriptions[i].id}.yaml`);
    assert.equal(provider.interval, 3600);
    assert.equal(provider['health-check'].enable, true);
    assert.equal(provider['health-check'].interval, 300);
    assert.equal(provider['health-check']['expected-status'], '200-399');
    assert.equal(provider.override['additional-prefix'], `[${subscriptions[i].name}] `);
    assert.equal(provider.proxy, undefined);
  }
  for (const group of config['proxy-groups'].filter(group => ['url-test', 'select', 'fallback'].includes(group.type) && group.url || group.name === app.scenarios.sub_update.groupName)) {
    if (group.proxies?.every(name => config['proxy-groups'].some(g => g.name === name))) continue;
    assert.deepEqual(group.use, Object.keys(providers), group.name);
  }
  assert.deepEqual(execute(script, config), config, 'reapplication must remain idempotent');
  const safe = generateOverrideScript(app, 'flclash').script;
  assert.doesNotMatch(safe, /fixture-a|fixture-b|off.invalid\/secret/);
  const mixed = execute(script, { proxies: [node(), node('HK 01')], rules: [] });
  const allReal = mixed['proxy-groups'].find(group => group.name === '⚡ 自动测速-全部真实节点');
  assert.ok(allReal.proxies.includes('HK 01'), 'emergency mixed pool must retain static HK exits');
});

test('R014 autostart CLI writes hidden VBS only to injected temporary Startup and reports offline', async t => {
  const root = await temporary(t), startupDir = join(root, 'Startup with spaces'), dataDir = join(root, 'data with spaces');
  const appData = join(root, 'isolated-appdata'), flclash = join(appData, 'FlClash');
  await mkdir(flclash, { recursive: true });
  await writeFile(join(flclash, 'config.yaml'), "external-controller: 127.0.0.1:23457\nsecret: 'private-discovered-fixture'\n");
  let output = '';
  const stdout = { write: text => { output += text; } };
  const flags = ['--data-dir', dataDir, '--startup-dir', startupDir];
  const originalAppData = process.env.APPDATA;
  try {
    process.env.APPDATA = appData;
    await runCli(['autostart', 'on', ...flags, '--port', '23456', '--mode', 'dry-run', '--no-launch', '--controller', 'http://127.0.0.1:23458',
      '--secret', 'private-autostart-fixture', '--prefer-client', 'flclash'], { stdout });
  } finally {
    if (originalAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = originalAppData;
  }
  const savedConfig = createSmartHaRuntime({ dataDir }).getConfig();
  assert.equal(savedConfig.listenPort, 23456, 'on --no-launch must persist initialization before login');
  assert.equal(savedConfig.mode, 'dry-run');
  assert.equal(savedConfig.mihomo.controllerUrl, 'http://127.0.0.1:23457');
  assert.equal(savedConfig.mihomo.secret, 'private-discovered-fixture', 'discover once during installation, including --no-launch');
  const script = await readFile(join(startupDir, 'MihomoSmartHA.vbs'), 'utf8');
  assert.match(script, /CreateObject\("WScript.Shell"\)/);
  assert.match(script, /\.Run .*, 0, False/);
  assert.ok(script.includes('""'), 'VBScript escapes double quotes');
  const installedText = await readFile(join(dataDir, 'autostart.json'), 'utf8');
  assert.doesNotMatch(script + output + installedText, /private-autostart-fixture|private-discovered-fixture/);
  assert.deepEqual(JSON.parse(installedText).args, ['start', '--data-dir', dataDir, '--log-file', join(dataDir, 'daemon.log')]);
  output = '';
  await runCli(['autostart', 'status', ...flags, '--offline'], { stdout });
  assert.match(output, /已安装/);
  assert.match(output, /23456/);
  assert.match(output, /dry-run/);
  await runCli(['autostart', 'off', ...flags], { stdout });
  await assert.rejects(readFile(join(startupDir, 'MihomoSmartHA.vbs')), { code: 'ENOENT' });
});

test('R014 Windows VBS launches a detached daemon with rotated log and off --stop authenticates its identity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'smartha-014-daemon-')), startupDir = join(root, 'Startup 空格'), dataDir = join(root, 'data 空格');
  const lease = await leaseChildFixturePort();
  const cliPath = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));
  const appData = join(root, 'isolated-appdata');
  const env = { ...process.env, APPDATA: appData };
  const invoke = args => promisify(execFile)(process.execPath, [cliPath, ...args], { env, windowsHide: true, timeout: 12000 });
  const flags = ['--startup-dir', startupDir, '--data-dir', dataDir];
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, 'daemon.log'), 'x'.repeat(2 * 1024 * 1024 + 100) + '\nTAIL-FIXTURE\n');
  t.after(async () => {
    // Cleanup uses the protected fixture endpoint even if a regression broke CLI identity matching.
    try {
      const daemon = JSON.parse(await readFile(join(dataDir, 'daemon.json'), 'utf8'));
      await fetch(`http://127.0.0.1:${lease.port}/api/daemon/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` }, body: '{}' });
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) { try { await stat(join(dataDir, 'daemon.pid')); } catch { break; } await sleep(50); }
    } catch { /* already stopped */ }
    lease.release();
    await rm(root, { recursive: true, force: true });
  });
  const started = await invoke(['autostart', 'on', ...flags, '--port', String(lease.port), '--mode', 'dry-run', '--auto-discover',
    '--controller', `http://127.0.0.1:${lease.port}`, '--secret', 'private-install-fixture', '--no-scheduler']).catch(async error => {
    assert.fail(`${error.message}\nLOG: ${(await readFile(join(dataDir, 'daemon.log'), 'utf8')).slice(-3000)}`);
  });
  assert.match(started.stdout, /在线/);
  assert.equal(createSmartHaRuntime({ dataDir }).getConfig().mihomo.secret, 'private-install-fixture', 'no discovery match must preserve explicit initialization');
  assert.doesNotMatch(started.stdout + await readFile(join(dataDir, 'autostart.json'), 'utf8'), /private-install-fixture/);
  const pid = Number(await readFile(join(dataDir, 'daemon.pid'), 'utf8'));
  assert.ok(pid > 0 && pid !== process.pid);
  const daemon = JSON.parse(await readFile(join(dataDir, 'daemon.json'), 'utf8'));
  assert.equal(daemon.pid, pid);
  assert.equal(daemon.cliPath, cliPath, 'record CLI identity, not the VBS runner entry path');
  const healthy = await fetch(`http://127.0.0.1:${lease.port}/api/health`);
  assert.equal(healthy.status, 200);
  const denied = await fetch(`http://127.0.0.1:${lease.port}/api/daemon/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(denied.status, 403);
  assert.match((await invoke(['autostart', 'status', ...flags])).stdout, /在线/);
  await invoke(['autostart', 'on', ...flags, '--port', String(lease.port), '--auto-discover', '--no-scheduler']);
  assert.equal(Number(await readFile(join(dataDir, 'daemon.pid'), 'utf8')), pid, 'on must not spawn a second daemon');
  const log = await readFile(join(dataDir, 'daemon.log'), 'utf8');
  assert.ok(Buffer.byteLength(log) < 2 * 1024 * 1024);
  assert.match(log, /TAIL-FIXTURE/);
  assert.match(log, /DRY-RUN/);
  const origin = `http://127.0.0.1:${lease.port}`;
  const modeResponse = await fetch(`${origin}/api/mode`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'active' }) });
  assert.equal(modeResponse.status, 200);
  await modeResponse.text();
  const controllerUrl = `http://localhost:${lease.port}`, secret = 'private-web-saved-fixture';
  const configResponse = await fetch(`${origin}/api/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mihomo: { controllerUrl, secret } }) });
  assert.equal(configResponse.status, 200);
  await configResponse.text();
  // A newly discoverable client must not replace what the user saved in the panel.
  await mkdir(join(appData, 'FlClash'), { recursive: true });
  await writeFile(join(appData, 'FlClash', 'config.yaml'), `external-controller: 127.0.0.1:${lease.port}\nsecret: 'do-not-rediscover-fixture'\n`);
  const installedText = await readFile(join(dataDir, 'autostart.json'), 'utf8');
  assert.doesNotMatch(installedText, /private-web-saved-fixture|do-not-rediscover-fixture/);
  assert.equal((await stopDaemon(dataDir)).stopped, true);
  const restarted = spawn(process.execPath, [cliPath, ...JSON.parse(installedText).args], { env, windowsHide: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => { restarted.once('spawn', resolve); restarted.once('error', reject); });
  restarted.unref();
  let reloaded;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/api/config`, { signal: AbortSignal.timeout(300) });
      const config = await response.json();
      const readyPid = Number(await readFile(join(dataDir, 'daemon.pid'), 'utf8'));
      if (response.ok && readyPid === restarted.pid) { reloaded = config; break; }
    } catch { /* waiting for the new fixture process */ }
    await sleep(50);
  }
  assert.ok(reloaded, 'saved args must restart the daemon on the persisted port');
  assert.equal(reloaded.mode, 'active', 'startup must retain POST /api/mode consent instead of reinstalling dry-run');
  assert.equal(reloaded.mihomo.controllerUrl, controllerUrl);
  const restartedRuntime = createSmartHaRuntime({ dataDir });
  assert.equal(restartedRuntime.getConfig().mode, 'active');
  assert.equal(restartedRuntime.getConfig().mihomo.secret, secret, 'login must not rerun discovery');
  const restartedPid = Number(await readFile(join(dataDir, 'daemon.pid'), 'utf8'));
  assert.notEqual(restartedPid, pid);
  assert.deepEqual(JSON.parse(installedText).args, ['start', '--data-dir', dataDir, '--log-file', join(dataDir, 'daemon.log'), '--no-scheduler']);
  assert.match((await invoke(['autostart', 'status', ...flags])).stdout, /active/);
  const stopped = await invoke(['autostart', 'off', ...flags, '--stop']);
  assert.match(stopped.stdout, /已优雅停止/);
  await assert.rejects(readFile(join(dataDir, 'daemon.pid')), { code: 'ENOENT' });
  assert.match(await readFile(join(dataDir, 'daemon.log'), 'utf8'), /已优雅关闭/);
});

test('R014 autostart status follows current runtime mode, host and port without writing a snapshot', async t => {
  const root = await temporary(t), dataDir = join(root, 'data'), startupDir = join(root, 'Startup');
  const flags = ['--data-dir', dataDir, '--startup-dir', startupDir];
  const stdout = { write() {} };
  await runCli(['autostart', 'on', ...flags, '--port', '23456', '--mode', 'dry-run', '--no-launch'], { stdout });
  const runtime = createSmartHaRuntime({ dataDir });
  for (const mode of ['active', 'dry-run']) {
    await runtime.updateConfig({ mode, listenHost: 'localhost', listenPort: 23459 });
    const before = await readFile(join(dataDir, 'runtime.json'), 'utf8');
    const status = await runCli(['autostart', 'status', ...flags, '--offline'], { stdout });
    assert.equal(status.mode, mode);
    assert.equal(status.address, 'http://localhost:23459');
    assert.equal(status.online, null);
    assert.equal(await readFile(join(dataDir, 'runtime.json'), 'utf8'), before);
  }
});

test('R014 standalone is explicit through both REST exports and CLI and retains acyclic fallback graphs', async t => {
  const root = await temporary(t);
  const subscription = { id: 'a', name: '主力', url: 'https://airport.invalid/sub?token=private-fixture', enabled: true };
  const runtime = createSmartHaRuntime({ dataDir: root });
  await runtime.updateConfig({ scenarios: { sub_update: { subscriptions: [subscription] } } });
  const app = createAppServer(runtime);
  await app.start(0);
  t.after(() => app.stop());
  const origin = `http://127.0.0.1:${app.getAddress().port}`;
  for (const id of ['all', 'ALL', 'All']) {
    const response = await fetch(`${origin}/api/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarios: { sub_update: { subscriptions: [{ ...subscription, id }] } } }) });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /all.*保留路径/);
  }
  for (const path of ['/api/override?client=flclash', '/override.js?client=flclash']) {
    for (const standalone of [false, true]) {
      const response = await fetch(origin + path + (standalone ? '&standalone=1' : ''));
      assert.equal(response.status, 200);
      const script = path.startsWith('/api/') ? (await response.json()).script : await response.text();
      assert.equal(script.includes('private-fixture'), standalone);
      if (standalone) {
        const compiled = execute(script, { 'proxy-providers': { unsafe: { type: 'http', url: 'https://old.invalid', proxy: '🔄 订阅更新-高可用' } } });
        const edges = new Map();
        for (const [key, provider] of Object.entries(compiled['proxy-providers'])) edges.set(`provider:${key}`, [provider.proxy, provider['dialer-proxy']].filter(Boolean));
        for (const group of compiled['proxy-groups']) edges.set(group.name, [...group.proxies, ...(group.use ?? []).map(key => `provider:${key}`)]);
        const visit = (name, seen = []) => {
          assert.ok(!seen.includes(name), `cycle: ${[...seen, name].join(' -> ')}`);
          for (const next of edges.get(name) ?? []) visit(next, [...seen, name]);
        };
        for (const name of edges.keys()) visit(name);
        assert.ok(compiled['proxy-groups'].filter(group => group.use).every(group => !group.use.includes('unsafe')));
      }
    }
  }
  for (const standalone of [false, true]) {
    let script = '';
    await runCli(['export-override', '--client', 'flclash', '--data-dir', root, ...(standalone ? ['--standalone'] : [])], { stdout: { write: text => { script += text; } } });
    assert.equal(script.includes('private-fixture'), standalone);
    assert.ok(execute(script, {}).rules.includes('GEOIP,CN,DIRECT'));
  }
});

test('R014 off --stop refuses stale/reused identities and non-Windows default startup is unsupported', async t => {
  const root = await temporary(t);
  let stops = 0;
  const listener = http.createServer((req, res) => {
    if (req.method === 'POST') stops++;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, daemon: { pid: process.pid, instanceId: 'real-fixture' } }));
  });
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => listener.close(resolve)));
  await writeFile(join(root, 'daemon.pid'), String(process.pid));
  const record = { pid: process.pid, instanceId: 'stale-fixture', token: 'a'.repeat(36), cliPath: fileURLToPath(new URL('../bin/cli.mjs', import.meta.url)), host: '127.0.0.1', port: listener.address().port };
  await writeFile(join(root, 'daemon.json'), JSON.stringify(record));
  assert.equal((await stopDaemon(root)).stopped, false);
  assert.equal(stops, 0);
  await writeFile(join(root, 'daemon.json'), JSON.stringify({ ...record, cliPath: 'unrelated-node.mjs' }));
  assert.equal((await stopDaemon(root)).stopped, false);
  assert.equal(stops, 0);
  assert.throws(() => resolveStartupDir(undefined, 'linux'), /不支持.*--startup-dir/);
});

test('R014 merged provider-only and inline sources remain loadable with globally unique names', async t => {
  const root = await temporary(t);
  const subscriptions = ['a', 'b'].map(id => ({ id, name: '同名', url: `https://${id}.invalid/sub`, enabled: true }));
  const runtime = createSmartHaRuntime({ dataDir: root, config: { scenarios: { sub_update: { subscriptions } } }, relayOptions: { fetcher: async url => stringify({
    ...(url.includes('a.invalid') ? { proxies: [node()] } : {}),
    'proxy-providers': { p: { type: 'inline', payload: [node(), { ...node('链式'), 'dialer-proxy': '日本 01' }] } },
  }) } });
  const merged = await runtime.fetchMergedSubscription();
  assert.equal(merged.ok, true);
  const config = parse(merged.content);
  assert.deepEqual(Object.keys(config['proxy-providers']), ['a_p', 'b_p']);
  const names = [...config.proxies, ...Object.values(config['proxy-providers']).flatMap(p => p.payload)].map(p => p.name);
  assert.equal(names.length, 5);
  assert.equal(new Set(names).size, 5);
  for (const provider of Object.values(config['proxy-providers'])) assert.equal(provider.payload[1]['dialer-proxy'], provider.payload[0].name);
  await runtime.updateConfig({ scenarios: { sub_update: { subscriptions: [subscriptions[1]] } } });
  const only = await runtime.fetchMergedSubscription();
  assert.equal(only.ok, true);
  assert.deepEqual(parse(only.content)['proxy-groups'][0].proxies, ['DIRECT']);
  assert.ok(compileMihomoOverride(parse(only.content), {}).config['proxy-groups'].some(group => group.use?.includes('b_p')));
});

test('R014 sharing protocols map into Mihomo objects with transport, TLS, credentials and port hopping', () => {
  const links = [
    `ss://${b64('aes-128-gcm:password')}@node.invalid:443?plugin=obfs-local%3Bobfs%3Dhttp%3Bobfs-host%3Dcdn.invalid#SS`,
    `ss://${b64('aes-128-gcm:password@node.invalid:443').replace(/=+$/, '')}#Legacy`,
    'vmess://' + b64(JSON.stringify({ ps: 'VM', add: 'node.invalid', port: 443, id: '00000000-0000-4000-8000-000000000001', net: 'ws', host: 'cdn.invalid', path: '/ws?ed=2048', tls: 'tls', sni: 'sni.invalid' })),
    'vless://00000000-0000-4000-8000-000000000002@node.invalid:443?security=reality&type=grpc&serviceName=svc&pbk=fixture-key&sid=0123&sni=sni.invalid&fp=chrome#VL',
    'trojan://password@node.invalid:443?type=ws&path=%2Fws&allowInsecure=1#TR',
    'hy2://password@node.invalid:443,8443-9000?sni=sni.invalid&obfs=salamander&obfs-password=secret#HY2',
    'tuic://00000000-0000-4000-8000-000000000003:password@node.invalid:443?congestion_control=bbr&udp_relay_mode=native&alpn=h3#TUIC',
    'anytls://password@node.invalid:443?sni=sni.invalid&insecure=1#ANY',
    'socks5://user:password@node.invalid:1080#SOCKS',
    'http://user:password@node.invalid:80#HTTP',
    'https://user:password@node.invalid:443#HTTPS',
    'ssr://' + b64(`node.invalid:443:origin:aes-128-cfb:plain:${b64('password').replace(/=+$/, '')}/?remarks=${b64('SSR')}`),
    'hysteria://node.invalid:443?auth=password&up=10&down=100#HY1',
    'mierus://user:password@node.invalid?port=443&protocol=TCP#MIERU',
    'hy2+realm://token@node.invalid:443/realm-id?auth=password&stun=stun.invalid#REALM',
  ];
  const output = extractSubscriptionNodes(b64(links.join('\n')));
  assert.deepEqual(output.proxies.map(proxy => proxy.name), ['SS', 'Legacy', 'VM', 'VL', 'TR', 'HY2', 'TUIC', 'ANY', 'SOCKS', 'HTTP', 'HTTPS', 'SSR', 'HY1', 'MIERU:443/TCP', 'REALM']);
  assert.ok(validateSubscriptionPayload(stringify(output)).ok);
  const byName = Object.fromEntries(output.proxies.map(proxy => [proxy.name, proxy]));
  assert.equal(byName.SS['plugin-opts'].host, 'cdn.invalid');
  assert.equal(byName.Legacy.password, 'password');
  assert.equal(byName.VM.servername, 'sni.invalid');
  assert.equal(byName.VM['ws-opts']['max-early-data'], 2048);
  assert.equal(byName.VL['grpc-opts']['grpc-service-name'], 'svc');
  assert.equal(byName.VL['reality-opts']['public-key'], 'fixture-key');
  assert.equal(byName.VL['client-fingerprint'], 'chrome');
  assert.equal(byName.TR['skip-cert-verify'], true);
  assert.equal(byName.HY2.ports, '443,8443-9000');
  assert.equal(byName.TUIC['congestion-controller'], 'bbr');
  assert.equal(byName.SOCKS.type, 'socks5');
  assert.equal(byName.SOCKS.password, 'password');
  assert.equal(byName.HTTP.port, '80');
  assert.equal(byName.HTTPS.tls, true);
  assert.equal(byName.SSR.password, 'password');
  assert.equal(byName.REALM['realm-opts']['realm-id'], 'realm-id');
});

test('R014 merger converts every accepted share-link fixture into the same node count', async t => {
  const corpus = JSON.parse(await readFile(new URL('./fixtures/subscription-corpus.json', import.meta.url), 'utf8'));
  for (const sample of corpus.legal.filter(sample => validateSubscriptionPayload(sample.payload).format !== 'clash-yaml')) {
    await t.test(sample.id, () => {
      const output = extractSubscriptionNodes(sample.payload);
      assert.equal(output.proxies.length, sample.nodeCount);
      assert.equal(validateSubscriptionPayload(stringify(output)).ok, true);
    });
  }
});

test('R014 panel copies/tests the combined subscription and explicitly opts into standalone exports', async () => {
  class Element {
    constructor() { this.children = []; this.listeners = {}; this.dataset = {}; this.value = ''; this.checked = false; this.classList = { add() {}, remove() {}, toggle() {} }; }
    addEventListener(type, fn) { this.listeners[type] = fn; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    querySelector() { return null; }
    setAttribute() {}
    fire(type) { return this.listeners[type]({ currentTarget: this }); }
  }
  const elements = new Map(), requests = [], copied = [];
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
    querySelectorAll() { return []; }, createElement() { return new Element(); },
  };
  const source = await readFile(new URL('../src/web/app.js', import.meta.url), 'utf8');
  vm.runInNewContext(source, { document, navigator: { clipboard: { writeText: async text => copied.push(text) } }, window: { isSecureContext: true },
    location: { hostname: '127.0.0.1', port: '12345' }, URL, Date, setInterval() {}, setTimeout() {}, clearTimeout() {},
    fetch: async path => {
      requests.push(path);
      if (path === '/sub/all') return new Response('proxies: []', { headers: { 'X-SmartHA-Node-Count': '2', 'X-SmartHA-From-Cache': 'true', 'X-SmartHA-Degraded-Sources': 'missing' } });
      return { ok: true, json: async () => path === '/api/config' ? createDefaultConfig() : path.startsWith('/api/override') ? { script: 'fixture-export' } : { mode: 'dry-run', controllerConnected: false, scenarios: {} } };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const get = id => elements.get(id);
  assert.equal(get('merged-relay-url').textContent, 'http://127.0.0.1:12345/sub/all');
  await get('copy-merged-relay').fire('click');
  assert.equal(copied[0], get('merged-relay-url').textContent);
  await get('test-merged-relay').fire('click');
  assert.match(get('merged-relay-status').textContent, /合体成功.*2.*缓存.*missing/);
  get('client-type').value = 'flclash';
  get('client-type').fire('change');
  assert.equal(get('download-override').href, '/override.js?client=flclash');
  get('standalone-override').checked = true;
  get('standalone-override').fire('change');
  assert.equal(get('download-override').href, '/override.js?client=flclash&standalone=1');
  await get('copy-override').fire('click');
  assert.ok(requests.includes('/api/override?client=flclash&standalone=1'));
  const html = await readFile(new URL('../src/web/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="standalone-override"[^>]*type="checkbox"/);
  assert.match(html, /含订阅链接请勿外传/);
});
